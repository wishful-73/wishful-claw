/*
 * T-393 刀 3 回归：`sessions` 服务的最小面。
 *
 * 钉四件事：
 *   1. 投影照 `SessionSummary` 的必填字段走，活动会话记 `retainedBy.mainView = 1`，其余为空；
 *   2. 空标题不写 `title` 键（dsh 语义：host 还没给标题 ≠ 标题是空串），但 `blank` 为真；
 *   3. 签名不变就不通知订阅者 —— 流式帧每帧都换引用，不能让插件跟着按帧重渲染；
 *   4. 最后一个订阅者退订时断开数据源（不能一直挂在 chat store 上）；
 *   5. `scope(id)` 的形状成立 —— 它没功能，但**必须有**：插件在渲染路径上直接调且没 try/catch。
 */

import assert from 'node:assert/strict'

import { createDshSessions, type DshSessionsInput } from '../../src/renderer/src/lib/plugins/dsh-sessions-service'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

interface FakeRow {
  id: string
  title?: string
  updatedAt?: number
  createdAt?: number
}

/** 可以手动推状态的假数据源：记录订阅/退订次数。 */
function fakeSource(initial: { sessions: FakeRow[]; activeSessionId: string | null }) {
  let state = initial
  let sourceSubscribers = 0
  const listeners = new Set<() => void>()
  const input: DshSessionsInput = {
    read: () => state,
    subscribe: (listener) => {
      sourceSubscribers += 1
      listeners.add(listener)
      return () => {
        sourceSubscribers -= 1
        listeners.delete(listener)
      }
    }
  }
  return {
    input,
    push(next: { sessions: FakeRow[]; activeSessionId: string | null }) {
      state = next
      for (const listener of [...listeners]) listener()
    },
    get sourceSubscribers() {
      return sourceSubscribers
    }
  }
}

test('投影：字段照 SessionSummary，活动会话记 mainView，running 不编', () => {
  const source = fakeSource({
    sessions: [
      { id: 's1', title: '  第一个会话  ', updatedAt: 42 },
      { id: 's2', title: '', createdAt: 7 }
    ],
    activeSessionId: 's2'
  })
  const state = createDshSessions(source.input).list.getSnapshot()

  assert.deepEqual(state.ids, ['s1', 's2'])
  assert.equal(state.phase, 'ready')
  assert.deepEqual(state.projectionsBySession, {})

  const first = state.byId.s1
  assert.equal(first.title, '第一个会话', '标题要去掉首尾空白')
  assert.equal(first.displayTitle, '第一个会话')
  assert.equal(first.blank, false)
  assert.equal(first.updatedAt, 42)
  assert.equal(first.running, false)
  assert.deepEqual(first.retainedBy, {}, '不是活动会话就不该记 mainView')

  const second = state.byId.s2
  assert.equal('title' in second, false, '空标题不该写成空串键')
  assert.equal(second.displayTitle, 's2', '没标题时回落到 id')
  assert.equal(second.blank, true)
  assert.equal(second.updatedAt, 7, '没有 updatedAt 时回落 createdAt')
  assert.deepEqual(second.retainedBy, { mainView: 1 })
})

test('空 store：ids 空、phase 仍是 ready（「真的没有会话」而不是「还在加载」）', () => {
  const source = fakeSource({ sessions: [], activeSessionId: null })
  const state = createDshSessions(source.input).list.getSnapshot()
  assert.deepEqual(state.ids, [])
  assert.deepEqual(state.byId, {})
  assert.equal(state.phase, 'ready')
})

test('签名不变不通知；标题变了通知一次', () => {
  const source = fakeSource({ sessions: [{ id: 's1', title: 'a', updatedAt: 1 }], activeSessionId: 's1' })
  const list = createDshSessions(source.input).list
  let notified = 0
  const off = list.subscribe(() => {
    notified += 1
  })
  assert.equal(notified, 0, '订阅本身不该算一次变化')

  // 流式帧：数组换了引用、字段没变 —— 不能通知。
  source.push({ sessions: [{ id: 's1', title: 'a', updatedAt: 1 }], activeSessionId: 's1' })
  assert.equal(notified, 0)

  source.push({ sessions: [{ id: 's1', title: 'a2', updatedAt: 1 }], activeSessionId: 's1' })
  assert.equal(notified, 1)
  assert.equal(list.getSnapshot().byId.s1.displayTitle, 'a2')

  // 只换活动会话也算变化（插件的「当前会话」判断靠它）。
  source.push({ sessions: [{ id: 's1', title: 'a2', updatedAt: 1 }], activeSessionId: null })
  assert.equal(notified, 2)
  assert.deepEqual(list.getSnapshot().byId.s1.retainedBy, {})

  off()
})

test('退订到底才断开数据源，未退订的订阅者仍能收到', () => {
  const source = fakeSource({ sessions: [{ id: 's1', title: 'a', updatedAt: 1 }], activeSessionId: null })
  const list = createDshSessions(source.input).list
  let a = 0
  let b = 0
  const offA = list.subscribe(() => {
    a += 1
  })
  const offB = list.subscribe(() => {
    b += 1
  })
  assert.equal(source.sourceSubscribers, 1, '两个订阅者只挂一次数据源')

  offA()
  assert.equal(source.sourceSubscribers, 1, '还有人在听，不能断源')
  source.push({ sessions: [{ id: 's1', title: 'b', updatedAt: 1 }], activeSessionId: null })
  assert.equal(b, 1)
  assert.equal(a, 0, '已退订的收不到')

  offB()
  assert.equal(source.sourceSubscribers, 0, '最后一个退了就要断源，不能一直挂在 chat store 上')
})

test('scope(id)：身份对得上、get 恒 undefined（没有会话级服务，但形状不能缺）', () => {
  const source = fakeSource({ sessions: [], activeSessionId: null })
  const sessions = createDshSessions(source.input)

  const actx = sessions.scope('s1')
  assert.equal(actx.sessionId, 's1')
  assert.equal(typeof actx.get, 'function', 'actx.get 是插件拿会话级服务的唯一入口')
  assert.equal(actx.get('conversation'), undefined, '没有 conversation 服务就如实给 undefined，让插件走空分支')
  assert.equal(sessions.scope('s2').sessionId, 's2')
  assert.notEqual(sessions.scope('s1'), actx, '每次都是新的会话 ctx，不能把上一个会话的身份带出去')
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.stack : error)
  }
}

console.log(`\n${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exit(1)
