/*
 * T-644 回归：`ui/tooltip.tsx` 换 radix 真浮层。
 *
 * 源码闸而不是纯函数：这条缺陷的坏点在「浮层是 radix 还是原生 title 薄壳」，
 * 没有可抽的计算 —— 钉住最容易悄悄退回去的几处：
 *   1. `tooltip.tsx` 必须从 `radix-ui` 引 `Tooltip`（`TooltipPrimitive.Provider/Root/Trigger/Content/Portal`），
 *      不能再把内容拍平成字符串写进 DOM 的 `title` 属性（否则会回到原生黑框）；
 *   2. Provider 默认延迟 250ms，三处 `delayDuration={0}` 必须已清掉（旧壳里它是无效参数，换真浮层后会立即弹）；
 *   3. 两个 `TooltipTrigger asChild` 子元素上残留的 `title=` 必须清掉（否则「原生黑框 + 新浮层」双气泡）；
 *   4. `TooltipContent` 必须走 Portal 且 `side / align / sideOffset` 真传给 radix。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/tooltip-real-floating/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')
const RENDERER = join(ROOT, 'src', 'renderer', 'src')

function read(rel: string): string {
  return readFileSync(join(RENDERER, rel), 'utf8')
}

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

const tooltip = read('components/ui/tooltip.tsx')

// —— 1. 必须是 radix 真浮层，不是原生 title 薄壳 ——
check(/from 'radix-ui'/.test(tooltip), 'tooltip.tsx 必须从 radix-ui 引入 Tooltip')
check(/TooltipPrimitive\.Provider/.test(tooltip), '必须用 radix Provider 下发 delayDuration')
check(/TooltipPrimitive\.Root/.test(tooltip), '必须用 radix Root')
check(/TooltipPrimitive\.Trigger/.test(tooltip), '必须用 radix Trigger')
check(/TooltipPrimitive\.Content/.test(tooltip), '必须用 radix Content')
check(/TooltipPrimitive\.Portal/.test(tooltip), 'Content 必须走 Portal')
check(!/title=\{resolvedTitle\}/.test(tooltip), '不再把 tooltipLabel 写成 DOM title（否则双气泡）')
check(!/extractTooltipText/.test(tooltip), '旧的「把富内容拍平成字符串」逻辑必须删掉')

// —— 2. Provider 默认 250ms，三处 delayDuration={0} 必须清掉 ——
check(/DEFAULT_DELAY_MS\s*=\s*250/.test(tooltip), 'Provider 默认延迟必须是 250ms')
for (const rel of ['App.tsx', 'components/layout/MainLayout.tsx', 'components/settings/SettingsPage.tsx']) {
  const src = read(rel)
  check(!/<TooltipProvider\s+delayDuration=\{0\}/.test(src), `${rel} 不许再传 delayDuration={0}`)
}

// —— 3. 两处 asChild 子元素上残留的 title= 必须清掉 ——
for (const rel of ['components/layout/WorkspaceSidebar.tsx', 'components/terminal/BottomTerminalDock.tsx']) {
  const src = read(rel)
  const re = /<TooltipTrigger[^>]*asChild[\s\S]{0,600}?<\/TooltipTrigger>/g
  let m: RegExpExecArray | null
  let hasTitle = false
  while ((m = re.exec(src))) {
    if (/\btitle=/.test(m[0])) hasTitle = true
  }
  check(!hasTitle, `${rel} 的 TooltipTrigger 子元素不许再带原生 title（双气泡）`)
}

// —— 4. side / align / sideOffset 必须真传给 radix Content ——
check(/side=\{side\}/.test(tooltip), 'TooltipContent 必须透传 side')
check(/align=\{align\}/.test(tooltip), 'TooltipContent 必须透传 align')
check(/sideOffset=\{sideOffset\}/.test(tooltip), 'TooltipContent 必须透传 sideOffset')

// —— 5. 全局原生 title 接管（T-644 补充）：所有渲染入口必须 install ——
const bridge = read('lib/title-tooltip-bridge.ts')
check(/installTitleTooltipBridge/.test(bridge), '桥接模块必须导出 installTitleTooltipBridge')
check(/removeAttribute\('title'\)/.test(bridge), '悬停时必须清掉原生 title（否则系统黑框仍会出现）')
check(/addEventListener\('mouseover'/.test(bridge), '必须用事件委托全局监听 mouseover')
check(/var\(--dsw-alias-tooltip-bg/.test(bridge), '浮层必须走项目 tooltip token（--dsw-alias-tooltip-bg）而不是系统黑框')
for (const rel of ['main.tsx', 'clipboard/main.tsx', 'launcher/main.tsx', 'file-search/main.tsx', 'free-chat/main.tsx']) {
  const src = read(rel)
  check(/installTitleTooltipBridge\(\)/.test(src), `${rel} 必须安装全局 title 浮层桥`)
}

console.log(`tooltip-real-floating: ${checks} 项全部通过`)
