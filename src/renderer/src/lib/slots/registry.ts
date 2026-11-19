/**
 * T-386：座位注册表 —— 插件往「已知位置」落东西的唯一通道。
 *
 * ## 为什么内置界面也要注册进来
 *
 * 内置侧栏如果继续写死在布局里，插件面板就永远是「多出来的一块」，而不是「换掉的那一块」。
 * 所以内置也走同一套注册：`pluginId = 'builtin'`、`priority = 0`（最低）。
 * `single` 座上插件一定能盖住内置，而内置永远在下面兜着 —— 插件被卸掉时回落，不会白屏。
 *
 * ## 两种 kind 就够
 *
 * - `single`：一块位置只显示一个，优先级高者胜，同优先级**后注册者胜**；
 * - `list`：按 `priority` 升序全部显示。
 *
 * dsh 的 `keyed` / `session-maybe` 等 scope 先不做（T-386 §四），真实需求出现再加。
 *
 * ## 本文件不 import React 运行时
 *
 * 只 import 类型 —— 于是这套判定可以脱离 DOM 单测，注册/排序/回落全在纯函数里。
 */

import type { ComponentType } from 'react'

export type SlotKind = 'single' | 'list'

export interface SlotSpec {
  kind: SlotKind
  /** dsh 侧对应座位名，方便拿上游文档对照。 */
  dsh: string
  description: string
}

/**
 * 首轮四个座位（T-386 §2.2）。新增座位照这个格式追加，并把映射表同步进单据。
 */
export const SLOTS = {
  sidebar: { kind: 'single', dsh: 'sidebar.panellist', description: '左侧栏内容（整块接管）' },
  'chat.frame': { kind: 'single', dsh: 'conversation', description: '聊天区外框' },
  'message.bubble.tail': {
    kind: 'list',
    dsh: 'conversation.chat.turnTail',
    description: '气泡尾部附加项（徽标 / 按钮）'
  },
  'shell.overlay': { kind: 'list', dsh: 'shell.overlay', description: '全屏浮层，不点穿透' },
  /**
   * 输入框左侧（dsh 的 `COMPOSER_TOGGLE_SLOT`）—— 市场插件往这里放它的入口图标。
   * 它先 `slots.inject` 探一下，探不到就把整块界面收起来，所以这个座位空着就等于功能没装。
   */
  'composer.input.left': {
    kind: 'list',
    dsh: 'conversation.input.left',
    description: '输入框左侧按钮区'
  },
  /**
   * 输入框右侧（dsh 的 `conversation.input.right`，发送键之前）。
   *
   * 成对插件常往这里放「继续上一轮」这类动作（`client-resume-button`）；
   * dsh 那边它是 `list` 座，我们的右侧组也是按顺序排的一排按钮，语义对得上。
   */
  'composer.input.right': {
    kind: 'list',
    dsh: 'conversation.input.right',
    description: '输入框右侧按钮区（发送键之前）'
  },
  /** 设置页的一段（插件自己画卡片）。市场插件就把它的主面板挂在这里。 */
  'settings.section': { kind: 'list', dsh: 'settings.section', description: '设置页里的插件段落' },
  /**
   * 设置页「主题外观」里的一条（T-396）。
   *
   * dsh 的 `settings.general.item` 座：插件把自己的设置行（开关、下拉）插进通用设置页。
   * 实测 `dsh-composer-ease` 就挂这儿 —— 座位不存在时它的 `slots.inject` 拿不到回调，
   * 它自己 `mark('ok')`，用户那边什么也没有。
   */
  'settings.general.item': {
    kind: 'list',
    dsh: 'settings.general.item',
    description: '通用设置页里的插件设置行'
  },
  /** 插件自己的配置区（市场插件往里放 bundle 配置）。 */
  'plugins.bundle.config': {
    kind: 'list',
    dsh: 'plugins.bundle.config',
    description: '插件中心里的配置区'
  },
  /**
   * 左侧栏最底部一条（dsh 的 `SIDEBAR_FOOTER_ACTION_SLOT`）。
   *
   * 市场里「纯浏览器」的 ui 套件（如会话 ID 面板）就挂这里：它们先 `slots.inject`
   * 探一下，探不到就整块不画 —— 座位不存在等于功能没装。
   */
  'sidebar.footer': {
    kind: 'list',
    dsh: 'sidebar.footer.action',
    description: '左侧栏底部动作条'
  }
} as const satisfies Record<string, SlotSpec>

export type SlotName = keyof typeof SLOTS

/** 组件面宽一点：座位不管组件要什么 props，由 Outlet 那边给。 */
export type SlotComponent = ComponentType<Record<string, unknown>>

export interface SlotEntry {
  /** 座位内唯一（`<name>#<seq>`）。 */
  id: string
  name: SlotName
  /** 归属插件；内置界面是 `builtin`。 */
  pluginId: string
  /** T-401：插件清单里的名字（只用于界面文案，不参与归属判断）。 */
  pluginName?: string
  priority: number
  component: SlotComponent
  /** 注册序号：同优先级时后注册者胜 / 排在后面。 */
  seq: number
  /**
   * 渲染前现算的 props（T-393 刀 3）。
   *
   * dsh 的 `slots.register({ name, id, locale, inject }, Comp)` 里那两项是**宿主该履行的契约**：
   * 组件拿到的 `props` 得是 `{ ...inject(), t }` —— `inject()` 给数据，`t` 是 `locale` 命名空间的翻译。
   * 我们不存快照、只存这个算式：`inject()` 每次渲染重算，跟着插件自己的节奏走。
   */
  composeProps?: () => Record<string, unknown>
  /**
   * T-401：这一条在锚点导航里的名字。
   *
   * 只有给了才进目录 —— dsh 插件是**自己画标题**的（注册签名里没有 label），
   * 所以宿主不能猜；没给又没清单名就宁可不显示。
   */
  title?: string
}

export interface SlotRegistration {
  name: SlotName
  pluginId: string
  /** T-401：插件清单名，见 `SlotEntry.pluginName`。 */
  pluginName?: string
  /** 缺省 0（内置档）。插件项由 guard 分配，从 1 起。 */
  priority?: number
  component: SlotComponent
  composeProps?: () => Record<string, unknown>
  /** T-401：可选锚点名，见 `SlotEntry.title`。 */
  title?: string
}

export function isSlotName(name: string): name is SlotName {
  return Object.prototype.hasOwnProperty.call(SLOTS, name)
}

export function slotSpec(name: SlotName): SlotSpec {
  return SLOTS[name]
}

/**
 * `single` 座的胜者：优先级最高，同优先级后注册者胜。
 *
 * 内置项 `priority = 0` 且最先注册，所以它只在「没人盖」时出场 ——
 * 插件撤掉后自然回落，不需要谁去把内置重新插一遍。
 */
export function resolveSingle(entries: readonly SlotEntry[]): SlotEntry | null {
  let winner: SlotEntry | null = null
  for (const entry of entries) {
    if (!winner || entry.priority > winner.priority) {
      winner = entry
      continue
    }
    if (entry.priority === winner.priority && entry.seq > winner.seq) winner = entry
  }
  return winner
}

/** `list` 座：按 `priority` 升序，同优先级按注册先后。 */
export function resolveList(entries: readonly SlotEntry[]): SlotEntry[] {
  return [...entries].sort((a, b) => (a.priority === b.priority ? a.seq - b.seq : a.priority - b.priority))
}

export interface SlotRegistry {
  register(registration: SlotRegistration): () => void
  /** 撤掉某插件的全部注册项，返回撤了几条（卸载/崩溃统一走这里）。 */
  disposeByPlugin(pluginId: string): number
  entries(name: SlotName): readonly SlotEntry[]
  subscribe(listener: () => void): () => void
  /** 单调递增的版本号 —— `useSyncExternalStore` 的快照只能是个稳定标量。 */
  version(): number
  /** 清空（仅测试/重置用；内置项需重新注册）。 */
  reset(): void
}

export function createSlotRegistry(): SlotRegistry {
  const entries = new Map<SlotName, SlotEntry[]>()
  const listeners = new Set<() => void>()
  let seq = 0
  let revision = 0

  const notify = (): void => {
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  const remove = (name: SlotName, id: string): boolean => {
    const bucket = entries.get(name)
    if (!bucket) return false
    const index = bucket.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    bucket.splice(index, 1)
    return true
  }

  return {
    register(registration) {
      if (!isSlotName(registration.name)) {
        // 座位名写错必须当场炸：静默忽略等于「插件装好了但什么都没出现」，最难查。
        throw new Error(
          `未知座位 "${String(registration.name)}"。可用：${Object.keys(SLOTS).join(' / ')}`
        )
      }
      if (typeof registration.component !== 'function' && typeof registration.component !== 'object') {
        throw new Error(`座位 "${registration.name}" 的 component 必须是 React 组件`)
      }
      seq += 1
      const entry: SlotEntry = {
        id: `${registration.name}#${seq}`,
        name: registration.name,
        pluginId: registration.pluginId,
        ...(registration.pluginName ? { pluginName: registration.pluginName } : {}),
        priority: registration.priority ?? 0,
        component: registration.component,
        seq,
        ...(registration.composeProps ? { composeProps: registration.composeProps } : {}),
        ...(registration.title ? { title: registration.title } : {})
      }
      const bucket = entries.get(entry.name) ?? []
      bucket.push(entry)
      entries.set(entry.name, bucket)
      notify()

      let disposed = false
      return (): void => {
        if (disposed) return
        disposed = true
        if (remove(entry.name, entry.id)) notify()
      }
    },

    disposeByPlugin(pluginId) {
      let removed = 0
      for (const [name, bucket] of entries) {
        const kept = bucket.filter((entry) => entry.pluginId !== pluginId)
        removed += bucket.length - kept.length
        entries.set(name, kept)
      }
      if (removed > 0) notify()
      return removed
    },

    entries(name) {
      return entries.get(name) ?? []
    },

    subscribe(listener) {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },

    version() {
      return revision
    },

    reset() {
      entries.clear()
      notify()
    }
  }
}

/** 全局那一份。渲染层只有一个界面，不需要多实例。 */
export const slotRegistry = createSlotRegistry()
