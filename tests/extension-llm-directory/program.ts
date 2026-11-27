/*
 * T-498 回归：插件自己注册进 `LlmRuntime` 的 provider，我们按扩展汇总出来的目录。
 *
 * 钉五件事：
 *   1. 宿主自己注册的那批 provider 被减掉（每个扩展容器里都有，不减会数出 N 份）；
 *   2. 跨扩展汇总，同名 provider 只算第一个（上游 `registerAdapter` 本来就按路由唯一）；
 *   3. `listModels()` 失败只记 `modelsError`，provider 照旧算存在；
 *   4. `listProviders()` 抛了 → 进 `failures`，不是静默吞掉；
 *   5. 元数据摊平的默认口径：`name` 缺省用 id、空字串字段不落。
 *
 * 不碰 vendor、不碰数据目录：读取面全是注入的假身。
 */

import assert from 'node:assert/strict'

import {
  collectPluginLlmDirectory,
  type LlmDirectorySource
} from '../../src/host/extensions/extension-llm-directory'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 造一个扩展读取源。`models` 可以是函数（用来演抛错）或字面表。 */
function source(
  extensionId: string,
  providers: unknown,
  models?: (provider: string) => unknown,
  name = extensionId
): LlmDirectorySource {
  return {
    extensionId,
    name,
    llm: {
      listProviders: () => {
        if (providers instanceof Error) throw providers
        return providers
      },
      ...(models ? { listModels: models } : {})
    }
  }
}

test('宿主自己注册的 provider 不算插件提供', async () => {
  const directory = await collectPluginLlmDirectory(
    [
      source('dsh-connect-qoder', [{ id: 'qoder', name: 'Qoder' }, { id: 'deepseek' }])
    ],
    ['deepseek']
  )
  assert.deepEqual(
    directory.providers.map((provider) => provider.provider),
    ['qoder']
  )
  assert.equal(directory.failures.length, 0)
})

test('跨扩展汇总，同名 provider 只算先到的那一个', async () => {
  const directory = await collectPluginLlmDirectory(
    [
      source('a', [{ id: 'shared' }, { id: 'only-a' }], undefined, '插件 A'),
      source('b', [{ id: 'shared' }, { id: 'only-b' }], undefined, '插件 B')
    ],
    []
  )
  assert.deepEqual(
    directory.providers.map((provider) => [provider.provider, provider.extensionId]),
    [
      ['shared', 'a'],
      ['only-a', 'a'],
      ['only-b', 'b']
    ]
  )
  assert.equal(directory.providers[0].extensionName, '插件 A')
})

test('listModels 失败只记 modelsError，provider 仍然列出', async () => {
  const directory = await collectPluginLlmDirectory(
    [source('a', [{ id: 'qoder' }], () => {
      throw new Error('adapter 没实现 listModels')
    })],
    []
  )
  assert.equal(directory.providers.length, 1)
  assert.deepEqual(directory.providers[0].models, [])
  assert.equal(directory.providers[0].modelsError, 'adapter 没实现 listModels')
})

test('listProviders 抛了的扩展进 failures，不影响别的扩展', async () => {
  const directory = await collectPluginLlmDirectory(
    [source('broken', new Error('容器已释放')), source('ok', [{ id: 'qoder' }])],
    []
  )
  assert.deepEqual(directory.failures, [{ extensionId: 'broken', error: '容器已释放' }])
  assert.deepEqual(
    directory.providers.map((provider) => provider.provider),
    ['qoder']
  )
})

test('模型元数据按 dsh 的默认口径摊平', async () => {
  const directory = await collectPluginLlmDirectory(
    [
      // vendor 的 provider 形状是 `{ id, name }`（prepareRoutes 拍出来的）
      source('a', [{ id: 'qoder', name: 'Qoder' }], () => [
        { id: 'q1', name: 'Qoder One', description: '快', badge: 'beta', inputModalities: ['text', 'image'] },
        { id: 'q2', name: '', description: '' },
        { provider: 'qoder' },
        'nope'
      ])
    ],
    []
  )
  const [provider] = directory.providers
  assert.equal(provider.displayName, 'Qoder')
  assert.deepEqual(provider.models, [
    { id: 'q1', name: 'Qoder One', description: '快', inputModalities: ['text', 'image'], badge: 'beta' },
    { id: 'q2', name: 'q2' }
  ])
})

test('读不出 id 的 provider 直接丢掉，不造空壳', async () => {
  const directory = await collectPluginLlmDirectory([source('a', [{ displayName: '无 id' }, null, 42])], [])
  assert.deepEqual(directory.providers, [])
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
