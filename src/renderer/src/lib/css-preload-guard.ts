/**
 * Vite CSS 预载失败的兜底（T-489）。
 *
 * 背景
 * ----
 * Vite 5 为动态 `import()` 带进来的 CSS 生成：
 *   `<link rel="stylesheet" crossorigin="" href="...">`
 * `crossOrigin` 是硬编码的 —— 浏览器按 CORS 模式请求样式。而打包态前端由
 * Tauri 的内嵌资源协议 `http://tauri.localhost/...` 提供，响应不带
 * `Access-Control-Allow-Origin`，于是 `link` 触发 `error`，Vite 的预载 Promise
 * reject，整条 `import()` 一起 reject —— 一个终端样式没加载上，就把
 * FreeChatPage 整页崩掉。
 *
 * Vite 留了官方出口
 * ----------------
 * `handlePreloadError` 会派发可取消的 `vite:preloadError`，若监听方调了
 * `preventDefault()` 就不再 `throw`。这里接管这一层：
 *   - 只对「CSS 预载失败」放行（降级为缺样式，页面继续可用）；
 *   - JS / chunk 加载失败**照旧抛**，不掩盖真正的加载错误。
 *
 * 注意：刀 2 已把 xterm 样式改走静态路径，本守卫针对的是其余按需 CSS
 * （override-bridge / pdf-viewer / setup），以及以后新加的动态样式。
 */

const CSS_PRELOAD_MARK = 'Unable to preload CSS'

let installed = false

interface PreloadErrorEvent extends Event {
  payload?: unknown
}

export function installCssPreloadGuard(): void {
  if (installed) return
  installed = true

  window.addEventListener('vite:preloadError', (event) => {
    const payload = (event as PreloadErrorEvent).payload
    const message = payload instanceof Error ? payload.message : String(payload ?? '')
    if (!message.includes(CSS_PRELOAD_MARK)) return

    // 让 Vite 不再 throw：样式缺失只是降级，不该拖垮整页。
    event.preventDefault()
    // console.warn 已被 installRendererErrorLogger 接到日志文件。
    console.warn('[css-preload-guard] 样式预载失败，页面降级继续：', message)
  })
}
