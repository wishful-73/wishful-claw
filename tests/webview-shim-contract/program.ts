// T-578 — 壳侧 `<webview>` polyfill 的「声明 vs 实现」对账。
//
// ## 为什么要有这个套件
//
// `src/renderer/src/types/webview.ts` 是**手写声明**，它的存在就是为了让
// polyfill 没实现的成员在 typecheck 阶段不报错。这带来一个副作用：
// 声明可以撒谎，而 typecheck 永远绿。
//
// T-578 就是这么来的：`reloadIgnoringCache()` 声明在 `:132`，渲染层三个调用点
// 都在调，`src/tauri/shim/api-shim.js` 里却从来没有这个方法 ⇒ 点「刷新」/「前往」
// 抛 TypeError，被 `runWebviewCommand` 的 catch 静默吞掉 ⇒ 用户看到「点了没反应」。
//
// 所以这里把「声明了就必须有实现」变成机器判据。判据不是「有调用」，而是
// 「**出现在接口里**」—— 因为死声明同样危险：下一个人照着声明写调用时，
// 他会以为那东西是能用的。
//
// ## 豁免
//
// `HTMLElement` 继承来的成员（`addEventListener` / `removeEventListener`）由浏览器
// 提供，polyfill 类不必实现。它们用泛型签名 `<K extends ...>` 声明，本脚本的
// 抽取正则本来就抓不到，这里仍然显式列进 EXEMPT，免得哪天改成普通签名时误判。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// esbuild 打成 cjs 后 `import.meta.url` 为空（其它套件也是 cjs），
// 所以用 cwd —— `scripts/run-tests.mjs` 一律在仓库根跑。
const projectRoot = resolve(process.cwd())
const DTS = join(projectRoot, 'src/renderer/src/types/webview.ts')
const SHIM = join(projectRoot, 'src/tauri/shim/api-shim.js')

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/** 接口里声明的方法名。只认 `export interface WebviewElement` 块内、两空格缩进的 `name(`。 */
function declaredMembers() {
  const text = readFileSync(DTS, 'utf8')
  const start = text.indexOf('export interface WebviewElement')
  if (start < 0) throw new Error('types/webview.ts 里找不到 `export interface WebviewElement`')
  const block = text.slice(start)
  const names = []
  for (const m of block.matchAll(/^ {2}([A-Za-z_$][\w$]*)\s*\(/gm)) names.push(m[1])
  return names
}

/** shim 里 `WishfulWebviewElement` 类体实现的方法名（含 getter/setter）。 */
function implementedMembers() {
  const text = readFileSync(SHIM, 'utf8')
  const start = text.indexOf('class WishfulWebviewElement')
  if (start < 0) throw new Error('api-shim.js 里找不到 `class WishfulWebviewElement`')
  // 类体到此为止：注册自定义元素那一段之前。
  const end = text.indexOf('const WEBVIEW_TAG', start)
  if (end < 0) throw new Error('api-shim.js 里找不到 `const WEBVIEW_TAG` 边界')
  const body = text.slice(start, end)
  const names = new Set()
  for (const m of body.matchAll(/^ {4}(?:static )?(?:get |set )?([A-Za-z_$][\w$]*)\s*\(/gm)) {
    names.add(m[1])
  }
  return names
}

// ── 判据 ────────────────────────────────────────────────────────────────

const declared = declaredMembers()
check(declared.length > 20, `接口成员抽取太少（${declared.length}），正则可能失效了`)

const implemented = implementedMembers()
check(implemented.size > 20, `shim 成员抽取太少（${implemented.size}），正则可能失效了`)

/** 由宿主（浏览器）提供、polyfill 不必实现的成员。 */
const EXEMPT = new Set(['addEventListener', 'removeEventListener'])

const missing = declared.filter((name) => !EXEMPT.has(name) && !implemented.has(name))

check(
  missing.length === 0,
  `types/webview.ts 声明了但 api-shim.js 没实现：${missing.join(', ')}\n` +
    `  这些成员在运行时是 undefined，调用即 TypeError。\n` +
    `  修法二选一：① 在 WishfulWebviewElement 里补实现；② 如果确实没人用，把声明删掉。`
)

// ── 本单的病：`reloadIgnoringCache` 必须在实现里 ────────────────────────

// 单列一条，是因为它是 T-578 的病灶本身。上面那条集合断言理论上已覆盖，
// 但集合断言的报错里混着所有缺口，回归时看不出「是不是又丢了这一个」。
check(
  implemented.has('reloadIgnoringCache'),
  'api-shim.js 丢了 reloadIgnoringCache()：内置浏览器「刷新」与「前往（同址）」会重新变成点了没反应'
)
check(
  declared.includes('reloadIgnoringCache'),
  'types/webview.ts 里 reloadIgnoringCache 声明被删了 —— 那说明有人改了调用点而不是修壳'
)

// ── 它必须真的发一条到壳的通道，不能是空实现 ────────────────────────────

const shimText = readFileSync(SHIM, 'utf8')
const implBlock = (() => {
  const start = shimText.indexOf('reloadIgnoringCache()')
  if (start < 0) return ''
  return shimText.slice(start, start + 600)
})()

check(
  /__send(?:Timed)?\(\s*'pane:reload-ignoring-cache'/.test(implBlock),
  'reloadIgnoringCache() 没有发 pane:reload-ignoring-cache —— 空实现等于还是没修'
)

// ── 壳侧也得认这条通道（否则 shim 发了、Rust 回「未知 channel」） ────────

const paneRs = readFileSync(join(projectRoot, 'src/tauri/src/pane.rs'), 'utf8')
check(
  paneRs.includes('"pane:reload-ignoring-cache"'),
  'src/tauri/src/pane.rs 没有 pane:reload-ignoring-cache 分支 —— shim 发了也没人接'
)

// ── T-687：IPC 回退路径也必须带 origin ────────────────────────────────────
//
// T-670 的来源校验对 `bridge_invoke` 缺 Origin 一律拒。custom protocol 路径由浏览器
// 强制带头，但一次 fetch 失败会永久回退 postMessage；回退只把 `options.headers` 交给
// Rust，没有浏览器 Origin ⇒ 整窗 IPC 全被拒（插件市场报 rejected IPC）。
const ipcOptions = (() => {
  const start = shimText.indexOf('const ipcOptions =')
  return start < 0 ? '' : shimText.slice(start, start + 260)
})()

check(
  ipcOptions.includes('window.location.origin') && ipcOptions.includes("origin !== 'null'"),
  'T-687：ipcOptions 必须取本帧 origin，且 null（沙箱 iframe）不带'
)
check(
  ipcOptions.includes('headers: { origin }'),
  'T-687：ipcOptions 必须把 origin 放进 headers.origin（postMessage 回退不会自带 Origin）'
)
check(
  shimText.includes('internals.invoke(cmd, args, ipcOptions())'),
  'T-687：core.invoke 必须把 ipcOptions() 作为第三参交给 __TAURI_INTERNALS__.invoke'
)

console.log(`webview-shim-contract: ${checks} 项断言通过（声明 ${declared.length} 个成员，实现 ${implemented.size} 个）`)
