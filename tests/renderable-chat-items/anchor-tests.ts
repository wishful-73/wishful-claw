// anchor 切分相关用例（工具调用与其结果的配对保持）。
// 拆分自 program.ts（S-252，2026-10-28），函数体逐字平移。

import assert from 'node:assert/strict'
import { message, boundary, summary, itemIds, itemKinds, text, toolUse, toolResult, buildRenderableChatItems } from './fixtures'

export function testAnchorSplitKeepsToolResultPair(): void {
  const blocks = [
    text('thinking-ish'),
    toolUse('t1'),
    toolResult('t1'),
    toolUse('t2'),
    toolResult('t2'),
    text('post-compression tail')
  ]
  const assistant = message('a1', 'assistant', blocks, 2)
  const items = buildRenderableChatItems([
    message('u1', 'user', 'hello', 1),
    assistant,
    boundary('b1', 3),
    summary('s1', 4, {
      operationId: 'op-tool',
      displayAnchor: {
        assistantMessageId: 'a1',
        afterContentBlockCount: blocks.length,
        afterToolUseId: 't2'
      }
    })
  ])

  assert.deepEqual(itemKinds(items), ['message', 'message', 'context-compression', 'message'])
  const before = items[1]
  const after = items[3]
  assert.ok(before.kind === 'message' && after.kind === 'message')
  // The split follows the anchored tool call and its inline result, not the
  // stale block count, so the result never renders detached from its call.
  assert.deepEqual(before.message.content, blocks.slice(0, 5))
  assert.deepEqual(after.message.content, blocks.slice(5))
}

export function testAnchorFallsBackWhenToolUseGone(): void {
  const blocks = [text('one'), text('two'), text('three')]
  const assistant = message('a1', 'assistant', blocks, 2)
  const items = buildRenderableChatItems([
    assistant,
    boundary('b1', 3),
    summary('s1', 4, {
      operationId: 'op-stale',
      displayAnchor: {
        assistantMessageId: 'a1',
        afterContentBlockCount: 2,
        afterToolUseId: 't-removed'
      }
    })
  ])

  const before = items[0]
  assert.ok(before.kind === 'message')
  assert.deepEqual(before.message.content, blocks.slice(0, 2))
}

export function testLiveAnchorKeepsMessageWholeUntilComplete(): void {
  const blocks = [text('before'), text('after')]
  const assistant = message('a1', 'assistant', blocks, 2)
  const liveState = {
    sessionId: 's1',
    draft: 'summarizing…',
    attempt: 1,
    maxAttempts: 1,
    startedAt: 3,
    trigger: 'auto' as const,
    displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
  }
  const items = buildRenderableChatItems(
    [message('u1', 'user', 'hello', 1), assistant],
    undefined,
    liveState
  )

  // 压缩还没完成时，实时锚点不参与切段：当前 assistant 保持整条，live 卡在尾部，
  // 不产生 before 片段，过程块因此保持活跃。
  assert.deepEqual(itemKinds(items), ['message', 'message', 'live-compression'])
  assert.deepEqual(itemIds(items), ['u1', 'a1', 's1:live-compression:3'])
  const whole = items[1]
  assert.ok(whole.kind === 'message')
  assert.equal(whole.displayId, 'a1')
  assert.equal(whole.fragment, undefined)
  assert.deepEqual(whole.message.content, blocks)
  assert.ok(items.every((item) => item.kind !== 'context-compression'))
  const live = items[2]
  assert.ok(live.kind === 'live-compression')
  assert.equal(live.draft, 'summarizing…')
}

export function testCompletedAnchorSplitsAfterLiveStops(): void {
  const blocks = [text('before'), text('after')]
  const assistant = message('a1', 'assistant', blocks, 2)
  const liveState = {
    sessionId: 's1',
    draft: 'summarizing…',
    attempt: 1,
    maxAttempts: 1,
    startedAt: 3,
    trigger: 'auto' as const,
    displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
  }

  const whileLive = buildRenderableChatItems(
    [message('u1', 'user', 'hello', 1), assistant],
    undefined,
    liveState
  )
  assert.deepEqual(itemKinds(whileLive), ['message', 'message', 'live-compression'])
  const whole = whileLive[1]
  assert.ok(whole.kind === 'message')
  assert.equal(whole.fragment, undefined)

  // 完成工件对到达且 liveState 清空：仍按持久化 boundary+summary 的锚点切段，
  // 与压缩进行中记录的锚点切点一致。
  const completed = buildRenderableChatItems([
    message('u1', 'user', 'hello', 1),
    assistant,
    boundary('b1', 3),
    summary('s1', 4, {
      operationId: 'op-complete',
      displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
    })
  ])
  assert.deepEqual(itemKinds(completed), [
    'message',
    'message',
    'context-compression',
    'message'
  ])
  assert.deepEqual(itemIds(completed), [
    'u1',
    'a1:compression-before:op-complete',
    's1:context-compression:op-complete',
    'a1:compression-after:op-complete'
  ])
  const before = completed[1]
  const after = completed[3]
  assert.ok(before.kind === 'message' && after.kind === 'message')
  assert.equal(before.fragment?.position, 'before')
  assert.equal(after.fragment?.position, 'after')
  assert.deepEqual(before.message.content, [text('before')])
  assert.deepEqual(after.message.content, [text('after')])
}
