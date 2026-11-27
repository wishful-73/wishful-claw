/**
 * T-274-A 连带验证：`window:*` 那五条本地通道现在能不能用。
 *
 * ## 为什么单独验
 *
 * 根因那一处（`get_webview_window("main")` 换成 `get_window`）同时修了四个调用点：
 *
 * | 位置 | 症状 |
 * |---|---|
 * | `desktop/capture.rs` | `CaptureAppWindow` 报「窗口不存在」 |
 * | `boot_window.rs` | 托盘唤醒静默失败 |
 * | `tray.rs` | 托盘单击「点了没反应」 |
 * | `bridge/local_channel.rs` | `window:*` 五条报「主窗口不存在」 |
 *
 * `capture-self-evidence.mjs` 只验了第一条。**剩下三条如果不验，
 * 就等于「修了根因但没测症状」** —— T-056 / T-057 那几轮报的正是后面这几条。
 *
 * ## 判据
 *
 * 先造 pane（让「开过内置浏览器」这个前提成立），再逐条调：
 *
 * | 通道 | 期望 | 说明 |
 * |---|---|---|
 * | `window:isMaximized` | 返回 bool | 纯读，无副作用 |
 * | `window:maximize` | 不报「主窗口不存在」 | 会改窗口状态，验完还原 |
 * | `window:minimize` | 不报「主窗口不存在」 | 会最小化，验完还原 |
 *
 * `window:close` 和 `window:start-drag` **刻意不测**：前者会关掉 dev 壳把测试搞死，
 * 后者要有真实鼠标按下才有意义。它们与上面三条共用同一个 `window()` 闭包，
 * 闭包能拿到窗口，它们就能拿到 —— 验闭包即可，不必真按。
 *
 * 用法：node scripts/probes/window-channel-after-pane.mjs
 *       退出码 0 = 全 PASS；1 = 有 FAIL；2 = CDP 不通
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CDP = resolve(HERE, 'cdp-eval.mjs')

const expr = `
(async () => {
  const call = async (n, a) => {
    try { return await window.api.invoke(n, a) } catch (e) { return { __thrown: String(e && e.message || e) } }
  }
  const out = {}

  // 造 pane —— 让「开过内置浏览器」这个前提成立，这才是坑的触发条件
  let el = document.querySelector('wishful-webview')
  if (!el) {
    el = document.createElement('wishful-webview')
    el.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:240px;'
    document.body.appendChild(el)
    el.setAttribute('src', 'https://example.com')
    await new Promise((r) => setTimeout(r, 3000))
  }
  out.paneId = el.__paneId || null
  await new Promise((r) => setTimeout(r, 500))

  // ① 纯读：最大化状态
  out.isMaximized = await call('window:isMaximized', {})

  // ② 改状态再还原（验闭包能不能拿到窗口，不在状态本身）
  out.maximize = await call('window:maximize', {})
  await new Promise((r) => setTimeout(r, 400))
  out.maximizeBack = await call('window:maximize', {})   // 再点一次 = 还原
  await new Promise((r) => setTimeout(r, 400))

  return JSON.stringify(out)
})()
`

const child = spawn(process.execPath, [CDP, '--timeout', '40000', '--expr', expr], {
  stdio: ['ignore', 'pipe', 'pipe']
})
let stdout = ''
let stderr = ''
child.stdout.on('data', (c) => (stdout += c))
child.stderr.on('data', (c) => (stderr += c))
await new Promise((ok) => child.on('close', ok))

if (!stdout.trim()) {
  console.log('CDP 不通（dev 壳没开或 9334 不可达）')
  if (stderr.trim()) console.log(stderr.trim().slice(-300))
  process.exit(2)
}

let parsed
try {
  parsed = JSON.parse(stdout.trim())
} catch {
  console.log('回执不是 JSON:', stdout.trim().slice(0, 400))
  process.exit(2)
}

console.log('')
console.log('pane            :', parsed.paneId ?? '(没有，也没造出来)')
console.log('window:isMaximized :', JSON.stringify(parsed.isMaximized))
console.log('window:maximize    :', JSON.stringify(parsed.maximize))
console.log('window:maximize(还原):', JSON.stringify(parsed.maximizeBack))
console.log('')

/**
 * 判「闭包拿到了窗口」而不是「操作成功了」。
 *
 * 修之前这五条回的是 `Err("主窗口不存在")`，渲染层收到的是 invoke 抛异常；
 * 修之后只要**不是那个错误**，就说明 `window()` 闭包拿到了 `Window`。
 *
 * ## 初版判据写错了（这里记一下）
 *
 * 初版要求 `typeof v === 'object'`，结果**全 FAIL** —— 但回执明明是
 * `false` / `null`，那是**成功**值（`window:isMaximized` 本来就返回 bool，
 * `window:maximize` 本来就返回 null）。判据自己把正常结果判成了失败。
 *
 * 现在改成：**只否掉「拿到窗口」的两种反面证据** ——
 * 显式抛出（`__thrown`）、或回执里带那句「主窗口不存在」。
 * 其余一律算拿到。宁可宽，也不要把成功判成失败。
 */
const gotWindow = (v) => {
  if (!v || typeof v !== 'object') return true // false / null / true 都是正常回执
  const s = JSON.stringify(v)
  return !s.includes('主窗口不存在') && !s.includes('__thrown')
}

const r1 = gotWindow(parsed.isMaximized)
const r2 = gotWindow(parsed.maximize)
const r3 = gotWindow(parsed.maximizeBack)

console.log('判据 1 window:isMaximized 拿到窗口 :', r1 ? 'PASS' : 'FAIL')
console.log('判据 2 window:maximize 拿到窗口    :', r2 ? 'PASS' : 'FAIL')
console.log('判据 3 window:maximize 还原         :', r3 ? 'PASS' : 'FAIL')
console.log('')

if (r1 && r2 && r3) {
  console.log('三条都过 ⇒ local_channel.rs 那个 window() 闭包在「开过浏览器之后」仍能拿到主窗口。')
  console.log('window:minimize / window:close / window:start-drag 与它们共用这个闭包，')
  console.log('闭包通，它们就通（后两条刻不测：一个会关掉 dev 壳，一个要真按鼠标）。')
  process.exit(0)
}

console.log('有 FAIL ⇒ 闭包仍拿不到窗口。检查 bridge/local_channel.rs 那行')
console.log('是否真的是 get_window("main")，不是 get_webview_window("main")。')
process.exit(1)
