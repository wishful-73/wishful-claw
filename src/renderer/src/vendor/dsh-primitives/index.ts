/**
 * dsh 的 `@deepseek-ai/dsh-client-ui-primitives` 源码副本（T-394 刀 H）。
 *
 * ## 为什么搬源码而不是自己再写一份最小实现
 *
 * 刀 1 写过一版「最小实现」：几个控件 + 图标 Proxy。真机上市场插件装上了、能画，
 * 但每个缺失的导出都退化成空块 —— 装着等于没装。而插件用到的 39 个名字里，
 * 一半是有行为的东西（可展开行、分段页签、JSON 树、设置表单），不是「画个方块」能糊过去的。
 *
 * dsh 那份是 MIT、纯 React、样式只用 `--dsw-*` token，**没有 cordis 依赖**
 * （`packages/client/ui-primitives/README`: "Cordis-free React primitives"）。
 * 于是最省事也最正确的路就是搬：插件看到的就是 dsh 自己的组件，尺寸、键盘行为、
 * 无障碍属性全一致，将来 dsh 升级我们重跑一次搬运脚本即可。
 *
 * ## 与上游的差异只有三处（都在源码里就地注释）
 *
 * 1. 相对 import 去掉 `.ts`/`.tsx` 扩展名（本仓 tsconfig 是 `moduleResolution: node`）；
 * 2. `@deepseek-ai/dsh-util-workspace-path` → 本地 `workspace-path-shim`（只用到 `pathPartsOf`）；
 * 3. 两处 React 19 类型适配（`useRef()` 要初值、`inert` 用 boolean）。
 *
 * ## 主题怎么接
 *
 * `--dsw-*` 那套 token 由 `./tokens.css` 单向映射到本仓的 shadcn 变量。
 * 于是这些组件自动跟随浅色/深色，也不需要知道我们的变量名。
 */

import './tokens.css'

export { Button, type ButtonVariant } from './Button'
export { Checkbox } from './Checkbox'
export { ConnectionIndicator, type ConnectionIndicatorState } from './ConnectionIndicator'
export { DisclosureRow, type DisclosureRowProps } from './DisclosureRow'
export { Input } from './Input'
export { JsonTree, type JsonTreeLabels, type JsonTreeProps } from './JsonTree'
export { Menu, MenuItemButton, type MenuEntry, type MenuItem, type MenuLabel, type MenuSeparator } from './Menu'
export { MenuSurface, type MenuSurfaceProps } from './MenuSurface'
export { Modal } from './Modal'
export { PathLabel } from './PathLabel'
export { Pill } from './Pill'
export { RiskConfirmation, type RiskConfirmationProps } from './RiskConfirmation'
export { SegmentedControl, type SegmentedControlOption } from './SegmentedControl'
export { SegmentedTabs, type SegmentedTab } from './SegmentedTabs'
export { ShortcutKeys } from './ShortcutKeys'
export { StateDot, type StateDotState } from './StateDot'
export { Switch } from './Switch'
export { Tag, type TagTone } from './Tag'
export { TextShimmer, type TextShimmerProps } from './TextShimmer'
export { Toast } from './Toast'
export { Tooltip, type TooltipSide } from './Tooltip'

export { relativeTime, type RelativeTime, type RelativeTimeUnit } from './relative-time'
export { rankByName } from './rank-by-name'
export { writeClipboard } from './clipboard'
export { fileSizeText } from './file-size'
export { focusWithoutRing } from './focus'
export { pointerModality } from './input-modality'
// 下面 5 条对齐 dsh 官方 `packages/client/ui-primitives/src/index.ts` 的导出面（T-427 步 2）。
// 前面 vendor 时裁掉了，但 ui-dockkit 的 `TabMenu.tsx` 会 import `modalSelector` / `observeComposition`，
// 不补就编译不过 —— 定义本来就在本目录里，这里只是开出口。
export { observeComposition } from './keyboard-composition'
export { closeTopModal, isBehindModal, modalSelector, useModalLayer } from './useModalLayer'

export { SettingsForm } from './settings-form/SettingsForm'
export { SettingsSecretField } from './settings-form/fields'
export * from './icons/index'
