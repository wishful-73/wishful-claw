/*
 * T-669 回归：宿主代发插件请求的形状对齐上游 dsh shell。
 *
 * 病根（T-665 的补丁）：为 `dsh-connect-trae` 的 `403 origin-not-trusted` 把可信页面
 * Origin 改写成目标 loopback origin，只接在 `forwardToOfficialWebServer` 一处 ——
 *
 *   1. 另两条代发路径（合成路由 `dispatchPluginHttp` / `extension-js/fetch`）没整形；
 *   2. 下一个插件同样的守卫会再来一次 403。
 *
 * T-669 对齐上游 dsh 桌面壳（`apps/desktop/src/web-document.ts:83-98`）：
 *   - 边界（`app_protocol.rs`）：带 `Origin` 且不是我方页面 → 403 不转发；
 *   - 转发时把 `host` / `origin` / `cookie` / `sec-fetch-site`（及 `sec-fetch-*`、逐跳头）
 *     一律**剔除**，换成宿主凭证（`stampHostRequest`），不猜插件怎么写；
 *   - 三条代发路径统一走同一份 `buildForwardHeaders`。
 *
 * 钉五件事：
 *   1. `buildForwardHeaders` 剔除清单：`host` / `origin` / `cookie` / `sec-fetch-site` /
 *      `sec-fetch-*` / 逐跳头，其它头逐字透传；
 *   2. 外部 Origin 也剔（不猜插件，边界已挡在壳侧）；
 *   3. 不再有 `isTrustedPageOrigin` / `TRUSTED_PAGE_ORIGINS` 改写分支；
 *   4. 接缝：三条代发路径都调 `buildForwardHeaders`，不许留手写头整形循环；
 *   5. 壳侧边界判据在位：`origin_allowed` 只认我方页面 origin，`respond` 在转发前判 403。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildForwardHeaders, HOP_BY_HOP } from '../../src/host/extensions/extension-forward-headers'
import { stampHostRequest, HOST_REQUEST_HEADER } from '../../src/host/extensions/host-request-trust'

const ROOT = join(__dirname, '..', '..', '..')

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

function eq<T>(actual: T, expected: T, description: string): void {
  assert.equal(actual, expected, `${description}（期望 ${String(expected)}，实得 ${String(actual)}）`)
  checks++
}

// —— 1. 剔除清单 ——
const stripped = buildForwardHeaders({
  Host: 'wishful.localhost',
  Origin: 'http://wishful.localhost',
  Cookie: 'a=b',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  Connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'Transfer-Encoding': 'chunked',
  Upgrade: 'websocket',
  'x-other': 'kept'
})
for (const name of Object.keys(stripped)) {
  const lower = name.toLowerCase()
  check(lower !== 'host', 'host 必须剔除（fetch / 合成 req 按目标重建）')
  check(lower !== 'origin', 'origin 必须剔除（对齐上游，不猜插件守卫）')
  check(lower !== 'cookie', 'cookie 必须剔除（宿主凭证由 stampHostRequest 盖）')
  check(!lower.startsWith('sec-fetch-'), `sec-fetch-* 头 ${name} 必须剔除`)
  check(!HOP_BY_HOP.has(lower), `逐跳头 ${name} 必须剔除`)
}
eq(stripped['x-other'], 'kept', '非黑名单头必须保留')

// —— 2. 外部 Origin 也剔（边界在壳侧，不在转发整形里猜） ——
const external = buildForwardHeaders({ Origin: 'http://evil.com', 'x-keep': 'yes' })
check(
  !Object.keys(external).some((name) => name.toLowerCase() === 'origin'),
  '外部 Origin 也必须剔除（不再原样透传）'
)
eq(external['x-keep'], 'yes', '外部 Origin 以外的头照旧透传')

// —— 3. 不再有改写分支 ——
const helper = readFileSync(
  join(ROOT, 'src', 'host', 'extensions', 'extension-forward-headers.ts'),
  'utf8'
)
check(!helper.includes('isTrustedPageOrigin'), '不再有 isTrustedPageOrigin 改写分支')
check(!helper.includes('TRUSTED_PAGE_ORIGINS'), '不再有 TRUSTED_PAGE_ORIGINS')
check(!/targetOrigin/.test(helper), 'buildForwardHeaders 不再接受目标 origin（不改写）')

// —— 4. 三条代发路径都走同一份 buildForwardHeaders ——
const handlers = readFileSync(
  join(ROOT, 'src', 'host', 'extensions', 'extension-js-handlers.ts'),
  'utf8'
)
const http = readFileSync(join(ROOT, 'src', 'host', 'extensions', 'extension-http.ts'), 'utf8')
check(handlers.includes('buildForwardHeaders(input.headers)'), 'forwardToOfficialWebServer 必须调 buildForwardHeaders')
check(
  handlers.includes('stampHostRequest(buildForwardHeaders(headers))'),
  'extension-js/fetch 必须调 buildForwardHeaders + stampHostRequest'
)
check(
  http.includes('stampHostRequest({ ...buildForwardHeaders(headers), host: \'127.0.0.1\' })'),
  'createRequest（合成路由）必须调 buildForwardHeaders + 环回 host + stampHostRequest'
)
check(
  !handlers.includes("if (name === 'host' || HOP_BY_HOP.has(name) || name.startsWith('sec-fetch-')) continue"),
  'extension-js-handlers 不许再留一份手写头整形循环'
)
check(
  handlers.includes('export async function forwardWebServerRoute(') &&
    handlers.includes('if (!webServerHasRoute(pathname)) return null'),
  '未声明路径不转投的判据必须还在（forwardWebServerRoute → webServerHasRoute）'
)

// —— 4b. 宿主凭证盖章在整形之后（防渲染层传同名 header 盖过去） ——
const stamped = stampHostRequest(buildForwardHeaders({ Origin: 'http://wishful.localhost', [HOST_REQUEST_HEADER]: 'forged' }))
eq(stamped[HOST_REQUEST_HEADER] !== 'forged', true, '宿主凭证必须最后盖（盖过渲染层传来的同名头）')

// —— 5. 壳侧边界判据在位（源码闸 + Rust 单测另有 origin_boundary_only_allows_app_page） ——
const rust = readFileSync(join(ROOT, 'src', 'tauri', 'src', 'app_protocol.rs'), 'utf8')
check(rust.includes('fn origin_allowed('), 'Rust 壳必须有 origin_allowed 边界判据')
check(rust.includes('header::ORIGIN'), 'respond 必须读 Origin 请求头')
check(rust.includes('StatusCode::FORBIDDEN'), '越界 Origin 必须回 403')
check(rust.includes('"http://wishful.localhost"') && rust.includes('"https://wishful.localhost"'), '边界只认我方页面 origin')
check(
  rust.indexOf('origin_allowed(origin)') < rust.indexOf('forward_to_sidecar(app, &request).await'),
  'Origin 边界必须在 forward_to_sidecar 之前判'
)

console.log(`plugin forward origin checks passed (${checks} assertions).`)
