/**
 * T-684：事件按 run 归属 + 停止按钮不再静默空转。
 *
 * 现场：点「停止」→ 终端长任务回执唤醒新一轮 → 模型上限重试，三件事撞一起。
 * 钉住的契约：
 *   1. 当前 run 在跑（streamingMessages[S] = R2）时，旧 run R1 迟到的
 *      request_retry 不得置 runningSessions / sessionRequestRetryState；
 *   2. 旧 run 迟到的 loop_end / error 不得删 R2 的 streamingMessages、
 *      也不得清 R2 的 retry 状态；
 *   3. streamingMessages 为空时，迟到的 request_retry 同样不得把
 *      runningSessions 置成 'retrying'（旧 run 不会再送来配对的收尾事件）；
 *   4. cancelStream：streamingMessages 为空但 runningSessions / retry 状态还残留时，
 *      不静默早退 —— 不调 agent/cancel，但清理残留状态并解冻队列；
 *   5. 当前 run 自己的 request_retry / loop_end 行为不变；
 *   6. 兼容：envelope.runId 缺失的旧式调用按原逻辑走；后台子 agent 事件
 *      （S-180 / T-654）可以活得比父 run 长，不按父 run 的 runId 归属丢弃。
 */

import type { Session } from '../../src/renderer/src/stores/chat-store/types'

let passed = 0
let failed = 0

function assert(condition: boolean, label: string): void {
  if (condition) {
    passed += 1
  } else {
    failed += 1
    console.error(`  FAIL: ${label}`)
  }
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual === expected) {
    passed += 1
  } else {
    failed += 1
    console.error(
      `  FAIL: ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`
    )
  }
}

async function main(): Promise<void> {
  // store 的静态依赖链会经 ipc-client / agent-runtime-sync 拿 window.electron，
  // node 下没有；persist 中间件要 localStorage；chat-store 的静态链还会拉起 sonner
  // （注入 CSS 时要 document）。垫空壳只为让模块图能加载。
  const g = globalThis as unknown as {
    window: unknown
    localStorage: unknown
    document: unknown
  }
  const workerRequests: Array<{ channel: string; payload: unknown }> = []
  const headStub = { appendChild: () => undefined }
  g.window = {
    electron: {
      ipcRenderer: {
        invoke: async (channel: string) => {
          // chat-store 加载后会触发 agent-store 历史 hydration，走 MessagePack 桥读索引；
          // 给一个空索引，避免 undefined 进 decodeMessagePackPayload 产生告警噪音。
          if (channel.includes('agent-history:index')) {
            const { encodeMessagePackPayload } = await import(
              '../../src/shared/messagepack/binary-ipc'
            )
            return encodeMessagePackPayload({ total: 0, sessions: [] })
          }
          return undefined
        },
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    },
    api: {
      invoke: async () => undefined,
      workerRequest: async (channel: string, payload?: unknown) => {
        workerRequests.push({ channel, payload })
        if (channel === 'db/initialize') {
          return { success: true, dbPath: ':memory:', error: null }
        }
        if (channel === 'agent/cancel') {
          return { cancelled: true }
        }
        return { success: true }
      },
      dbMessagesUpsert: async () => undefined,
      dbUpdateSession: async () => undefined,
      dbDeleteMessage: async () => undefined,
      dbCreateSession: async () => undefined,
      listSessions: async () => []
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined
    })
  }
  g.localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined
  }
  g.document = {
    hasFocus: () => true,
    visibilityState: 'visible',
    head: headStub,
    body: { appendChild: () => undefined },
    createElement: () => ({ setAttribute: () => undefined, appendChild: () => undefined, textContent: '' }),
    createTextNode: (text: string) => ({ textContent: text }),
    getElementsByTagName: () => [headStub],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  }

  const { useAgentStore } = await import('../../src/renderer/src/stores/agent-store')
  const { useChatStore } = await import('../../src/renderer/src/stores/chat-store')
  const chatActions = await import('../../src/renderer/src/hooks/use-chat-actions')

  type ChatEnvelope = Parameters<ReturnType<typeof useChatStore.getState>['handleEnvelope']>[0]

  const S = 'sess-attr'
  const R1 = 'wc-agent-old-run'
  const R2 = 'wc-agent-current-run'

  const resetStores = (): void => {
    useChatStore.setState({
      activeSessionId: S,
      sessions: [
        {
          id: S,
          title: 'T-684',
          messages: [],
          createdAt: 0,
          updatedAt: 0
        } as unknown as Session
      ],
      streamingMessages: {},
      streamingMessageId: null,
      lastRunEnds: {}
    })
    useAgentStore.setState({
      liveSessionId: S,
      runningSessions: {},
      sessionRequestRetryState: {},
      pendingToolCalls: [],
      executedToolCalls: [],
      activeSubAgents: {},
      completedSubAgents: {},
      subAgentHistory: [],
      sessionSubAgentLiveCache: {},
      sessionSubAgentSummaries: {},
      sessionToolCallsCache: {}
    })
    workerRequests.length = 0
  }

  const sendEnvelope = (
    runId: string | undefined,
    events: Array<Record<string, unknown>>,
    sessionId = S
  ): void => {
    const envelope = { ...(runId !== undefined ? { runId } : {}), sessionId, events }
    useChatStore.getState().handleEnvelope(envelope as unknown as ChatEnvelope)
  }

  const retryEvent = (attempt = 1): Record<string, unknown> => ({
    type: 'request_retry',
    attempt,
    maxAttempts: 3,
    delayMs: 500,
    statusCode: 429,
    reason: 'rate_limit'
  })

  // ── 场景 1：R2 在跑，旧 run R1 迟到的 request_retry 不改状态 ──
  resetStores()
  useChatStore.setState({ streamingMessages: { [S]: R2 } })
  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  sendEnvelope(R1, [retryEvent()])
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S],
    undefined,
    '旧 run R1 的 request_retry 不写 sessionRequestRetryState'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'running',
    '旧 run R1 的 request_retry 不把 runningSessions 改成 retrying'
  )

  // ── 场景 2：R2 在重试中，旧 run R1 迟到的 loop_end / error 不破坏 R2 状态 ──
  resetStores()
  useChatStore.setState({ streamingMessages: { [S]: R2 } })
  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  sendEnvelope(R2, [retryEvent()])
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S]?.attempt,
    1,
    'R2 自己的 request_retry 写入重试状态'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'retrying',
    'R2 重试时 runningSessions 为 retrying'
  )

  sendEnvelope(R1, [{ type: 'loop_end', reason: 'aborted' }])
  assertEqual(
    useChatStore.getState().streamingMessages[S],
    R2,
    '旧 run R1 的 loop_end 不删 R2 的 streamingMessages'
  )
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S]?.attempt,
    1,
    '旧 run R1 的 loop_end 不清 R2 的 retry 状态'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'retrying',
    '旧 run R1 的 loop_end 不改 R2 的 runningSessions'
  )
  assertEqual(
    useChatStore.getState().lastRunEnds[S],
    undefined,
    '旧 run R1 的 loop_end 不写当前会话的 lastRunEnds'
  )

  sendEnvelope(R1, [{ type: 'error', message: 'old run failed', errorType: 'http', statusCode: 500 }])
  assertEqual(
    useChatStore.getState().streamingMessages[S],
    R2,
    '旧 run R1 的 error 不删 R2 的 streamingMessages'
  )
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S]?.attempt,
    1,
    '旧 run R1 的 error 不清 R2 的 retry 状态'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'retrying',
    '旧 run R1 的 error 不改 R2 的 runningSessions'
  )

  // ── 场景 3：没有跟踪中的 run 时，迟到的 request_retry 不得置 retrying ──
  resetStores()
  assertEqual(useChatStore.getState().streamingMessages[S], undefined, '前置：streamingMessages 为空')
  sendEnvelope(R1, [retryEvent()])
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    undefined,
    'streamingMessages 为空时迟到 request_retry 不置 runningSessions=retrying'
  )
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S],
    undefined,
    'streamingMessages 为空时迟到 request_retry 不写 retry 状态'
  )

  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  sendEnvelope(R1, [retryEvent()])
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'running',
    'streamingMessages 为空时已有 running 状态不被迟到 request_retry 改成 retrying'
  )

  // 兼容：envelope.runId 缺失的旧式调用按原逻辑走。
  resetStores()
  sendEnvelope(undefined, [retryEvent()])
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'retrying',
    'envelope.runId 缺失的旧式 request_retry 保持原逻辑'
  )

  // ── 场景 4：cancelStream 在无 runId 但状态残留时清理并解冻队列 ──
  resetStores()
  useAgentStore.setState({
    runningSessions: { [S]: 'retrying' },
    sessionRequestRetryState: {
      [S]: { attempt: 1, maxAttempts: 3, delayMs: 500, statusCode: 429, reason: 'rate_limit' }
    }
  })
  useChatStore.setState({ streamingMessageId: R2 })
  chatActions.enqueuePendingSessionMessage({ text: 'queued after stop', sessionId: S }, S)
  chatActions.pausePendingSessionDispatch(S)
  assertEqual(chatActions.isPendingSessionDispatchPaused(S), true, '前置：队列已冻结')
  await useChatStore.getState().cancelStream(S)
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S],
    undefined,
    'cancelStream：残留 retry 状态被清'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    undefined,
    'cancelStream：残留 runningSessions 被清'
  )
  assertEqual(
    useChatStore.getState().streamingMessageId,
    null,
    'cancelStream：streamingMessageId 复位'
  )
  assertEqual(
    chatActions.isPendingSessionDispatchPaused(S),
    false,
    'cancelStream：解冻队列，发消息 / 立即插入不再被挡'
  )
  assertEqual(
    workerRequests.filter((r) => r.channel === 'agent/cancel').length,
    0,
    'cancelStream：无 runId 时不调 agent/cancel'
  )
  chatActions.clearPendingSessionMessages(S)

  // 真正空闲（无 runId 且无活跃状态）保持原早退。
  resetStores()
  useAgentStore.setState({ runningSessions: { [S]: 'completed' } })
  await useChatStore.getState().cancelStream(S)
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'completed',
    '真正空闲时 cancelStream 仍直接早退，不做清理'
  )

  // 有 runId 时行为不变：照旧发 agent/cancel 并清理。
  resetStores()
  useChatStore.setState({ streamingMessages: { [S]: R2 } })
  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  await useChatStore.getState().cancelStream(S)
  assert(
    workerRequests.some(
      (r) => r.channel === 'agent/cancel' && (r.payload as { runId?: string } | undefined)?.runId === R2
    ),
    '有 runId 时照旧发 agent/cancel（runId=R2）'
  )
  assertEqual(
    useChatStore.getState().streamingMessages[S],
    undefined,
    '有 runId 时清理 streamingMessages'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    undefined,
    '有 runId 时清理 runningSessions'
  )

  // ── 场景 5：当前 run R2 自己的 request_retry / loop_end 行为不变 ──
  resetStores()
  useChatStore.setState({ streamingMessages: { [S]: R2 } })
  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  sendEnvelope(R2, [retryEvent(2)])
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S]?.attempt,
    2,
    'R2 自己的 request_retry 正常写入'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    'retrying',
    'R2 自己的 request_retry 正常置 retrying'
  )
  sendEnvelope(R2, [{ type: 'loop_end', reason: 'completed' }])
  assertEqual(
    useChatStore.getState().streamingMessages[S],
    undefined,
    'R2 自己的 loop_end 正常删 streamingMessages'
  )
  assertEqual(
    useAgentStore.getState().sessionRequestRetryState[S],
    undefined,
    'R2 自己的 loop_end 正常清 retry 状态'
  )
  assertEqual(
    useAgentStore.getState().runningSessions[S],
    undefined,
    'R2 自己的 loop_end 正常清 runningSessions'
  )

  // ── 场景 6：后台子 agent 的收尾事件不被父 run 归属守卫丢弃 ──
  resetStores()
  useChatStore.setState({ streamingMessages: { [S]: R2 } })
  useAgentStore.setState({ runningSessions: { [S]: 'running' } })
  sendEnvelope(R1, [
    {
      type: 'sub_agent_start',
      subAgentName: 'custom',
      toolUseId: 'toolu_old_run_bg',
      input: { description: 'bg task', prompt: 'run it' },
      isBackground: true
    },
    {
      type: 'sub_agent_end',
      subAgentName: 'custom',
      toolUseId: 'toolu_old_run_bg',
      result: {
        success: true,
        output: 'report',
        reportSubmitted: true,
        toolCallCount: 1,
        iterations: 1,
        stopReason: 'completed'
      }
    }
  ])
  assertEqual(
    useAgentStore.getState().completedSubAgents['toolu_old_run_bg']?.endReason,
    'completed',
    '旧 run 发来的后台子 agent 收尾事件仍由 agent-store 收敛'
  )

  console.log(`chat-run-attribution: ${passed} 断言通过, ${failed} 失败`)
  // 依赖图里有常驻定时器（ipc 重连 / runtime-sync 看门狗），不显式退出会吊住事件循环。
  process.exit(failed > 0 ? 1 : 0)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
