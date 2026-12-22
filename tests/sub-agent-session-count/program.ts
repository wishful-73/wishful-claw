/*
 * T-642 回归：左侧面板「会话 / 项目」行的忙碌判据。
 *
 * 判据来自 `countActiveSubAgentsForSession` —— 纯函数，被丢进
 * `useAgentStore(selector)`，所以必须是稳定标量；同时三件事一件都不能错：
 *   1. 排队中（`isQueued`）也算没跑完（老大 2026-12-14 10:09 定）；
 *   2. 非 live 会话必须读 `sessionSubAgentLiveCache`，否则切走的会话转圈凭空消失；
 *   3. 只数本会话的记录（活桶里混着别的会话是常态）。
 *
 * 纯数据 + 纯函数，不碰 DOM / Electron。
 */

import assert from 'node:assert/strict'

import { countActiveSubAgentsForSession } from '../../src/renderer/src/stores/agent-store/utils/sub-agent-utils'
import type { SubAgentState } from '../../src/renderer/src/stores/agent-store/types'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function subAgent(overrides: Record<string, unknown>): SubAgentState {
  return {
    sessionId: 's1',
    toolUseId: 't1',
    isRunning: false,
    isQueued: false,
    ...overrides
  } as unknown as SubAgentState
}

type State = Parameters<typeof countActiveSubAgentsForSession>[0]

function makeState(overrides: Partial<State> = {}): State {
  return {
    liveSessionId: 's1',
    activeSubAgents: {},
    sessionSubAgentLiveCache: {},
    ...overrides
  }
}

test('live 会话：running + queued 都算，completed 不算', () => {
  const state = makeState({
    activeSubAgents: {
      a: subAgent({ toolUseId: 'a', isRunning: true }),
      b: subAgent({ toolUseId: 'b', isQueued: true }),
      c: subAgent({ toolUseId: 'c' })
    }
  })
  assert.equal(countActiveSubAgentsForSession(state, 's1'), 2)
})

test('live 会话：全跑完 ⇒ 0（左侧转圈该掉）', () => {
  const state = makeState({
    activeSubAgents: {
      a: subAgent({ toolUseId: 'a' }),
      b: subAgent({ toolUseId: 'b' })
    }
  })
  assert.equal(countActiveSubAgentsForSession(state, 's1'), 0)
})

test('非 live 会话：读 sessionSubAgentLiveCache，不看活桶', () => {
  const state = makeState({
    liveSessionId: 's2',
    activeSubAgents: {
      other: subAgent({ toolUseId: 'other', sessionId: 's2', isRunning: true })
    },
    sessionSubAgentLiveCache: {
      s1: {
        active: { a: subAgent({ toolUseId: 'a', sessionId: 's1', isRunning: true }) },
        completed: {}
      }
    }
  })
  assert.equal(countActiveSubAgentsForSession(state, 's1'), 1)
})

test('活桶里混着别的会话的记录 ⇒ 只数本会话', () => {
  const state = makeState({
    activeSubAgents: {
      mine: subAgent({ toolUseId: 'mine', sessionId: 's1', isRunning: true }),
      alien: subAgent({ toolUseId: 'alien', sessionId: 's9', isRunning: true })
    }
  })
  assert.equal(countActiveSubAgentsForSession(state, 's1'), 1)
})

test('live 会话以活桶为准：liveCache 里的陈旧残留不被采用', () => {
  // 切回某会话时 session-slice 会把 liveCache 搬进 activeSubAgents，
  // 所以 live 期间还去读 liveCache 只会让已收敛的记录复活。
  const state = makeState({
    liveSessionId: 's1',
    activeSubAgents: {},
    sessionSubAgentLiveCache: {
      s1: {
        active: { a: subAgent({ toolUseId: 'a', sessionId: 's1', isRunning: true }) },
        completed: {}
      }
    }
  })
  assert.equal(countActiveSubAgentsForSession(state, 's1'), 0)
})

test('空 / 未知会话 ⇒ 0，不炸', () => {
  const state = makeState()
  assert.equal(countActiveSubAgentsForSession(state, null), 0)
  assert.equal(countActiveSubAgentsForSession(state, undefined), 0)
  assert.equal(countActiveSubAgentsForSession(state, ''), 0)
  assert.equal(countActiveSubAgentsForSession(state, 'nope'), 0)
})

test('返回值稳定：同样的 state 连调两次结果相同（selector 不能抖）', () => {
  const state = makeState({
    activeSubAgents: { a: subAgent({ toolUseId: 'a', isRunning: true }) }
  })
  const first = countActiveSubAgentsForSession(state, 's1')
  const second = countActiveSubAgentsForSession(state, 's1')
  assert.equal(first, second)
  assert.equal(first, 1)
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.message : String(error))
  }
}

console.log(`\nsub-agent-session-count: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exit(1)
