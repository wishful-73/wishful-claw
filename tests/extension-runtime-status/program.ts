/*
 * T-385 刀 1 回归：扩展三档状态的分级。
 *
 * 病根（T-368 追问的那个洞）：`error: null` 一个字段装不下三种处境 ——
 *   「好了」「在等依赖，服务一到就自己起来」「真坏了」。
 * 面板和市场只能靠文案猜，于是「等依赖」被当成「装了没东西」，
 * 用户看到的是去卸载，实际该做的是补一个服务提供者。
 *
 * 钉四件事：
 *   1. 优先级 —— 真异常 > 缺服务 > 没工具 > 好了；
 *   2. 「在等依赖时当然没工具」不许报成「没注册任何工具」；
 *   3. waitingFor 去重（同一服务被多个包声明是常态）；
 *   4. 报错文案必须点名缺谁、且说清宿主只提供哪些 —— 不然用户无从下手。
 */

import assert from 'node:assert/strict'

import { resolveRuntimeStatus } from '../../src/host/extensions/extension-runtime-status'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

const PROVIDED = ['tools', 'sessionProjections', 'systemPrompt']

test('工具齐了就是 ready，error 必须是 null', () => {
  const out = resolveRuntimeStatus({
    failure: null,
    waitingFor: [],
    provided: PROVIDED,
    loadedPackages: ['dsh-tool-fs'],
    toolCount: 3
  })
  assert.equal(out.status, 'ready')
  assert.equal(out.error, null)
})

test('缺服务 = waiting，且不许降级成「没注册任何工具」', () => {
  const out = resolveRuntimeStatus({
    failure: null,
    waitingFor: ['fs'],
    provided: PROVIDED,
    loadedPackages: ['dsh-tool-fs'],
    toolCount: 0
  })
  assert.equal(out.status, 'waiting')
  assert.ok(out.error && out.error.includes('fs'))
  assert.ok(!out.error.includes('没注册任何工具'))
})

test('waiting 时即便已经收到工具，仍然是 waiting —— 工具面可用不等于插件完整', () => {
  const out = resolveRuntimeStatus({
    failure: null,
    waitingFor: ['fs'],
    provided: PROVIDED,
    loadedPackages: ['combo-a', 'combo-b'],
    toolCount: 2
  })
  assert.equal(out.status, 'waiting')
})

test('waitingFor 去重，且文案点名缺谁、宿主只提供什么', () => {
  const out = resolveRuntimeStatus({
    failure: null,
    waitingFor: ['fs', 'fs', 'net'],
    provided: PROVIDED,
    loadedPackages: ['combo-a'],
    toolCount: 0
  })
  assert.equal(out.status, 'waiting')
  assert.ok(out.error)
  assert.ok(out.error.includes('fs, net'), out.error)
  assert.ok(out.error.includes('tools/sessionProjections/systemPrompt'), out.error)
})

test('既没在等依赖、又没工具 = failed（装了但没东西）', () => {
  const out = resolveRuntimeStatus({
    failure: null,
    waitingFor: [],
    provided: PROVIDED,
    loadedPackages: ['dsh-tool-empty'],
    toolCount: 0
  })
  assert.equal(out.status, 'failed')
  assert.ok(out.error && out.error.includes('没注册任何工具'))
})

test('真异常压过一切推测 —— 连 inject 都没解析出来时不许说「在等依赖」', () => {
  const out = resolveRuntimeStatus({
    failure: '模块不存在：C:\\ext\\missing.mjs',
    waitingFor: ['fs'],
    provided: PROVIDED,
    loadedPackages: ['dsh-tool-fs'],
    toolCount: 4
  })
  assert.equal(out.status, 'failed')
  assert.equal(out.error, '模块不存在：C:\\ext\\missing.mjs')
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

console.log(`extension-runtime-status: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
