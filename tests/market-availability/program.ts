/*
 * T-387 回归：市场卡片的「能不能跑」只许来自实测。
 *
 * 钉四件事：
 *   1. 未装（或装了但还没状态）= `unknown`，不许猜；
 *   2. 三档结论与 `extension/list` 的 `states[]` 一一对应；
 *   3. 包名归一化要吃得下 scope / 版本 / `.git` 三种写法；
 *   4. 缺服务时带回具体服务名，而不是一句「跑不了」。
 */

import assert from 'node:assert/strict'

import {
  marketIdentityKeys,
  normalizePackageKey,
  parseRuntimeStates,
  resolveMarketAvailability,
  type RuntimeStateRow
} from '../../src/renderer/src/lib/extensions/market-availability'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const NPM_ITEM = { id: 'dsh-tool-fs', npm: '@deepseek-ai/dsh-tool-fs' }
const INSTALLED = [{ id: 'dsh-tool-fs', name: 'dsh-tool-fs' }]

test('未安装：unknown，不猜可用性', () => {
  const out = resolveMarketAvailability({ item: NPM_ITEM, installed: [], states: [] })
  assert.equal(out.kind, 'unknown')
  assert.equal(out.extensionId, null)
})

test('装了但没有实测状态：仍是 unknown，不退化成失败', () => {
  const out = resolveMarketAvailability({ item: NPM_ITEM, installed: INSTALLED, states: [] })
  assert.equal(out.kind, 'unknown')
  assert.equal(out.extensionId, 'dsh-tool-fs')
})

test('ready：结论来自 states，不来自分类', () => {
  const states: RuntimeStateRow[] = [
    { extensionId: 'dsh-tool-fs', status: 'ready', waitingFor: [], error: null }
  ]
  const out = resolveMarketAvailability({ item: NPM_ITEM, installed: INSTALLED, states })
  assert.equal(out.kind, 'ready')
  assert.equal(out.reason, null)
})

test('waiting：带回缺谁（判据 4：要具体名，不要「仅 dsh 可运行」）', () => {
  const states: RuntimeStateRow[] = [
    {
      extensionId: 'dsh-tool-fs',
      status: 'waiting',
      waitingFor: ['fs'],
      error: '插件 @deepseek-ai/dsh-tool-fs 依赖未提供的服务：fs（宿主只提供 tools/systemPrompt）'
    }
  ]
  const out = resolveMarketAvailability({ item: NPM_ITEM, installed: INSTALLED, states })
  assert.equal(out.kind, 'waiting')
  assert.deepEqual(out.waitingFor, ['fs'])
  assert.ok(out.reason && out.reason.includes('fs'), String(out.reason))
})

test('failed：原因截到第一句，卡片只有一行位置', () => {
  const states: RuntimeStateRow[] = [
    {
      extensionId: 'dsh-tool-fs',
      status: 'failed',
      waitingFor: [],
      error: '模块不存在：C:\\x\\missing.mjs。请检查安装'
    }
  ]
  const out = resolveMarketAvailability({ item: NPM_ITEM, installed: INSTALLED, states })
  assert.equal(out.kind, 'failed')
  assert.equal(out.reason, '模块不存在：C:\\x\\missing.mjs')
})

test('包名归一化：scope / 版本 / .git 三种写法落到同一个键', () => {
  assert.equal(normalizePackageKey('@deepseek-ai/dsh-tool-fs'), 'dsh-tool-fs')
  assert.equal(normalizePackageKey('dsh-tool-fs@1.2.3'), 'dsh-tool-fs')
  assert.equal(normalizePackageKey('https://github.com/x/dsh-tool-fs.git'), 'dsh-tool-fs')
  assert.equal(normalizePackageKey('  DSH-Tool-FS  '), 'dsh-tool-fs')
  assert.equal(normalizePackageKey(''), '')
})

test('只有 repo 的条目：靠仓库末段匹配已装扩展', () => {
  const out = resolveMarketAvailability({
    item: { id: 'fs-plugin', repo: 'https://github.com/someone/dsh-tool-fs.git' },
    installed: INSTALLED,
    states: [{ extensionId: 'dsh-tool-fs', status: 'ready', waitingFor: [], error: null }]
  })
  assert.equal(out.kind, 'ready')
})

test('identity keys 去重且不含空串', () => {
  assert.deepEqual(marketIdentityKeys({ id: 'a', npm: 'a', repo: 'b/a.git' }), ['a'])
  assert.deepEqual(marketIdentityKeys({ id: '' }), [])
})

test('parseRuntimeStates：正常形状', () => {
  const rows = parseRuntimeStates({
    success: true,
    states: [
      { extensionId: 'a', status: 'ready', waitingFor: [], error: null },
      { extensionId: 'b', status: 'waiting', waitingFor: ['fs', 3], error: 'x' }
    ]
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[1].waitingFor, ['fs'])
  assert.equal(rows[1].error, 'x')
})

test('parseRuntimeStates：坏形状一律空数组（不让猜）', () => {
  assert.deepEqual(parseRuntimeStates(null), [])
  assert.deepEqual(parseRuntimeStates({ error: 'sidecar 挂了' }), [])
  assert.deepEqual(parseRuntimeStates({ states: 'nope' }), [])
  assert.deepEqual(
    parseRuntimeStates({ states: [{ extensionId: 'a', status: 'weird' }, { status: 'ready' }] }),
    []
  )
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`market-availability: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
