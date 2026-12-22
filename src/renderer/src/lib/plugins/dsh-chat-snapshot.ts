/**
 * T-626：dsh 座位标准 props 里的 `useChat`（会话界面快照选区 hook）与 `TurnLocation` 形状。
 *
 * ## 为什么要有它
 *
 * dsh 的 `conversation.input.dock` 等座位把 `useChat` 放进 standardProps：
 * 插件组件里写 `const calls = useChat((s) => s.legacy.runningCalls)`。
 * 我们没给 → `useChat is not a function` → 整条座位条目崩掉（2026-12-19 现场 dsh-cheso-design）。
 *
 * ## 快照里有什么（上游形状的可得子集）
 *
 * - `legacy.runningCalls`：正在跑的工具调用（`RunningToolCall` 形状：`callId / name / phase /
 *   argsRaw / subCalls`）。数据源由应用层 `provideDshChatSnapshot` 注入，本文件不编默认值 ——
 *   没注入就是空数组，与 dsh 里「一条都没在跑」同形。
 * - `timeline.turns`：回合级业务数据（`TurnLocation → data.get(key)`）。dsh 那边由
 *   `uiConversation.events.register(definition)` 的折叠器产出；T-626-77 起由
 *   `dsh-conversation-assembler` 按登记定义真折（应用层注入的 reads/writes 见 App.tsx）。
 *   没有折叠结果时 `dshTurnLocationFor(turn)` 仍给同形的空壳对象（插件读 `turn.data.get(key)`
 *   得 `undefined` → 不渲染，而不是读 `undefined.data` 崩掉）。
 * - chat 节点（`conversation.chat.node` 座）：拓器产出的 `nodesByMessage`，按钩点消息分桶，
 *   用 `useDshChatNodesForMessage(messageId)` 读（同一套 revision / listeners）。
 *
 * ## 为什么按签名去重
 *
 * 工具调用每帧都在动（流式 delta 会刷 agent store）。`useChat(selector)` 只在选区结果变化时
 * 才让插件重渲染 —— 与 dsh-projections / dsh-sessions 同一套处理。
 */

import { useRef, useSyncExternalStore } from 'react'
import type { DshConversationViewNode } from './dsh-conversation-events'

/** 上游 `RunningToolCall.phase` 的两个值（准备中 / 已开始）。 */
export type DshToolCallPhase = 'preparing' | 'start'

/** 上游 `RunningToolCall` 的可得子集。 */
export interface DshRunningToolCall {
  callId: string
  name: string
  phase: DshToolCallPhase
  argsRaw: string
  turn?: number
  subCalls: readonly DshRunningToolCall[]
}

/** 上游 `ConversationLocationDataSource` 的最小形状。 */
export interface DshLocationDataSource {
  getSnapshot: () => unknown
  subscribe: (listener: () => void) => () => void
}

/** 上游 `ConversationLocationDataStore` 的最小形状。 */
export interface DshTurnDataStore {
  get: (key: string) => unknown
  source: (key: string) => DshLocationDataSource
}

/** 上游 `StepLocation` 的可得子集。 */
export interface DshStepLocation {
  readonly turn: number
  readonly step: number
  readonly status: 'open' | 'closed' | 'unknown'
  readonly data: DshTurnDataStore
}

/** 上游 `TurnLocation` 的可得子集。 */
export interface DshTurnLocation {
  readonly turn: number
  readonly status: 'open' | 'closed' | 'unknown'
  readonly steps: readonly DshStepLocation[]
  readonly data: DshTurnDataStore
}

/** 上游 `ChatSnapshot` 的可得子集。 */
export interface DshChatSnapshot {
  readonly timeline: { readonly turns: ReadonlyMap<number, DshTurnLocation> }
  readonly legacy: { readonly runningCalls: readonly DshRunningToolCall[] }
}

const NO_DATA_VALUE = undefined
const emptyDataSource: DshLocationDataSource = {
  getSnapshot: () => NO_DATA_VALUE,
  subscribe: () => () => {}
}
const EMPTY_TURN_DATA: DshTurnDataStore = {
  get: () => NO_DATA_VALUE,
  source: () => emptyDataSource
}
const EMPTY_SNAPSHOT: DshChatSnapshot = {
  timeline: { turns: new Map() },
  legacy: { runningCalls: [] }
}

const turnLocations = new Map<number, DshTurnLocation>()

/**
 * 取某个回合的 `TurnLocation`。
 *
 * 先读折叠器发布的当前快照；没有该回合时给同形的空壳（`data` 永远空）—— 形状必须齐全：
 * 插件读的是 `turn.data.get(key)`，不能让它读 `undefined.data`。空壳按回合号缓存，引用稳定。
 */
export function dshTurnLocationFor(turn: number): DshTurnLocation {
  const live = snapshot.timeline.turns.get(turn)
  if (live !== undefined) return live
  const cached = turnLocations.get(turn)
  if (cached !== undefined) return cached
  const location: DshTurnLocation = {
    turn,
    status: 'closed',
    steps: [],
    data: EMPTY_TURN_DATA
  }
  turnLocations.set(turn, location)
  return location
}

const EMPTY_CHAT_NODES_BY_MESSAGE: ReadonlyMap<string, readonly DshConversationViewNode[]> = new Map()
const EMPTY_NODES: readonly DshConversationViewNode[] = []

/** 应用层注入的数据源：读一份快照 + （可选）读 chat 节点索引 + 订阅数据源变化。 */
export interface DshChatSnapshotSource {
  read: () => DshChatSnapshot
  readChatNodes?: () => ReadonlyMap<string, readonly DshConversationViewNode[]>
  subscribe?: (listener: () => void) => () => void
}

let source: DshChatSnapshotSource | null = null
let detach: (() => void) | null = null
let snapshot: DshChatSnapshot = EMPTY_SNAPSHOT
let chatNodesByMessage: ReadonlyMap<string, readonly DshConversationViewNode[]> =
  EMPTY_CHAT_NODES_BY_MESSAGE
let revision = 0
const listeners = new Set<() => void>()

/** 重算快照；引用没变就什么都不做（数据源自己按源数组身份做缓存）。 */
export function refreshDshChatSnapshot(): void {
  if (source === null) return
  const next = source.read() ?? EMPTY_SNAPSHOT
  const nextChatNodes = source.readChatNodes?.() ?? EMPTY_CHAT_NODES_BY_MESSAGE
  if (next === snapshot && nextChatNodes === chatNodesByMessage) return
  snapshot = next
  chatNodesByMessage = nextChatNodes
  revision += 1
  for (const listener of [...listeners]) listener()
}

/** 应用层注入快照源（启动时一次）。 */
export function provideDshChatSnapshot(next: DshChatSnapshotSource): void {
  detach?.()
  source = next
  snapshot = EMPTY_SNAPSHOT
  chatNodesByMessage = EMPTY_CHAT_NODES_BY_MESSAGE
  detach = next.subscribe?.(refreshDshChatSnapshot) ?? null
  refreshDshChatSnapshot()
}

export function subscribeDshChat(listener: () => void): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

export function dshChatSnapshotRevision(): number {
  return revision
}

export function readDshChatSnapshot(): DshChatSnapshot {
  return snapshot
}

/** 某条消息锚定的 chat 节点（`conversation.chat.node` 派发用）；没有给稳定空表。 */
export function readDshChatNodesForMessage(
  messageId: string
): readonly DshConversationViewNode[] {
  return chatNodesByMessage.get(messageId) ?? EMPTY_NODES
}

/** 订阅式读：消息挂载的 chat 节点变了才重渲染。 */
export function useDshChatNodesForMessage(
  messageId: string
): readonly DshConversationViewNode[] {
  return useSyncExternalStore(
    subscribeDshChat,
    () => readDshChatNodesForMessage(messageId),
    () => readDshChatNodesForMessage(messageId)
  )
}

/** 撤离注入（测试用）。 */
export function resetDshChatSnapshot(): void {
  detach?.()
  detach = null
  source = null
  snapshot = EMPTY_SNAPSHOT
  chatNodesByMessage = EMPTY_CHAT_NODES_BY_MESSAGE
  revision += 1
}

export type DshChatSelector<S> = (snapshot: DshChatSnapshot) => S

/**
 * 标准 prop `useChat(selector, equals?)`：上游 `SnapshotSelectorHook<ChatSnapshot>`。
 *
 * 选区结果按引用（或 `equals`）比对后才换引用 —— 插件把结果放进 `useMemo` /
 * 依赖数组时不会每帧重算，也不会因每帧返回新对象而无限重渲染。
 */
export function useDshChat<S>(selector: DshChatSelector<S>, equals?: (a: S, b: S) => boolean): S {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalsRef = useRef(equals)
  equalsRef.current = equals
  const cacheRef = useRef<{ revision: number; value: S } | null>(null)

  const getSelection = (): S => {
    const cache = cacheRef.current
    if (cache !== null && cache.revision === revision) return cache.value
    const next = selectorRef.current(snapshot)
    const same =
      cache !== null &&
      (equalsRef.current ? equalsRef.current(cache.value, next) : Object.is(cache.value, next))
    if (same && cache !== null) {
      cacheRef.current = { revision, value: cache.value }
      return cache.value
    }
    cacheRef.current = { revision, value: next }
    return next
  }

  return useSyncExternalStore(subscribeDshChat, getSelection, getSelection)
}
