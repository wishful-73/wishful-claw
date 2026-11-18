/**
 * T-386：递给插件的 `ctx.slots` 座位实现。
 *
 * guard 那层只负责「强制分配优先级 + 记账」，真正落到注册表由这里做：
 * 校验座位名（写错必需当场炸，否则是「装了但什么都没出现」）、归属钉死在 pluginId、
 * 并且把 dispose 交回宿主的账本 —— 插件常忘记保存返回值，卸载时得有人替它撤。
 */

import type { SlotSeat } from '../extensions/guard'
import { isSlotName, slotRegistry, SLOTS, type SlotComponent, type SlotRegistry } from './registry'

/** 插件项缺省优先级：0 是内置档，插件从 1 起，保证「装了就盖过内置」。 */
const PLUGIN_BASE_PRIORITY = 1

export interface SlotSeatOptions {
  registry?: SlotRegistry
  pluginId: string
  /** 卸载/崩溃时统一撤 —— 由 `client-host` 的账本收。 */
  trackDisposable?: (dispose: () => void) => void
}

export function createSlotSeat(options: SlotSeatOptions): SlotSeat {
  const registry = options.registry ?? slotRegistry

  return {
    spec(name: string) {
      if (!isSlotName(name)) return undefined
      return { kind: SLOTS[name].kind }
    },

    register(rawOptions, component) {
      const name = rawOptions?.name
      if (typeof name !== 'string' || !isSlotName(name)) {
        throw new Error(
          `slots.register 的座位名不认识："${String(name)}"。可用：${Object.keys(SLOTS).join(' / ')}`
        )
      }
      if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
        throw new Error(`slots.register("${name}", component) 的 component 必须是 React 组件`)
      }
      const priority =
        typeof rawOptions.priority === 'number' && Number.isFinite(rawOptions.priority)
          ? rawOptions.priority
          : PLUGIN_BASE_PRIORITY

      const dispose = registry.register({
        name,
        pluginId: options.pluginId,
        priority,
        component: component as SlotComponent
      })
      options.trackDisposable?.(dispose)
      return dispose
    }
  }
}

/** 把某插件占过的座全撤掉（崩溃/卸载用；幂等）。 */
export function disposePluginSlots(pluginId: string, registry: SlotRegistry = slotRegistry): number {
  return registry.disposeByPlugin(pluginId)
}
