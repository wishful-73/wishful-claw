/**
 * T-274-A 回归探针：`window:capture-self` 能不能拍到图。
 *
 * ## 这个坑是什么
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
 * ## 判据已经翻转（2026-11-11 19:3x，T-274-A 修完之后）
 *
 * 修之前这个探针是**取证**用的：判据 1 要求「有 pane 时失败」，用「坏」来证明根因。
 * 四处 `get_webview_window("main")` 换成 `get_window("main")` 之后，
 * **「有 pane 时失败」不再是预期结果，而是回归** —— 所以判据反过来了：
 *
 * | 判据 | 期望 |
 * |---|---|
 * | 有 pane 时能拍 | `success === true` |
 * | 关 pane 后能拍 | `success === true` |
 *
 * 留着旧判据的后果：修好了反而报 FAIL，谁都看不懂。
 *
 * 用法：node scripts/probes/capture-self-evidence.mjs
 *       退出码 0 = 两条判据都 PASS；1 = 有 FAIL；2 = CDP 不通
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

const withPaneOk = parsed.withPane?.success === true
const withoutPaneOk = parsed.withoutPane?.success === true

console.log('判据 1 有 pane 时能拍        :', withPaneOk ? 'PASS' : 'FAIL')
console.log('判据 2 关 pane 后能拍        :', withoutPaneOk ? 'PASS' : 'FAIL')
console.log('')

if (withPaneOk && withoutPaneOk) {
  console.log('两条都过 ⇒ T-274-A 第一层修复有效：')
  console.log('  开过内置浏览器之后，window:capture-self 不再报')
  console.log('  "Main window is not available."')
  console.log('')
  console.log('这也是「托盘单击 / 托盘唤醒 / window:* 五条本地通道」')
  console.log('不再静默失效的同一处修复 —— 那四处共用这个根因。')
  process.exit(0)
}

// 分情况把话说清，不留「反正失败了」这种没法排查的结论。
if (!withPaneOk && withoutPaneOk) {
  console.log('有 pane 时失败、关掉后成功 ⇒ **第一层没修上或修漏了**。')
  console.log('检查这四处是否都换成了 get_window("main")：')
  console.log('  desktop/capture.rs / boot_window.rs / tray.rs / bridge/local_channel.rs')
  console.log('详见 docs/plans/t3-iter-3/requirements/T-274-A-capture-self.md')
  process.exit(1)
}

if (withPaneOk && !withoutPaneOk) {
  console.log('有 pane 时反而成功、关 pane 后失败 —— 逻辑上说不通，')
  console.log('先看回执里的 error 是什么，别套旧结论。')
  process.exit(1)
}

console.log('两条都失败 ⇒ 不是 pane 污染那一层的问题。')
console.log('看回执：报「minimized」是 §三 那个 hwnd 问题；')
console.log('报别的就先单独查，别往这个根因上套。')
process.exit(1)

