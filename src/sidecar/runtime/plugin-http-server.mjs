/**
 * 插件资源的本机 HTTP 出口（T-472）。
 *
 * **T-655 起页面不再使用，仅测试 / 历史参考**：页面两模式都在
 * `http://wishful.localhost`，`<img>` / CSS `url()` 与其他路由一样由壳的 `wishful`
 * 协议按路径分流（非资产转发 worker 的 `extension-js/http`）。sidecar 不再随启动监听
 * 本出口，渲染层也不再设 `<base>`。模块保留给 `tests/extension-http-timeout` 直接调用，
 * 不要把它挂回启动路径。
 *
 * ## 为什么曾经需要这一层（历史）
 *
 * 插件路由只挂在「注入给插件脚本闭包的那个 fetch」上（`lib/plugins/dsh-host-routes.ts`），
 * 而 `<img src>` / `<video src>` / CSS `url()` 是 **WebView 自己发**的请求，永远不进那层。
 * 于是它落到页面同源的静态服务上：没有路由时要么被回退成 `index.html`（200 假成功），
 * 要么 404。表现就是看板封面全破。
 *
 * 所以当时宿主必须真的**听得见 HTTP**，页面才能把相对资源指过来。
 *
 * ## 为什么路径上不带口令
 *
 * 曾经带过一段随机 token（`/<token>/…`），被市场客户端打回：市场的 `api()` 是
 *
 * ```js
 * new URL(path.replace(/^\/+/, ''), document.baseURI).pathname
 * ```
 *
 * 它故意锚 `document.baseURI`（上游修复 #345），只取 pathname。base 一旦带上
 * `/<token>/`，市场的每个请求就都变成 `/<token>/dsh-market/…`，
 * 而宿主路由判据只认 `/dsh-market/…`，于是安装 / 卸载 / 状态全数落空。
 * 所以 base 的 pathname 必须是 `/`。
 *
 * ## 口令改由方法承担（T-515 修正）
 *
 * 曾经只放行 `GET`/`HEAD`，理由是一一写操作都走 shim → IPC。这个假设在插件用**原生 `fetch`**
 * 时就不成立：trae 的签到就是 `POST + JSON` 直接打到这里，结果 `OPTIONS` 预检 405 ⇒
 * 浏览器连 `POST` 都不发 ⇒ 插件只看到 `ERR_FAILED`，现场表现就是「点了没反应」。
 *
 * 现在按官方 webServer 的语义服务：`OPTIONS` 回 204 预检头，其它方法照常交给
 * `dispatchPluginHttp` / `forwardWebServerRoute`（两者本来就吃 `method + body`）。
 * 安全边界与官方一致：只绑 `127.0.0.1`，写操作只认插件自己声明过的路由，没路由就是 404。
 */

import { createServer } from 'node:http'

import { dispatchPluginHttp } from '../../host/extensions/extension-http'
import { forwardWebServerRoute } from '../../host/extensions/extension-js-handlers'

/** 就绪后的相对资源基准，形如 `http://127.0.0.1:53124/`。 */
let origin = null
/** 启动中的 promise —— 并发调用不许起第二个监听。 */
let starting = null
/** 当前在听的那个 server；`stop` 用，`null` 表示没起或已停。 */
let listening = null

/** Node 的入参头是 `string | string[] | undefined`，宿主契约只要 `string`。 */
function flattenHeaders(raw) {
  const out = {}
  for (const [key, value] of Object.entries(raw || {})) {
    if (typeof value === 'string') out[key] = value
    else if (Array.isArray(value)) out[key] = value.join(', ')
  }
  return out
}

/** T-515：读完整请求体。插件的写操作要的就是 `POST + JSON` 这个形状。 */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    // 读流坏了也往下走：让路由层自己判空 body，别在这里吞掉整个请求。
    req.on('error', () => resolve(''))
  })
}

/**
 * T-515：CORS 预检的答复头。
 *
 * 历史说明：页面 origin 曾与本端口跨源（现在两模式都是 `http://wishful.localhost`，
 * 且页面请求走壳侧同源协议，不再打到本端口），而插件的写操作是
 * `POST + application/json` —— 浏览器**一定**先发 `OPTIONS`。
 * 预检不过，`POST` 根本不会发出来，插件只看到 `ERR_FAILED`。
 */
function preflightHeaders(req) {
  const requested = req.headers['access-control-request-headers']
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers':
      typeof requested === 'string' && requested ? requested : 'content-type, authorization',
    'access-control-max-age': '600',
    'cache-control': 'no-store'
  }
}

/** T-515：写操作与所有失败都留一行 —— 「点了没反应」这种事要查得到。
 *
 * ## T-557：失败的路由**首次**出现时必须看见
 *
 * 壳按等级过滤 stderr：4xx 是 `INFO`（T-552 定的，因为 T-545 时每秒十条 404 刷屏）。
 * 但默认等级是「仅错误」—— 市场卡在「正在加载插件目录」时，**一行日志都没有**，
 * 排查无从下手（2026-12-02 现场）。
 *
 * 所以：同一条 `method + path + status` **首次**出现时行首带 `[ERROR]`（壳侧据此升
 * ERROR，永远落盘），后续同样命中只写不带前缀的普通行（`INFO`，默认被过滤）。
 * 一个失败的路由留一条，不会刷屏；`?query` 与动态段已在 key 里归一。
 */
const seenFailureRoutes = new Set()

function logEgress(method, path, status) {
  const quiet = (method === 'GET' || method === 'HEAD') && status < 400
  if (quiet) return
  const bare = typeof path === 'string' ? path.split('?')[0] : String(path)
  const key = `${method} ${bare} ${status}`
  const first = !seenFailureRoutes.has(key)
  if (first) seenFailureRoutes.add(key)
  const prefix = first && status >= 400 ? '[ERROR] ' : ''
  process.stderr.write(`[extension] ${prefix}插件出口 ${method} ${path} → ${status}\n`)
}

/**
 * 纯文本答复。
 *
 * CORS 头在这里也必须给：页面 origin 曾与本端口跨源（现在两模式都是
 * `http://wishful.localhost`），缺了这个头的 **404 / 405 / 500 会被 WebView 直接报成 `Failed to fetch`**，
 * 插件拿到的 `status` 是 0 ⇒ 面板只能显示「宿主不可达（请求未完成）」，而真实答案是
 * 「没有插件认领 /wallpaper-engine/inventory」这类可读结论（2026-11-24 现场即是如此）。
 */
function plain(res, status, text, extra = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
    ...extra
  })
  res.end(text)
}

async function handle(req, res) {
  const url = req.url || '/'
  const method = (req.method || 'GET').toUpperCase()
  const pathname = (() => {
    try {
      return new URL(url, 'http://127.0.0.1').pathname
    } catch {
      return url
    }
  })()

  // T-515：预检直接放行。不放这一关，插件的 `POST` 连发都发不出来。
  if (method === 'OPTIONS') {
    res.writeHead(204, preflightHeaders(req))
    res.end()
    return
  }

  // T-515：写操作不再一律 405（理由见文件头）。body 交给路由层，按官方语义服务。
  const rest = url === '' ? '/' : url
  const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req)
  const requestHeaders = flattenHeaders(req.headers)
  const result = await dispatchPluginHttp({
    method,
    url: rest,
    headers: requestHeaders,
    body
  })

  if (result.status === 404 && result.error === 'no-route') {
    // T-493：合成表里没有 ≠ 插件没这条路由 —— 插件现在挂在官方 webServer 上
    // （T-491 刀 1 把手写桩换成官方实现后，路由只注册在那张真表里，本端口看不见）。
    //
    // IPC 那条（`extension-js/http`）刀 2 已经补了转投，**这个 WebView 直连的出口漏了**。
    // 后果正好是「JS fetch 能拿到图、<img> 拿不到」：`<base href>` 指向本端口，
    // 本端口只查合成表 → 404 → 背景图 / 封面全破（老大 2026-11-25 报的现场）。
    //
    // 判据与转投动作都在 `forwardWebServerRoute` 里（两个入口共用，见那里的注释）。
    const forwarded = await forwardWebServerRoute({
      url: rest,
      method,
      headers: requestHeaders,
      body
    })
    if (forwarded === null) {
      logEgress(method, pathname, 404)
      return plain(res, 404, `没有插件认领 ${rest}`)
    }
    const headers = {
      ...forwarded.headers,
      'access-control-allow-origin': '*',
      'cache-control': 'no-store'
    }
    const bytes = forwarded.bodyBase64 === undefined
      ? forwarded.body
      : Buffer.from(forwarded.bodyBase64, 'base64')
    res.writeHead(forwarded.status, headers)
    res.end(method === 'HEAD' ? undefined : bytes)
    logEgress(method, pathname, forwarded.status)
    return
  }

  const headers = {
    ...result.headers,
    // 页面 origin 两模式都是 `http://wishful.localhost`；本出口只在测试里被直接使用（跨源）：
    // `<img>` 不受限，但插件若用 `fetch` + canvas 读像素需要这个头。
    'access-control-allow-origin': '*',
    // 资源会随插件更新变化，别让 WebView 缓存住旧的那张。
    'cache-control': 'no-store'
  }
  const payload =
    result.bodyBase64 === undefined ? result.body : Buffer.from(result.bodyBase64, 'base64')
  res.writeHead(result.status, headers)
  res.end(method === 'HEAD' ? undefined : payload)
  logEgress(method, pathname, result.status)
}

/**
 * 起监听（只起一次）。失败返回 `null` —— 图不出来是降级，不该拖垮 sidecar。
 */
export function startPluginHttpServer() {
  if (starting !== null) return starting
  starting = new Promise((resolve) => {
    const server = createServer((req, res) => {
      // handle 里的异常不许逃到 uncaughtException：一个渲染坏掉的插件不该带走整条 sidecar。
      void handle(req, res).catch((error) => {
        process.stderr.write(`[extension] 插件 HTTP 出口出错：${error?.stack ?? error}\n`)
        if (!res.headersSent) plain(res, 500, 'plugin http failed')
        else res.end()
      })
    })
    server.on('error', (error) => {
      process.stderr.write(`[extension] 插件 HTTP 出口绑不上端口：${error?.message ?? error}\n`)
      resolve(null)
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      // 尾斜杠必须留：市场的 `api()` 靠 base 的 pathname 为 `/` 才拼得对
      //（历史上 `client-plugin-boot.ts` 拿它当 `<base href>`，T-655 已删）。
      origin = `http://127.0.0.1:${port}/`
      listening = server
      // 走 stderr 的理由与 `extension-http.ts` 的注册日志一致：
      // 正式包 `logLevel` 是 error，info 会被过滤，现场就查不到这条。
      process.stderr.write(`[extension] 插件 HTTP 出口就绪：${origin}\n`)
      resolve(origin)
    })
  })
  return starting
}

/**
 * 停掉监听并清空状态（测试收尾用；sidecar 进程是常驻的，正常不调）。
 *
 * 清 `starting` 而不是只 close：否则停完再起会拿到旧 promise、指向已关的端口。
 */
export function stopPluginHttpServer() {
  const instance = listening
  listening = null
  starting = null
  origin = null
  if (instance === null) return Promise.resolve()
  return new Promise((resolve) => {
    // keep-alive 的连接不关掉，close 的回调会一直等。
    instance.closeAllConnections?.()
    instance.close(() => resolve())
  })
}
