// T-656 — 终端长任务结束回执（Terminal watch）渲染层契约。
//
// 钉四件事：
//   1. 回执消息可被完整构造、识别、回读（含多行 tail、exitCode、until）；
//   2. 只有 role=user 才被认成回执消息，且不算「真实用户轮」；
//   3. 数组形态 content（文本块）同样能识别；
//   4. 队列按会话分组、同 terminalId 覆盖、取完即清。

import assert from 'node:assert/strict'
import {
  buildTerminalTaskWakeMessage,
  isTerminalTaskWakeMessage,
  parseTerminalTaskWakeMessage,
  TERMINAL_WAKE_PREFIX,
  TERMINAL_WAKE_TRAILER,
  type TerminalTaskEndPayload
} from '../../src/renderer/src/lib/agent/terminal-wake-message'
import { TerminalWakeQueue } from '../../src/renderer/src/lib/agent/terminal-wake-queue'
import { isRealUserTurn } from '../../src/renderer/src/lib/agent/context-compression-display'

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

const payload: TerminalTaskEndPayload = {
  terminalId: 'term-1',
  sessionId: 'sess-1',
  title: 'dev server',
  reason: 'exited',
  exitCode: 0,
  tail: 'line one\n  line two: with colon\nlast',
  until: 'exit',
  at: 1767000000000
}

const built = buildTerminalTaskWakeMessage(payload)
check(built.startsWith(`${TERMINAL_WAKE_PREFIX} dev server`), '构造的消息以统一前缀与标题开头')
check(built.endsWith(TERMINAL_WAKE_TRAILER), '构造的消息以固定尾注结束')

const parsed = parseTerminalTaskWakeMessage(built)
check(parsed !== null, '构造结果必须能被解析')
check(parsed!.terminalId === 'term-1', '回读 terminalId')
check(parsed!.title === 'dev server', '回读 title')
check(parsed!.reason === 'exited', '回读 reason')
check(parsed!.exitCode === 0, '回读 exitCode（0 不能被误判为空）')
check(parsed!.until === 'exit', '回读 until')
check(parsed!.tail === payload.tail, '回读多行 tail，原样保留内部冒号与缩进')

const noExit = parseTerminalTaskWakeMessage(
  buildTerminalTaskWakeMessage({ ...payload, reason: 'idle', exitCode: null, until: 'idle', tail: '' })
)
check(noExit!.exitCode === null, '没有 exitCode 时回读为 null')
check(noExit!.tail === '(no output)', '空输出用占位文案')

check(isTerminalTaskWakeMessage({ role: 'user', content: built } as never), 'role=user 回执被识别')
check(!isTerminalTaskWakeMessage({ role: 'assistant', content: built } as never), 'role=assistant 不认')
check(
  isTerminalTaskWakeMessage({
    role: 'user',
    content: [{ type: 'text', text: built }]
  } as never),
  '数组形态文本块也能识别'
)
check(!isTerminalTaskWakeMessage({ role: 'user', content: '普通用户消息' } as never), '普通用户消息不认')
check(parseTerminalTaskWakeMessage('普通用户消息') === null, '普通消息解析为 null')

check(!isRealUserTurn({ role: 'user', content: built }), '终端回执不算真实用户轮')
check(isRealUserTurn({ role: 'user', content: '我发的' }), '真实用户消息仍算用户轮')

const queue = new TerminalWakeQueue()
check(queue.add({ ...payload, sessionId: null }) === false, '无 sessionId 的回执不进队列')
check(queue.size() === 0, '无 sessionId 不占位')
check(queue.add(payload) === true, '正常回执入队')
check(queue.add({ ...payload, tail: 'newer' }) === true, '同 terminalId 再次入队')
check(queue.countForSession('sess-1') === 1, '同 terminalId 覆盖旧回执')
check(queue.add({ ...payload, terminalId: 'term-2' }) === true, '另一个终端入同一会话')
check(queue.add({ ...payload, sessionId: 'sess-2', terminalId: 'term-3' }) === true, '另一个会话独立分组')
check(queue.countForSession('sess-1') === 2, 'sess-1 两条')
check(queue.sessionIds().sort().join(',') === 'sess-1,sess-2', '会话列表按入队出现')
const first = queue.takeNext('sess-1')
check(first?.terminalId === 'term-1' && first.tail === 'newer', '先入先出且拿到覆盖后的内容')
check(queue.takeNext('sess-1')?.terminalId === 'term-2', '第二条顺序正确')
check(queue.takeNext('sess-1') === undefined, '取完返回 undefined')
check(queue.countForSession('sess-1') === 0, '取空后清掉该会话')
check(queue.size() === 1, '其它会话不受影响')
queue.clear()
check(queue.size() === 0 && queue.sessionIds().length === 0, 'clear 清空全部')

console.log(`✓ terminal-task-wakeup：${checks} 项断言通过`)
