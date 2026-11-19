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
 * 38 条 ui 插件会 inject 几十个座位名，我们眼下只实现了 4 个。**静默丢弃**的后果是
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

/** 我们到底实现了哪些 dsh 座位名（面板/文档都用这一份，别各处自己列）。 */
export function implementedDshSlots(): string[] {
  return (Object.values(SLOTS) as Array<{ dsh: string }>).map((spec) => spec.dsh).sort()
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
