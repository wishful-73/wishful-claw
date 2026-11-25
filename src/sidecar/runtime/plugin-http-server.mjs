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
 * 口令改由**方法**承担：这个出口只放行 `GET`/`HEAD`。
 * 市场那些写操作（`/dsh-market/install` 等）是 JS `fetch` 发的，走的是我们注入的
 * shim → IPC，根本不经过本端口。就算本机有进程枚举到这个端口，也只能读到静态资源。
 */

import { createServer } from 'node:http'

import { dispatchPluginHttp } from '../../host/extensions/extension-http'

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

/**
 * 纯文本答复。
 *
 * CORS 头在这里也必须给：页面 origin（dev `127.0.0.1:5273` / 正式包 `tauri.localhost`）
 * 与本端口跨源，缺了这个头的 **404 / 405 / 500 会被 WebView 直接报成 `Failed to fetch`**，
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

  // 只读。写操作属于 IPC 的地盘，见文件头。
  if (method !== 'GET' && method !== 'HEAD') {
    return plain(res, 405, '只读出口', { allow: 'GET, HEAD' })
  }

  const rest = url === '' ? '/' : url
  const result = await dispatchPluginHttp({
    method,
    url: rest,
    headers: flattenHeaders(req.headers)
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
      // 尾斜杠必须留：`client-plugin-boot.ts` 直接拿它当 `<base href>`，
      // 而市场的 `api()` 靠这个 base 的 pathname 为 `/` 才拼得对。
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
