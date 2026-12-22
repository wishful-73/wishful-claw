/*
 * 常驻终端与底部面板的默认关系（T-587）。
 *
 * ## 为什么要钉这个
 *
 * 以前 `terminal:created` 一到，渲染层 `_onCreated` 就 `setBottomTerminalDockOpen(true)`：
 * agent 每跑一条命令，底部面板就自动弹出来一次。长任务（build / test / 打包）尤甚 ——
 * 用户正读着别的地方，面板一秒里开开关关。
 *
 * 老大 2026-12-04 定的方向：**面板默认隐藏**，agent 调终端时不要拉开；
 * 用户说「我想看看」时，由 agent 调 `terminal/show` 显式抬起来。
 *
 * ## 这条闸防的是什么
 *
 * 它不测行为（行为靠 dev 肉眼验），它防的是**这句话被随手改回去** ——
 * 把 `setBottomTerminalDockOpen` 加回 `_onCreated` 只需要一行，而且看起来非常像「为用户好」。
 * 所以这里直接读源码，断言那一行不在创建路径上，且 `show` 的整条链（工具枚举 → worker 分发 →
 * 通道常量 → 壳侧路由 → 渲染端监听）都还在 —— 任何一环断掉，
 * agent 调了 `show` 会「回执成功、界面毫无反应」，是最难查的那种。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/terminal-panel-hidden/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

let checks = 0

function check(condition: unknown, description: string): void {
  checks += 1
  assert.ok(condition, description)
}

/** 截出 `_onCreated` 的函数体（到下一个 `_on` 或方法边界），避免全文误判。 */
function sliceOnCreated(source: string): string {
  const start = source.indexOf('_onCreated: (event) => {')
  assert.notStrictEqual(start, -1, 'terminal-store.ts 里找不到 _onCreated —— 结构变了，这条闸需要跟着改')
  // 从起点往后取一段足够长的窗口即可：这段函数体不到 1KB，取 2500 字符足够且有边界检查。
  return source.slice(start, start + 2500)
}

// ── ① 创建终端时不许自动开面板 ─────────────────────────────────────────────

const store = read('src/renderer/src/stores/terminal-store.ts')
const onCreated = sliceOnCreated(store)

check(
  !onCreated.includes('setBottomTerminalDockOpen(sessionId, true)'),
  'T-587：_onCreated 里不许再自动开底部面板 —— 这是 T-587 要移除的那一行'
)
check(
  !/setBottomTerminalDockOpen\([^)]*,\s*true\)/.test(onCreated),
  'T-587：_onCreated 里不许以任何参数形式把 dock 打开'
)
check(
  onCreated.includes('activeTabId: id'),
  'T-587：会话匹配时仍要把新 tab 选到前面（只收起「自动开面板」，不是连选 tab 一起去掉）'
)

// ── ② 渲染端要认 terminal:show ──────────────────────────────────────────────

check(
  store.includes('ipcClient.on(IPC.TERMINAL_SHOW'),
  'T-587：渲染端要监听 IPC.TERMINAL_SHOW，否则 agent 调了 show 也没人开面板'
)
check(
  /ipcClient\.on\(IPC\.TERMINAL_SHOW[\s\S]{0,600}?setBottomTerminalDockOpen\(sessionId, true\)/.test(store),
  'T-587：show 的处理体里必须真的把面板打开（否则等于空监听）'
)

// ── ③ 通道常量与主进程路由 ─────────────────────────────────────────────────

const channels = read('src/renderer/src/lib/ipc/channels.ts')
check(channels.includes("TERMINAL_SHOW: 'terminal:show'"), 'T-587：channels.ts 要有 TERMINAL_SHOW')

const routing = read('src/renderer/src/lib/ipc/messagepack-channel-routing.ts')
check(
  /MESSAGEPACK_EVENT_CHANNELS[\s\S]*?'terminal:show'/.test(routing),
  "T-587：'terminal:show' 必须登记在 MESSAGEPACK_EVENT_CHANNELS —— 漏了就是「回执成功、界面无反应」"
)

// 三份事件名单必须逐字一致（守卫:事件方向）。漏一处，壳下就是「发了但没人收」。
const rustEvents = read('src/tauri/src/events.rs')
check(rustEvents.includes('"terminal:show"'), 'T-587：Rust 的 events.rs 要同步 terminal:show')

const shim = read('src/tauri/shim/api-shim.js')
check(shim.includes("'terminal:show'"), 'T-587：壳的 api-shim.js 要同步 terminal:show')

// ── ④ worker 侧：工具枚举 + action 分发 ────────────────────────────────────

const provider = read('src/runtime/WishfulClaw.Agent/Tools/Providers/TerminalToolProvider.cs')
check(
  provider.includes('"show"'),
  'T-587：TerminalToolProvider 的 action 枚举里要有 "show"，否则模型不知道有这个动作'
)
check(
  /Do NOT call it on every write/.test(provider),
  'T-587：描述里必须写清「不要在每次 write 后都调 show」—— 否则等于换个方式抢注意力'
)

const executor = read('src/runtime/WishfulClaw.Agent/AgentRuntimeTerminalExecutor.cs')
check(
  /"show"\s*=>\s*await\s+ShowAsync/.test(executor),
  'T-587：AgentRuntimeTerminalExecutor 的 action 分发里要有 show → ShowAsync'
)
check(
  executor.includes('private static async Task<(string Output, bool IsError)> ShowAsync'),
  'T-587：ShowAsync 要存在'
)
check(
  /ShowAsync[\s\S]{0,900}?"terminal:show"/.test(executor),
  'T-587：ShowAsync 必须反向请求 terminal:show'
)

// ── ⑤ 壳侧反向路由（T-587 于 2026-12-08 13:45 被打回的缺口）──────────────
//
// 上面①②③④ 查了前端、worker 与事件名单，**唯独漏了 `reverse.rs`** —— 于是出现一种最难看的绿：
// 19 条断言全过、门禁开着，功能不通。
//
// 链路本来是这样断的：worker 发 `terminal:show` → 壳 `handle_reverse_request`
// 没有认领 → 落到文件末尾「Tauri 壳尚未实现该反向请求」。agent 只会以为工具坏了。
//
// 所以这里不能只查「文件里出现过 terminal:show」（那样注释里提一句就能骗过去，
// 而本次修复的注释里恰好就有）。必须钉住两件具体的事：
//   a) 它有自己的派发分支（不是注释里提一句）；
//   b) 它**不参与后端分流** —— 默认后端是 Worker，而 worker 没注册 terminal/show。
//
// **2026-12-11 T-628 改写了这条契约**：以前这里钉的是「show 必须调 `sidecar.ensure()`」，
// 现在反过来 —— 纯 UI 广播不该为了发一个窗口事件先拉起 Node 进程。壳自己 `emit_to_renderer`
// 发同一个事件名、同一个 payload，渲染端一行不用改。分成两条断言把新契约钉死：
//   c) 分支自己发事件；
//   d) 分支里不许再出现 `sidecar.ensure(`（否则 T-628 的坑又回来了）。

const reverse = read('src/tauri/src/reverse.rs')

const showRouteStart = reverse.indexOf('if method == "terminal:show"')
assert.notStrictEqual(
  showRouteStart,
  -1,
  'T-587：【本轮缺陷】reverse.rs 的终端反向分支必须认领 `terminal:show`。' +
    '漏了不是报错而是静默失效：回执一句「壳尚未实现该反向请求」，' +
    'agent 当工具坏了，用户说「我想看看」面板永远不抬头。'
)
const backendSplitStart = reverse.indexOf('if method == "terminal:start"')
assert.notStrictEqual(
  backendSplitStart,
  -1,
  'reverse.rs 里找不到 `if method == "terminal:start"` —— 终端反向分支被重构了？'
)
check(
  showRouteStart < backendSplitStart,
  'T-628：`terminal:show` 必须排在 `terminal:start/read/stop` 的后端分流**前面** —— ' +
    '默认后端是 Worker 而 worker 没注册 terminal/show，排到后面就是「壳回成功、面板不抬头」'
)

// 只切 show 分支那一段，切到后端分流那行为止 —— 固定字符窗口会跨进 start 分支，把它的
// `sidecar.ensure()` 算到自己头上，然后报一个假红。
const showRoute = reverse.slice(showRouteStart, backendSplitStart)
check(
  showRoute.includes('emit_to_renderer('),
  'T-628：terminal:show 分支要自己 `events::emit_to_renderer` —— 壳直发窗口事件，' +
    '渲染端 `terminal-store.ts` 一行都不用改'
)
check(
  !showRoute.includes('sidecar.ensure('),
  'T-628：terminal:show 分支里不许再出现 `sidecar.ensure(` —— 纯 UI 广播不该拉起 sidecar'
)
check(
  !/Backend::Worker/.test(showRoute),
  'T-587：terminal:show 不许先判 Backend::Worker —— 默认后端就是 Worker，' +
    '一跳进去就会打到未注册的 terminal/show'
)

console.log(`terminal panel hidden checks passed: ${checks}`)
