/**
 * 超标待拆分（2026-11-27，行数以实际为准）：`SLOTS` 表（20 条 × kind/dsh/description）与「注册 / 订阅 / 查询」机制同住一个文件，而两者变更频率不同 —— 表随 dsh 契约增长（T-497 一次补 8 条），机制随渲染需求变。按此边界拆成 `slot-specs.ts`（纯数据表 + 类型）与 `registry.ts`（实现），出口仍从 `registry.ts` 再导出，调用点零改动。
 *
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
  /**
   * T-471：`false` 表示这个名字在上游 `slot-catalog.ts` 里**不存在**，是我们自造的。
   *
   * 上游基线 `dsh-v0.2.3-alpha.2` 共 131 个 key，逐个对照过（`.wishful-claw/notes/probe-slot-parity.mjs`）。
   * 记账（面板「已实现座位」/文档对照）要把自造名排除 —— 否则会声称「我们实现了 conversation」，
   * 而插件根本不会往这个名字注册。反查（`dshSlotToOurSlot`）仍然保留，真有插件按它注册时兜住。
   */
  upstream?: false
  description: string
}

/**
 * 首轮四个座位（T-386 §2.2）。新增座位照这个格式追加，并把映射表同步进单据。
 */
export const SLOTS = {
  /**
   * 整块侧栏（我们自己的名字）。
   *
   * T-441：dsh 名从 `sidebar.panellist` 改成 `sidebar` —— 那个名字在 dsh 里是
   * **侧栏里的面板项列表**（每个插件一项：图标 + 面板），不是整块侧栏。
   * 名字占住它、语义不同，结果是插件以为自己插上了、其实整块侧栏被一个 16px 图标顶掉。
   * 面板项请往 `sidebar.item` 注册。
   */
  sidebar: { kind: 'single', dsh: 'sidebar', description: '左侧栏内容（整块接管）' },
  /**
   * T-471：`dsh: 'conversation'` 是**自造名**。上游 131 个 key 里没有裸 `conversation`：
   * 会话区是 `conversation.*` 这一族（52 个，T-471 记了缺口），宿主侧是 `main`。
   * 留着只做反查兜底，`upstream: false` 让它不进「已实现座位」清单。
   */
  'chat.frame': {
    kind: 'single',
    dsh: 'conversation',
    upstream: false,
    description: '聊天区外框（我们的私有名，上游无对应 key）'
  },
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
  /*
   * T-431：`settings.general.item`（dsh 的通用设置页插件行）**不再登记**。
   *
   * 它原来是 T-396 为 `dsh-composer-ease` 这类「一行开关」插件开的，后来 T-429 给了插件
   * 独立设置页签，同一批开关就分居两处。老大 11-20 裁定撤掉设置→外观那一处。
   * 不保留「登记了但没出口」—— 插件 inject 拿到成功回调却永远看不见，是静默丢失；
   * 删掉后走现成机制：`slot-seat.ts` 的 onUnimplementedSlot 记账 + 日志说一句。
   */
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
  },
  /**
   * T-441：侧栏面板项（dsh 的 `sidebar.panellist`）。
   *
   * 插件在这一座注册的是**一个图标按钮**（`{ name, id, order, label }` + 图标组件），
   * 点了之后主区切到它在 `layout.main` 里注册的同名 `key`。
   * 侧栏渲染成一行一个按钮，与内置导航项同款；`order` 只在同一个 `priority` 内生效。
   */
  'sidebar.item': {
    kind: 'list',
    dsh: 'sidebar.panellist',
    description: '左侧栏面板项（插件图标 + 主区面板入口）'
  },
  /**
   * T-478：右侧栏里插件 tab 的**身体**（插件注册的 tab 类型在 `sidebarRightTabs` 服务上）。
   *
   * 两段注册各管一半：服务给 tab 类型（标题 / 图标 / 排序），这一座给内容组件，
   * 靠 `key` 与 tab 的 `id` 配对（壁纸引擎：`key: 'dsh-plugin-wallpaper-engine/library'`）。
   * 由 `RightPanel` 渲染 —— 激活哪个插件 tab 就画哪一条。
   */
  'sidebar.right.pane.tab': {
    kind: 'list',
    dsh: 'sidebar.right.pane.tab',
    description: '右侧栏插件 tab 的内容'
  },
  /**
   * T-441：主区面板（dsh 的 `main`）。
   *
   * dsh 的 `main` 是「按 key 选一个显示」：会话自己是 `key: 'conversation'`，
   * 插件注册 `{ name: 'main', key: '<自己的 id>' }`，由侧栏 `sidebar.panellist` 的图标切过去。
   * 目前没有激活的 key 时一律显示内置会话 —— 也就是「没插件时界面与以前一字不差」。
   */
  'layout.main': {
    kind: 'list',
    dsh: 'main',
    description: '主区面板（按 key 切换，未选中时显示会话）'
  },

  /*
   * ===== T-497：补装的 7 个座位（t3-iter-12 刀 1）=====
   *
   * 这些名字**直接取 dsh 原名做 key**，与 `shell.overlay` / `settings.section` /
   * `sidebar.right.pane.tab` 同一种写法。好处是 `slot-seat.ts` 的 `resolveSlotName`
   * 第一跳 `isSlotName(name)` 就命中，不必绕 `dshSlotToOurSlot` 再查一遍；
   * 也没有第二个名字要维护。
   *
   * **补进表 ≠ 已兑现**：表和落点必须同时到位，否则插件 `slots.inject` 探到「有」、
   * 注册成功，界面上却什么都不出现 —— 比“座位未实现”更难查（那种至少有 warn）。
   * 所以每个条目的 description 里写清挂载点。
   */

  /** T-497 #1：输入框容器内、编辑区下方的一排 dock 条（composer-plus 的工具栏）。 */
  'conversation.composer.dock': {
    kind: 'list',
    dsh: 'conversation.composer.dock',
    description: '输入框编辑区下方的 dock 条（挂载：InputArea）'
  },
  /**
   * T-497 #2：与 #1 同一处渲染，但**是两个座位，不合并**。
   *
   * dsh 侧这两个名字各自独立（`composer.dock` 是工具条、`input.dock` 是输入区附加条），
   * 插件按自己的语义选一个注册。合并会让“注进 A 却画在 B”变成静默错位。
   */
  'conversation.input.dock': {
    kind: 'list',
    dsh: 'conversation.input.dock',
    description: '输入框附加 dock 条（挂载：InputArea，与 composer.dock 分开渲染）'
  },
  /** T-497 #3：会话右上角竖向浮动动作块（终端 / 文件 / 摘要）里追加一栏。 */
  'conversation.session.header.utilities': {
    kind: 'list',
    dsh: 'conversation.session.header.utilities',
    description: '会话头部右上角动作区（挂载：SessionConversationPane）'
  },
  /** T-497 #4：会话右键菜单里的一项。 */
  'sidebar.workspaces.session.menu.item': {
    kind: 'list',
    dsh: 'sidebar.workspaces.session.menu.item',
    description: '会话右键菜单项（挂载：workspace-sidebar-items）'
  },
  /** T-497 #5：会话行 hover 时右侧的行内动作按钮。 */
  'sidebar.workspaces.session.row.action': {
    kind: 'list',
    dsh: 'sidebar.workspaces.session.row.action',
    description: '会话行内动作按钮（挂载：workspace-sidebar-items）'
  },
  /**
   * T-497 #6：「自定义扩展」里每个插件行。
   *
   * 注意与市场的账不混：市场装的东西归市场自己管，这一座只是**给插件一个占位**，
   * `marketManaged` 过滤照旧 —— 我们不因为开了这个座位就接管市场的安装/卸载。
   */
  'settings.plugin.item': {
    kind: 'list',
    dsh: 'settings.plugin.item',
    description: '自定义扩展里的插件行（挂载：ExtensionPanel）'
  },
  /** T-497 #7：设置页签左侧图标位（dshmarket 要把自己的图标放上去）。 */
  'settings.section.icon': {
    kind: 'list',
    dsh: 'settings.section.icon',
    description: '设置页签图标位（挂载：SettingsPage）'
  },
  /**
   * T-511 §八移交：输入框左下「模型」按钮旁的标签位。
   *
   * 插件可以在这里显示自己的模型名/倍率等；没插件时保持现在我们自己的文本，
   * 所以它是 list 座而且**不抢占**内置文本 —— 内置那条不注册，只在列表非空时追加。
   */
  'conversation.input.model.label': {
    kind: 'list',
    dsh: 'conversation.input.model.label',
    description: '输入框模型按钮旁的标签位（挂载：InputArea 模型按钮）'
  }
} as const satisfies Record<string, SlotSpec>

export type SlotName = keyof typeof SLOTS

/** 组件面宽一点：座位不管组件要什么 props，由 Outlet 那边给。 */
export type SlotComponent = ComponentType<Record<string, unknown>>

export interface SlotEntry {
  /** 座位内唯一（`<name>#<seq>`）。 */
  id: string
  /**
   * 座位名：静态表里的（`SlotName`），或**父条目声明过的子座位名**（T-429）。
   *
   * dsh 插件会自己声明一层子座位（`settings.550c.anim.550c` 这类），行注册在子名上。
   * 那些名字在运行期才知道，不可能进静态 `SLOTS`，所以这里放宽成 `string` ——
   * **合法性由 `register` 校验**，不是由类型校验。
   */
  name: string
  /** 归属插件；内置界面是 `builtin`。 */
  pluginId: string
  /** T-401：插件清单里的名字（只用于界面文案，不参与归属判断）。 */
  pluginName?: string
  /**
   * T-441：dsh 注册签名里的 `key`（`main` 座靠它选面板；`sidebar.panellist` 用它配对）。
   *
   * 原样存不解释 —— 我们只在 `layout.main` 上读它做「选哪个面板」，别的座位不看也不校验。
   */
  key?: string
  /**
   * T-441：dsh 注册签名里的 `id`（面板标识）。
   *
   * `sidebar.panellist` 的项用 `id` 与 `main` 的 `key` 配对（image-workbench：侧栏 `id:'image-workbench'`、
   * 主区 `key:'image-workbench'`），两个名字不同却必须对上 —— 所以分开存，不合并。
   */
  panelId?: string
  priority: number
  component: SlotComponent
  /** 注册序号：同优先级时后注册者胜 / 排在后面。 */
  seq: number
  /**
   * T-429：插件在注册项里声明的**子座位**（dsh `slots.register({ children })` 原样收下）。
   *
   * 只存不解释：子座位名进 `childSeats()`，父组件在自己的渲染里用
   * `props.renderSlot('settings.550c.anim.550c')` 取用。
   */
  children?: Record<string, unknown>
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
  name: string
  pluginId: string
  /** T-401：插件清单名，见 `SlotEntry.pluginName`。 */
  pluginName?: string
  /** 缺省 0（内置档）。插件项由 guard 分配，从 1 起。 */
  priority?: number
  component: SlotComponent
  composeProps?: () => Record<string, unknown>
  /** T-401：可选锚点名，见 `SlotEntry.title`。 */
  title?: string
  /** T-441：dsh 的 `key`，见 `SlotEntry.key`。 */
  key?: string
  /** T-441：dsh 的 `id`（面板标识），见 `SlotEntry.panelId`。 */
  panelId?: string
  /** T-429：子座位声明，见 `SlotEntry.children`。 */
  children?: Record<string, unknown>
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
  /** 按座位名取条目 —— 静态座位名与子座位名走同一条路。 */
  entries(name: string): readonly SlotEntry[]
  /**
   * T-429：当前被某个条目声明过的子座位（名字 → 座位规格）。
   *
   * 只来自 `SlotEntry.children`；没有条目声明时为空。它在增删条目时会跟着变 ——
   * 这就是「插件声明的座位晚于别人 inject」能补跑的依据。
   */
  childSeats(): ReadonlyMap<string, SlotSpec>
  subscribe(listener: () => void): () => void
  /** 单调递增的版本号 —— `useSyncExternalStore` 的快照只能是个稳定标量。 */
  version(): number
  /** 清空（仅测试/重置用；内置项需重新注册）。 */
  reset(): void
}

/** 子座位声明里的 `kind`：只认 single / list，其余（keyed / chain）降为 list。 */
function normalizeChildKind(raw: unknown): SlotKind {
  return raw === 'single' ? 'single' : 'list'
}

export function createSlotRegistry(): SlotRegistry {
  const entries = new Map<string, SlotEntry[]>()
  const listeners = new Set<() => void>()
  let seq = 0
  let revision = 0

  /** T-429：子座位名 → 规格 + 声明者集合（最后一个声明者走了名字才算消失）。 */
  const childDecls = new Map<string, { spec: SlotSpec; owners: Set<string> }>()

  const notify = (): void => {
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  /** 声明子座位。同名字被两个条目声明时保留先到者的 kind（后来者只加 owner）。 */
  const declareChildren = (entry: SlotEntry): void => {
    const declared = entry.children
    if (!declared || typeof declared !== 'object') return
    for (const [childName, decl] of Object.entries(declared)) {
      if (typeof childName !== 'string' || childName.length === 0) continue
      const existing = childDecls.get(childName)
      if (existing !== undefined) {
        existing.owners.add(entry.id)
        continue
      }
      const rawKind = (decl as { kind?: unknown } | null)?.kind
      childDecls.set(childName, {
        spec: {
          kind: normalizeChildKind(rawKind),
          dsh: childName,
          description: `插件声明的子座位（父条目 ${entry.name}）`
        },
        owners: new Set([entry.id])
      })
    }
  }

  const releaseChildren = (entry: SlotEntry): void => {
    const declared = entry.children
    if (!declared || typeof declared !== 'object') return
    for (const childName of Object.keys(declared)) {
      const existing = childDecls.get(childName)
      if (existing === undefined) continue
      existing.owners.delete(entry.id)
      if (existing.owners.size === 0) childDecls.delete(childName)
    }
  }

  const remove = (name: string, id: string): boolean => {
    const bucket = entries.get(name)
    if (!bucket) return false
    const index = bucket.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    const [removed] = bucket.splice(index, 1)
    if (removed) releaseChildren(removed)
    return true
  }

  return {
    register(registration) {
      const name = registration.name
      // 座位名写错必须当场炸：静默忽略等于「插件装好了但什么都没出现」，最难查。
      // 合法集 = 静态 `SLOTS` ∪ 别人已经声明过的子座位。
      if (typeof name !== 'string' || name.length === 0 || (!isSlotName(name) && !childDecls.has(name))) {
        throw new Error(
          `未知座位 "${String(name)}"。可用：${Object.keys(SLOTS).join(' / ')}` +
            (childDecls.size > 0 ? `；已声明的子座位：${[...childDecls.keys()].join(' / ')}` : '')
        )
      }
      if (typeof registration.component !== 'function' && typeof registration.component !== 'object') {
        throw new Error(`座位 "${name}" 的 component 必须是 React 组件`)
      }
      seq += 1
      const entry: SlotEntry = {
        id: `${name}#${seq}`,
        name,
        pluginId: registration.pluginId,
        ...(registration.pluginName ? { pluginName: registration.pluginName } : {}),
        priority: registration.priority ?? 0,
        component: registration.component,
        seq,
        ...(registration.key ? { key: registration.key } : {}),
        ...(registration.panelId ? { panelId: registration.panelId } : {}),
        ...(registration.composeProps ? { composeProps: registration.composeProps } : {}),
        ...(registration.title ? { title: registration.title } : {}),
        ...(registration.children ? { children: registration.children } : {})
      }
      declareChildren(entry)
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
        const kept: SlotEntry[] = []
        for (const entry of bucket) {
          if (entry.pluginId === pluginId) {
            releaseChildren(entry)
            removed += 1
          } else kept.push(entry)
        }
        entries.set(name, kept)
      }
      if (removed > 0) notify()
      return removed
    },

    entries(name) {
      return entries.get(name) ?? []
    },

    childSeats() {
      return new Map([...childDecls].map(([childName, record]) => [childName, record.spec]))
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
      childDecls.clear()
      notify()
    }
  }
}

/** 全局那一份。渲染层只有一个界面，不需要多实例。 */
export const slotRegistry = createSlotRegistry()
