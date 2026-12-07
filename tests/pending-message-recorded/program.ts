/*
 * T-593 回归：「从渠道发来的消息，聊天窗里看不到那个提问」。
 *
 * 根因不在渲染层，而在 store 的忙分支：会话正在跑的时候，`sendMessage` 只把消息塞进
 * 内存队列、**根本不碰会话**。用户于是看到一个提问石沉大海 —— 渠道会话尤其明显，
 * 人不在机器前，只看到手机那头没反应。
 *
 * 修法是两步，两个都得钉住，少一个都不成立：
 *   1. 入队**之前**先把 user 气泡落进会话（`recordUserMessageForQueuedTurn`），
 *      并按普通发送同一条路落库；
 *   2. 出队时带上 `recordedUserMessageId`，`sendMessage` 不再 `beginUserTurn` 插
 *      第二条 —— 否则一个提问会变成两个气泡。
 *
 * 这层是源码闸：判据都在 `chat-store/index.ts` 的分支与 `use-chat-actions.ts` 的派发里，
 * 纯函数化要拖出整个 zustand store 与 IPC 环境，成本远高于收益（同 `tests/data-dir`）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 产物在 tests/pending-message-recorded/out/program.cjs —— 回仓库根要三级
const ROOT = join(__dirname, '..', '..', '..')
const STORE = readFileSync(join(ROOT, 'src', 'renderer', 'src', 'stores', 'chat-store', 'index.ts'), 'utf8')
const SLICE = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'stores', 'chat-store', 'session-slice.ts'),
  'utf8'
)
const ACTIONS = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'hooks', 'use-chat-actions.ts'),
  'utf8'
)

let checks = 0
function check(condition: boolean, description: string): void {
  assert.ok(condition, description)
  checks++
}

// —— 1. 忙分支必须先落地再入队 ——
const busyBranch = STORE.slice(
  STORE.indexOf('if (state.streamingMessages[sessionId])'),
  STORE.indexOf('const now = Date.now()', STORE.indexOf('if (state.streamingMessages[sessionId])'))
)
check(busyBranch.length > 0, '找不到 `sendMessage` 的忙分支 —— 结构变了，本闸需要跟着改')
check(
  busyBranch.includes('recordUserMessageForQueuedTurn'),
  '忙分支必须先把用户消息记进会话（T-593 的根因就是这里只入队、不碰会话）'
)
// 注意：仓库文件是 CRLF，带 `\n` 的 `indexOf` 会返回 -1（比任何位置都小，于是「顺序」断言
// 假绿）。这里统一用正则取位置，换行风格无关。
function at(source: string, pattern: RegExp): number {
  const match = pattern.exec(source)
  return match ? match.index : Number.POSITIVE_INFINITY
}

check(
  at(busyBranch, /recordUserMessageForQueuedTurn\(sessionId/) <
    at(busyBranch, /enqueuePendingSessionMessage\(/),
  '顺序不能反：先落会话，再入队 —— 反过来会出现「队列里有、聊天窗没有」的窗口期'
)
check(
  busyBranch.includes('dbUpsertMessage'),
  '记进会话的同时必须落库，否则重启后那条提问消失'
)
check(
  busyBranch.includes('markPendingSessionMessageRecorded'),
  '入队后必须给这条打「已记录」标记，出队才知道不用再插'
)

// —— 2. 出队按标记分流 ——
check(
  ACTIONS.includes('runQueuedMessageWithRecordedTurn'),
  '出队路径必须按 transcriptMessageId 分流到「已记录」那条，而不是一律 sendMessage'
)
check(
  /item\.transcriptMessageId[\s\S]{0,200}runQueuedMessageWithRecordedTurn/.test(ACTIONS),
  '分流判据必须是 transcriptMessageId'
)

// —— 3. 带标记时 sendMessage 不许再插 user、不许再 upsert ——
const recordedGuard = STORE.slice(
  STORE.indexOf('const recordedUser ='),
  STORE.indexOf('state.beginUserTurn', STORE.indexOf('const recordedUser ='))
)
check(recordedGuard.length > 0, '找不到 recordedUserMessageId 的判据 —— 结构变了')
check(
  recordedGuard.includes('?? ') || recordedGuard.includes(': undefined'),
  '找不到那条已记录的 user 消息时必须退回普通路径（宁可多插也不能吞）'
)
check(
  STORE.includes('recordedUser === null ? null : userMessage'),
  '已记录时 beginUserTurn 的 userMsg 必须传 null —— 否则一个提问变两个气泡'
)
check(
  STORE.includes('recordedUserMessageId && recordedUser === null'),
  '已记录时那条用户消息不能再 upsert（createdAt / sortOrder 会被写回旧值）'
)

// —— 4. 渲染端专用字段不许漏进 Worker ——
check(
  /delete workerParams\.recordedUserMessageId/.test(STORE),
  'recordedUserMessageId 是渲染端字段，必须从 workerParams 里剔掉（同 meta / userMessageText）'
)

// —— 5. store 侧动作存在且口径一致 ——
check(
  SLICE.includes('recordUserMessageForQueuedTurn: (sessionId, msg) => {'),
  'session-slice 必须提供 recordUserMessageForQueuedTurn'
)
check(
  /recordUserMessageForQueuedTurn: \(sessionId, msg\) => \{[\s\S]{0,600}trimMessagesToRecentTurns/.test(SLICE),
  '落一条也要按 maxResidentTurns 裁窗口，否则忙的时候连发十条会把长会话搬进内存'
)

console.log(`pending message recorded checks passed (${checks} assertions).`)
