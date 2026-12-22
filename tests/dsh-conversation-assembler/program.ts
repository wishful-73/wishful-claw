/*
 * T-626-77 回归：`uiConversation.events.register` 的真登记簿 + 会话折叠器。
 *
 * 钉三件事：
 *   1. 登记语义与 upstream 对齐：kind 必填、重名抛、撤销后可重注册、target/buildViewNode 成对；
 *   2. 折叠器能把聊天消息折成 dsh 形状的事件：`tool/call` / `tool/result`（surfaceOp=append）、
 *      回合位置（open/closed）、`TurnLocation.data`、`conversation.chat.node` 节点；
 *   3. 第三方定义抛异常不许把快照打穿。
 */

import assert from 'node:assert/strict'

type EventsModule = typeof import('../../src/renderer/src/lib/plugins/dsh-conversation-events')
type AssemblerModule = typeof import('../../src/renderer/src/lib/plugins/dsh-conversation-assembler')
type UiConversationModule = typeof import('../../src/renderer/src/lib/plugins/dsh-ui-conversation')

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

async function main(): Promise<void> {
  // 折叠器静态依赖链（context-compression → agent-bridge-streaming → ipc-client）会摸 `window`，
  // node 下没有。照 tests/rail-order 的做法垫一个空壳，只为让模块图加载 —— 本套件不调 IPC。
  ;(globalThis as unknown as { window: unknown }).window = {
    electron: {
      ipcRenderer: {
        invoke: async () => undefined,
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    }
  }

  const eventsModule: EventsModule = await import(
    '../../src/renderer/src/lib/plugins/dsh-conversation-events'
  )
  const assemblerModule: AssemblerModule = await import(
    '../../src/renderer/src/lib/plugins/dsh-conversation-assembler'
  )
  const uiConversationModule: UiConversationModule = await import(
    '../../src/renderer/src/lib/plugins/dsh-ui-conversation'
  )

  const {
    dshConversationDefinitionVersion,
    listDshConversationDefinitions,
    registerDshConversationDefinition,
    resetDshConversationDefinitions
  } = eventsModule
  const { assembleDshConversation } = assemblerModule
  type DshAssemblerMessage = import('../../src/renderer/src/lib/plugins/dsh-conversation-assembler').DshAssemblerMessage
  const { createDshUiConversation } = uiConversationModule

  test('登记簿：kind 必填、重名抛、撤销后可重注册、target 与 buildViewNode 成对', () => {
    resetDshConversationDefinitions()
    const before = dshConversationDefinitionVersion()
    const stub = createDshUiConversation()
    const events = (stub as Record<string, unknown>).events as {
      register: (definition: unknown) => () => void
    }
    const dispose = events.register({
      kind: 'demo:plain',
      match: () => null,
      start: () => ({}),
      update: ({ state }: { state: unknown }) => state
    })
    assert.equal(dshConversationDefinitionVersion() > before, true)
    assert.throws(
      () =>
        events.register({
          kind: 'demo:plain',
          match: () => null,
          start: () => ({}),
          update: ({ state }: { state: unknown }) => state
        }),
      /already registered/
    )
    assert.throws(
      () =>
        events.register({
          kind: 'demo:bad-target',
          target: 'chat',
          match: () => null,
          start: () => ({}),
          update: ({ state }: { state: unknown }) => state
        }),
      /target and buildViewNode together/
    )
    assert.throws(() => events.register({ kind: '   ' }), /definition\.kind/)
    dispose()
    dispose()
    const again = events.register({
      kind: 'demo:plain',
      match: () => null,
      start: () => ({}),
      update: ({ state }: { state: unknown }) => state
    })
    again()
    assert.equal(listDshConversationDefinitions().length, 0)
  })

  test('折叠器：cheso_wait 工具调用 → chat 节点 active；结果落定 / 回合关闭后 hidden', () => {
    resetDshConversationDefinitions()
    // 近似 dsh-cheso-design 的 questionTimelineDefinition（缩样）
    const KIND = 'demo-questions'
    registerDshConversationDefinition({
      kind: KIND,
      target: 'chat',
      match(event) {
        if (
          event.type === 'tool/call' &&
          (event.data as { name?: string })?.name === 'cheso_wait'
        ) {
          return { id: (event.data as { callId: string }).callId, role: 'start' }
        }
        if (event.type === 'tool/result' && event.surfaceOp === 'append') {
          return {
            id: (event.data as { message: { source: { callId: string } } }).message.source.callId,
            role: 'update'
          }
        }
        return null
      },
      start() {
        return { active: true }
      },
      update(_context, { event }) {
        return { active: false, eventType: event.type }
      },
      buildViewNode({ key, id, start, matches, state }) {
        const anchor = start ?? matches[0]
        if (!anchor) return null
        const { location } = anchor
        const running =
          (state as { active?: boolean } | undefined)?.active === true &&
          !(location.kind === 'step' && location.step?.status === 'closed') &&
          !(
            (location.kind === 'step' || location.kind === 'turn') &&
            location.turn?.status === 'closed'
          )
        if (!running) return null
        return {
          key,
          id,
          target: 'chat',
          kind: KIND,
          anchorSeq: anchor.event.seq,
          visibility: 'visible',
          data: { active: true }
        }
      }
    })

    const user: DshAssemblerMessage = {
      id: 'm-user',
      role: 'user',
      createdAt: 1000,
      content: [{ type: 'text', text: '设计一个页面' }]
    }
    const runningAssistant: DshAssemblerMessage = {
      id: 'm-assistant',
      role: 'assistant',
      createdAt: 2000,
      segments: [
        {
          type: 'tool_use',
          toolCallId: 'call-1',
          toolName: 'cheso_wait',
          input: { question: 'x' },
          status: 'running'
        }
      ]
    }

    const running = assembleDshConversation({
      sessionId: 's1',
      messages: [user, runningAssistant],
      isRunning: true
    })
    assert.equal(running.turns.size, 1)
    assert.equal(running.turns.get(0)?.status, 'open')
    assert.equal(running.turns.get(0)?.steps.length, 1)
    assert.equal(running.turns.get(0)?.steps[0]?.status, 'open')
    assert.equal(running.chatNodes.length, 1)
    assert.equal(running.chatNodes[0]?.kind, KIND)
    assert.equal(running.nodesByMessage.get('m-assistant')?.length, 1)

    const settledAssistant: DshAssemblerMessage = {
      id: 'm-assistant',
      role: 'assistant',
      createdAt: 2000,
      segments: [
        {
          type: 'tool_use',
          toolCallId: 'call-1',
          toolName: 'cheso_wait',
          input: { question: 'x' },
          status: 'completed',
          output: 'done'
        }
      ]
    }
    const settled = assembleDshConversation({
      sessionId: 's1',
      messages: [user, settledAssistant],
      isRunning: false
    })
    assert.equal(settled.turns.get(0)?.status, 'closed')
    assert.equal(settled.chatNodes.length, 0)
  })

  test('折叠器：无 target 的回合定义 → buildLocationData 写进 TurnLocation.data', () => {
    resetDshConversationDefinitions()
    const KEY = 'demo-artifacts'
    interface ArtifactState {
      calls: Set<string>
      cards: Map<string, unknown>
    }
    const empty = (): ArtifactState => ({ calls: new Set<string>(), cards: new Map<string, unknown>() })
    // 第一条 tool/call 走 start()（不会走 update()），所以两边共用同一份 apply。
    const apply = (state: ArtifactState, event: { type: string; data?: unknown }): ArtifactState => {
      if (event.type === 'tool/call') {
        return {
          ...state,
          calls: new Set([
            ...state.calls,
            (event.data as { callId: string }).callId
          ])
        }
      }
      if (event.type !== 'tool/result') return state
      const message = (event.data as { message: { content: unknown[] } }).message
      const text = (message.content[0] as { text?: string })?.text ?? ''
      if (!text.includes('[demo-card]')) return state
      const cards = new Map(state.cards)
      cards.set('card-1', text)
      return { ...state, cards }
    }
    registerDshConversationDefinition<ArtifactState>({
      kind: KEY,
      match(event) {
        if (event.type === 'tool/call') {
          return { id: String((event.data as { turn: number }).turn), role: 'start' }
        }
        if (event.type === 'tool/result' && event.surfaceOp === 'append') {
          return { id: String((event.data as { turn: number }).turn), role: 'start' }
        }
        return null
      },
      start(_context, match) {
        return apply(empty(), match.event)
      },
      update({ state }, { event }) {
        return apply(state, event)
      },
      buildLocationData({ id, state }, scope, previous) {
        if (scope !== 'turn' || !state || state.cards.size === 0) return null
        if (previous?.value === state) return previous
        return { kind: 'turn', turn: Number(id), key: KEY, value: state }
      }
    })

    const assembly = assembleDshConversation({
      sessionId: 's1',
      messages: [
        {
          id: 'm-user',
          role: 'user',
          createdAt: 1000,
          content: [{ type: 'text', text: '做个图' }]
        },
        {
          id: 'm-assistant',
          role: 'assistant',
          createdAt: 2000,
          segments: [
            {
              type: 'tool_use',
              toolCallId: 'call-9',
              toolName: 'cheso_create',
              input: {},
              status: 'completed',
              output: '{"ok":true}\n[demo-card]{"status":"completed","artifacts":[]}'
            }
          ]
        }
      ],
      isRunning: false
    })
    const data = assembly.turns.get(0)?.data.get(KEY) as ArtifactState | undefined
    assert.ok(data, 'TurnLocation.data 应该有回合定义发布的产物状态')
    assert.equal(data?.cards.size, 1)
    assert.equal(data?.calls.has('call-9'), true)
  })

  test('第三方定义抛异常：快照不打穿，其它定义照常出节点', () => {
    resetDshConversationDefinitions()
    registerDshConversationDefinition({
      kind: 'demo:throws',
      match() {
        throw new Error('boom')
      },
      start() {
        throw new Error('boom')
      },
      update() {
        throw new Error('boom')
      }
    })
    registerDshConversationDefinition({
      kind: 'demo:ok',
      match(event) {
        return event.type === 'tool/call' ? { id: '1', role: 'start' } : null
      },
      start() {
        return { ok: true }
      },
      update({ state }) {
        return state
      }
    })
    const assembly = assembleDshConversation({
      sessionId: 's1',
      messages: [
        { id: 'm-user', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'hi' }] },
        {
          id: 'm-assistant',
          role: 'assistant',
          createdAt: 2,
          segments: [
            { type: 'tool_use', toolCallId: 'c', toolName: 't', input: {}, status: 'running' }
          ]
        }
      ],
      isRunning: true
    })
    assert.equal(assembly.turns.size, 1)
  })

  let failed = 0
  for (const [name, run] of tests) {
    try {
      run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`dsh-conversation-assembler: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
