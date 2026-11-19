/**
 * T-395 判据 3：谁注册了补全源 —— 按插件记一份账，面板才说得出那句实话。
 *
 * ## 为什么要有它
 *
 * `inputTriggers` 服务是**全局单例**（插件 A 注册的 `/` 源，插件 B 的控制器也要看得见），
 * 所以服务自己那份列表里没有「这条是谁的」。可面板要显示的是「**这个插件**注册了 N 个补全源」，
 * 归属只能在注册那一刻由宿主自己记 —— 也就是 `client-host` 包门面的时候。
 *
 * ## 为什么只有条数与名字
 *
 * 候选函数、词典、`onPick` 都归服务所有，这里只留「够面板说话」的最小面：
 * trigger + name + 条数。卸载时整条销账，不留地址。
 */

/** 账本里的一条（只留给人看的字段）。 */
export interface InputTriggerRecord {
  trigger: string
  name: string
}

export interface InputTriggerLedger {
  /** 记一条归属。同插件同 `trigger+name` 只记一次（重装会重注册）。 */
  note(pluginId: string, source: InputTriggerRecord): void
  /** 某个插件注册过的源（按记账顺序）。 */
  entriesOf(pluginId: string): InputTriggerRecord[]
  /** 某个插件的条数 —— 面板徽标只关心这个。 */
  countOf(pluginId: string): number
  /** 插件卸载 / 装载失败时销账。 */
  forget(pluginId: string): number
  reset(): void
}

export function createInputTriggerLedger(): InputTriggerLedger {
  const byPlugin = new Map<string, InputTriggerRecord[]>()

  return {
    note(pluginId, source) {
      const bucket = byPlugin.get(pluginId)
      if (bucket === undefined) {
        byPlugin.set(pluginId, [{ trigger: source.trigger, name: source.name }])
        return
      }
      if (bucket.some((item) => item.trigger === source.trigger && item.name === source.name)) return
      bucket.push({ trigger: source.trigger, name: source.name })
    },

    entriesOf(pluginId) {
      const bucket = byPlugin.get(pluginId)
      return bucket === undefined ? [] : [...bucket]
    },

    countOf(pluginId) {
      return byPlugin.get(pluginId)?.length ?? 0
    },

    forget(pluginId) {
      const bucket = byPlugin.get(pluginId)
      if (bucket === undefined) return 0
      byPlugin.delete(pluginId)
      return bucket.length
    },

    reset() {
      byPlugin.clear()
    }
  }
}

/** 全局那一份：渲染层只有一个界面，账本也不需要多实例。 */
export const inputTriggerLedger = createInputTriggerLedger()
