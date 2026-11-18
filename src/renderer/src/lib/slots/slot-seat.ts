/**
 * T-386：递给插件的 `ctx.slots` 座位实现。
 *
 * guard 那层只负责「强制分配优先级 + 记账」，真正落到注册表由这里做：
 * 校验座位名（写错必需当场炸，否则是「装了但什么都没出现」）、归属钉死在 pluginId、
 * 并且把 dispose 交回宿主的账本 —— 插件常忘记保存返回值，卸载时得有人替它撤。
 */

import type { SlotSeat } from '../extensions/guard'
import { dshSlotToOurSlot } from './dsh-slot-names'
import {
  isSlotName,
  slotRegistry,
  SLOTS,
  type SlotComponent,
  type SlotName,
  type SlotRegistry
} from './registry'

/** 插件项缺省优先级：0 是内置档，插件从 1 起，保证「装了就盖过内置」。 */
const PLUGIN_BASE_PRIORITY = 1

/**
 * 把插件写的座位名落到我们自己的座位上。
 *
 * dsh 插件写的是 `conversation.input.right` 这类名字（实测市场 10 个 ui 插件全是这种），
 * 我们内部用的是自己的座位名。先看是不是我们自己的，再看是不是 dsh 的 —— 两种都收，
 * 都不认识才报错并把两份清单都列出来（只列一份会让人以为另一套名字根本不存在）。
 */
function resolveSlotName(name: string): SlotName | null {
  if (isSlotName(name)) return name
  const mapped = dshSlotToOurSlot(name)
  return mapped !== null && isSlotName(mapped) ? mapped : null
}

export interface SlotSeatOptions {
  registry?: SlotRegistry
  pluginId: string
  /** 卸载/崩溃时统一撤 —— 由 `client-host` 的账本收。 */
  trackDisposable?: (dispose: () => void) => void
  /** 未实现的 dsh 座位（插件往那儿注册了，但我们还没开这个位置）。默认沉默记账。 */
  onUnimplementedSlot?: (dshSlotName: string) => void
}

export function createSlotSeat(options: SlotSeatOptions): SlotSeat {
  const registry = options.registry ?? slotRegistry

  return {
    spec(name: string) {
      if (!isSlotName(name)) return undefined
      return { kind: SLOTS[name].kind }
    },

    register(rawOptions, component) {
      const raw = rawOptions?.name
      const name = typeof raw === 'string' ? resolveSlotName(raw) : null
      if (name === null) {
        throw new Error(
          `slots.register 的座位名不认识："${String(raw)}"。我们自己的座位：${Object.keys(SLOTS).join(
            ' / '
          )}；dsh 座位映射见 dsh-slot-names.ts`
        )
      }
      if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
        throw new Error(`slots.register("${String(raw)}", component) 的 component 必须是 React 组件`)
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
    },

    /**
     * dsh 的 `slots.inject(key, callback)`：座位**声明存在时**跑 callback，返回一个可撤的 dispose。
     *
     * 我们的座位表是静态的（没有「晚点才声明」这回事），所以能映射到就当场跑；
     * 映射不到就记账 —— 插件以为自己装上了，面板与日志里能看出「缺哪个座位」。
     */
    inject(key, callback) {
      const name = typeof key === 'string' ? resolveSlotName(key) : null
      if (name === null) {
        options.onUnimplementedSlot?.(String(key))
        return () => undefined
      }
      const effect = callback() as unknown
      const disposers = Array.isArray(effect)
        ? (effect as Array<() => void>)
        : typeof effect === 'function'
          ? [effect as () => void]
          : []
      let disposed = false
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        // 逆序撤：dsh 的约定是「后装的先撤」。
        for (const item of [...disposers].reverse()) item()
      }
      options.trackDisposable?.(dispose)
      return dispose
    }
  }
}

/** 把某插件占过的座全撤掉（崩溃/卸载用；幂等）。 */
export function disposePluginSlots(pluginId: string, registry: SlotRegistry = slotRegistry): number {
  return registry.disposeByPlugin(pluginId)
}
