/**
 * T-390 刀 4：dsh 座位名 ↔ 我们的座位名。
 *
 * ## 为什么要一张反查表而不是改名字
 *
 * 插件里的座位名是**写死的字面量**：`ctx.slots.inject('conversation.input.right', …)`。
 * 插件不读我们的文档、不会为我们改名，所以名字只能我们迁就 —— 但也不必把我们自己的
 * 布局全部改名：`SLOTS` 里每一项已经带了 `dsh` 字段（T-386 就留了这个位），
 * 反查它是零成本的，改我们的组件树反而是高风险动作。
 *
 * ## 未实现的座位必须记账
 *
 * 38 条 ui 插件会 inject 几十个座位名，我们眼下实现了 11 个（上游 `conversation.*` 一族 52 个里
 * 只覆盖 3 个，缺口记在 T-471）。**静默丢弃**的后果是
 * 「插件装好了、也装对了，界面上什么都没出现」，而面板说它一切正常 —— 这是最难查的一类。
 * 所以：认不出来的一律进账本，面板能显示「座位未实现：conversation.input.right（3 个插件要）」。
 */

import { SLOTS, type SlotName } from './registry'

/** dsh 座位名 → 我们的座位。没有对应项返回 `null`。 */
export function dshSlotToOurSlot(dshName: string): SlotName | null {
  for (const [name, spec] of Object.entries(SLOTS) as Array<[SlotName, { dsh: string }]>) {
    if (spec.dsh === dshName) return name
  }
  return null
}

/** 我们的座位 → dsh 座位名。内置界面接线后仍能反查，双向都有用。 */
export function ourSlotToDshSlot(name: SlotName): string {
  return SLOTS[name].dsh
}

/**
 * 我们到底实现了哪些 dsh 座位名（面板/文档都用这一份，别各处自己列）。
 *
 * T-471：`upstream: false` 的自造名不算 —— 上游 slot-catalog 里没有这一项，
 * 计进来会让面板报出一个插件永远不会注册的座位。
 */
export function implementedDshSlots(): string[] {
  return (Object.values(SLOTS) as Array<{ dsh: string; upstream?: false }>)
    .filter((spec) => spec.upstream !== false)
    .map((spec) => spec.dsh)
    .sort()
}

export interface UnimplementedSlotEntry {
  dshName: string
  /** 要过它的插件 id（去重，按首次出现顺序）。 */
  pluginIds: string[]
}

export interface UnimplementedSlotLedger {
  /** 记一笔；返回 `true` 表示这次是新出现的座位名（便于只在新东西上来时刷 UI）。 */
  note(dshName: string, pluginId: string): boolean
  entries(): UnimplementedSlotEntry[]
  /** 某个插件撤掉时把它的账一起销掉 —— 否则「未实现」列表会一直涨。 */
  forget(pluginId: string): number
  /** 插件再试一次成功（比如我们后来实现了这个座位）时销账。 */
  resolve(dshName: string): void
  reset(): void
}

export function createUnimplementedSlotLedger(): UnimplementedSlotLedger {
  const bySlot = new Map<string, string[]>()

  return {
    note(dshName, pluginId) {
      const bucket = bySlot.get(dshName)
      if (bucket === undefined) {
        bySlot.set(dshName, [pluginId])
        return true
      }
      if (!bucket.includes(pluginId)) bucket.push(pluginId)
      return false
    },

    entries() {
      return [...bySlot.entries()].map(([dshName, pluginIds]) => ({ dshName, pluginIds }))
    },

    forget(pluginId) {
      let removed = 0
      for (const [dshName, pluginIds] of [...bySlot.entries()]) {
        const kept = pluginIds.filter((id) => id !== pluginId)
        removed += pluginIds.length - kept.length
        if (kept.length === 0) bySlot.delete(dshName)
        else bySlot.set(dshName, kept)
      }
      return removed
    },

    resolve(dshName) {
      bySlot.delete(dshName)
    },

    reset() {
      bySlot.clear()
    }
  }
}

/** 全局那一份：渲染层只有一个界面，未实现座位账本也不需要多实例。 */
export const unimplementedSlots = createUnimplementedSlotLedger()

/**
 * T-497 §六（甲案，老大 11-27 拍板）：**我们有意不提供**的 dsh 座位。
 *
 * 总账 §七 的「接完」判据是「0 条 `座位未实现`」，但 §三 又明确不做这几个 ——
 * 两条不能同时成立。甲案的口径是：warn 只代表「我们欠着」，有意不做的项
 * 降级成 debug，不进账本，也不在插件面板挂一条永远消不掉的假账。
 *
 * 名单出处：T-497 §七「不做什么」。往这里加名字之前先问一句：
 * 是**真的不做**，还是只是**还没做**——后者该去补座位，不该塞进来静音。
 */
export const DELIBERATELY_UNPROVIDED_SLOTS: ReadonlySet<string> = new Set([
  'plugins.tab',
  'settings.plugins.tab',
  'plugins.add.actions',
  'plugins.detail.section',
  'conversation.chat.commandview',
  'conversation.user.text.node',
  'conversation.hero.options',
  'sidebar.right.pane.tab.title'
])

export function isDeliberatelyUnprovided(dshName: string): boolean {
  return DELIBERATELY_UNPROVIDED_SLOTS.has(dshName)
}

/**
 * T-456：**座位里的插件组件崩了**的账本。
 *
 * ## 为什么要有这一本
 *
 * 一个插件往同一个座位注册十来个部件（`dsh-composer-plus` 在 composer 工具栏注册了 8 个），
 * 而它依赖的 dsh 运行时服务（`useSession` 这类）本壳没提供 —— 于是这十来个部件**逐个炸一遍**，
 * 每个都要画一条「插件崩了」的红条：界面上是一排重复红条，日志是几十条同一个堆栈。
 *
 * 用户看到的是「页面显示崩了好多」，实际只有一个原因。所以：
 *
 * 1. **同一插件同一座位只画一条** —— 第一条崩了就记账，同座位同插件的其余条目直接不渲染；
 * 2. **不反复重试** —— 崩过的条目不重新挂载，否则每帧都可能再炸一次；
 * 3. **插件重装/重新启用时销账** —— 由 `client-host` 在 dispose 时清，否则它永远没第二次机会。
 *
 * 记账不是掩盖：账本 `entries()` 是面板可以读的事实，红条上也写着「共 N 个部件未加载」。
 */
export interface CrashedSeatEntry {
  /** 我们的座位名（不是 dsh 原名 —— 红条上显示的是用户看得见的那一个）。 */
  slot: string
  pluginId: string
  /** 第一条崩掉的条目 id（重试/销账按它定位）。 */
  entryId: string
  /** 第一条崩掉的原因，红条的 title 用它。 */
  reason: string
}

export interface CrashedSeatLedger {
  /** 记一笔；返回 `true` 表示这是该插件在该座位的第一笔（决定要不要打日志）。 */
  note(entry: CrashedSeatEntry): boolean
  /** 该插件在这个座位有没有崩过（有的话同座位的其余条目不再渲染）。 */
  has(slot: string, pluginId: string): boolean
  /** 崩掉的第一条（渲染侧靠它决定「画哪一条、其余跳过」）。 */
  first(slot: string, pluginId: string): CrashedSeatEntry | undefined
  /** 该插件在这个座位崩了几个部件。 */
  countFor(slot: string, pluginId: string): number
  entries(): CrashedSeatEntry[]
  /** 某插件重装/禁用时销账。 */
  forget(pluginId: string): number
  reset(): void
}

export function createCrashedSeatLedger(): CrashedSeatLedger {
  const rows = new Map<string, CrashedSeatEntry>()
  const keyOf = (slot: string, pluginId: string, entryId: string): string =>
    `${slot}\u0000${pluginId}\u0000${entryId}`

  return {
    note(entry) {
      const firstForSeat = ![...rows.values()].some(
        (row) => row.slot === entry.slot && row.pluginId === entry.pluginId
      )
      rows.set(keyOf(entry.slot, entry.pluginId, entry.entryId), entry)
      return firstForSeat
    },

    has(slot, pluginId) {
      for (const row of rows.values()) {
        if (row.slot === slot && row.pluginId === pluginId) return true
      }
      return false
    },

    first(slot, pluginId) {
      for (const row of rows.values()) {
        if (row.slot === slot && row.pluginId === pluginId) return row
      }
      return undefined
    },

    countFor(slot, pluginId) {
      let count = 0
      for (const row of rows.values()) {
        if (row.slot === slot && row.pluginId === pluginId) count += 1
      }
      return count
    },

    entries() {
      return [...rows.values()]
    },

    forget(pluginId) {
      let removed = 0
      for (const [key, row] of [...rows.entries()]) {
        if (row.pluginId !== pluginId) continue
        rows.delete(key)
        removed += 1
      }
      return removed
    },

    reset() {
      rows.clear()
    }
  }
}

/** 全局那一份：与 `unimplementedSlots` 同理，界面只有一个。 */
export const crashedSeats = createCrashedSeatLedger()
