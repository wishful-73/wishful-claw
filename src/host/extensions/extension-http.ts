/**
 * T-407 刀 1：插件 host 半注册的 HTTP 路由 —— 收口 + 分发。
 *
 * ## 为什么必须有这一层
 *
 * `dsh-composer-ease` 的浏览器半这样取候选：
 *
 * ```js
 * fetch('/dsh-composer-ease/words?prefix=…')
 * ```
 *
 * 那条路由在 dsh 里由插件**自己的 host 半**注册（`ctx.webServer.register({ path, handler })`）。
 * 我们只跑浏览器半时，这个相对路径落到静态兜底 —— **200 + index.html**，
 * 插件 `response.json()` 抛错、`.catch(() => [])` 吞掉，菜单一行都没有。
 * 这就是 T-393 判过的「静默失败」，坏点在路由层。
 *
 * ## 契约照抄 dsh，不自己发明
 *
 * 插件写的是 `{ kind: 'exact' | 'prefix', path: '/pkg/xxx', handler(req, res) }`，
 * handler 拿 Node 的 `(req, res)`。所以这里**合成**一对最小的 req / res 给它用，
 * 而不是把插件的 handler 改写成我们的形状 —— 改一次，上游一升级就漂。
 *
 * `req` 只合成插件真会读的四个面：`method` / `url` / `headers` / `socket`。
 * 其中 `host` 必须是环回名：composer-ease 的 `isTrusted()` 会**拒绝**非本机来源
 * （见它的 `lib/index.js:isTrusted`），伪造一个 `example.com` 只会拿到 403。
 *
 * ## 路由表按扩展 id 分桶
 *
 * 卸载 / 重载时按 id 一把清掉，不留孤儿 handler 指向已 dispose 的容器闭包。
 */

import { Writable } from 'node:stream'
import { logError, logInfo } from '../lib/logger'
import { stampHostRequest } from './host-request-trust'

/** dsh 的 `webServer.register` 入参（只认这两类 kind，与上游一致）。 */
export interface PluginHttpRoute {
  kind?: 'exact' | 'prefix'
  path: string
  handler: (req: PluginHttpRequest, res: PluginHttpResponse) => unknown
}

/** 给插件 handler 的合成请求。故意只给这几个面 —— 给多了就得维护一个假 http 服务器。 */
export interface PluginHttpRequest {
  method: string
  url: string
  headers: Record<string, string | undefined>
  socket: { remoteAddress: string; remotePort: number }
  /**
   * 已预读的请求体（T-435 刀 D）。
   *
   * 插件普遍用 `for await (const chunk of request)` 读体（市场的 `readJsonBody`），
   * 所以除了这个字段，下面那个 `[Symbol.asyncIterator]` 才是真接口 —— 字段只是诊断方便。
   */
  body?: string
  [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
}

/** 给插件 handler 的合成响应。 */
export interface PluginHttpResponse {
  statusCode: number
  headers: Record<string, string>
  /** 已写出的正文（可无损 UTF-8 往返时的文本投影；二进制时为空串）。 */
  body: string
  finished: boolean
  headersSent: boolean
  writeHead: (code: number, headers?: Record<string, string>) => void
  setHeader: (name: string, value: string) => void
  /**
   * T-472：收 `Uint8Array`。
   *
   * 插件 `sendFile` 走的是 `res.end(buffer)` —— 以前这里只声明 `string`，`res.body += chunk`
   * 会触发 `Buffer.toString()`，JPEG/MP4 当场被 UTF-8 解码成乱码。字节必须原样留下。
   */
  write: (chunk: string | Uint8Array) => boolean
  end: (chunk?: string | Uint8Array) => void
}

/** 一次分发的结论。`status` 恒有值，失败也如实回状态码 —— 不静默。 */
export interface PluginHttpResult {
  status: number
  headers: Record<string, string>
  /** 文本响应。二进制响应为空串（见 `bodyBase64`）—— 不给「乱码当正文」的机会。 */
  body: string
  /** T-472：二进制响应（图片 / 视频 / 附件）走这里，渲染层拼回字节或 data: URL。 */
  bodyBase64?: string
  /** 命中的路由（诊断用）。未命中为 undefined。 */
  route?: string
  error?: string
}

const routes = new Map<string, PluginHttpRoute[]>()

/**
 * T-449：超时按方法分档，不再一个常量打天下。
 *
 * 原来只有一个 5 秒，理由写的是「插件的 handler 是同步读盘的活」—— 这个前提对读成立，
 * 对写不成立：`dshmarket` 的 `/dsh-market/install` 是「跑完 pnpm 才 end()」的同步长请求，
 * 一次装包几分钟。5 秒必然超时 ⇒ 市场收到 504 报错，而包其实装上了 ⇒ 用户重试，
 * 第二个 npm 进程和第一个抢同一个目录。
 *
 * 所以：读类（GET/HEAD）留 5 秒；写类（POST/PUT/PATCH/DELETE）给 10 分钟。
 * 这不是给某个插件开后门，而是承认「写操作可能是分钟级」这件事。
 */
const READ_TIMEOUT_MS = 5000
const WRITE_TIMEOUT_MS = 10 * 60_000

/** 某个方法的上限。导出来给单测钉住，避免又被人改回一个常量。 */
export function handlerTimeoutMs(method: string): number {
  const upper = method.toUpperCase()
  return upper === 'GET' || upper === 'HEAD' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS
}

function timeoutMessage(route: string, timeoutMs: number, method: string): string {
  const seconds = Math.round(timeoutMs / 1000)
  const writable = handlerTimeoutMs(method) === WRITE_TIMEOUT_MS
  return writable
    ? `插件路由 ${route} 超过 ${seconds} 秒没有回应。写操作超时不等于没执行：任务可能仍在后台进行，请先在插件列表里确认再决定是否重试。`
    : `插件路由 ${route} 超过 ${seconds} 秒没有回应。`
}

export function registerPluginHttpRoute(extensionId: string, route: PluginHttpRoute): () => void {
  const list = routes.get(extensionId) ?? []
  list.push(route)
  routes.set(extensionId, list)
  // T-452：改用 stderr 桥，不用 `logInfo`。
  //
  // 正式包的 `logLevel` 是 `error`，`writeLog` 会把 info 全过滤掉 —— 于是「路由到底注册没注册」
  // 在现场日志里根本不存在，排查时只能靠猜（本次为此白走了两轮弯路）。
  // 同文件的 `fs 服务` / `vendor 服务` 已经走 stderr，壳侧统一记成 `[worker] [sidecar]`，
  // 不受级别过滤影响。注册是低频事件（一次插件启动最多几十条），不会淹日志。
  process.stderr.write(
    `[extension] ${extensionId} 注册路由 ${route.kind ?? 'exact'} ${route.path}\n`
  )
  return (): void => {
    const current = routes.get(extensionId)
    if (!current) return
    const index = current.indexOf(route)
    if (index >= 0) current.splice(index, 1)
  }
}

/** 卸载 / 重载时按 id 清空，避免 handler 指着已经 dispose 的容器闭包。 */
export function disposePluginHttpRoutes(extensionId: string): void {
  routes.delete(extensionId)
}

/** 某个扩展注册了几条（面板与探针读它判断「host 半到底起没起」）。 */
export function pluginHttpRouteCount(extensionId: string): number {
  return routes.get(extensionId)?.length ?? 0
}

/** 已注册路由的只读快照（诊断用，不含 handler）。 */
export function listPluginHttpRoutes(): { extensionId: string; kind: string; path: string }[] {
  const out: { extensionId: string; kind: string; path: string }[] = []
  for (const [extensionId, list] of routes) {
    for (const route of list) out.push({ extensionId, kind: route.kind ?? 'exact', path: route.path })
  }
  return out
}

/**
 * 一条路径算不算某条路由。
 *
 * 与 dsh 一致：`exact` 要全等；`prefix` 要「等于前缀或以 `前缀/` 开头」——
 * 光 `startsWith` 会让 `/pkg/wordsx` 命中 `/pkg/words`。
 */
function matches(route: PluginHttpRoute, pathname: string): boolean {
  if ((route.kind ?? 'exact') === 'exact') return pathname === route.path
  return pathname === route.path || pathname.startsWith(`${route.path.replace(/\/$/, '')}/`)
}

/**
 * 挑路由：`exact` 优先于 `prefix`，同类取最长。
 *
 * 「最长优先」不是洁癖：插件常同时注册 `/<name>/words` 与 `/<name>/`，
 * 按注册顺序取第一个会把精确路由埋掉。
 */
function pickRoute(list: PluginHttpRoute[], pathname: string): PluginHttpRoute | undefined {
  const hit = list.filter((route) => matches(route, pathname))
  if (hit.length === 0) return undefined
  hit.sort((a, b) => {
    const kindA = (a.kind ?? 'exact') === 'exact' ? 0 : 1
    const kindB = (b.kind ?? 'exact') === 'exact' ? 0 : 1
    if (kindA !== kindB) return kindA - kindB
    return b.path.length - a.path.length
  })
  return hit[0]
}

/**
 * T-472：响应体按字节累积。
 *
 * `res.body` 仍然只拼入 `string` 片段（诊断与后向兼容用），真正的回答从 `bytes()` 读：
 * 只有这样 `sendFile()` 给的 JPEG/MP4 才不会被 UTF-8 解码弄坏。
 *
 * ## 为什么是真正的 `Writable`，而不是一个“看起来像”的对象
 *
 * 插件的 `sendFile` 写的是：
 *
 * ```js
 * return createReadStream(file).pipe(res)
 * ```
 *
 * `pipe()` 不认“有 `write`/`end` 就当目标”，它会直接叫 `dest.on(...)` / `dest.emit('pipe')`
 * / 把背压交给 `dest.write()` 的返回值 —— 只实现四个方法的对象当场 `dest.on is not a function`，
 * 图片全部破。上游 dsh 是真 http server，插件拿到的本来就是 `ServerResponse`；
 * 我们用合成对象已经与它错位一次，这里补上流的那一面。
 *
 * ## `done` 为什么必须等
 *
 * `pipe` 是异步的，而 handler 通常**同步返回** `res`（不是 Promise）。
 * 拿 `bytes()` 当结论就会在文件还没读完时快照到一个空 body —— 200 + 0 字节。
 * 所以只有“确实有人 pipe 进来”时才等 `finish`；已经 `end()` 的同步 handler 不等，
 * 否则每个请求都得白等一个 tick。
 */
function createResponse(): {
  res: PluginHttpResponse
  bytes: () => Buffer
  pipeStarted: () => boolean
  done: Promise<Error | null>
} {
  const chunks: Buffer[] = []
  let piped = false
  const sink = new Writable({
    // 不解码成 Buffer：要分得清“插件写的是字符串”（进 `res.body` 文本投影）
    // 还是“字节”（只进 chunks，绝不当 UTF-8 文本处理）。
    decodeStrings: false,
    write(this: Writable, chunk: unknown, encoding, callback): void {
      const self = this as unknown as PluginHttpResponse
      if (typeof chunk === 'string') {
        chunks.push(Buffer.from(chunk, encoding))
        self.body += chunk
      } else {
        chunks.push(Buffer.from(chunk as Uint8Array))
      }
      callback()
    },
    final(this: Writable, callback): void {
      ;(this as unknown as PluginHttpResponse).finished = true
      callback()
    }
  })
  const res = sink as unknown as PluginHttpResponse
  res.statusCode = 200
  res.headers = {}
  res.body = ''
  res.finished = false
  res.headersSent = false
  res.writeHead = (code, headers) => {
    res.statusCode = code
    res.headersSent = true
    if (headers) for (const [key, value] of Object.entries(headers)) res.headers[key.toLowerCase()] = value
  }
  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value
  }
  // `pipe` 会先 `emit('pipe', src)`：这是“有人在异步写”的唯一信号。
  sink.on('pipe', () => {
    piped = true
  })
  const done = new Promise<Error | null>((resolve) => {
    sink.once('finish', () => resolve(null))
    // 不接 'error' 就不是“响应失败”，而是**整个 sidecar 被一个没监听的 error 事件带走**。
    sink.once('error', (error: Error) => resolve(error))
    sink.once('close', () => {
      res.finished = true
      resolve(null)
    })
  })
  return { res, bytes: () => Buffer.concat(chunks), pipeStarted: () => piped, done }
}

function createRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string
): PluginHttpRequest {
  const payload = body === undefined ? '' : body
  const bytes = Buffer.from(payload, 'utf8')
  return {
    method: method.toUpperCase(),
    url,
    headers: stampHostRequest({ ...headers, host: '127.0.0.1' }),
    socket: { remoteAddress: '127.0.0.1', remotePort: 0 },
    body: body === undefined ? undefined : payload,
    // 只发一块再 done：插件侧要的是「把体读完」，不是真流。
    async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
      if (bytes.length > 0) yield bytes
    }
  }
}

async function runHandler(
  route: PluginHttpRoute,
  req: PluginHttpRequest,
  overrideTimeoutMs?: number
): Promise<PluginHttpResult> {
  const { res, bytes, pipeStarted, done } = createResponse()
  const timeoutMs = overrideTimeoutMs ?? handlerTimeoutMs(req.method)
  let timer: NodeJS.Timeout | undefined
  try {
    const outcome = route.handler(req, res)
    // 等两手：handler 自己的 Promise，和「已经 pipe 进来的流真的写完」。
    // 同步 handler 且没 pipe（最常见：`res.end(json)`）一个 tick 都不等 —— 数据已在 chunks 里。
    const pending = (async () => {
      if (outcome && typeof (outcome as Promise<unknown>).then === 'function') {
        await (outcome as Promise<unknown>)
      }
      if (pipeStarted() && !res.finished) {
        const error = await done
        if (error) throw error
      }
    })()
    // 超时先赢时 `pending` 仍在跑：不抽一份吞错的消费者，它迟到的 rejection 会变成
    // unhandled —— 一个读盘失败就能把 sidecar 带走。
    void pending.catch(() => {})
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const settled = await Promise.race([pending.then(() => 'done' as const), timeout])
    if (settled === 'timeout') {
      return {
        status: 504,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: timeoutMessage(route.path, timeoutMs, req.method) }),
        route: route.path,
        error: 'timeout'
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // T-435：插件 handler 抛错时**必须**带上 stack。
    // 市场把错误吞成一句 `route error: Cannot read properties of undefined (reading 'on')`
    // 写进自己的 log.ndjson，只有一行 message 根本定位不到是哪个分支；
    // 宿主管道这边若是也只剩 message，这轮「安装按钮点了没反应」就只能盲猜。
    const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : ''
    logError('main', `[extension] 插件路由 ${route.path} 抛错：${message}\n${stack}`)
    return {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: `插件路由 ${route.path} 抛错：${message}` }),
      route: route.path,
      error: message
    }
  } finally {
    if (timer) clearTimeout(timer)
  }

  // T-472：能无损 UTF-8 往返就是文本，否则就是二进制 —— 判据是「解完再编码是否等长等值」，
  // 不靠 `content-type` 猜（插件经常不设头，`sendFile` 默认的猜测也不可尽信）。
  const raw = bytes()
  const text = raw.toString('utf8')
  const textual = Buffer.from(text, 'utf8').equals(raw)
  return {
    status: res.statusCode,
    headers: res.headers,
    body: textual ? text : '',
    ...(textual ? {} : { bodyBase64: raw.toString('base64') }),
    route: route.path
  }
}

/**
 * 分发。`extensionId` 给定时只查这一个扩展；不给时查**已注册过的全部**。
 *
 * 不传 id 的场景：`fetch('/dsh-composer-ease/words')` 的第一段是包名，通常等于扩展 id，
 * 但不保证（scoped 包、用户手改目录名）。所以调用方先按第一段试，未命中再全局兜一次。
 */
export async function dispatchPluginHttp(options: {
  extensionId?: string
  method: string
  url: string
  headers?: Record<string, string>
  /** T-435 刀 D：请求体。市场的写操作全是 `POST + JSON body` 的。 */
  body?: string
  /** 单测注入：给定后就签掉按方法分档的上限，只用来验证「超时/不超时」两条路。 */
  timeoutMs?: number
}): Promise<PluginHttpResult> {
  const pathname = (() => {
    try {
      return new URL(options.url, 'http://127.0.0.1').pathname
    } catch {
      return options.url
    }
  })()

  const buckets = options.extensionId
    ? [[options.extensionId, routes.get(options.extensionId) ?? []] as const]
    : [...routes.entries()]

  for (const [extensionId, list] of buckets) {
    const route = pickRoute(list, pathname)
    if (!route) continue
    logInfo('main', `[extension] ${extensionId} 处理 ${options.method.toUpperCase()} ${pathname}`)
    return runHandler(
      route,
      createRequest(options.method, options.url, options.headers ?? {}, options.body),
      options.timeoutMs
    )
  }

  return {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ error: `没有插件认领 ${pathname}` }),
    error: 'no-route'
  }
}
