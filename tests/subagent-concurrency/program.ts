/**
 * S-191：并发后台子 agent 的卡片状态收敛契约。
 *
 * 这里钉的是**状态机契约**，不是「代码现在返回什么」：
 *  1. 起新一轮（子1 完成 → 唤醒 hook 给空闲主会话 sendMessage）时，
 *     resetLiveSessionExecution 只能清**已经结束**的子 agent；仍在跑 / 排队的兄弟必须
 *     原地保留，且保留集要写回 live 缓存 —— 否则紧随其后的 switchToolCallSession
 *     会从刚被清空的缓存恢复出一个空表，兄弟们的 sub_agent_end 就找不到收敛目标。
 *  2. sub_agent_end 必须幂等：找不到卡片就用事件自带的信息补一条终态记录，绝不静默丢弃。
 *  3. Worker 断连时仍在跑 / 排队的卡片必须收敛为 aborted，不能永挂「工作中」。
 *
 * 三条里任何一条被改回去，表现都是「同时跑多个子 agent，只有一个能正常收尾」——
 * 从现象回溯到 store 很贵，所以在这里钉死。
 *
 * T-654 追加两条回归：Task 统一后台后新事件不再带 input.background，后台 / 内联
 * 由事件上的 isBackground 显式声明；缺了这个标记，sub_agent_end 不会挂上回收唤醒，
 * 主会话收轮后就永远叫不醒。
 */

import type { UnifiedMessage } from '../../src/renderer/src/lib/api/types'
import type { SubAgentEvent } from '../../src/renderer/src/lib/agent/sub-agents/types'
import { encodeMessagePackPayload } from '../../src/shared/messagepack/binary-ipc'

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

function userMessage(toolUseId: string): UnifiedMessage {
  return {
    id: `msg-${toolUseId}`,
    role: 'user',
    content: `run ${toolUseId}`,
    createdAt: 0
  } as UnifiedMessage
}

function startEvent(toolUseId: string, name = 'code-reviewer'): SubAgentEvent {
  return {
    type: 'sub_agent_start',
    subAgentName: name,
    toolUseId,
    input: { description: `task ${toolUseId}`, prompt: `run ${toolUseId}`, background: true },
    promptMessage: userMessage(toolUseId)
  }
}

function queuedEvent(toolUseId: string, name = 'code-reviewer'): SubAgentEvent {
  return {
    type: 'sub_agent_queued',
    subAgentName: name,
    toolUseId,
    input: { description: `task ${toolUseId}`, prompt: `run ${toolUseId}`, background: true }
  }
}

function endEvent(toolUseId: string, name = 'code-reviewer'): SubAgentEvent {
  return {
    type: 'sub_agent_end',
    subAgentName: name,
    toolUseId,
    result: {
      success: true,
      output: `report for ${toolUseId}`,
      reportSubmitted: true,
      toolCallCount: 2,
      iterations: 3,
      endReason: 'completed',
      usage: { inputTokens: 10, outputTokens: 20 }
    }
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
  const headStub = { appendChild: () => undefined }
  g.window = {
    electron: {
      ipcRenderer: {
        invoke: async (channel: string) => {
          // chat-store 加载后会触发 agent-store 历史 hydration，走 MessagePack 桥读索引；
          // 给一个空索引，避免 undefined 进 decodeMessagePackPayload 产生告警噪音。
          if (channel.includes('agent-history:index')) {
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
      workerRequest: async () => ({ started: false }),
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

  const resetStore = (liveSessionId: string | null): void => {
    useAgentStore.setState({
      liveSessionId,
      activeSubAgents: {},
      completedSubAgents: {},
      subAgentHistory: [],
      sessionSubAgentLiveCache: {},
      sessionSubAgentSummaries: {},
      sessionToolCallsCache: {}
    })
  }

  // ── 场景 1：并发三个后台子 agent，子1 返回后起新一轮 ──
  // 对应故障现场：唤醒 hook 收到子1 的完成回调 → 给空闲主会话 sendMessage →
  // chat-store 起 run 前调 resetLiveSessionExecution + switchToolCallSession。
  resetStore('s1')
  useAgentStore.getState().handleSubAgentEvent(startEvent('toolu_1'), 's1')
  useAgentStore.getState().handleSubAgentEvent(startEvent('toolu_2'), 's1')
  useAgentStore.getState().handleSubAgentEvent(startEvent('toolu_3'), 's1')
  assert(
    Boolean(useAgentStore.getState().activeSubAgents['toolu_2']?.isRunning),
    '并发三个后台子 agent 全部处于运行中'
  )

  useAgentStore.getState().handleSubAgentEvent(endEvent('toolu_1'), 's1')
  const afterEnd1 = useAgentStore.getState()
  assert(!afterEnd1.activeSubAgents['toolu_1'], '子1 结束后离开 active 表')
  assert(Boolean(afterEnd1.activeSubAgents['toolu_2']?.isRunning), '子1 结束不影响子2 的运行态')

  useAgentStore.getState().resetLiveSessionExecution('s1')
  const afterReset = useAgentStore.getState()
  assert(!afterReset.activeSubAgents['toolu_1'], '起新一轮仍清掉已结束的子1（原语义保持）')
  assert(Boolean(afterReset.activeSubAgents['toolu_2']), '起新一轮不得清掉仍在跑的子2')
  assert(Boolean(afterReset.activeSubAgents['toolu_3']), '起新一轮不得清掉仍在跑的子3')
  assert(
    Boolean(afterReset.sessionSubAgentLiveCache['s1']?.active['toolu_2']),
    'live 缓存里写回的是保留集，而不是空表'
  )

  useAgentStore.getState().switchToolCallSession(null, 's1')
  const afterSwitch = useAgentStore.getState()
  assert(Boolean(afterSwitch.activeSubAgents['toolu_2']), 'switchToolCallSession 恢复保留集而非空表')
  assert(Boolean(afterSwitch.activeSubAgents['toolu_3']), 'switchToolCallSession 恢复保留集（子3）')

  useAgentStore.getState().handleSubAgentEvent(endEvent('toolu_2', 'reviewer-a'), 's1')
  useAgentStore.getState().handleSubAgentEvent(endEvent('toolu_3', 'reviewer-b'), 's1')
  const settled = useAgentStore.getState()
  assertEqual(settled.completedSubAgents['toolu_2']?.endReason, 'completed', '子2 正常收敛')
  assertEqual(settled.completedSubAgents['toolu_3']?.endReason, 'completed', '子3 正常收敛')
  assertEqual(settled.completedSubAgents['toolu_2']?.isRunning, false, '子2 卡片不再停在「工作中」')
  assertEqual(settled.completedSubAgents['toolu_3']?.isRunning, false, '子3 卡片不再停在「工作中」')
  assertEqual(
    settled.subAgentHistory.find((h) => h.toolUseId === 'toolu_3')?.isRunning,
    false,
    '历史快照里的子3 同步收敛'
  )

  // ── 场景 2：终态事件到达时 live map 里没有对应卡片 ──
  // 覆盖「状态被清 / 刷新 / 重连后 activeSubAgents 为空」。
  resetStore('s2')
  useAgentStore.getState().handleSubAgentEvent(endEvent('toolu_9', 'background-reviewer'), 's2')
  const orphan = useAgentStore.getState()
  assertEqual(orphan.completedSubAgents['toolu_9']?.isRunning, false, '无 start 的终态事件不丢弃')
  assertEqual(
    orphan.completedSubAgents['toolu_9']?.name,
    'background-reviewer',
    '用事件自带的子 agent 名补出卡片'
  )
  assertEqual(orphan.completedSubAgents['toolu_9']?.reportStatus, 'submitted', '报告状态取自事件')
  assert(
    Boolean(orphan.subAgentHistory.find((h) => h.toolUseId === 'toolu_9')),
    '补出的终态记录同时落进历史'
  )

  // ── 场景 3：Worker 断连，仍在跑 / 排队的卡片收敛 ──
  resetStore('s3')
  useAgentStore.getState().handleSubAgentEvent(startEvent('c0'), 's3')
  useAgentStore.getState().handleSubAgentEvent(endEvent('c0'), 's3')
  useAgentStore.getState().handleSubAgentEvent(startEvent('c1'), 's3')
  useAgentStore.getState().handleSubAgentEvent(startEvent('c2'), 's3')
  useAgentStore.getState().handleSubAgentEvent(queuedEvent('c3'), 's3')

  useAgentStore.getState().abortOrphanedSubAgents()
  const aborted = useAgentStore.getState()
  assertEqual(aborted.completedSubAgents['c1']?.endReason, 'aborted', '运行中的卡片收敛为 aborted')
  assertEqual(aborted.completedSubAgents['c2']?.endReason, 'aborted', '运行中的卡片收敛为 aborted（子2）')
  assertEqual(aborted.completedSubAgents['c3']?.endReason, 'aborted', '排队中的卡片同样收敛')
  assertEqual(aborted.completedSubAgents['c1']?.isRunning, false, '收敛后不再显示「工作中」')
  assert(!aborted.activeSubAgents['c1'], '收敛后离开 active 表')
  assert(!aborted.activeSubAgents['c3'], '排队项收敛后也离开 active 表')
  assertEqual(aborted.completedSubAgents['c0']?.endReason, 'completed', '已正常结束的卡片不被改写')

  // ── 场景 4：T-654 新 Task 事件没有 input.background，靠 isBackground 声明后台 ──
  const { adaptSubAgentEvent } = await import(
    '../../src/renderer/src/stores/chat-store/adapt-sub-agent-event'
  )

  resetStore('s4')
  const queuedWire = adaptSubAgentEvent({
    type: 'sub_agent_queued',
    subAgentName: 'custom',
    toolUseId: 'toolu_bg',
    input: { description: 'task bg', prompt: 'run it' },
    isBackground: true
  })
  assert(
    queuedWire?.type === 'sub_agent_queued' && queuedWire.isBackground === true,
    '新 queued 事件：无 input.background，isBackground 透传到 SubAgentEvent'
  )
  assert(
    queuedWire?.type === 'sub_agent_queued' && !('background' in queuedWire.input),
    '新 Task queued 事件入参不含 background 字段'
  )
  if (queuedWire) useAgentStore.getState().handleSubAgentEvent(queuedWire, 's4')
  assertEqual(
    useAgentStore.getState().activeSubAgents['toolu_bg']?.isBackground,
    true,
    'queued 卡片建立时带上 isBackground'
  )

  const startWire = adaptSubAgentEvent({
    type: 'sub_agent_start',
    subAgentName: 'custom',
    toolUseId: 'toolu_bg',
    input: { description: 'task bg', prompt: 'run it' },
    isBackground: true
  })
  assert(
    startWire?.type === 'sub_agent_start' && startWire.isBackground === true,
    '新 start 事件：无 input.background，isBackground 透传到 SubAgentEvent'
  )
  assert(
    startWire?.type === 'sub_agent_start' && !('background' in startWire.input),
    '新 Task start 事件入参不含 background 字段'
  )
  if (startWire) useAgentStore.getState().handleSubAgentEvent(startWire, 's4')
  const bgCard = useAgentStore.getState().activeSubAgents['toolu_bg']
  assertEqual(bgCard?.isRunning, true, 'sub_agent_start 后卡片转为运行中')
  assertEqual(bgCard?.isBackground, true, 'sub_agent_start 后卡片 isBackground=true')

  // 排队卡片转运行时要更新 isBackground：旧 queued 事件无标记、start 事件带标记。
  const queuedUnmarked = adaptSubAgentEvent({
    type: 'sub_agent_queued',
    subAgentName: 'custom',
    toolUseId: 'toolu_upgrade',
    input: { prompt: 'run it' }
  })
  if (queuedUnmarked) useAgentStore.getState().handleSubAgentEvent(queuedUnmarked, 's4')
  assert(
    useAgentStore.getState().activeSubAgents['toolu_upgrade']?.isBackground !== true,
    '无标记的排队卡不预置 isBackground'
  )
  const startUpgrade = adaptSubAgentEvent({
    type: 'sub_agent_start',
    subAgentName: 'custom',
    toolUseId: 'toolu_upgrade',
    input: { prompt: 'run it' },
    isBackground: true
  })
  if (startUpgrade) useAgentStore.getState().handleSubAgentEvent(startUpgrade, 's4')
  assertEqual(
    useAgentStore.getState().activeSubAgents['toolu_upgrade']?.isBackground,
    true,
    '排队卡片转运行中时更新 isBackground'
  )

  // 旧 Worker 兼容 + 内联对照。
  const legacyFallback = adaptSubAgentEvent({
    type: 'sub_agent_start',
    subAgentName: 'custom',
    toolUseId: 'toolu_legacy_bg',
    input: { prompt: 'run it', background: true }
  })
  if (legacyFallback) useAgentStore.getState().handleSubAgentEvent(legacyFallback, 's4')
  assertEqual(
    useAgentStore.getState().activeSubAgents['toolu_legacy_bg']?.isBackground,
    true,
    '旧事件无 isBackground 时回退读 input.background'
  )
  const inlineStart = adaptSubAgentEvent({
    type: 'sub_agent_start',
    subAgentName: 'custom',
    toolUseId: 'toolu_inline',
    input: { prompt: 'run it' },
    isBackground: false
  })
  if (inlineStart) useAgentStore.getState().handleSubAgentEvent(inlineStart, 's4')
  assert(
    useAgentStore.getState().activeSubAgents['toolu_inline']?.isBackground !== true,
    'isBackground=false（Goal 内部内联）不按后台标记'
  )

  // ── 场景 5：T-654 唤醒链 —— 无 input.background + isBackground:true 的 start/end 触发回收 ──
  const { useChatStore } = await import('../../src/renderer/src/stores/chat-store')
  const { backgroundSubAgentCompletions } = await import(
    '../../src/renderer/src/lib/agent/sub-agents/background-events'
  )
  type ChatEnvelope = Parameters<ReturnType<typeof useChatStore.getState>['handleEnvelope']>[0]
  const sendEnvelope = (sessionId: string, runId: string, events: Array<Record<string, unknown>>): void => {
    useChatStore.getState().handleEnvelope({ runId, sessionId, events } as unknown as ChatEnvelope)
  }

  resetStore('s5')
  const wakes: Array<{ sessionId: string; toolUseId: string }> = []
  const unsubscribeWake = backgroundSubAgentCompletions.on((completion) => {
    wakes.push({ sessionId: completion.sessionId, toolUseId: completion.toolUseId })
  })
  try {
    sendEnvelope('s5', 'run-wake', [
      {
        type: 'sub_agent_start',
        subAgentName: 'custom',
        toolUseId: 'toolu_wake',
        input: { description: 'task', prompt: 'run it' },
        isBackground: true
      },
      {
        type: 'sub_agent_end',
        subAgentName: 'custom',
        toolUseId: 'toolu_wake',
        result: {
          success: true,
          output: 'report for toolu_wake',
          reportSubmitted: true,
          toolCallCount: 1,
          iterations: 1,
          stopReason: 'completed'
        }
      }
    ])
  } finally {
    unsubscribeWake()
  }
  assertEqual(wakes.length, 1, '后台子 agent 结束触发一次 backgroundSubAgentCompletions 唤醒')
  assertEqual(wakes[0]?.toolUseId, 'toolu_wake', '唤醒事件关联正确的子 agent')
  assertEqual(wakes[0]?.sessionId, 's5', '唤醒事件带 sessionId')
  assertEqual(
    useAgentStore.getState().completedSubAgents['toolu_wake']?.endReason,
    'completed',
    '唤醒事件之后卡片仍正确收敛'
  )

  const inlineWakes: string[] = []
  const unsubscribeInline = backgroundSubAgentCompletions.on((completion) => {
    inlineWakes.push(completion.toolUseId)
  })
  try {
    sendEnvelope('s5', 'run-inline', [
      {
        type: 'sub_agent_start',
        subAgentName: 'custom',
        toolUseId: 'toolu_inline_wake',
        input: { prompt: 'run it' },
        isBackground: false
      },
      {
        type: 'sub_agent_end',
        subAgentName: 'custom',
        toolUseId: 'toolu_inline_wake',
        result: {
          success: true,
          output: 'inline report',
          reportSubmitted: true,
          toolCallCount: 1,
          iterations: 1,
          stopReason: 'completed'
        }
      }
    ])
  } finally {
    unsubscribeInline()
  }
  assertEqual(inlineWakes.length, 0, '内联子 agent 结束不触发后台唤醒')

  console.log(`subagent-concurrency: ${passed} 断言通过, ${failed} 失败`)
  // 依赖图里有常驻定时器（ipc 重连 / runtime-sync 看门狗），不显式退出会吊住事件循环。
  process.exit(failed > 0 ? 1 : 0)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
