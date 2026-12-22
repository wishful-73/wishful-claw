/**
 * T-694：插件事件流（上游 `pluginEvents.follow` 同形）。
 *
 * ## 为什么需要这一层
 *
 * 本仓的插件清单/客户端图以前是「拉一次 + 收到 `extension:state-changed` 再拉一次」：
 * 装/卸/启停能靠单次广播重拉清单（T-691），但**已装插件产物被重建**（重装同包、重新构建）
 * 没有任何通知 —— 渲染层「已在册就跳过」，界面停在旧产物上。
 *
 * 上游做法（`packages/client/hmr/src/plugin-events.ts` + `packages/client/hmr/src/index.ts`）：
 * 宿主持续推流 —— 首帧 `baseline` 带整图，图变化发 `graph`，产物重建发 `rebuilt`；
 * 宿主每 500ms `stat` 一次产物以发现重建（**不是**插槽过期/TTL，渲染层不做轮询）。
 *
 * 本仓同形落地：宿主每 500ms 取一张 `buildWebBootGraph()` 快照（产物只算 `stat`，
 * 便宜且无缓存可漂），与上一张做差：
 * - 条目增删 / 依赖边变化 → 发 `graph`（整图，引用比 JSON 小得多，且图本身是无状态纯函数）；
 * - 同一条目产物 rev 变化 → 发 `rebuilt`（只带该条 `extensionId` + rev）。
 *
 * 渲染层：`graph` → `client-plugin-loader.sync`；`rebuilt` → 对那一条 `reload`
 * （先卸旧实例再装新产物）。基线由渲染层启动后调 `extension-js/plugin-events-baseline` 取。
 */

import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { buildWebBootGraph, type WebBootGraph } from './client-graph'

/** 宿主 → 渲染层的插件事件通道（裸名；非 MessagePack 名单事件，载荷是 JSON）。 */
export const PLUGIN_EVENTS_CHANNEL = 'plugin-events:frame'

/** 渲染层取基线图的 IPC 方法（`extension-js/` 前缀整域转发到 sidecar，壳不用改）。 */
export const PLUGIN_EVENTS_BASELINE = 'extension-js/plugin-events-baseline'

export type PluginEventFrame =
  | { type: 'graph'; graph: WebBootGraph }
  | { type: 'rebuilt'; extensionId: string; rev: string }

export type PluginEventEmit = (channel: string, payload: unknown) => void

const defaultEmit: PluginEventEmit = (channel, payload) => {
  safeSendMessagePackToAllWindows(channel, payload)
}

/** 条目结构签名：依赖边 / 预取阶段变了也要重发整图（`rev` 只覆盖产物内容）。 */
function signatureOf(graph: WebBootGraph): string {
  return graph.entries
    .map((entry) => `${entry.id}|${entry.inject.join(',')}|${entry.immediately ? '1' : '0'}`)
    .join(';')
}

/**
 * 两张图快照的差 → 要发的事件帧。
 *
 * - 条目集合 / 结构签名变了（新增、移除、依赖边变化）→ 一条 `graph` 整图；
 * - 同一 `extensionId` 的产物 `rev` 变了（且条目仍在图里）→ 一条 `rebuilt`。
 *
 * 同一条目既被重建又触发结构变化（极少见）时两帧都发：`graph` 先同步装载状态，
 * `rebuilt` 再让已装的那条走 reload —— 顺序与上游「图变化 / 重建」两条回调一致。
 */
export function diffPluginEvents(previous: WebBootGraph, next: WebBootGraph): PluginEventFrame[] {
  const frames: PluginEventFrame[] = []
  if (signatureOf(previous) !== signatureOf(next)) {
    frames.push({ type: 'graph', graph: next })
  }
  const before = new Map(previous.entries.map((entry) => [entry.extensionId, entry]))
  for (const entry of next.entries) {
    const old = before.get(entry.extensionId)
    if (old !== undefined && old.rev !== entry.rev) {
      frames.push({ type: 'rebuilt', extensionId: entry.extensionId, rev: entry.rev })
    }
  }
  return frames
}

/** 把差帧发出去；返回本次发出的帧（测试与日志用）。 */
export function publishPluginEvents(
  previous: WebBootGraph,
  next: WebBootGraph,
  emit: PluginEventEmit = defaultEmit
): PluginEventFrame[] {
  const frames = diffPluginEvents(previous, next)
  for (const frame of frames) emit(PLUGIN_EVENTS_CHANNEL, frame)
  return frames
}

export interface PluginEventsWatchOptions {
  /** 扩展根目录；默认走数据目录下的 `extensions`。 */
  root?: string
  /** 轮询间隔；默认 500ms（与上游 `client-hmr` 的产物 stat 轮询同频）。 */
  intervalMs?: number
  emit?: PluginEventEmit
  /** 取图函数；默认 `buildWebBootGraph(root)`。测试注入用。 */
  graph?: () => WebBootGraph
}

const WATCHER = Symbol.for('wishful.pluginEvents.watcher')

interface WatcherSlot {
  stop: () => void
}

/**
 * 启动插件事件流宿主侧轮询。整个进程只一份（`globalThis` 符号记名）；
 * 重复调用返回停止函数，不新开计时器。返回的 `stop()` 可重复调用。
 */
export function startPluginEventsWatch(options: PluginEventsWatchOptions = {}): () => void {
  const holder = globalThis as unknown as Record<symbol, WatcherSlot | undefined>
  const existing = holder[WATCHER]
  if (existing !== undefined) return existing.stop

  const intervalMs = options.intervalMs ?? 500
  const emit = options.emit ?? defaultEmit
  const graphOf = options.graph ?? (() => buildWebBootGraph(options.root))
  let last: WebBootGraph
  try {
    last = graphOf()
  } catch {
    // 首次取图失败（目录还没建 / 权限）不阻断宿主：下一轮再比。
    last = { rev: '', entries: [], batches: [], skipped: [] }
  }

  const timer = setInterval(() => {
    let next: WebBootGraph
    try {
      next = graphOf()
    } catch {
      return
    }
    if (next.rev === last.rev && signatureOf(next) === signatureOf(last)) return
    try {
      publishPluginEvents(last, next, emit)
    } finally {
      last = next
    }
  }, intervalMs)
  timer.unref?.()

  const stop = (): void => {
    clearInterval(timer)
    if (holder[WATCHER]?.stop === stop) delete holder[WATCHER]
  }
  holder[WATCHER] = { stop }
  return stop
}

/** 方法表：`extension-js/plugin-events-baseline` → 当前整图（渲染层启动后的基线帧）。 */
export const pluginEventsHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  [PLUGIN_EVENTS_BASELINE]: async () => {
    try {
      return { ok: true, graph: buildWebBootGraph() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
