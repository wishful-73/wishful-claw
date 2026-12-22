/**
 * T-626-77：会话折叠器的「事件合成 + 位置骨架」层（从 dsh-conversation-assembler.ts 拆出，
 * 500 行门禁拆分，行为不变）。
 *
 * 两部分：
 * 1. `buildEventRecords`：把聊天消息折成 dsh 形状的事件流（turn/step/tool call/result）；
 * 2. `buildLocationSkeleton` + `DataStore`：按事件流建 turn/step 位置表与各自的 data store。
 */

import { buildChatMessageContent } from '@renderer/lib/agent/chat-message-blocks'
import { isRealUserTurn } from '@renderer/lib/agent/context-compression'
import type { DshConversationEventLike } from './dsh-conversation-events'
import type { DshStepLocation, DshTurnLocation } from './dsh-chat-snapshot'

/** 消息形状（`chat-store` 消息的可得子集；不依赖 store 具体类型，方便单测）。 */
export interface DshAssemblerMessage {
  readonly id?: string
  readonly role?: string
  readonly createdAt?: number
  readonly content?: unknown
  readonly text?: unknown
  readonly meta?: unknown
  readonly toolCalls?: unknown
  readonly segments?: unknown
}

export class DataStore {
  private readonly values = new Map<string, unknown>()
  private readonly listenersByKey = new Map<string, Set<() => void>>()
  private readonly sources = new Map<
    string,
    { getSnapshot: () => unknown; subscribe: (listener: () => void) => () => void }
  >()

  set(key: string, value: unknown): void {
    this.values.set(key, value)
    const listeners = this.listenersByKey.get(key)
    if (listeners !== undefined) {
      for (const listener of [...listeners]) listener()
    }
  }

  get(key: string): unknown {
    return this.values.get(key)
  }

  source(key: string): { getSnapshot: () => unknown; subscribe: (listener: () => void) => () => void } {
    const cached = this.sources.get(key)
    if (cached !== undefined) return cached
    const source = {
      getSnapshot: (): unknown => this.values.get(key),
      subscribe: (listener: () => void): (() => void) => {
        let listeners = this.listenersByKey.get(key)
        if (listeners === undefined) {
          listeners = new Set()
          this.listenersByKey.set(key, listeners)
        }
        listeners.add(listener)
        return (): void => {
          listeners?.delete(listener)
        }
      }
    }
    this.sources.set(key, source)
    return source
  }
}

export interface EventRecord {
  readonly event: DshConversationEventLike
  readonly messageId: string | null
  readonly turn: number
  readonly step: number
}

function toResultContent(content: unknown): unknown[] {
  if (Array.isArray(content)) return content
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : []
  }
  if (content === undefined || content === null) return []
  return [{ type: 'text', text: String(content) }]
}

export function buildEventRecords(
  messages: readonly DshAssemblerMessage[],
  isRunning: boolean
): { records: EventRecord[]; maxTurn: number } {
  const records: EventRecord[] = []
  let turn = -1
  let step = -1
  let maxStepOfTurn = new Map<number, number>()

  const push = (
    partial: Omit<DshConversationEventLike, 'seq'>,
    messageId: string | null,
    eventTurn: number,
    eventStep: number
  ): void => {
    const seq = records.length
    records.push({
      event: { ...partial, seq } as DshConversationEventLike,
      messageId,
      turn: eventTurn,
      step: eventStep
    })
  }

  for (const message of messages) {
    const messageId = typeof message.id === 'string' ? message.id : null
    if (isRealUserTurn(message as { role: string })) {
      if (turn >= 0) {
        push({ type: 'turn/end', time: message.createdAt, data: { turn } }, messageId, turn, -1)
      }
      turn += 1
      step = -1
      push({ type: 'turn/start', time: message.createdAt, data: { turn } }, messageId, turn, -1)
      continue
    }
    if (message.role !== 'assistant') continue
    if (turn < 0) turn = 0
    step += 1
    maxStepOfTurn.set(turn, step)
    push({ type: 'step/start', time: message.createdAt, data: { turn, step } }, messageId, turn, step)
    const blocks = buildChatMessageContent(message as unknown as Record<string, unknown>)
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block.type === 'tool_use') {
          push(
            {
              type: 'tool/call',
              time: message.createdAt,
              data: {
                turn,
                step,
                callId: block.id,
                name: block.name,
                args: JSON.stringify(block.input ?? {})
              }
            },
            messageId,
            turn,
            step
          )
        } else if (block.type === 'tool_result') {
          const rawMeta = (block as { meta?: unknown }).meta
          const resultMessage: Record<string, unknown> = {
            role: 'tool',
            isError: block.isError === true,
            content: toResultContent(block.content),
            source: { callId: block.toolUseId }
          }
          if (rawMeta !== undefined) resultMessage.meta = rawMeta
          push(
            {
              type: 'tool/result',
              time: message.createdAt,
              surfaceOp: 'append',
              data: { turn, step, message: resultMessage }
            },
            messageId,
            turn,
            step
          )
        }
      }
    }
    push({ type: 'step/end', time: message.createdAt, data: { turn, step } }, messageId, turn, step)
  }

  if (turn >= 0 && !isRunning) {
    push(
      { type: 'turn/end', time: messages[messages.length - 1]?.createdAt, data: { turn } },
      messages[messages.length - 1]?.id ?? null,
      turn,
      -1
    )
  }
  void maxStepOfTurn
  return { records, maxTurn: turn }
}

export function buildLocationSkeleton(
  records: readonly EventRecord[],
  isRunning: boolean
): {
  turns: Map<number, DshTurnLocation>
  steps: Map<string, DshStepLocation>
  turnData: Map<number, DataStore>
  stepData: Map<string, DataStore>
} {
  const turnStatus = new Map<number, 'open' | 'closed'>()
  const stepStatus = new Map<string, 'open' | 'closed'>()
  const maxStepByTurn = new Map<number, number>()
  let lastTurn = -1
  for (const record of records) {
    if (record.turn < 0) continue
    if (record.turn > lastTurn) lastTurn = record.turn
    if (record.step >= 0) {
      const prev = maxStepByTurn.get(record.turn) ?? -1
      if (record.step > prev) maxStepByTurn.set(record.turn, record.step)
    }
  }
  for (let turn = 0; turn <= lastTurn; turn += 1) {
    turnStatus.set(turn, isRunning && turn === lastTurn ? 'open' : 'closed')
    const maxStep = maxStepByTurn.get(turn) ?? -1
    for (let step = 0; step <= maxStep; step += 1) {
      stepStatus.set(
        `${turn}:${step}`,
        isRunning && turn === lastTurn && step === maxStep ? 'open' : 'closed'
      )
    }
  }

  const turnData = new Map<number, DataStore>()
  const stepData = new Map<string, DataStore>()
  const steps = new Map<string, DshStepLocation>()
  const turns = new Map<number, DshTurnLocation>()

  for (let turn = 0; turn <= lastTurn; turn += 1) {
    const turnStore = new DataStore()
    turnData.set(turn, turnStore)
    const stepList: DshStepLocation[] = []
    const maxStep = maxStepByTurn.get(turn) ?? -1
    for (let step = 0; step <= maxStep; step += 1) {
      const key = `${turn}:${step}`
      const store = new DataStore()
      stepData.set(key, store)
      const location: DshStepLocation = {
        turn,
        step,
        status: stepStatus.get(key) ?? 'closed',
        data: store
      }
      steps.set(key, location)
      stepList.push(location)
    }
    turns.set(turn, {
      turn,
      status: turnStatus.get(turn) ?? 'closed',
      steps: stepList,
      data: turnStore
    })
  }
  return { turns, steps, turnData, stepData }
}
