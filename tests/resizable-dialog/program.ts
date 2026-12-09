// T-614 / T-616 — 弹窗可拖宽高、可全屏、免费对话窗口尺寸与全屏按钮。
//
// （原先还有 T-615「支持清单弹窗也套这层」，2026-12-09 老大裁定撤销：免费对话只要求
//   独立窗口那颗全屏 + 默认尺寸，那张弹窗回到公共 `DialogContent` 默认形态。）
//
// 这三条的共同点：**全是观感与手感**，真正跑起来只有人眼能判（`验：老大`）。
// 自动化能锁的是「不该回退的部分」：
//   - 共用件存在，且两处弹窗确实用的是它（而不是各写一份）；
//   - 「全屏时抓手照常渲染」与「拖动即退出全屏」两条不变量没被悄悄改掉；
//   - 免费对话窗口尺寸常量与三颗自绘按钮没被改回去。
// 因此这里读源码做静态断言 —— 断言的是**结构**，不是像素。

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/** 从 cwd 往上找仓库根（有 package.json + src/renderer 的那一层）。 */
function findRoot(): string {
  let current = process.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(current, 'package.json')) && existsSync(join(current, 'src', 'renderer'))) {
      return current
    }
    const parent = resolve(current, '..')
    if (parent === current) break
    current = parent
  }
  throw new Error(`找不到仓库根（cwd=${process.cwd()}）`)
}

const root = findRoot()

function readSource(relativePath: string): string {
  const absolute = join(root, relativePath)
  check(existsSync(absolute), `源码存在：${relativePath}`)
  return readFileSync(absolute, 'utf8')
}

// ── 共用件本身 ─────────────────────────────────────────────────────────────

const shared = readSource('src/renderer/src/components/ui/resizable-dialog-content.tsx')

check(
  shared.includes('RESIZABLE_DIALOG_DEFAULT_WIDTH = 1100') &&
    shared.includes('RESIZABLE_DIALOG_DEFAULT_HEIGHT = 800'),
  '共用件默认尺寸与免费对话窗体一致（1100×800，老大 2026-12-09 08:54）'
)
check(
  shared.includes('RESIZABLE_DIALOG_MIN_WIDTH = 600') &&
    shared.includes('RESIZABLE_DIALOG_MIN_HEIGHT = 440'),
  '共用件下限 600×440（必须低于免费对话窗最小宽 720）'
)
check(
  shared.includes('onPointerDown={handleResizeStart}') && shared.includes('setPointerCapture'),
  '抓手用 pointer capture 实现跟手拖动'
)
// 不变量 2：抓手无条件渲染。写成 `{fullscreen && …}` 或 `!fullscreen &&` 都会让全屏时抓手消失。
check(
  shared.includes('data-slot="dialog-resize-handle"') &&
    !/\{\s*!?\s*fullscreen\s*&&\s*\(?\s*<div/.test(shared) &&
    !/fullscreen\s*\?\s*null/.test(shared),
  '抓手始终渲染 —— 全屏时也在（「全屏了还怎么抓」那条已作废）'
)
// 不变量 3：拖动时先落当前尺寸再退出全屏。
check(
  /if \(fullscreen\) \{[\s\S]{0,300}?setFullscreen\(false\)[\s\S]{0,300}?setBox\(/.test(shared),
  '拖动退出全屏时以当前（全屏）尺寸为还原基准，不跳回上次拖到的尺寸'
)
// T-614 返工（2026-12-09 08:59）：四面八向都能拖，不是只有右下角。
check(
  ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].every((d) =>
    shared.includes(`direction: '${d}'`)
  ),
  '四面八向都有抓手（四条边 + 四个角）'
)
check(
  shared.includes("direction.includes('w')") &&
    shared.includes("direction.includes('n')") &&
    shared.includes('const nextLeft') &&
    shared.includes('const nextTop'),
  '拖左边/上边时对边钉死（改 left+width / top+height 反向联动）'
)
check(
  shared.includes('cursor-n-resize') &&
    shared.includes('cursor-w-resize') &&
    shared.includes('cursor-nwse-resize') &&
    shared.includes('cursor-nesw-resize'),
  '四向鼠标光标到位（上下左右 + 两种斜向）'
)
check(
  shared.includes('left: box.left') && shared.includes('top: box.top'),
  '拖过之后用显式坐标定位（不再靠居中变换，否则拖左边会整体跑）'
)
// 不变量 1：全屏是弹窗级，不碰窗口 API。
check(
  !shared.includes("invoke('window:") && !shared.includes('window:maximize'),
  '全屏是弹窗级（inset 铺满视口），不调任何窗口 API'
)
check(
  shared.includes('export { ResizableDialogContent, ResizableDialogFullscreenToggle }'),
  '两个导出都在：内容层 + 可摆放的全屏按钮'
)

check(
  shared.includes('handleMoveStart') &&
    shared.includes('DRAG_REGION_SELECTOR') &&
    shared.includes('moveBox('),
  '标题条可拖动位置（按住标题条整体挪弹窗）'
)
check(
  shared.includes('DRAG_IGNORE_SELECTOR') &&
    ["button", "input", "textarea", "select"].every((tag) =>
      shared.includes(tag)
    ),
  '标题条里的按钮 / 输入框不启动拖（否则关不掉也点不到）'
)

// ── T-614：插件市场弹窗 ──────────────────────────────────────────────────────

const market = readSource('src/renderer/src/components/extension-center/plugin-center-dialog.tsx')

check(market.includes('<ResizableDialogContent'), '插件市场弹窗改用共用件')
check(!market.includes('calc(100vw-2rem)'), '插件市场不再用 calc(100vw-2rem) 贴边')
check(
  market.includes('showFullscreenToggle={false}') && market.includes('<ResizableDialogFullscreenToggle />'),
  '全屏按钮摆进市场自己的窄工具条（不与自绘关闭冲突）'
)

// ── T-614 第二扇门：装完市场后走的是 PluginPanelDialog ─────────────────────
//
// 2026-12-09 老大验收不通过就是因为这里：只改了「还没装」那扇门，装完之后市场插件
// 自己注册的 `sidebar.item` 打开的是 `PluginPanelDialog`（`w-screen` 1440×908），
// 看起来「把窗体遮掩了、就差一点高度」。这两条断言把「两扇门同一个组件」钉住。

const panel = readSource('src/renderer/src/components/layout/plugin-panel-dialog.tsx')

check(panel.includes('isOfficialMarketId'), '插件面板认得官方市场（第二扇门）')
check(panel.includes('<ResizableDialogContent'), '市场那一扇门也用共用件，不用 w-screen 铺满')
check(
  panel.includes('<ResizableDialogFullscreenToggle />'),
  '第二扇门的标题条里也有全屏按钮'
)
check(
  panel.includes('w-screen'),
  '其余插件仍然铺满（w-screen）—— 本单只统一市场，不顺手改别的插件'
)

// ── T-615（已撤销）：免费对话「支持清单」弹窗 ─────────────────────────────────
//
// 老大 2026-12-09 09:25：「免费对话 只是要求增加一个全屏 以及更改默认大小，哪里来的 615」——
// 那张单已撤销，`FreeChatSitesDialog` 回滚到公共 `DialogContent`。下面两条是**反向闸**：
// 谁再把那张单偷偷加回来，这里就红。

const sites = readSource('src/renderer/src/components/free-chat/FreeChatSitesDialog.tsx')

check(!sites.includes('<ResizableDialogContent'), '支持清单弹窗保持公共 DialogContent（T-615 已撤销）')
check(sites.includes('max-h-[45vh]'), '清单列表仍是自己的 45vh 高度（回滚到撤销前）')

// T-614 返工（2026-12-09 09:09「不能把弹窗拖着走」）：市场两扇门的标题条都得标上拖动区。
check(
  market.includes('data-dialog-drag-region') && panel.includes('data-dialog-drag-region'),
  '市场两扇门（未装 / 装后）的标题条都标了拖动区'
)

// ── T-616：免费对话独立窗口 ─────────────────────────────────────────────────

const windowRs = readSource('src/tauri/src/free_chat_window.rs')

check(windowRs.includes('const WIDTH: f64 = 1100.0;'), '免费对话窗默认宽 1100')
check(windowRs.includes('const HEIGHT: f64 = 800.0;'), '免费对话窗默认高 800')

// 默认尺寸只有一个真值：**免费对话窗体**。老大 2026-12-09 08:51 明确「默认大小跟免费对话窗体的
// 保持一致」—— 当时两边各有一套数字（TS 860×640 / Rust 1280×900），于是弹窗成了我自己定的大小。
// 这两条把两边真正连起来：谁单边改数，这里就红。

const rustWidth = Number(/const WIDTH: f64 = (\d+)/.exec(windowRs)?.[1])
const rustHeight = Number(/const HEIGHT: f64 = (\d+)/.exec(windowRs)?.[1])
const tsWidth = Number(/RESIZABLE_DIALOG_DEFAULT_WIDTH = (\d+)/.exec(shared)?.[1])
const tsHeight = Number(/RESIZABLE_DIALOG_DEFAULT_HEIGHT = (\d+)/.exec(shared)?.[1])

check(
  tsWidth === rustWidth && tsHeight === rustHeight,
  `弹窗默认尺寸必须等于免费对话窗体（TS ${tsWidth}×${tsHeight} vs Rust ${rustWidth}×${rustHeight}）`
)
check(!windowRs.includes('1120.0'), '旧的 1120 没有残留')
check(!windowRs.includes('820.0'), '旧的 820 没有残留')
check(windowRs.includes('min_inner_size(720.0, 520.0)'), '最小尺寸仍是 720×520（弹窗下限 600×440 参照它）')

const page = readSource('src/renderer/src/components/free-chat/FreeChatPage.tsx')

check(page.includes("invoke('window:maximize'"), '标题栏的全屏按钮调 window:maximize')
check(page.includes("'window:isMaximized'"), '开窗时先查一次最大化的真实状态')
check(
  page.includes("window.api.on<boolean>('window:maximized'"),
  '订阅 window:maximized —— 双击拖动条最大化时图标也要跟着翻'
)
check(page.includes('titlebar-no-drag'), '自绘按钮挂 titlebar-no-drag（否则点击被 shim 当拖动吞掉）')

// 三颗按钮必须都在 standalone 那段里，且顺序是「最小化 → 全屏 → 关闭」（Windows 惯例）。
const standaloneBlock = page.slice(page.indexOf('{standalone && ('))
const minimizeAt = standaloneBlock.indexOf('handleMinimize')
const maximizeAt = standaloneBlock.indexOf('handleToggleMaximize')
const closeAt = standaloneBlock.indexOf('handleCloseWindow')
check(minimizeAt >= 0 && maximizeAt > minimizeAt, '全屏按钮排在最小化之后')
check(closeAt > maximizeAt, '全屏按钮排在关闭之前（— □ × 的顺序）')

console.log(`resizable-dialog: ${checks} 项断言全过`)
