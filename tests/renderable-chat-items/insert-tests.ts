// T-681：执行中「立即插入」——点击只挂 pending 锚点（不切分），
// 下一个 iteration 起点（iteration_start）才按那一刻 assistant 已有的内容落定切点。

import assert from 'node:assert/strict'
import { message, itemIds, itemKinds, text, toolUse, toolResult, buildRenderableChatItems } from './fixtures'
import { getInsertedRunCut } from '../../src/renderer/src/lib/agent/chat-message-blocks'

export function testPendingInsertStaysPlainUntilSettled(): void {
  const blocks = [text('step-1'), toolUse('t1'), toolResult('t1'), text('step-2')]
  const assistant = {
    ...message('a1', 'assistant', blocks, 1000),
    updatedAt: 5000
  }
  // 点击那一刻只挂宿主 assistant id（pending）：不切分，消息按普通时间顺序贴在聊天窗最底。
  const pending = message('u-insert', 'user', 'change plan', 4000, {
    insertedIntoRun: { assistantMessageId: 'a1' }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    pending
  ])

  assert.deepEqual(itemIds(items), ['u1', 'a1', 'u-insert'])
  const assistantItem = items[1]
  assert.ok(assistantItem.kind === 'message')
  assert.deepEqual(assistantItem.message.content, blocks)
  assert.equal(assistantItem.fragment, undefined)
  assert.equal(items[2].kind === 'message' ? items[2].fragment : 'x', undefined)
}

export function testInsertedRunCutContract(): void {
  assert.deepEqual(getInsertedRunCut('abc'), { afterContentBlockCount: 1, afterTextLength: 3 })
  assert.deepEqual(getInsertedRunCut(''), { afterContentBlockCount: 0 })
  assert.deepEqual(getInsertedRunCut([text('abc')]), { afterContentBlockCount: 1 })
  // 末块是还没内联结果的 tool_use：往回让一格，结果稍后到达仍留在插入之后的那段。
  assert.deepEqual(getInsertedRunCut([text('step'), toolUse('t1')]), {
    afterContentBlockCount: 1
  })
  assert.deepEqual(getInsertedRunCut([text('step'), toolUse('t1'), toolResult('t1')]), {
    afterContentBlockCount: 3
  })
  assert.deepEqual(
    getInsertedRunCut([text('step'), toolUse('t1'), toolResult('t1'), text('tail')]),
    { afterContentBlockCount: 4 }
  )
}

export function testSettledInsertSplitsAssistantAtCut(): void {
  const blocks = [text('step-1'), toolUse('t1'), toolResult('t1'), text('step-2')]
  const assistant = {
    ...message('a1', 'assistant', blocks, 1000),
    updatedAt: 5000
  }
  const settledCut = getInsertedRunCut(blocks.slice(0, 3))
  assert.deepEqual(settledCut, { afterContentBlockCount: 3 })
  const inserted = message('u-insert', 'user', [text('change plan')], 4000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      ...settledCut,
      cutAt: 3000
    }
  })

  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    inserted
  ])

  assert.deepEqual(itemKinds(items), ['message', 'message', 'message', 'message'])
  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:insert-before:u-insert',
    'u-insert',
    'a1:insert-after:u-insert'
  ])

  const before = items[1]
  const echoed = items[2]
  const after = items[3]
  assert.ok(before.kind === 'message' && echoed.kind === 'message' && after.kind === 'message')
  assert.deepEqual(before.message.content, blocks.slice(0, 3))
  assert.equal(before.fragment?.position, 'insert-before')
  assert.equal(before.message.createdAt, 1000)
  assert.equal(before.message.updatedAt, 3000)

  assert.equal(echoed.displayId, 'u-insert')
  assert.equal(echoed.isLastUserMessage, true)

  assert.deepEqual(after.message.content, blocks.slice(3))
  assert.equal(after.fragment?.position, 'insert-after')
  assert.equal(after.message.createdAt, 3000)
  assert.equal(after.message.updatedAt, 5000)
  assert.equal(after.fragment?.totalElapsedMs, 4000)
  assert.equal(after.isLastAssistantMessage, true)

  // 输入消息按原顺序渲染，纯函数不修改调用方数组。
  assert.deepEqual([...blocks], blocks)
}

export function testSettledInsertBeforePendingToolUseKeepsToolPair(): void {
  // 落定那一刻末块是还没内联结果的 tool_use：切点在它之前（块数 1），
  // 稍后到达的 tool_result 和后续正文整段落在插入之后，工具对不被拆开。
  const settleBlocks = [text('step-1'), toolUse('t1')]
  const cut = getInsertedRunCut(settleBlocks)
  assert.deepEqual(cut, { afterContentBlockCount: 1 })
  const finalBlocks = [text('step-1'), toolUse('t1'), toolResult('t1'), text('step-2')]
  const assistant = {
    ...message('a1', 'assistant', finalBlocks, 1000),
    updatedAt: 5000
  }
  const inserted = message('u-insert', 'user', 'inserted', 4000, {
    insertedIntoRun: { assistantMessageId: 'a1', ...cut, cutAt: 3000 }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    inserted
  ])

  const before = items[1]
  const after = items[3]
  assert.ok(before.kind === 'message' && after.kind === 'message')
  assert.deepEqual(before.message.content, [text('step-1')])
  assert.deepEqual(after.message.content, [toolUse('t1'), toolResult('t1'), text('step-2')])
  assert.equal(after.fragment?.position, 'insert-after')
}

export function testSettledInsertAtBlockZeroProducesNoEmptyFragment(): void {
  const assistant = {
    ...message('a1', 'assistant', [text('after insert')], 1000),
    updatedAt: 5000
  }
  const inserted = message('u-insert', 'user', 'fresh instruction', 4000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      afterContentBlockCount: 0,
      cutAt: 3000
    }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    inserted
  ])

  assert.deepEqual(itemKinds(items), ['message', 'message', 'message'])
  assert.deepEqual(itemIds(items), ['u1', 'u-insert', 'a1:insert-after:u-insert'])
  const after = items[2]
  assert.ok(after.kind === 'message')
  assert.deepEqual(after.message.content, [text('after insert')])
  assert.equal(after.fragment?.position, 'insert-after')
  // 没切出前段时不报整轮总耗时，避免「共 X」重复。
  assert.equal(after.fragment?.totalElapsedMs, undefined)
}

export function testMultipleInsertsSplitInOrder(): void {
  const blocks = [text('one'), text('two'), text('three'), text('four')]
  const assistant = {
    ...message('a1', 'assistant', blocks, 1000),
    updatedAt: 9000
  }
  const first = message('u-insert-1', 'user', 'first', 3000, {
    insertedIntoRun: { assistantMessageId: 'a1', afterContentBlockCount: 1, cutAt: 2500 }
  })
  const second = message('u-insert-2', 'user', 'second', 6000, {
    insertedIntoRun: { assistantMessageId: 'a1', afterContentBlockCount: 3, cutAt: 5500 }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    first,
    second
  ])

  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:insert-before:u-insert-1',
    'u-insert-1',
    'a1:insert-before:u-insert-2',
    'u-insert-2',
    'a1:insert-after:u-insert-2'
  ])
  const beforeFirst = items[1]
  const middle = items[3]
  const after = items[5]
  assert.ok(beforeFirst.kind === 'message' && middle.kind === 'message' && after.kind === 'message')
  assert.deepEqual(beforeFirst.message.content, blocks.slice(0, 1))
  assert.deepEqual(middle.message.content, blocks.slice(1, 3))
  assert.deepEqual(after.message.content, blocks.slice(3))
  assert.equal(middle.message.createdAt, 2500)
  assert.equal(middle.message.updatedAt, 5500)
  assert.equal(middle.isLastUserMessage, false)
  assert.equal(after.isLastAssistantMessage, true)
  assert.equal(after.fragment?.totalElapsedMs, 8000)
}

export function testInsertDuringStringStreamKeepsLaterCharsBelow(): void {
  const assistant = {
    ...message('a1', 'assistant', 'hello world', 1000),
    updatedAt: 5000
  }
  const settleCut = getInsertedRunCut('hello')
  const inserted = message('u-insert', 'user', 'inserted', 4000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      ...settleCut,
      cutAt: 3000
    }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    inserted
  ])

  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:insert-before:u-insert',
    'u-insert',
    'a1:insert-after:u-insert'
  ])
  const before = items[1]
  const after = items[3]
  assert.ok(before.kind === 'message' && after.kind === 'message')
  assert.equal(before.message.content, 'hello')
  assert.equal(after.message.content, ' world')
  assert.equal(after.fragment?.position, 'insert-after')
  assert.equal(after.message.updatedAt, 5000)
  assert.equal(after.fragment?.totalElapsedMs, 4000)
}

export function testSettledInsertMissingTargetStaysPlain(): void {
  const assistant = {
    ...message('a1', 'assistant', 'streaming answer', 1000),
    updatedAt: 4000
  }
  const missingTarget = message('u-orphan', 'user', 'orphan', 5000, {
    insertedIntoRun: { assistantMessageId: 'missing', afterContentBlockCount: 1 }
  })
  const plain = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    missingTarget
  ])
  assert.deepEqual(itemIds(plain), ['u1', 'a1', 'u-orphan'])
  assert.equal(plain[1].kind === 'message' ? plain[1].fragment : null, undefined)
}

export function testInsertCutCoexistsWithCompressionCut(): void {
  const blocks = [text('step-1'), toolUse('t1'), toolResult('t1'), text('tail')]
  const assistant = {
    ...message('a1', 'assistant', blocks, 1000),
    updatedAt: 9000
  }
  const inserted = message('u-insert', 'user', 'inserted', 8000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      afterContentBlockCount: 4,
      afterTextLength: 4,
      cutAt: 7500
    }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    message('b1', 'system', '', 5000, {
      compactBoundary: { trigger: 'auto', preTokens: 1200, messagesSummarized: 3 }
    }),
    message('s1', 'user', 'compressed summary', 6000, {
      compactSummary: {
        messagesSummarized: 3,
        recentMessagesPreserved: true,
        operationId: 'op-coexist',
        displayAnchor: { assistantMessageId: 'a1', afterContentBlockCount: 2, afterToolUseId: 't1' }
      }
    }),
    inserted
  ])

  // 压缩刀落在 (3,0)，插入刀落在 (3,4)：先出压缩前段，再出插入前段，两段拼回去不丢内容。
  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:compression-before:op-coexist',
    's1:context-compression:op-coexist',
    'a1:insert-before:u-insert',
    'u-insert'
  ])
  const beforeCompression = items[1]
  const beforeInsert = items[3]
  assert.ok(beforeCompression.kind === 'message' && beforeInsert.kind === 'message')
  assert.deepEqual(beforeCompression.message.content, blocks.slice(0, 3))
  assert.deepEqual(beforeInsert.message.content, [text('tail')])
  assert.equal(beforeInsert.fragment?.position, 'insert-before')
}

export function testTwoInsertsAtSameCutPointStayInOrder(): void {
  const assistant = {
    ...message('a1', 'assistant', 'abcd', 1000),
    updatedAt: 9000
  }
  const first = message('u-insert-1', 'user', 'first', 3000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      afterContentBlockCount: 1,
      afterTextLength: 2,
      cutAt: 2500
    }
  })
  const second = message('u-insert-2', 'user', 'second', 6000, {
    insertedIntoRun: {
      assistantMessageId: 'a1',
      afterContentBlockCount: 1,
      afterTextLength: 2,
      cutAt: 5500
    }
  })
  const items = buildRenderableChatItems([
    message('u1', 'user', 'start', 500),
    assistant,
    first,
    second
  ])

  // 两条插入同一刀：只出一段切点前片段，两条用户消息按原顺序相邻，后段是剩余文本。
  assert.deepEqual(itemIds(items), [
    'u1',
    'a1:insert-before:u-insert-1',
    'u-insert-1',
    'u-insert-2',
    'a1:insert-after:u-insert-2'
  ])
  const beforeFirst = items[1]
  const after = items[4]
  assert.ok(beforeFirst.kind === 'message' && after.kind === 'message')
  assert.equal(beforeFirst.message.content, 'ab')
  assert.equal(after.message.content, 'cd')
}
