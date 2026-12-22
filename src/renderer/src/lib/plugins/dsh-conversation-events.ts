/**
 * T-626-77：`uiConversation.events.register(definition)` 的真登记簿 + 折叠器契约。
 *
 * ## 为什么要有它
 *
 * dsh-cheso-design 在 `apply` 里注册三个会话折叠定义：
 *
 * - `questionTimelineDefinition`（target `chat`）：`cheso_wait` 的提问时间线节点；
 * - `questionTrajectoryDefinition`（target `trajectory`）：提问回执文本；
 * - `artifactTurnDefinition`（无 target）：把产物卡按回合聚合进 `turn.data`。
 *
 * 以前 `uiConversation.events` 只是个「记下 kind、返回 disposer」的桩 —— 定义收了却从不跑，
 * 因此插件拿不到任何节点 / 回合数据。这里把**登记**做成真的：定义原样存下来（按 upstream
 * `ConversationEventRegistry.resolve` 把表形 `match` 折成函数），并向外广播登记变化，
 * 让快照重算。折叠在 `dsh-conversation-assembler` 里跑。
 *
 * ## 契约对齐 upstream `contract/conversation.ts`
 *
 * - `kind` 非空、唯一：重复登记抛出 `conversation Definition "…" is already registered`；
 * - `target` 与 `buildViewNode` 必须成对出现（`assertDefinitionTarget`）；
 * - `match` 可以是函数，也可以是「事件类型 → 处理函数」的表。
 */

/** 上游 `SessionEventLike` 的可得子集（折叠器自己合成，字段按需给）。 */
export interface DshConversationEventLike {
  readonly type: string
  readonly seq: number
  readonly time?: number
  readonly surfaceOp?: string
  readonly data?: unknown
  readonly [key: string]: unknown
}

/** 上游 `ConversationMatchResult`。 */
export interface DshConversationMatchResult {
  readonly id: string
  readonly role: 'start' | 'update'
  readonly exclusive?: true
}

export type DshConversationMatchHandler = (
  event: DshConversationEventLike
) => DshConversationMatchResult | null

/** 折叠器里 `location` 的可得子集（turn / step 边界）。 */
export interface DshConversationLocation {
  readonly kind: 'session' | 'turn' | 'step'
  readonly turn?: DshConversationTurnLocation
  readonly step?: DshConversationStepLocation
}

export interface DshConversationTurnLocation {
  readonly turn: number
  readonly status: 'open' | 'closed' | 'unknown'
  readonly data: DshConversationDataStore
}

export interface DshConversationStepLocation {
  readonly turn: number
  readonly step: number
  readonly status: 'open' | 'closed' | 'unknown'
  readonly data: DshConversationDataStore
}

export interface DshConversationDataStore {
  get(key: string): unknown
  source(key: string): { getSnapshot: () => unknown; subscribe: (listener: () => void) => () => void }
}

/** 上游 `ConversationMatch`：一条被接受的事件 + 生命周期角色 + 位置。 */
export interface DshConversationMatch {
  readonly event: DshConversationEventLike
  readonly role: 'start' | 'update'
  readonly location: DshConversationLocation
}

/** 上游 `ConversationNodeContext`。 */
export interface DshConversationNodeContext<State = unknown> {
  readonly key: string
  readonly kind: string
  readonly id: string
  readonly matches: readonly DshConversationMatch[]
  readonly start: DshConversationMatch | undefined
  readonly state: State | undefined
  readonly current: ReadonlyMap<string, unknown>
}

/** 上游 `ConversationViewNode` 的可得子集（插件还会附加自己的字段）。 */
export interface DshConversationViewNode {
  readonly key: string
  readonly kind: string
  readonly id: string
  readonly target: string
  readonly anchorSeq?: number
  readonly visibility?: string
  readonly data?: unknown
  readonly [key: string]: unknown
}

export interface DshConversationLocationData {
  readonly kind: 'turn' | 'step'
  readonly turn: number
  readonly step?: number
  readonly key: string
  readonly value: unknown
}

export type DshConversationLocationDataScope = 'step' | 'turn'

/** 上游 `ConversationNodeDefinition`（`match` 在登记时已归一成函数）。 */
export interface DshConversationNodeDefinition<State = unknown> {
  readonly kind: string
  readonly target?: string
  match: DshConversationMatchHandler
  start(
    context: DshConversationNodeContext<State>,
    match: DshConversationMatch,
    reader: DshConversationContextReader
  ): State
  update(
    context: DshConversationNodeContext<State> & { readonly state: State },
    match: DshConversationMatch
  ): State
  buildLocationData?(
    context: DshConversationNodeContext<State>,
    scope: DshConversationLocationDataScope,
    previous: DshConversationLocationData | null
  ): DshConversationLocationData | null
  buildViewNode?(
    context: DshConversationNodeContext<State>
  ): DshConversationViewNode | null
}

/** 上游 `ConversationContextReader`：严格向后找最近的同类 Context。 */
export interface DshConversationContextReader {
  previous<State>(kind: string): { readonly state: State } | undefined
}

/** `register` 接受的输入：`match` 可以是表。 */
export type DshConversationNodeDefinitionInput<State = unknown> = Omit<
  DshConversationNodeDefinition<State>,
  'match'
> & {
  readonly match: DshConversationMatchHandler | Readonly<Record<string, DshConversationMatchHandler>>
}

const definitions = new Map<string, DshConversationNodeDefinition>()
let version = 0
const listeners = new Set<() => void>()

function notify(): void {
  version += 1
  for (const listener of [...listeners]) listener()
}

function resolveDefinition<State>(
  input: DshConversationNodeDefinitionInput<State>
): DshConversationNodeDefinition<State> {
  const match = input.match
  if (typeof match === 'function') {
    return input as unknown as DshConversationNodeDefinition<State>
  }
  if (match === null || typeof match !== 'object') {
    throw new Error(`conversation Definition "${input.kind}" 的 match 必须是函数或事件类型表`)
  }
  const table = new Map(Object.entries(match))
  for (const [type, handler] of table) {
    if (typeof handler !== 'function') {
      throw new Error(`conversation Definition "${input.kind}" 的 match["${type}"] 必须是函数`)
    }
  }
  const definition = {
    ...input,
    match: (event: DshConversationEventLike): DshConversationMatchResult | null =>
      table.get(event.type)?.(event) ?? null
  } as unknown as DshConversationNodeDefinition<State>
  return definition
}

function assertDefinitionTarget(definition: DshConversationNodeDefinitionInput): void {
  if ((definition.target === undefined) !== (definition.buildViewNode === undefined)) {
    throw new Error(
      `conversation Definition "${definition.kind}" must declare target and buildViewNode together`
    )
  }
}

/** 登记一个折叠定义；返回幂等 disposer（与 upstream 同形）。 */
export function registerDshConversationDefinition<State>(
  input: DshConversationNodeDefinitionInput<State>
): () => void {
  if (input === null || typeof input !== 'object') {
    throw new Error('uiConversation.events.register(definition) 的 definition 必须是对象')
  }
  const kind = (input as { kind?: unknown }).kind
  if (typeof kind !== 'string' || kind.trim().length === 0) {
    throw new Error(
      'uiConversation.events.register(definition) 的 definition.kind 必须是非空字符串'
    )
  }
  assertDefinitionTarget(input)
  if (definitions.has(kind)) {
    throw new Error(`conversation Definition "${kind}" is already registered`)
  }
  const definition = resolveDefinition(input)
  definitions.set(kind, definition as DshConversationNodeDefinition)
  notify()
  let disposed = false
  return (): void => {
    if (disposed) return
    disposed = true
    if (definitions.get(kind) === (definition as DshConversationNodeDefinition)) {
      definitions.delete(kind)
      notify()
    }
  }
}

/** 当前全部定义（登记顺序 = 定义声明顺序）。 */
export function listDshConversationDefinitions(): readonly DshConversationNodeDefinition[] {
  return [...definitions.values()]
}

/** 每次登记/撤销都会 +1：折叠器的缓存键。 */
export function dshConversationDefinitionVersion(): number {
  return version
}

export function subscribeDshConversationDefinitions(listener: () => void): () => void {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

/** 测试用：清空全部登记（不触发插件侧 disposer）。 */
export function resetDshConversationDefinitions(): void {
  definitions.clear()
  notify()
}
