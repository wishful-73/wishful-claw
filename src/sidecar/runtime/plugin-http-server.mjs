/**
 * 插件资源的本机 HTTP 出口（T-472）。
 *
 * ## 为什么非要有这一层
 *
 * 插件路由只挂在「注入给插件脚本闭包的那个 fetch」上（`lib/plugins/dsh-host-routes.ts`），
 * 而 `<img src>` / `<video src>` / CSS `url()` 是 **WebView 自己发**的请求，永远不进那层。
 * 于是它落到页面同源的静态服务上：dev 是 Vite（回 `index.html`，200 假成功），
 * 正式包是 `tauri.localhost` 的内嵌资产（404）。表现就是看板封面全破。
 *
 * 所以宿主必须真的**听得见 HTTP**，页面才能把相对资源指过来。
 *
 * ## 为什么带一段随机前缀
 *
 * 端口绑在 `127.0.0.1`，本机任何进程都能连 —— 而这张路由表里有市场的安装 / 卸载入口。
 * 前缀是每次启动随机生成的一次性口令：不知道它就只能摸到 404，
 * 也不会误伤同机其他服务（端口是 `0`，系统分配，不存在「撞端口」）。
 *
 * ## 为什么不用 base 之外的办法
 *
 * 见 `T-472` §4.2：Rust `on_web_resource_request` 是同步回调，宿主在另一个进程，
 * 一张看板 19 张图就是 19 次阻塞事件线程；渲染层改 `img.src` 只能救 `<img>`。
 * 本机端口是唯一能同时覆盖图片 / 视频 / CSS / 下载的形态，也正是上游 dsh 的形状。
 */

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

import { dispatchPluginHttp } from '../../host/extensions/extension-http'

/** 每次进程启动换一次，不落盘。 */
const TOKEN = randomUUID().replace(/-/g, '')

/** 就绪后的相对资源基准，形如 `http://127.0.0.1:53124/<token>/`。 */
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

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return undefined
  return Buffer.concat(chunks).toString('utf8')
}

function plain(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

async function handle(req, res) {
  const prefix = `/${TOKEN}`
  const url = req.url || '/'
  // 口令不对一律 404：不透露「这里有个插件 HTTP 出口」。
  if (url !== prefix && !url.startsWith(`${prefix}/`)) return plain(res, 404, 'not found')

  const rest = url === prefix ? '/' : url.slice(prefix.length)
  const method = (req.method || 'GET').toUpperCase()
  const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req)

  const result = await dispatchPluginHttp({
    method,
    url: rest,
    headers: flattenHeaders(req.headers),
    body
  })

  if (result.status === 404 && result.error === 'no-route') {
    return plain(res, 404, `没有插件认领 ${rest}`)
  }

  const headers = {
    ...result.headers,
    // 正式包的页面 origin 是 `tauri.localhost`，与本端口跨源：
    // `<img>` 不受限，但插件若用 `fetch` + canvas 读像素需要这个头。
    'access-control-allow-origin': '*',
    // 资源会随插件更新变化，别让 WebView 缓存住旧的那张。
    'cache-control': 'no-store'
  }
  const payload =
    result.bodyBase64 === undefined ? result.body : Buffer.from(result.bodyBase64, 'base64')
  res.writeHead(result.status, headers)
  res.end(method === 'HEAD' ? undefined : payload)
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
      origin = `http://127.0.0.1:${port}/${TOKEN}/`
      listening = server
      // 走 stderr 的理由与 `extension-http.ts` 的注册日志一致：
      // 正式包 `logLevel` 是 error，info 会被过滤，现场就查不到这条。
      process.stderr.write(`[extension] 插件 HTTP 出口就绪：${origin}\n`)
      resolve(origin)
    })
  })
  return starting
}

/** 当前的相对资源基准；没起来时为 `null`。 */
export function pluginAssetOrigin() {
  return origin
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
