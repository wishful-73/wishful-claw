/**
 * T-626-77：会话事件折叠器（`uiConversation.events` 的数据面）。
 *
 * ## 干什么
 *
 * 把本壳聊天窗里的消息（`chat-store` 的当前会话消息）折成 dsh 形状的 `timeline.turns`
 * 与 view nodes，再交给登记过的 `ConversationNodeDefinition` 跑状态机：
 *
 * 1. **合成事件**（`dsh-conversation-assembler-events.ts`）：真实用户轮 → `turn/start`；
 *    每条 assistant 消息 → `step/start` + 其中的 `tool_use`/`tool_result` 块 →
 *    `tool/call` / `tool/result`（`surfaceOp: 'append'`）。
 * 2. **跑定义**：按事件顺序逐条 `match`；`target` 上的独占 claim 互斥；`start` 建 Context，
 *    后续（含再次 start）走 `update`；没有 start 的孤立 update 丢弃（历史窗口被截断时如此）。
 * 3. **发布**：每个 Context 跑 `buildLocationData`（turn / step 两级）写进 `TurnLocation.data`；
 *    有 target 的再跑 `buildViewNode` 得节点。`target === 'chat'` 且不是 `hidden` 的节点
 *    按 `anchorSeq` 挂回它来源的那条消息（`nodesByMessage`），供聊天窗派发
 *    `conversation.chat.node` 座位。
 *
 * ## 失败不许把快照打穿
 *
 * 插件定义是第三方代码，`match`/`start`/`update`/`buildViewNode` 抛异常只该让**那一条定义**
 * 失联（记一条 `[dsh-conversation]` 警告），不能让整轮快照构建炸掉 —— 2026-12-19 现场
 * 「一大堆红色报错」的教训。
 */

import {
  listDshConversationDefinitions,
  type DshConversationContextReader,
  type DshConversationLocation,
  type DshConversationLocationData,
  type DshConversationMatch,
  type DshConversationMatchResult,
  type DshConversationNodeContext,
  type DshConversationNodeDefinition,
  type DshConversationViewNode
} from './dsh-conversation-events'
import type { DshTurnLocation } from './dsh-chat-snapshot'
import {
  buildEventRecords,
  buildLocationSkeleton,
  type DshAssemblerMessage,
  type EventRecord
} from './dsh-conversation-assembler-events'

export type { DshAssemblerMessage } from './dsh-conversation-assembler-events'

export interface DshConversationAssembly {
  /** 回合级位置（turn 0 起；`settings` 的「轮」口径 = `isRealUserTurn`）。 */
  readonly turns: Map<number, DshTurnLocation>
  /** `target === 'chat'` 且可见的节点（按 `anchorSeq` 升序）。 */
  readonly chatNodes: readonly DshConversationViewNode[]
  /** 按锚点消息分桶的 chat 节点（消息 id → 节点表）。 */
  readonly nodesByMessage: ReadonlyMap<string, readonly DshConversationViewNode[]>
}

export const EMPTY_DSH_CONVERSATION_ASSEMBLY: DshConversationAssembly = {
  turns: new Map(),
  chatNodes: [],
  nodesByMessage: new Map()
}

interface ContextState {
  readonly definition: DshConversationNodeDefinition
  readonly key: string
  readonly kind: string
  readonly id: string
  readonly startSeq: number
  readonly matches: DshConversationMatch[]
  state: unknown
  stateReady: boolean
}

const warned = new WeakSet<object>()

function warnOnce(owner: object, message: string, error: unknown): void {
  if (warned.has(owner)) return
  warned.add(owner)
  console.warn(`[dsh-conversation] ${message}:`, error)
}

function contextSnapshot(context: ContextState): DshConversationNodeContext {
  const snapshot: DshConversationNodeContext = {
    key: context.key,
    kind: context.kind,
    id: context.id,
    matches: context.matches,
    start: context.matches[0],
    state: context.state,
    current: new Map()
  }
  return snapshot
}

export interface AssembleDshConversationInput {
  readonly sessionId?: string | null
  readonly messages: readonly DshAssemblerMessage[]
  readonly isRunning: boolean
  readonly definitions?: readonly DshConversationNodeDefinition[]
}

export function assembleDshConversation(
  input: AssembleDshConversationInput
): DshConversationAssembly {
  const definitions = input.definitions ?? listDshConversationDefinitions()
  if (input.messages.length === 0) return EMPTY_DSH_CONVERSATION_ASSEMBLY

  const { records, maxTurn } = buildEventRecords(input.messages, input.isRunning)
  if (maxTurn < 0)

    return { turns: new Map(), chatNodes: [], nodesByMessage: new Map() }

  const { turns, steps, turnData, stepData } = buildLocationSkeleton(records, input.isRunning)

  const locationOf = (turn: number, step: number): DshConversationLocation => {
    const turnLocation = turns.get(turn)
    if (turnLocation === undefined) return { kind: 'session' }
    if (step < 0) return { kind: 'turn', turn: turnLocation }
    const stepLocation = steps.get(`${turn}:${step}`)
    if (stepLocation === undefined) return { kind: 'turn', turn: turnLocation }
    return { kind: 'step', turn: turnLocation, step: stepLocation }
  }

  const contexts = new Map<string, ContextState>()
  const contextsByKind = new Map<string, ContextState[]>()

  const readerFor = (currentSeq: number): DshConversationContextReader => ({
    previous: <State,>(kind: string): { readonly state: State } | undefined => {
      const candidates = contextsByKind.get(kind)
      if (candidates === undefined) return undefined
      let found: ContextState | undefined
      for (const candidate of candidates) {
        if (candidate.startSeq >= currentSeq) continue
        if (found === undefined || candidate.startSeq > found.startSeq) found = candidate
      }
      if (found === undefined) return undefined
      return { state: found.state as State }
    }
  })

  for (const record of records) {
    const matches: Array<{
      definition: DshConversationNodeDefinition
      result: DshConversationMatchResult
    }> = []
    const exclusiveByTarget = new Map<string, DshConversationNodeDefinition>()
    for (const definition of definitions) {
      let result: DshConversationMatchResult | null = null
      try {
        result = definition.match(record.event)
      } catch (error) {
        warnOnce(definition as object, `定义 "${definition.kind}" 的 match() 抛了异常`, error)
        continue
      }
      if (result === null || result === undefined) continue
      if (typeof result.id !== 'string' || result.id.length === 0) continue
      if (result.exclusive === true) {
        if (definition.target === undefined) {
          warnOnce(
            definition as object,
            `定义 "${definition.kind}" 没有 target 却返回了 exclusive claim，本次按非独占处理`,
            null
          )
        } else {
          const claimed = exclusiveByTarget.get(definition.target)
          if (claimed !== undefined) {
            warnOnce(
              definition as object,
              `target "${definition.target}" 上同时有两个独占 claim（"${claimed.kind}" 与 "${definition.kind}"），后者忽略`,
              null
            )
            continue
          }
          exclusiveByTarget.set(definition.target, definition)
        }
      }
      matches.push({ definition, result })
    }

    for (const { definition, result } of matches) {
      const exclusiveOwner =
        definition.target !== undefined ? exclusiveByTarget.get(definition.target) : undefined
      if (exclusiveOwner !== undefined && exclusiveOwner !== definition) continue

      const match: DshConversationMatch = {
        event: record.event,
        role: result.role,
        location: locationOf(record.turn, record.step)
      }
      const key = `${definition.kind}\u0000${result.id}`
      const existing = contexts.get(key)
      if (existing !== undefined) {
        existing.matches.push(match)
        if (typeof definition.update !== 'function') continue
        try {
          existing.state = definition.update(
            contextSnapshot(existing) as DshConversationNodeContext<unknown> & { readonly state: unknown },
            match
          )
          existing.stateReady = true
        } catch (error) {
          warnOnce(definition as object, `定义 "${definition.kind}" 的 update() 抛了异常`, error)
        }
        continue
      }
      if (result.role !== 'start') continue
      if (typeof definition.start !== 'function') continue
      const context: ContextState = {
        definition,
        key,
        kind: definition.kind,
        id: result.id,
        startSeq: record.event.seq,
        matches: [match],
        state: undefined,
        stateReady: false
      }
      contexts.set(key, context)
      let bucket = contextsByKind.get(definition.kind)
      if (bucket === undefined) {
        bucket = []
        contextsByKind.set(definition.kind, bucket)
      }
      bucket.push(context)
      try {
        context.state = definition.start(
          contextSnapshot(context),
          match,
          readerFor(record.event.seq)
        )
        context.stateReady = true
      } catch (error) {
        warnOnce(definition as object, `定义 "${definition.kind}" 的 start() 抛了异常`, error)
      }
    }
  }

  // buildLocationData（step → turn 两遍，和 upstream 同序）
  const previousData = new Map<string, DshConversationLocationData | null>()
  for (const scope of ['step', 'turn'] as const) {
    for (const context of contexts.values()) {
      const builder = context.definition.buildLocationData
      if (builder === undefined) continue
      const previous = previousData.get(`${context.key}\u0000${scope}`) ?? null
      let data: DshConversationLocationData | null = null
      try {
        data = builder(contextSnapshot(context), scope, previous)
      } catch (error) {
        warnOnce(context.definition as object, `定义 "${context.kind}" 的 buildLocationData() 抛了异常`, error)
        continue
      }
      if (data === null || data === undefined) continue
      previousData.set(`${context.key}\u0000${scope}`, data)
      if (data.kind === 'turn') {
        turnData.get(data.turn)?.set(data.key, data.value)
      } else if (typeof data.step === 'number') {
        stepData.get(`${data.turn}:${data.step}`)?.set(data.key, data.value)
      }
    }
  }

  // buildViewNode
  const allNodes: DshConversationViewNode[] = []
  for (const context of contexts.values()) {
    const definition = context.definition
    if (definition.target === undefined || definition.buildViewNode === undefined) continue
    let node: DshConversationViewNode | null = null
    try {
      node = definition.buildViewNode(contextSnapshot(context))
    } catch (error) {
      warnOnce(definition as object, `定义 "${definition.kind}" 的 buildViewNode() 抛了异常`, error)
      continue
    }
    if (node === null || node === undefined) continue
    allNodes.push(node)
  }

  const chatNodes = allNodes
    .filter((node) => node.target === 'chat' && node.visibility !== 'hidden')
    .sort((a, b) => (a.anchorSeq ?? 0) - (b.anchorSeq ?? 0))

  const nodesByMessage = new Map<string, DshConversationViewNode[]>()
  if (chatNodes.length > 0) {
    const recordBySeq = new Map<number, EventRecord>()
    for (const record of records) recordBySeq.set(record.event.seq, record)
    const lastMessageId = input.messages[input.messages.length - 1]?.id ?? null
    for (const node of chatNodes) {
      let anchorMessageId: string | null = null
      if (typeof node.anchorSeq === 'number') {
        const seq = Math.floor(node.anchorSeq)
        anchorMessageId = recordBySeq.get(seq)?.messageId ?? null
        if (anchorMessageId === null) {
          for (let candidate = seq; candidate >= 0; candidate -= 1) {
            const found = recordBySeq.get(candidate)
            if (found?.messageId) {
              anchorMessageId = found.messageId
              break
            }
          }
        }
      }
      const messageId = anchorMessageId ?? lastMessageId
      if (messageId === null) continue
      const bucket = nodesByMessage.get(messageId)
      if (bucket === undefined) nodesByMessage.set(messageId, [node])
      else bucket.push(node)
    }
  }

  return { turns, chatNodes, nodesByMessage }
}
