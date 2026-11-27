/*
 * T-498 刀 2c 回归：插件模型目录 → 我们的 provider 记录。
 *
 * 钉五件事：
 *   1. 一条插件 provider 建成一条记录：id 稳定、`type: 'plugin-llm'`、`virtual` 永不落盘；
 *   2. 凭据不在我们这边 —— `requiresApiKey: false`、`apiKey` 空，不编一个假 key；
 *   3. 模型只带真有的字段：没有 `contextLength` 就不写（别拿猜的数冒充压缩窗口）；
 *   4. 目录变了整批重建：插件卸载后它的记录必须消失，不能留一条点不动的死条目；
 *   5. 非插件记录（内置投影 / 用户自建）原样保留，顺序不变。
 *
 * 纯函数，不碰 store / vendor / 数据目录。
 */

import assert from 'node:assert/strict'

import {
  createProviderFromPlugin,
  isPluginProviderRecord,
  materializePluginProviders,
  mergePluginProviders,
  pluginProviderId,
  type PluginLlmDirectoryView,
  type PluginLlmProviderView
} from '../../src/renderer/src/stores/provider-plugin-directory'
import type { AIProvider } from '../../src/shared/types/provider'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const qoder: PluginLlmProviderView = {
  extensionId: 'dsh-connect-qoder',
  extensionName: 'Qoder',
  provider: 'qoder',
  displayName: 'Qoder',
  models: [
    { id: 'qwen3-coder', name: 'Qwen3 Coder' },
    { id: 'qwen3-coder-mini', name: '' }
  ]
}

/** 一条非插件记录（内置投影），用来验「其余记录原样保留」。 */
function builtin(id: string): AIProvider {
  return {
    id,
    name: id,
    type: 'openai-chat',
    apiKey: 'k',
    baseUrl: 'https://example.com',
    enabled: true,
    models: [{ id: `${id}-model`, name: `${id}-model`, enabled: true }],
    createdAt: 1,
    virtual: true
  }
}

test('一条插件 provider 建成一条记录：id 稳定、只读、虚投影', () => {
  const provider = createProviderFromPlugin(qoder)
  assert.equal(provider.id, pluginProviderId('dsh-connect-qoder', 'qoder'))
  assert.equal(provider.id, 'plugin-llm:dsh-connect-qoder:qoder')
  assert.equal(provider.type, 'plugin-llm')
  assert.equal(provider.pluginProvider, 'qoder')
  assert.deepEqual(provider.pluginOwner, { extensionId: 'dsh-connect-qoder', extensionName: 'Qoder' })
  assert.equal(provider.virtual, true)
  assert.equal(provider.name, 'Qoder')
  assert.equal(provider.tagline, 'Qoder')
  assert.equal(provider.enabled, true)
  assert.equal(isPluginProviderRecord(provider), true)
})

test('凭据不在我们这边：requiresApiKey=false、apiKey/baseUrl 空', () => {
  const provider = createProviderFromPlugin(qoder)
  assert.equal(provider.requiresApiKey, false)
  assert.equal(provider.apiKey, '')
  assert.equal(provider.baseUrl, '')
})

test('模型只带真有的字段：name 缺省用 id，不写 contextLength', () => {
  const provider = createProviderFromPlugin(qoder)
  assert.deepEqual(
    provider.models.map((model) => model.id),
    ['qwen3-coder', 'qwen3-coder-mini']
  )
  assert.equal(provider.models[0].name, 'Qwen3 Coder')
  // 空名字回落到 id —— 与上游 `readModel` 同口径，不显示一个空行
  assert.equal(provider.models[1].name, 'qwen3-coder-mini')
  for (const model of provider.models) {
    assert.equal(model.contextLength, undefined)
    assert.equal(model.enabled, true)
    assert.equal(model.category, 'chat')
  }
  assert.equal(provider.defaultModel, 'qwen3-coder')
})

test('插件没列模型：provider 照样在，只是没有模型可选', () => {
  const provider = createProviderFromPlugin({ ...qoder, models: [], modelsError: 'boom' })
  assert.equal(provider.models.length, 0)
  assert.equal(provider.defaultModel, undefined)
})

test('目录整批重建：插件卸载后它的记录消失，其余记录顺序不变', () => {
  const first = mergePluginProviders([builtin('a')], { providers: [qoder] })
  assert.deepEqual(
    first.map((provider) => provider.id),
    ['a', pluginProviderId('dsh-connect-qoder', 'qoder')]
  )

  const empty: PluginLlmDirectoryView = { providers: [] }
  const after = mergePluginProviders(first, empty)
  assert.deepEqual(
    after.map((provider) => provider.id),
    ['a']
  )
})

test('插件换了模型：旧记录被新目录替换，不会留下两代同名条目', () => {
  const before = mergePluginProviders([], { providers: [qoder] })
  const renamed: PluginLlmProviderView = { ...qoder, displayName: 'Qoder CN', models: [{ id: 'next', name: 'Next' }] }
  const after = mergePluginProviders(before, { providers: [renamed] })
  assert.equal(after.length, 1)
  assert.equal(after[0].name, 'Qoder CN')
  assert.deepEqual(
    after[0].models.map((model) => model.id),
    ['next']
  )
})

test('materialize 保持 sidecar 给的顺序', () => {
  const second: PluginLlmProviderView = {
    ...qoder,
    provider: 'qoder-cn',
    displayName: 'Qoder CN'
  }
  const directory: PluginLlmDirectoryView = { providers: [qoder, second] }
  assert.deepEqual(
    materializePluginProviders(directory).map((provider) => provider.pluginProvider),
    ['qoder', 'qoder-cn']
  )
})

test('用户自建记录的判定不受影响', () => {
  assert.equal(isPluginProviderRecord(builtin('a')), false)
  assert.equal(isPluginProviderRecord(null), false)
  assert.equal(isPluginProviderRecord(undefined), false)
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL  ${name}`)
    console.error(error instanceof Error ? error.stack : error)
  }
}

console.log(`\n${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exitCode = 1
