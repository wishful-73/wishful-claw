/**
 * T-694：渲染层消费宿主插件事件流（上游 `pluginEvents.follow` 同形）。
 *
 * 宿主侧 `src/host/extensions/plugin-events.ts` 负责：
 * - `plugin-events:frame` 推 `graph`（条目增删 / 依赖边变化，整图）与 `rebuilt`（某条产物重建）；
 * - `extension-js/plugin-events-baseline` 返回基线图（渲染层启动后补一次）。
 *
 * 这里只做决策：什么帧落到 loader 的哪条路。
 * - `graph` → 按图里的条目（带扩展目录 id `extensionId`）映射成候选，交 `sync`；
 *   启用与否仍以扩展清单为准 —— 图不表达启用状态。
 * - `rebuilt` → 只对那一条 `reload`（先卸旧实例再装新产物），其它插件不跟着闪。
 *   停用中的插件不重载：它本来就不该在跑。
 */

import type { ClientPluginCandidate } from './client-plugin-loader'

export const PLUGIN_EVENTS_CHANNEL = 'plugin-events:frame'
export const PLUGIN_EVENTS_BASELINE = 'extension-js/plugin-events-baseline'

/** 与宿主 `WebBootGraph` 同形的渲染侧最小面（只读本层用得到的字段）。 */
export interface PluginGraphEntry {
  /** 包名（`require` 键）；老宿主不送 `extensionId` 时退回它。 */
  id: string
  extensionId?: string
  rev: string
}

export interface PluginGraphShape {
  rev: string
  entries: PluginGraphEntry[]
}

export type PluginEventsFrame =
  | { type: 'graph'; graph: PluginGraphShape }
  | { type: 'rebuilt'; extensionId: string; rev?: string }

/** 图条目 → loader 候选；启用与否由清单说了算。 */
export function candidatesFromGraph(
  graph: PluginGraphShape,
  enabledOf: (extensionId: string) => boolean
): ClientPluginCandidate[] {
  return graph.entries.map((entry) => {
    const extensionId = entry.extensionId ?? entry.id
    return { id: extensionId, enabled: enabledOf(extensionId) }
  })
}

export interface PluginEventsSink {
  sync(candidates: ClientPluginCandidate[]): Promise<unknown>
  reload(extensionId: string, name?: string): Promise<unknown>
}

/**
 * 处理一帧；返回实际落到的路（`sync` / `reload` / `ignored`），供日志与测试断言。
 * 不吞错 —— 调用方（启动装载）统一接住并打 warn，不能让它变成 unhandled rejection。
 */
export async function dispatchPluginEventsFrame(
  frame: PluginEventsFrame,
  sink: PluginEventsSink,
  enabledOf: (extensionId: string) => boolean
): Promise<'sync' | 'reload' | 'ignored'> {
  if (frame === null || typeof frame !== 'object') return 'ignored'
  if (frame.type === 'rebuilt') {
    if (!enabledOf(frame.extensionId)) return 'ignored'
    await sink.reload(frame.extensionId)
    return 'reload'
  }
  if (frame.type === 'graph') {
    await sink.sync(candidatesFromGraph(frame.graph, enabledOf))
    return 'sync'
  }
  return 'ignored'
}
