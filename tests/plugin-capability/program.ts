/*
 * T-393 刀 1 回归：把 dsh 插件分成「能跑 / 缺哪一半」，判定只看产物源码。
 *
 * 钉四件事：
 *   1. 有 `$mount(` 又有 remote 引用的，判 `needs-host-runtime`，命名空间能抓到就带上；
 *   2. `inject` 里点名了我们没有的服务 → `needs-missing-service`，服务名照实列出；
 *   3. 座位名（`slots` / `theme`）不算缺服务 —— 否则每个插件都「缺」；
 *   4. `describeCapability` 说人话，且不把「只差一半」说成「坏了」。
 */

import assert from 'node:assert/strict'

import {
  capabilityOf,
  capabilitySnapshot,
  classifyClientHalf,
  describeCapability,
  readInjectFromSource,
  readRemoteNamespaces,
  recordCapability,
  subscribeCapabilities
} from '../../src/renderer/src/lib/extensions/plugin-capability'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

/** 真产物（`client-resume-button@0.1.9`）里与判定相关的那几行。 */
const PAIRED_SOURCE = `
window.__ModuleLoader__.load({
  id: 'client-resume-button',
  factory: (require) => {
    var TYPERT_REMOTE = { package: 'client-resume-button', descriptors: [
      { id: 'resume', service: 'resumeButton', namespace: 'resumeButton', method: 'resume' }
    ] }
    exports.inject = ['remote']
    exports.apply = async (ctx) => {
      var disposeRemote = await ctx.remote.$mount(TYPERT_REMOTE)
      return () => disposeRemote()
    }
    return module.exports
  }
})
`

test('成对插件：先判 needs-host-runtime，命名空间抓得到就带上', () => {
  const verdict = classifyClientHalf({
    source: PAIRED_SOURCE,
    inject: readInjectFromSource(PAIRED_SOURCE),
    available: ['remote', 'locale']
  })
  assert.equal(verdict.kind, 'needs-host-runtime')
  assert.deepEqual(verdict.namespaces, ['resumeButton'])
  // 成对插件不缺服务，它缺的是 host 半 —— 两件事不能混说
  assert.deepEqual(verdict.missing, [])
})

test('缺服务：inject 点名的服务我们没有，就照实列出来', () => {
  const verdict = classifyClientHalf({
    source: "exports.inject = ['slots', 'dsh-client-ui-settings']\nexports.apply = (ctx) => {}",
    inject: ['slots', 'dsh-client-ui-settings'],
    available: ['locale', 'theme']
  })
  assert.equal(verdict.kind, 'needs-missing-service')
  assert.deepEqual(verdict.missing, ['dsh-client-ui-settings'])
})

test('座位名不算服务：slots / theme 从不报缺', () => {
  const verdict = classifyClientHalf({
    source: "exports.inject = ['slots', 'theme', 'effect']",
    inject: ['slots', 'theme', 'effect'],
    available: []
  })
  assert.equal(verdict.kind, 'client-only')
  assert.deepEqual(verdict.missing, [])
})

test('带点的服务名看根段：remote.credentials 在 remote 在时不算缺', () => {
  const verdict = classifyClientHalf({
    source: "exports.inject = ['remote.credentials', 'locale']",
    inject: ['remote.credentials', 'locale'],
    available: ['remote', 'locale']
  })
  assert.equal(verdict.kind, 'client-only')
  assert.deepEqual(verdict.missing, [])
})

test('只有 $mount 字样、没有 remote 引用时不当成对插件（产物里字符串很多）', () => {
  const verdict = classifyClientHalf({
    source: "var note = 'call $mount( later'\nexports.apply = () => {}",
    inject: [],
    available: []
  })
  assert.equal(verdict.kind, 'client-only')
})

test('readInjectFromSource：多份声明取并集，去重', () => {
  const source = "exports.inject = ['locale'];\nvar opts = { inject: ['locale', 'remote'] }"
  assert.deepEqual(readInjectFromSource(source), ['locale', 'remote'])
})

test('readRemoteNamespaces：多个 descriptor 去重保序', () => {
  const source = "a = { namespace: 'one' }\nb = { namespace: 'two' }\nc = { namespace: 'one' }"
  assert.deepEqual(readRemoteNamespaces(source), ['one', 'two'])
})

test('describeCapability：成对插件说的是「缺一半」，不是「坏了」', () => {
  const text = describeCapability({
    kind: 'needs-host-runtime',
    namespaces: ['resumeButton'],
    missing: []
  })
  assert.match(text, /resumeButton/)
  assert.match(text, /宿主服务/)
  assert.doesNotMatch(text, /失败|坏了/)
})

test('账本：记一次能读到，重复记同一结论不触发订阅（幂等）', () => {
  let notified = 0
  const off = subscribeCapabilities(() => {
    notified += 1
  })
  recordCapability('probe-ranked', { kind: 'client-only', namespaces: [], missing: [] })
  assert.equal(notified, 1)
  recordCapability('probe-ranked', { kind: 'client-only', namespaces: [], missing: [] })
  assert.equal(notified, 1, '同一结论重复记录不该再通知订阅者')
  assert.equal(capabilityOf('probe-ranked')?.kind, 'client-only')
  assert.equal(capabilitySnapshot().get('probe-ranked')?.kind, 'client-only')
  off()
  recordCapability('probe-ranked', { kind: 'needs-host-runtime', namespaces: ['x'], missing: [] })
  assert.equal(notified, 1, '退订后不再通知')
  assert.equal(capabilityOf('probe-ranked')?.kind, 'needs-host-runtime')
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.stack : error)
  }
}

console.log(`\n${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exit(1)
