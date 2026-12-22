/**
 * T-669：宿主代发插件请求时的头整形（纯函数，无副作用，便于回归）。
 *
 * ## 为什么删 Origin，而不是改写它
 *
 * 上游 dsh 桌面壳（`apps/desktop/src/web-document.ts:83-98` `forwardWebRequest`）的做法：
 *
 * ```ts
 * if (origin !== null && origin !== 'dsh-app://app') return new Response(null, { status: 403 })
 * for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site']) headers.delete(name)
 * headers.set('cookie', cookie)
 * ```
 *
 * 也就是：**边界上只认自己的页面**（不是自家页面直接拒，连转发都不做），转发时把浏览器
 * 带的来源/凭证头一律删掉，换成壳自己的凭证。插件看到的 `origin` 恒为空，它自己的
 * 同源守卫第一行就放行 —— 不猜插件怎么写，也不按某个插件的守卫形状打补丁。
 *
 * T-665 曾经反过来做：把可信页面 Origin **改写**成目标 loopback origin，只接在
 * `forwardToOfficialWebServer` 一处 —— 那是按 `dsh-connect-trae` 的 `loopbackOrigin()`
 * 形状写的特判，另两条代发路径（合成路由 `dispatchPluginHttp`、`extension-js/fetch`）
 * 没覆盖，下一个插件同样的 403 会再来一次。本文件是 T-669 的统一整形：
 *
 * - 只做「剔除」：`host` / `origin` / `cookie` / `sec-fetch-site`（及全部 `sec-fetch-*`）
 *   / 逐跳头，其余头逐字透传；
 * - 宿主凭证由调用方用 `stampHostRequest` 盖上（对应上游 `headers.set('cookie', cookie)`）；
 * - **边界**（Origin 存在但不是我方页面 → 403）不在这里，在 Rust 壳的 `app_protocol.rs`。
 */

/** 官方 server 自己回的响应头里这些不该原样转给渲染层（逐跳 / 已过期）。 */
export const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade'])

/** 转发时一律剔除的浏览器头（对应上游 `web-document.ts:91` 那一行）。 */
const STRIPPED_FORWARD_HEADERS = new Set(['host', 'origin', 'cookie', 'sec-fetch-site'])

/**
 * 组装宿主代发插件请求的头（三条代发路径共用）。
 *
 * - `host`：由 fetch / 合成 req 按目标重建（调用方自己写 `127.0.0.1` 或交给 fetch）；
 * - `origin` / `cookie` / `sec-fetch-site`：浏览器给页面同源服务的提示与凭证，跨到插件路由后
 *   语义不成立，还会让插件的同源守卫 403 —— 一律剔除（对齐上游，不是改写）；
 * - `sec-fetch-*` 其余成员、逐跳头：同上；
 * - 其它头逐字透传（含大小写与顺序）。
 */
export function buildForwardHeaders(headers: Record<string, string>): Record<string, string> {
  const forwarded: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (HOP_BY_HOP.has(name) || STRIPPED_FORWARD_HEADERS.has(name) || name.startsWith('sec-fetch-')) continue
    forwarded[key] = value
  }
  return forwarded
}
