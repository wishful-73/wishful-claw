/*
 * T-467：侧栏插件项的顺序。
 *
 * 默认听插件的（`resolveList` 按 `priority` 升序，同优先级按注册先后），
 * **官方市场固定提到最前** —— 2026-11-23 老大口径「插件市场我希望排序在第一」。
 *
 * 为什么这条规则归我们、不归插件：侧栏是产品自己的导航区，谁在上面是产品决定；
 * 让插件用 `order` 抢位置，等于把首页入口交给任意已装插件。
 */

import { isOfficialMarketId } from './official-market'

/** 只要有条目的身份字段就能排 —— 不绑座位条目的具体形状。 */
export interface SidebarOrderEntry {
  pluginId: string
  pluginName?: string
}

export function isMarketSidebarEntry(entry: SidebarOrderEntry): boolean {
  return isOfficialMarketId(entry.pluginId) || isOfficialMarketId(entry.pluginName)
}

/**
 * 把官方市场那条挪到最前，其余保持传入顺序。
 *
 * `Array.prototype.sort` 是**稳定排序**，所以非市场条目的相对顺序一个字不动。
 */
export function orderPluginSidebarEntries<T extends SidebarOrderEntry>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => Number(isMarketSidebarEntry(b)) - Number(isMarketSidebarEntry(a)))
}
