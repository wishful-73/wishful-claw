/*
 * T-498 刀 2a 回归：插件模型那条流的纯逻辑。
 *
 * 钉五件事：
 *   1. `system` 走请求级字段，不许混进 messages（否则每轮前缀都会变）；
 *   2. user / assistant（含 tool-call 块）/ tool 三种角色的转换，认不出的角色必须抛；
 *   3. `StreamChunk` 六种翻译 + 未知类型返回 null（前向兼容，不炸整条流）；
 *   4. 拉取式流按 cursor 分片，`finished` 之后仍可幂等再拉；
 *   5. 迭代器抛错 → `error` 带原因，且 `finished` 为真；`dispose()` 之后队列清空。
 *
 * 不碰 vendor：消息工厂是假身，adapter 是假异步迭代器。
 */

import assert from 'node:assert/strict'

import {
  buildGenerateOptions,
  createPluginLlmStream,
  translateChunk,
  type PluginLlmMessageFactories
} from '../../src/host/extensions/plugin-llm-stream'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 记录调用的假工厂：返回可断言的普通对象。 */
function fakeFactories(): PluginLlmMessageFactories & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    createUserMessage: (input) => {
      calls.push('user')
      return { role: 'user', ...input }
    },
    createAssistantMessage: (input) => {
      calls.push('assistant')
      return { role: 'assistant', ...input }
    },
    createToolResultMessage: (input) => {
      calls.push('tool')
      return { role: 'tool', ...input }
    }
  }
}

/** 可手动推进的假流。 */
function fakeStream(): { iterate: AsyncIterable<unknown>; push: (chunk: unknown) => void; fail: (error: Error) => void; close: () => void } {
  const queue: unknown[] = []
  let resolveNext: ((result: IteratorResult<unknown>) => void) | null = null
  let closed = false
  let failure: Error | null = null

  const iterate: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
          if (failure) {
            const error = failure
            failure = null
            return Promise.reject(error)
          }
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise<IteratorResult<unknown>>((resolve) => {
            resolveNext = resolve
          })
        }
      }
    }
  }

  return {
    iterate,
    push: (chunk) => {
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: chunk, done: false })
        return
      }
      queue.push(chunk)
    },
    fail: (error) => {
      failure = error
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve(Promise.reject(error) as never)
      }
    },
    close: () => {
      closed = true
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: undefined, done: true })
      }
    }
  }
}

/** 等一轮微任务，让后台消费把已入队的 chunk 收进去。 */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('system 走请求级字段，不混进 messages', () => {
  const factories = fakeFactories()
  const options = buildGenerateOptions(
    { provider: 'qoder', model: 'q1', system: '你是助手', messages: [{ role: 'user', text: 'hi' }] },
    factories
  )
  assert.equal(options.system, '你是助手')
  assert.deepEqual(options.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  ])
  assert.deepEqual(factories.calls, ['user'])
})

test('assistant 的 tool-call 块与 tool 结果都按 dsh 形状转', () => {
  const factories = fakeFactories()
  const options = buildGenerateOptions(
    {
      provider: 'qoder',
      model: 'q1',
      messages: [
        { role: 'assistant', text: '我来查', toolCalls: [{ id: 'c1', name: 'ls', arguments: '{"p":"."}' }] },
        { role: 'tool', toolCallId: 'c1', text: 'a.ts', isError: true }
      ]
    },
    factories
  )
  assert.deepEqual(options.messages, [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '我来查' },
        { type: 'tool-call', id: 'c1', name: 'ls', arguments: '{"p":"."}' }
      ],
      source: { provider: 'qoder', model: 'q1' }
    },
    { role: 'tool', callId: 'c1', content: [{ type: 'text', text: 'a.ts' }], isError: true }
  ])
})

test('tool 消息缺 toolCallId 直接抛，不拿空 id 糊过去', () => {
  assert.throws(
    () => buildGenerateOptions({ provider: 'qoder', model: 'q1', messages: [{ role: 'tool', text: 'x' }] }, fakeFactories()),
    /toolCallId/
  )
})

test('认不出的消息角色直接抛', () => {
  assert.throws(
    () =>
      buildGenerateOptions(
        { provider: 'qoder', model: 'q1', messages: [{ role: 'system' as never, text: 'x' }] },
        fakeFactories()
      ),
    /认不出的消息角色/
  )
})

test('StreamChunk 六种翻译，未知类型返回 null', () => {
  assert.deepEqual(translateChunk({ type: 'block-start', index: 0, blockType: 'text' }), {
    type: 'block-start',
    index: 0,
    blockType: 'text'
  })
  assert.deepEqual(translateChunk({ type: 'text-delta', index: 0, text: '你好' }), {
    type: 'text-delta',
    index: 0,
    text: '你好'
  })
  assert.deepEqual(translateChunk({ type: 'reasoning-delta', index: 1, text: '想' }), {
    type: 'reasoning-delta',
    index: 1,
    text: '想'
  })
  assert.deepEqual(translateChunk({ type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{"a"' }), {
    type: 'tool-call-delta',
    index: 0,
    id: 'c1',
    argumentsDelta: '{"a"'
  })
  assert.deepEqual(translateChunk({ type: 'usage', usage: { inputTokens: 3 } }), {
    type: 'usage',
    usage: { inputTokens: 3 }
  })
  assert.deepEqual(translateChunk({ type: 'finish', reason: { kind: 'error', error: { message: '炸了' } } }), {
    type: 'finish',
    kind: 'error',
    error: '炸了'
  })
  assert.equal(translateChunk({ type: 'brand-new-chunk-kind' }), null)
  assert.equal(translateChunk(null), null)
})

test('拉取式流：分片拉、cursor 单调、finished 后幂等', async () => {
  const source = fakeStream()
  const stream = createPluginLlmStream(source.iterate)

  source.push({ type: 'text-delta', index: 0, text: 'a' })
  await tick()
  const first = await stream.pull(0, 0)
  assert.deepEqual(first.chunks, [{ type: 'text-delta', index: 0, text: 'a' }])
  assert.equal(first.nextCursor, 1)
  assert.equal(first.finished, false)

  source.push({ type: 'text-delta', index: 0, text: 'b' })
  source.push({ type: 'finish', reason: { kind: 'stop' } })
  source.close()
  await tick()

  const second = await stream.pull(first.nextCursor)
  assert.deepEqual(
    second.chunks.map((chunk) => chunk.type),
    ['text-delta', 'finish']
  )
  assert.equal(second.nextCursor, 3)
  assert.equal(second.finished, true)

  // 幂等：同一个 cursor 再拉，拿到同一批（调用方重试不会丢块）
  const again = await stream.pull(1)
  assert.deepEqual(
    again.chunks.map((chunk) => chunk.type),
    ['text-delta', 'finish']
  )
})

test('迭代器抛错：finished 为真且带 error', async () => {
  const source = fakeStream()
  const stream = createPluginLlmStream(source.iterate)
  source.push({ type: 'text-delta', index: 0, text: 'a' })
  await tick()
  source.fail(new Error('adapter 断了'))

  let result = await stream.pull(0, 0)
  for (let i = 0; i < 5 && !result.finished; i += 1) {
    await tick()
    result = await stream.pull(0, 0)
  }
  assert.equal(result.finished, true)
  assert.equal(result.error, 'adapter 断了')
})

test('T-519：cursor 追到末尾时 pull 等新 chunk（有就立刻醒，没就等到超时）', async () => {
  const source = fakeStream()
  const stream = createPluginLlmStream(source.iterate)

  // 一）挂起中：还没有 chunk，Promise 不能当场落地。
  let resolved = false
  const pending = stream.pull(0, 300).then((value) => {
    resolved = true
    return value
  })
  await tick()
  assert.equal(resolved, false, '没数据时 pull 必须等，不能空转')

  // 二）新 chunk 一到就醒，不用等满 300ms。
  source.push({ type: 'text-delta', index: 0, text: 'a' })
  const arrived = await pending
  assert.equal(resolved, true)
  assert.deepEqual(arrived.chunks.map((chunk) => chunk.type), ['text-delta'])
  assert.equal(arrived.nextCursor, 1)
  assert.equal(arrived.finished, false)

  // 三）真没数据时也不永坐：超时后返回空批，让调用方接着转。
  const idle = await stream.pull(arrived.nextCursor, 30)
  assert.deepEqual(idle.chunks, [])
  assert.equal(idle.finished, false)
})

test('dispose 之后不再收 chunk，队列清空', async () => {
  const source = fakeStream()
  const stream = createPluginLlmStream(source.iterate)
  source.push({ type: 'text-delta', index: 0, text: 'a' })
  await tick()
  stream.dispose()
  const after = await stream.pull(0)
  assert.deepEqual(after.chunks, [])
  assert.equal(after.finished, true)
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      process.stdout.write(`  ✓ ${name}\n`)
    } catch (error) {
      failed += 1
      process.stdout.write(`  ✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  if (failed > 0) {
    process.exitCode = 1
    process.stdout.write(`\n${failed}/${tests.length} 失败\n`)
    return
  }
  process.stdout.write(`\n${tests.length} 条全过\n`)
}

void main()
