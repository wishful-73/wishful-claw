/**
 * T-386：内置界面注册进座位 —— 只是「优先级最低的那一项」，不是特例。
 *
 * 一旦接线完成，内置和插件在注册表里没有区别，差别只有 `pluginId = 'builtin'` 与
 * `priority = 0`。于是「插件被卸掉后回落到内置」不需要任何回落代码：
 * `single` 座永远挑优先级最高的那个，插件一走内置自然出线（判据 4）。
 *
 * 模块顶层就注册：`MainLayout` 首帧渲染 `<SlotOutlet>` 时必须已经有东西可画，
 * 挪进 `useEffect` 会先白一帧。
 */

import { ContentArea } from '@renderer/components/layout/content-area'
import { WorkspaceSidebar } from '@renderer/components/layout/WorkspaceSidebar'
import { slotRegistry } from './registry'

export const BUILTIN_PLUGIN_ID = 'builtin'

let done = false

export function registerBuiltinSlots(): void {
  if (done) return
  done = true
  slotRegistry.register({
    name: 'sidebar',
    pluginId: BUILTIN_PLUGIN_ID,
    priority: 0,
    component: WorkspaceSidebar
  })
  slotRegistry.register({
    name: 'chat.frame',
    pluginId: BUILTIN_PLUGIN_ID,
    priority: 0,
    component: ContentArea
  })
}

registerBuiltinSlots()
