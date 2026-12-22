/**
 * T-496 —— dsh `agent/*` 四事件的唯一出口。
 *
 * 契约取证（dsh-composer-plus@1.36.0 的 handler 解构，不是猜的）：
 *   ctx.on('agent/status', ({ agent, status }) => …)
 *   ctx.on('agent/created', ({ agent } = {}) => …)
 *   ctx.on('agent/disposed', ({ agent } = {}) => …)
 *   ctx.on('agent/inbox/inserted', ({ agent, message }) => …)
 *
 * 订阅方真正读的字段只有：`agent.id`、`agent.status`、`agent.session.id`、
 * `agent.session.header.origin`（`'subagent'`）、`agent.session.header.parentSession`；
 * `agent.inbox` 全是 optional chain，不发。这里只造这些，不为某个插件加字段，
 * 也不发 dsh 没有的事件名（T-496 §六）。
 */

import { emitDshClientEvent } from './client-events'

/** 事件里 agent 的投影：主会话只有 id；子代理多一个父会话。 */
export type DshAgentFacetInput = {
  id: string
  /** 子代理才有。主会话不写 `header.origin` —— dsh 里主聊就是缺省。 */
  parentSession?: string
}

export type DshAgentStatus = 'running' | 'idle'

type DshAgentFacet = {
  id: string
  status: DshAgentStatus
  session: { id: string; header: { origin?: 'subagent'; parentSession?: string } }
}

function facet(input: DshAgentFacetInput): DshAgentFacet {
  return {
    id: input.id,
    status: 'idle',
    session: {
      id: input.id,
      header:
        input.parentSession === undefined
          ? {}
          : { origin: 'subagent', parentSession: input.parentSession }
    }
  }
}

/** 本进程内「已发过 created、还没 disposed」的 id，防止同一 agent 反复 created。 */
const created = new Set<string>()

export function emitDshAgentCreated(input: DshAgentFacetInput): void {
  if (created.has(input.id)) return
  created.add(input.id)
  emitDshClientEvent('agent/created', { agent: facet(input) })
}

export function emitDshAgentStatus(input: DshAgentFacetInput & { status: DshAgentStatus }): void {
  emitDshClientEvent('agent/status', {
    agent: { ...facet(input), status: input.status },
    status: input.status
  })
}

export function emitDshAgentDisposed(input: DshAgentFacetInput): void {
  created.delete(input.id)
  emitDshClientEvent('agent/disposed', { agent: facet(input) })
}

/** 用户消息进队列。`message.source.kind` 必须是 `'user'` —— 插件据此过滤系统插入。 */
export function emitDshAgentInboxInserted(input: DshAgentFacetInput & { messageId: string }): void {
  emitDshClientEvent('agent/inbox/inserted', {
    agent: facet(input),
    message: { id: input.messageId, source: { kind: 'user' } }
  })
}

/** 仅供测试：清掉 created 记账。 */
export function resetDshAgentEventsForTests(): void {
  created.clear()
}
