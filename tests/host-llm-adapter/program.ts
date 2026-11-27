/*
 * T-468 回归：宿主把 `llm` / `agentDefaultModel` 桥给 dsh 插件时，那一层纯逻辑。
 *
 * 钉五件事：
 *   1. provider 快照的过滤口径（停用 provider / 停用模型 / 缺 type / 缺 baseUrl / 缺密钥
 *      都不进目录），目录索引的两种写法都认；
 *   2. `hostDefaultSelection` 取第一个可用 provider 的第一个模型；
 *   3. adapter 的 `listModels` / `resolveModel` 与快照一致；
 *   4. `stream` 成功时吐 `block-start → text-delta → block-end → finish(stop)`，
 *      且发给 `provider/complete` 的 prompt 是拍平后的文本、system 原样透传；
 *   5. 失败与空请求都以 `finish(error)` 收尾 —— 插件据此抛人话，而不是拿到半截文本。
 *
 * 不碰真实数据目录、不碰 Worker：两条腿都是注入的。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createHostLlmAdapter,
  flattenMessages,
  hostDefaultSelection,
  loadProvidersFrom,
  type HostLlmDeps,
  type HostLlmProviderView
} from '../../src/host/extensions/host-llm-service'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 造一个临时 `ai-provider` 目录。 */
function withProviderDir(files: Record<string, unknown>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'wc-host-llm-'))
  try {
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(dir, name), JSON.stringify(body), 'utf8')
    }
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const PROVIDERS: HostLlmProviderView[] = [
  { id: 'p1', name: '米-商汤', models: [{ id: 'm1', name: 'DeepSeek V4' }, { id: 'm2', name: 'M2' }] },
  { id: 'p2', name: 'opencode', models: [{ id: 'k1', name: 'K1' }] }
]

function deps(overrides: Partial<HostLlmDeps> = {}): HostLlmDeps & { calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = []
  return {
    calls,
    providers: overrides.providers ?? (() => PROVIDERS),
    complete:
      overrides.complete ??
      (async (input) => {
        calls.push({ ...input })
        return { ok: true, text: `回显:${input.prompt}` }
      })
  }
}

test('索引两种写法都认；停用/残缺的 provider 与模型被过滤', () => {
  withProviderDir(
    {
      'index.json': { formatVersion: 1, providerIds: ['a', 'b', 'c', 'd'] },
      'provider-a.json': {
        id: 'a',
        name: '甲的店',
        type: 'openai-chat',
        baseUrl: 'https://a.example/v1',
        apiKey: 'k',
        models: [
          { id: 'm1', name: 'M1' },
          { id: 'm2', name: 'M2', enabled: false }
        ]
      },
      'provider-b.json': { id: 'b', name: '停用的', type: 'openai-chat', baseUrl: 'x', apiKey: 'k', enabled: false, models: [{ id: 'x' }] },
      'provider-c.json': { id: 'c', name: '没 baseUrl', type: 'openai-chat', models: [{ id: 'x' }] },
      'provider-d.json': {
        id: 'd',
        name: '要密钥的',
        type: 'anthropic',
        baseUrl: 'https://d.example',
        requiresApiKey: true,
        models: [{ id: 'y' }]
      }
    },
    (dir) => {
      const providers = loadProvidersFrom(dir)
      assert.deepEqual(
        providers.map((p) => p.id),
        ['a'],
        '只有完整的 provider 进目录'
      )
      assert.deepEqual(providers[0].models.map((m) => m.id), ['m1'], '停用的模型不进目录')
      assert.equal(providers[0].models[0].name, 'M1')
    }
  )

  // providers 写成对象数组（另一个落盘形态）也要认。
  withProviderDir(
    {
      'index.json': { providers: [{ id: 'z' }] },
      'provider-z.json': { id: 'z', type: 'openai-chat', baseUrl: 'https://z.example', apiKey: 'k', models: [{ id: 'q' }] }
    },
    (dir) => {
      const providers = loadProvidersFrom(dir)
      assert.equal(providers.length, 1)
      assert.equal(providers[0].name, 'z', '没名字就用 id 兜底')
    }
  )
})

test('默认路由取第一个可用 provider 的第一个模型', () => {
  assert.deepEqual(hostDefaultSelection(PROVIDERS), { provider: 'p1', model: 'm1' })
  assert.equal(hostDefaultSelection([]), null)
  assert.equal(hostDefaultSelection([{ id: 'empty', name: 'e', models: [] }]), null)
})

test('adapter 的目录面与快照一致', async () => {
  const adapter = createHostLlmAdapter(deps())
  assert.deepEqual(adapter.providerInfo('p2'), { id: 'p2', name: 'opencode' })
  assert.equal(adapter.providerInfo('不存在').name, '不存在', '未知 provider 用 id 兜底而不是抛')
  assert.equal(adapter.providerRetryPolicy('p1'), undefined)

  const models = await adapter.listModels('p1')
  assert.deepEqual(
    models.map((m) => `${m.provider}/${m.id}/${m.name}`),
    ['p1/m1/DeepSeek V4', 'p1/m2/M2']
  )
  assert.deepEqual(await adapter.listModels('不存在'), [], '未知 provider 返回空目录')

  assert.deepEqual(await adapter.resolveModel('p1', 'm2'), { provider: 'p1', id: 'm2', name: 'M2' })
  assert.deepEqual(await adapter.resolveModel('p1', '未登记'), { provider: 'p1', id: '未登记', name: '未登记' })
})

test('stream 成功：块协议正确，prompt 拍平、system 透传', async () => {
  const d = deps()
  const adapter = createHostLlmAdapter(d)
  const prepared = await adapter.prepareCall('p1', 'm1', new AbortController().signal)
  assert.deepEqual(prepared.model, { provider: 'p1', id: 'm1', name: 'DeepSeek V4' })

  const chunks: Array<Record<string, unknown>> = []
  for await (const chunk of prepared.stream({
    provider: 'p1',
    model: 'm1',
    system: '你是编辑',
    maxTokens: 512,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '写一条标题' }, { type: 'image' }, { type: 'tool-call', name: 'search' }] }
    ]
  })) {
    chunks.push(chunk as unknown as Record<string, unknown>)
  }

  assert.deepEqual(
    chunks.map((c) => c.type),
    ['block-start', 'text-delta', 'block-end', 'finish']
  )
  assert.equal(chunks[0].blockType, 'text')
  assert.equal(chunks[1].text, '回显:写一条标题\n[图片]\n[调用工具 search]')
  assert.deepEqual(chunks[2].block, { type: 'text', text: chunks[1].text })
  assert.deepEqual(chunks[3].reason, { kind: 'stop' })

  assert.equal(d.calls.length, 1)
  assert.equal(d.calls[0].provider, 'p1')
  assert.equal(d.calls[0].model, 'm1')
  assert.equal(d.calls[0].system, '你是编辑')
  assert.equal(d.calls[0].maxTokens, 512)
})

test('stream 失败 ⇒ finish(error) 带人话；空请求不打扰 Worker', async () => {
  const failing = deps({ complete: async () => ({ ok: false, error: 'HTTP 401: bad key' }) })
  const adapter = createHostLlmAdapter(failing)
  const chunks: Array<Record<string, unknown>> = []
  for await (const chunk of adapter.stream({
    provider: 'p1',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  })) {
    chunks.push(chunk as unknown as Record<string, unknown>)
  }
  const finish = chunks[chunks.length - 1]
  assert.equal(finish.type, 'finish')
  const reason = finish.reason as { kind: string; failure?: { message: string } }
  assert.equal(reason.kind, 'error')
  assert.equal(reason.failure?.message, 'HTTP 401: bad key')

  const quiet = deps()
  const adapter2 = createHostLlmAdapter(quiet)
  const empty: Array<Record<string, unknown>> = []
  for await (const chunk of adapter2.stream({ provider: 'p1', model: 'm1', messages: [] })) {
    empty.push(chunk as unknown as Record<string, unknown>)
  }
  assert.equal(empty.length, 1)
  assert.equal((empty[0].reason as { kind: string }).kind, 'error')
  assert.equal(quiet.calls.length, 0, '空请求不该发出去')
})

test('flattenMessages：单轮原样、助手带前缀、字符串内容也认', () => {
  assert.equal(flattenMessages(undefined), '')
  assert.equal(flattenMessages([{ role: 'user', content: [{ type: 'text', text: ' 你好 ' }] }]), '你好')
  assert.equal(
    flattenMessages([
      { role: 'user', content: '先前的问题' },
      { role: 'assistant', content: [{ type: 'text', text: '先前的回答' }] },
      { role: 'user', content: [{ type: 'text', text: '接着问' }] }
    ]),
    '先前的问题\n\n【助手】先前的回答\n\n接着问'
  )
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`host-llm-adapter: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

// esbuild 打 cjs 不支持顶层 await：必须包一层。
void main()
