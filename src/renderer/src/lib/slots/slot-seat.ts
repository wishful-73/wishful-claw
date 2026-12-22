/**
 * T-386：递给插件的 `ctx.slots` 座位实现。
 *
 * guard 那层只负责「强制分配优先级 + 记账」，真正落到注册表由这里做：
 * 校验座位名（写错必需当场炸，否则是「装了但什么都没出现」）、归属钉死在 pluginId、
 * 并且把 dispose 交回宿主的账本 —— 插件常忘记保存返回值，卸载时得有人替它撤。
 */

import { useSyncExternalStore } from 'react'
import type { SlotSeat } from '../extensions/guard'
import { sharedDshLocale } from '../plugins/dsh-client-runtime'
import {
  dshSidebarRightTabInfo,
  sharedDshSidebarRight,
  type DshSidebarRightService,
  type DshSidebarRightTabInfo
} from '../plugins/dsh-sidebar-right'
import { dshSlotToOurSlot } from './dsh-slot-names'
import {
  isSlotName,
  slotRegistry,
  SLOTS,
  type SlotComponent,
  type SlotRegistry,
  type SlotSelect
} from './registry'

/** 插件项缺省优先级：0 是内置档，插件从 1 起，保证「装了就盖过内置」。 */
const PLUGIN_BASE_PRIORITY = 1

/**
 * T-401：注册选项里的锚点名。
 *
 * dsh 的注册签名里没有 label（插件自己画标题），所以我们支持两个非标准字段：
 * `title`（我们自己的扩展）与 `label`（有人写这个的直觉名字）。
 *
 * T-429：`label` 常常是**函数**（`label: () => '550C'`）—— dsh 的页签名字要等设置项
 * 真的渲染出来才知道。函数当场调一次取名字；它自己抛错就当没给（不拖垮插件）。
 */
function readSlotTitle(options: unknown): string | null {
  if (options === null || typeof options !== 'object') return null
  const source = options as { title?: unknown; label?: unknown }
  for (const value of [source.title, source.label]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'function') {
      try {
        const text: unknown = (value as () => unknown)()
        if (typeof text === 'string' && text.trim()) return text.trim()
      } catch {
        // 插件自己的 label 函数抛了：当作没给，不影响注册
      }
    }
  }
  return null
}

/**
 * T-441：dsh 注册签名里的 `key` / `id`。
 *
 * `main` 座用 `key` 区分面板；`sidebar.panellist` 的项用 `id`，**两个名字必须对上**
 * （image-workbench：侧栏 `id:'image-workbench'`、主区 `key:'image-workbench'`）。
 * 非字符串/空串一律当没给。
 */
function readSlotKey(options: unknown): string | null {
  if (options === null || typeof options !== 'object') return null
  const key = (options as { key?: unknown }).key
  return typeof key === 'string' && key.trim() ? key.trim() : null
}

function readSlotPanelId(options: unknown): string | null {
  if (options === null || typeof options !== 'object') return null
  const id = (options as { id?: unknown }).id
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

/** T-626-72/73：给 `sidebar.right.pane.tab` 与其标题座注入 `useTabInfo()` 钩子。 */
function createDshTabInfoHook(service: DshSidebarRightService, tabId: string): () => DshSidebarRightTabInfo {
  const subscribe = (listener: () => void): (() => void) => service.subscribe(listener)
  const getSnapshot = (): number => service.version()
  return function useTabInfo(): DshSidebarRightTabInfo {
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    return (
      dshSidebarRightTabInfo(service, tabId) ?? {
        sidebar: { expanded: service.isExpanded(), fullscreen: false },
        panel: { id: 'sidebar-right', isFloating: false },
        tab: {
          id: tabId,
          kind: tabId,
          title: tabId,
          visible: false,
          navigation: { address: '', revision: 0 }
        }
      }
    )
  }
}

/**
 * 把 `slots.register({ inject, locale })` 那两项变成渲染期的 props（T-393 刀 3）。
 *
 * 这不是我们发明的：dsh 的座位组件签名就是 `({ ...inject(), t })`。
 * 实测 `@linxin666/dsh-client-ui-session-id` 的 `SessionIdEntry({ wide, list, t })`：
 * `list` 来自 `inject: () => ({ list })`，`t` 来自 `locale: NS`（配 `ctx.locale.register(NS, {zh,en})`）。
 * 以前我们把这两个声明收下就扔了 —— 于是组件里 `t(...)` 是个 undefined，整块直接崩成一条红条。
 *
 * 两样都不声明时返回 `undefined`（不给 `composeProps`），座位行为跟以前一模一样。
 */
function composeSlotProps(
  options: unknown,
  slotName: string,
  slotKey: string | null
): { composeProps: () => Record<string, unknown> } | null {
  const source =
    options !== null && typeof options === 'object' ? (options as { inject?: unknown; locale?: unknown }) : {}
  const inject = source.inject
  const localeNs = source.locale
  const readInject = typeof inject === 'function' ? (inject as () => unknown) : null
  const ns = typeof localeNs === 'string' && localeNs ? localeNs : null
  const isTabInfoSlot =
    slotName === 'sidebar.right.pane.tab' || slotName === 'sidebar.right.pane.tab.title'
  const needsTabInfo = isTabInfoSlot && slotKey !== null && slotKey.length > 0
  if (readInject === null && ns === null && !needsTabInfo) return null
  const tabInfoHook =
    needsTabInfo && slotKey !== null ? createDshTabInfoHook(sharedDshSidebarRight(), slotKey) : null

  return {
    composeProps: () => {
      const injected = readInject?.()
      return {
        ...(injected && typeof injected === 'object' ? (injected as Record<string, unknown>) : {}),
        // `bind` 同一命名空间返回同一个函数，所以它不会把插件的 memo 依赖弄脏。
        ...(ns === null ? {} : { t: sharedDshLocale().bind(ns) }),
        ...(tabInfoHook === null ? {} : { useTabInfo: tabInfoHook })
      }
    }
  }
}

/**
 * 把插件写的座位名落到一个**真的能装东西**的名字上。
 *
 * 三种都收：我们自己的静态座位名 → dsh 座位名（查反查表）→ 父条目声明过的子座位名（T-429，原样用）。
 * 都不认识才返回 `null`（调用方据此报错或记账）。
 */
function resolveSlotName(name: string, registry: SlotRegistry): string | null {
  if (isSlotName(name)) return name
  const mapped = dshSlotToOurSlot(name)
  if (mapped !== null) return mapped
  return registry.childSeats().has(name) ? name : null
}

export interface SlotSeatOptions {
  registry?: SlotRegistry
  pluginId: string
  /** T-401：插件清单名（锚点导航兜底用）。 */
  pluginName?: string
  /** 卸载/崩溃时统一撤 —— 由 `client-host` 的账本收。 */
  trackDisposable?: (dispose: () => void) => void
  /** 未实现的 dsh 座位（插件往那儿注册了，但我们还没开这个位置）。默认沉默记账。 */
  onUnimplementedSlot?: (dshSlotName: string) => void
  /**
   * T-429：之前记成「未实现」的座位后来被别的插件声明出来了。
   * `client-host` 接上它去销账 —— 否则 550c 的子座位会在面板里永远显示「缺」
   * 而实际上它自己已经跑起来了。
   */
  onSlotResolved?: (dshSlotName: string) => void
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
      const name = typeof raw === 'string' ? resolveSlotName(raw, registry) : null
      if (name === null) {
        throw new Error(
          `slots.register 的座位名不认识："${String(raw)}"。我们自己的座位：${Object.keys(SLOTS).join(
            ' / '
          )}；dsh 座位映射见 dsh-slot-names.ts；子座位名由父条目的 children 声明`
        )
      }
      if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
        throw new Error(`slots.register("${String(raw)}", component) 的 component 必须是 React 组件`)
      }
      const priority =
        typeof rawOptions.priority === 'number' && Number.isFinite(rawOptions.priority)
          ? rawOptions.priority
          : PLUGIN_BASE_PRIORITY

      const title = readSlotTitle(rawOptions)
      const slotKey = readSlotKey(rawOptions)
      const panelId = readSlotPanelId(rawOptions)
      // T-626-18/42：chain 座的选路器原样透传给注册表（缺 select 由 registry.register 当场报）。
      const rawSelect = (rawOptions as { select?: unknown }).select
      // T-429：子座位声明原样收下（父组件自己 `renderSlot` 取用），我们不解释里面的 kind/scope。
      const rawChildren = (rawOptions as { children?: unknown }).children
      const children =
        rawChildren !== null && typeof rawChildren === 'object'
          ? (rawChildren as Record<string, unknown>)
          : undefined

      const dispose = registry.register({
        name,
        pluginId: options.pluginId,
        ...(options.pluginName ? { pluginName: options.pluginName } : {}),
        priority,
        component: component as SlotComponent,
        ...(slotKey === null ? {} : { key: slotKey }),
        ...(panelId === null ? {} : { panelId }),
        ...(composeSlotProps(rawOptions, name, slotKey) ?? {}),
        ...(title === null ? {} : { title }),
        ...(children === undefined ? {} : { children }),
        ...(typeof rawSelect === 'function' ? { select: rawSelect as SlotSelect } : {})
      })
      options.trackDisposable?.(dispose)
      return dispose
    },

    /**
     * dsh 的 `slots.inject(key, callback)`：座位**存在时**跑 callback，返回一个可撤的 dispose。
     *
     * ## 为什么现在要能「等」（T-429）
     *
     * 以前只要座位表里有这个键就当场跑、否则记一笔「未实现」就完。`dsh-550c-boot`
     * 把这个模型撞穿了：它在**自己的 apply 开头**就 `inject('settings.550c.item')`，
     * 而那个子座位是它**后面**才通过 `register({ children })` 声明出来的。
     * 同步当场跑的结果就是「子座位永远不存在」，它的整套行一个都插不上。
     *
     * 所以改成三种状态：
     * 1. 已经存在 → 立即跑（行为与以前完全一致）；
     * 2. 不存在 → 记账 + 挂到注册表订阅上，等**任何一条带 children 的注册**把名字弄出来再跑；
     * 3. 等了也没等到（插件卸了）→ dispose 时一并撤掉，不留僵尸订阅。
     */
    inject(key, callback) {
      const runEffect = (): (() => void) => {
        const effect = callback() as unknown
        const disposers = Array.isArray(effect)
          ? (effect as Array<() => void>)
          : typeof effect === 'function'
            ? [effect as () => void]
            : []
        let ran = false
        return (): void => {
          if (ran) return
          ran = true
          // 逆序撤：dsh 的约定是「后装的先撤」。
          for (const item of [...disposers].reverse()) item()
        }
      }

      const rawKey = typeof key === 'string' ? key : String(key)
      const name = typeof key === 'string' ? resolveSlotName(key, registry) : null

      if (name !== null) {
        const dispose = runEffect()
        options.trackDisposable?.(dispose)
        return dispose
      }

      options.onUnimplementedSlot?.(rawKey)
      let disposed = false
      /** 正在补跑 —— callback 里的 `register` 会推版本号，不拦就会直接递归到栈溢。 */
      let running = false
      let cancelEffect: (() => void) | null = null
      let unsubscribe: (() => void) | null = null

      const tryRun = (): void => {
        if (disposed || running || cancelEffect !== null) return
        if (resolveSlotName(rawKey, registry) === null) return
        running = true
        try {
          cancelEffect = runEffect()
        } finally {
          running = false
        }
        unsubscribe?.()
        unsubscribe = null
        options.onSlotResolved?.(rawKey)
      }

      unsubscribe = registry.subscribe(tryRun)
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        unsubscribe?.()
        unsubscribe = null
        cancelEffect?.()
        cancelEffect = null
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
