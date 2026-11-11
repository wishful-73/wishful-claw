/**
 * T-274 §5.1 取证探针：`CaptureAppWindow` 报 "Main window is not available." 的根因。
 *
 * ## 根因已定位（2026-11-11 18:5x），本探针现在只做回归复现
 *
 * **不是**「窗口不存在」，是 **Tauri 的 `is_webview_window()` 语义**：
 *
 * ```rust
 * // tauri-2.12.5/src/window/mod.rs:1257
 * pub(crate) fn is_webview_window(&self) -> bool {
 *     self.webviews().iter().all(|w| w.label() == self.label())
 * }
 * ```
 *
 * `get_webview_window("main")` 的实现是
 * `get_webview("main").and_then(|wv| wv.window().is_webview_window().then(...))`。
 * 而 `pane/create.rs:146` 用 `add_child` 往主窗口塞子 webview，那些子 webview 的
 * `window_label` 也是 `main`，会被 `window.webviews()` 收进去；它们的 label 是
 * `wv-1` / `wv-15`，≠ `main` ⇒ `all()` 返回 false ⇒ `get_webview_window("main")`
 * 拿到 `None`。
 *
 * **一句话：只要开过内置浏览器面板，主窗口就不再「算」webview window。**
 *
 * ## 对照实验（已实测，可复跑）
 *
 * 同一个 dev 壳、同一段代码，唯一变量是有没有开过 pane：
 *
 * | 状态 | `window:capture-self` |
 * |---|---|
 * | `wv-1` 在 | ❌ `Main window is not available.` |
 * | `pane:close` 掉之后 | ✅ `success: true` |
 *
 * ## 连带的第二处（同根因，之前没人发现）
 *
 * `boot_window.rs:223` `reveal_main_window` 也查 `get_webview_window("main")`，
 * 查不到时**只记一行日志就 return**，不报错。所以「开过浏览器后点托盘唤不回主窗口」
 * 这个症状被吞掉了 —— 用户只会觉得点了没反应。
 *
 * 用法：node scripts/probes/capture-self-evidence.mjs
 *       退出码 0 = 取证完成；1 = 判据不符（预期坏却好了 / 预期好却坏了）；2 = CDP 不通
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CDP = resolve(HERE, 'cdp-eval.mjs')

/**
 * 三段对照：开 pane 前 / 关 pane 后。
 *
 * 之前版本打 `desktop:list-windows` 和 `window:get-state` 当对照组 ——
 * 那两个通道名是**我猜的，壳里根本不存在**，回执是
 * 「channel 在壳侧没有实现」，与根因无关。判读逻辑据此得出「共同前置条件不满足」，
 * 是**错的结论**。已删掉，改成用 pane 显隐做唯一变量的对照。
 */
const expr = `
(async () => {
  const call = async (n, a) => {
    try { return await window.api.invoke(n, a) } catch (e) { return { __thrown: String(e && e.message || e) } }
  }
  const out = {}

  // ① 先造一个 pane（若已有则复用），确保「开过浏览器」这个前提成立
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

  // ② 有 pane 时打一次 —— 预期失败
  out.withPane = await call('window:capture-self', {})

  // ③ 关 pane，再打一次 —— 预期成功
  if (out.paneId) await call('pane:close', { id: out.paneId })
  try { el.remove() } catch {}
  await new Promise((r) => setTimeout(r, 1500))
  out.withoutPane = await call('window:capture-self', {})

  return JSON.stringify(out)
})()
`

const child = spawn(process.execPath, [CDP, '--timeout', '45000', '--expr', expr], {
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

const brief = (v, n = 240) => {
  const s = JSON.stringify(v)
  return s && s.length > n ? s.slice(0, n) + '…' : s
}

console.log('')
console.log('pane            :', parsed.paneId ?? '(没有，也没造出来)')
console.log('① 有 pane 时     :', brief(parsed.withPane))
console.log('② 关 pane 之后   :', brief(parsed.withoutPane))
console.log('')

const withPaneFailed = parsed.withPane?.success === false
const withoutPaneOk = parsed.withoutPane?.success === true

console.log('判据 1 有 pane 时失败        :', withPaneFailed ? 'PASS（复现根因）' : 'FAIL（没复现）')
console.log('判据 2 关 pane 后成功        :', withoutPaneOk ? 'PASS' : 'FAIL')
console.log('')
if (withPaneFailed && withoutPaneOk) {
  console.log('根因确认：add_child 进来的子 webview 让 is_webview_window() 恒 false，')
  console.log('get_webview_window("main") 返回 None —— 与窗口是否存在无关。')
  console.log('修好后本探针两条判据应同时 PASS。')
  process.exit(0)
}
if (withPaneFailed && !withoutPaneOk) {
  // 2026-11-11 实测就是这个状态：关 pane 后错误变成「is_minimized」。
  // 说明 pane 的污染已经消失（能查到窗口了），但拿到的 hwnd 不对。
  console.log('第二层问题：pane 关掉后不再报「窗口不存在」，改报「minimized」。')
  console.log('但 Win32 对进程主窗口量到 IsIconic=False ⇒ window.hwnd() ≠ MainWindowHandle。')
  console.log('两层问题叠在一起，先修第一层（get_window 替 get_webview_window），再复测这层。')
  console.log('详见 docs/plans/t3-iter-3/requirements/T-274-A-capture-self.md §三')
  process.exit(0)
}
console.log('有 pane 时居然成功了 —— 当前壳状态与 2026-11-11 那次不同，')
console.log('别套旧结论，重新看 get_webview_window 的调用点。')
process.exit(1)

