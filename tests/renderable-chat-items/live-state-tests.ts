// live（未完成压缩）状态与草稿相关用例。
// 拆分自 program.ts（S-252，2026-10-28），函数体逐字平移。

import assert from 'node:assert/strict'
import { message, boundary, summary, itemIds, itemKinds, text, assertCompressionOperation, buildRenderableChatItems } from './fixtures'

export function testNoLiveState(): void {
  const messages = [
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', 'world', 2)
  ]
  const items = buildRenderableChatItems(messages, undefined, undefined)
  assert.equal(items.length, 2)
  assert.ok(items.every((item) => item.kind === 'message'))
}

export function testLiveStateWithDraft(): void {
  const messages = [
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', 'world', 2)
  ]
  const liveState = {
    sessionId: 's1',
    draft: 'compressing summary…',
    attempt: 1,
    maxAttempts: 3,
    startedAt: 3,
    trigger: 'auto' as const
  }
  const items = buildRenderableChatItems(messages, undefined, liveState)

  assert.equal(items.length, 3)
  assert.ok(items[0].kind === 'message' && items[0].displayId === 'u1')
  assert.ok(items[1].kind === 'message' && items[1].displayId === 'a1')
  const live = items[2]
  assert.ok(live.kind === 'live-compression')
  assert.ok('draft' in live && live.draft === 'compressing summary…')
  assert.equal(live.trigger, 'auto')
  assert.equal(live.attempt, 1)
  assert.equal(live.maxAttempts, 3)
}

export function testLiveStateAppendedAfterArtifact(): void {
  const messages = [
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', 'world', 2),
    boundary('b1', 3),
    summary('s1', 4, { operationId: 'op-1' })
  ]
  const liveState = {
    sessionId: 's1',
    draft: 'draft text',
    attempt: 2,
    maxAttempts: 3,
    startedAt: 5,
    trigger: 'manual' as const,
    operationId: 'op-2'
  }
  const items = buildRenderableChatItems(messages, undefined, liveState)

  // 完成工件对（无锚点 → 尾部间隙）在前，实时卡始终追加在转写末尾。
  assert.deepEqual(itemKinds(items), [
    'message',
    'message',
    'context-compression',
    'live-compression'
  ])
  assert.deepEqual(itemIds(items), [
    'u1',
    'a1',
    's1:context-compression:op-1',
    's1:live-compression:op-2'
  ])
  const live = items[3]
  assert.ok(live.kind === 'live-compression')
  assert.equal(live.draft, 'draft text')
  assert.equal(live.trigger, 'manual')
}

export function testLiveStateWithAnchorKeepsAssistantWhole(): void {
  const blocks = [text('before'), text('after')]
  const assistant = message('a1', 'assistant', blocks, 2)
  const messages = [
    message('u1', 'user', 'hello', 1),
    assistant
  ]
  const liveState = {
    sessionId: 's1',
    draft: 'summarizing…',
    attempt: 1,
    maxAttempts: 1,
    startedAt: 3,
    trigger: 'auto' as const,
    displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
  }
  const items = buildRenderableChatItems(messages, undefined, liveState)

  // 带 displayAnchor 的 liveState 下 assistant 保持整条，live 卡在尾部；
  // 不得出现 live 刀的 before/after 片段。
  assert.deepEqual(itemKinds(items), ['message', 'message', 'live-compression'])
  assert.deepEqual(itemIds(items), ['u1', 'a1', 's1:live-compression:3'])
  const whole = items[1]
  assert.ok(whole.kind === 'message')
  assert.equal(whole.fragment, undefined)
  assert.deepEqual(whole.message.content, blocks)
  assert.ok(
    !itemIds(items).some(
      (id) => id.includes('compression-before:live') || id.includes('compression-after:live')
    )
  )
  const live = items[2]
  assert.ok(live.kind === 'live-compression')
  assert.equal(live.draft, 'summarizing…')
}

export function testManualCompressionCompletionStaysAtTail(): void {
  const assistant = message('a1', 'assistant', 'world', 2)
  const liveState = {
    sessionId: 's1',
    draft: 'manual draft',
    attempt: 1,
    maxAttempts: 1,
    startedAt: 3,
    trigger: 'manual' as const
  }

  const whileLive = buildRenderableChatItems(
    [message('u1', 'user', 'hello', 1), assistant],
    undefined,
    liveState
  )
  assert.deepEqual(itemKinds(whileLive), ['message', 'message', 'live-compression'])
  assert.deepEqual(itemIds(whileLive), ['u1', 'a1', 's1:live-compression:3'])

  // 手动压缩完成后 summary 不带 displayAnchor：仍按既有尾部规则渲染，
  // 不产生 before/after 片段。
  const completed = buildRenderableChatItems([
    message('u1', 'user', 'hello', 1),
    assistant,
    boundary('b1', 3, { trigger: 'manual' }),
    summary('s1', 4, { operationId: 'op-manual' })
  ])
  assert.deepEqual(itemKinds(completed), ['message', 'message', 'context-compression'])
  assert.deepEqual(itemIds(completed), ['u1', 'a1', 's1:context-compression:op-manual'])
  assert.ok(
    completed.every((item) => item.kind !== 'message' || item.fragment === undefined)
  )
  const divider = completed[2]
  assert.ok(divider.kind === 'context-compression')
  assert.equal(divider.trigger, 'manual')
}

export function testFailedCompressionLeavesPlainMessages(): void {
  for (const state of ['failed', 'skipped', 'cancelled'] as const) {
    const items = buildRenderableChatItems([
      message('u1', 'user', 'hello', 1),
      message('a1', 'assistant', 'world', 2),
      message(`compression-status:op-${state}`, 'system', '', 3, {
        compressionStatus: {
          operationId: `op-${state}`,
          state,
          startedAt: 1,
          completedAt: 2
        }
      })
    ])

    // 失败/跳过/取消后 liveState 已清且没有工件对：只剩普通消息。
    assert.deepEqual(itemKinds(items), ['message', 'message'], state)
    assert.deepEqual(itemIds(items), ['u1', 'a1'], state)
    assert.ok(items.every((item) => item.kind !== 'context-compression'), state)
    assert.ok(items.every((item) => item.kind !== 'live-compression'), state)
    assert.ok(
      items.every((item) => item.kind !== 'message' || item.fragment === undefined),
      state
    )
  }
}

export function testCompletedArtifactPlusLiveStateFallsBackToTail(): void {
  const messages = [
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', [text('before'), text('after')], 2),
    boundary('b1', 3),
    summary('s1', 4, {
      operationId: 'op-race',
      displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
    })
  ]
  const liveState = {
    sessionId: 's1',
    draft: 'finishing…',
    attempt: 1,
    maxAttempts: 1,
    startedAt: 3,
    trigger: 'auto' as const,
    operationId: 'op-race',
    displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 1 }
  }
  const items = buildRenderableChatItems(messages, undefined, liveState)

  // chat-store 完成事件先合并工件、再清 live；若两次 Zustand 更新未被批处理，
  // 中间帧只允许「已完成切段 + 尾部实时卡」这一种形态，不得再生成 live 刀片段。
  assert.deepEqual(itemKinds(items), [
    'message',
    'message',
    'context-compression',
    'message',
    'live-compression'
  ])
  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:compression-before:op-race',
    's1:context-compression:op-race',
    'a1:compression-after:op-race',
    's1:live-compression:op-race'
  ])
  assert.ok(
    !itemIds(items).some(
      (id) => id.includes('compression-before:live') || id.includes('compression-after:live')
    )
  )
  const live = items[4]
  assert.ok(live.kind === 'live-compression')
  assert.equal(live.operationId, 'op-race')
}

export async function testLiveDraftAppendsCoalesce(): Promise<void> {
  const { useLiveCompressionStore } = await import(
    '../../src/renderer/src/stores/live-compression-store'
  )
  const session = 'stream-coalescing'
  const chunks = Array.from({ length: 500 }, (_, index) => `w${index} `)

  let notifications = 0
  const unsubscribe = useLiveCompressionStore.subscribe(() => {
    notifications += 1
  })
  useLiveCompressionStore.getState().start(session, { trigger: 'auto' })
  const afterStart = notifications

  for (const chunk of chunks) useLiveCompressionStore.getState().appendDraft(session, chunk)
  assert.ok(
    notifications - afterStart <= 1,
    `500 draft chunks must coalesce into one notification, got ${notifications - afterStart}`
  )

  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(
    useLiveCompressionStore.getState().bySessionId[session]?.draft,
    chunks.join(''),
    'the coalesced flush keeps every chunk in arrival order'
  )
  assert.ok(
    notifications - afterStart <= 3,
    `flushing must not fan out into per-chunk renders, got ${notifications - afterStart}`
  )

  unsubscribe()
  useLiveCompressionStore.getState().clear(session)
}

export function testInvertedTimestampPairStillRenders(): void {
  // Reload order: DB rows ordered by (created_at, sort_order). Existing rows
  // carry summary.createdAt = boundary.createdAt - 1, so the summary sits
  // immediately BEFORE its boundary after reload — the pair must still render.
  const items = buildRenderableChatItems([
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', 'world', 2),
    summary('s-late', 100, { operationId: 'op-inverted', messagesSummarized: 5 }),
    boundary('b-late', 101, { messagesSummarized: 5 }),
    message('u2', 'user', 'next', 200)
  ])

  assert.deepEqual(itemKinds(items), [
    'message',
    'message',
    'context-compression',
    'message'
  ])
  assertCompressionOperation(items, 'op-inverted')
  const divider = items.find((item) => item.kind === 'context-compression')
  assert.ok(divider && divider.kind === 'context-compression')
  assert.equal(divider.summary.id, 's-late')
}
