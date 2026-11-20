/*
 * T-435 回归：渲染侧服务图（`ctx.provide`）。
 *
 * 起因是官方市场插件 `apply` 的第一句：
 *
 *   if (typeof ctx.provide === "function") ctx.provide("market", marketControl)
 *
 * 以前门面把它当函数返回、调用即抛，于是整个市场 `mounting failed`。
 * 这组断言钉住三件事：
 *
 *   1. 门面口径不许含糊 —— 没座位就**没有** `ctx.provide`；有座位就真注册；
 *   2. 服务表照 cordis 的契约（重名抛、撤销即消失、谓词为假视为不存在）；
 *   3. `ctx.inject` 对晚到的服务要能被叫醒（市场插件靠它拿 `settingsScope` 那串）。
 */

import assert from 'node:assert/strict'

import { guardContext } from '../../src/renderer/src/lib/extensions/guard'
import { createDshLifecycleSeat } from '../../src/renderer/src/lib/plugins/dsh-client-services'
import {
  disposeDshProvidedServices,
  dshProvidedRevision,
  provideDshService,
  providedDshServiceNames,
  providedDshServiceOwner,
  resetProvidedDshServices,
  resolveProvidedDshService,
  subscribeDshProvided
} from '../../src/renderer/src/lib/plugins/dsh-service-provide'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function fresh(): void {
  resetProvidedDshServices()
}

test('provide 之后 resolve 拿得到，名字与 owner 都对得上', () => {
  fresh()
  const dispose = provideDshService('dshmarket', 'market', { render: () => 'x' })
  const value = resolveProvidedDshService('market') as { render: () => string }
  assert.equal(value.render(), 'x')
  assert.equal(providedDshServiceOwner('market'), 'dshmarket')
  assert.deepEqual(providedDshServiceNames(), ['market'])
  dispose()
})

test('同名服务只能有一个 owner：第二个插件抛错且点名两边', () => {
  fresh()
  provideDshService('plugin-a', 'market', {})
  let message = ''
  try {
    provideDshService('plugin-b', 'market', {})
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  assert.ok(message.includes('plugin-b') && message.includes('plugin-a'), message)
  assert.equal(providedDshServiceOwner('market'), 'plugin-a')
})

test('同一个插件重复 provide 同名服务 = 重装：后者生效', () => {
  fresh()
  provideDshService('dshmarket', 'market', { v: 1 })
  const dispose = provideDshService('dshmarket', 'market', { v: 2 })
  assert.deepEqual(resolveProvidedDshService('market'), { v: 2 })
  dispose()
  assert.equal(resolveProvidedDshService('market'), undefined)
})

test('撤销后服务消失；disposer 幂等，不会把新一份撤掉', () => {
  fresh()
  const first = provideDshService('dshmarket', 'market', { v: 1 })
  first()
  first()
  assert.equal(resolveProvidedDshService('market'), undefined)

  const second = provideDshService('dshmarket', 'market', { v: 2 })
  first() // 迟到的旧 disposer：不许动新的
  assert.deepEqual(resolveProvidedDshService('market'), { v: 2 })
  second()
})

test('可用性谓词为假：对外当作没有这个服务（不是半活）', () => {
  fresh()
  let ready = false
  provideDshService('dshmarket', 'market', { v: 1 }, () => ready)
  assert.equal(resolveProvidedDshService('market'), undefined)
  ready = true
  assert.deepEqual(resolveProvidedDshService('market'), { v: 1 })
})

test('谓词自己抛：当作不可用，不把读取方带崩', () => {
  fresh()
  provideDshService('dshmarket', 'market', { v: 1 }, () => {
    throw new Error('boom')
  })
  assert.equal(resolveProvidedDshService('market'), undefined)
})

test('卸载兜底只撤这个插件的服务', () => {
  fresh()
  provideDshService('plugin-a', 'market', {})
  provideDshService('plugin-b', 'others', {})
  disposeDshProvidedServices('plugin-a')
  assert.equal(resolveProvidedDshService('market'), undefined)
  assert.deepEqual(resolveProvidedDshService('others'), {})
})

test('变化会通知订阅者，版本号单调递增', () => {
  fresh()
  const before = dshProvidedRevision()
  let hits = 0
  const off = subscribeDshProvided(() => {
    hits += 1
  })
  const dispose = provideDshService('dshmarket', 'market', {})
  dispose()
  off()
  assert.equal(hits, 2)
  assert.ok(dshProvidedRevision() > before)
})

test('门面：没注册座位时 ctx.provide 根本不存在（插件会探测后跳过）', () => {
  const ctx = guardContext({
    pluginId: 'demo',
    injected: [],
    resolve: () => undefined,
    reportFailure: () => undefined
  })
  assert.equal(typeof ctx.provide, 'undefined')
  assert.equal('provide' in ctx, false)
})

test('门面：给了座位就真注册，返回值是可撤的 disposer', () => {
  fresh()
  const ctx = guardContext({
    pluginId: 'dshmarket',
    injected: [],
    resolve: () => undefined,
    reportFailure: () => undefined,
    provide: (name, value, check) => provideDshService('dshmarket', name, value, check)
  })
  const provide = ctx.provide as (name: string, value: unknown) => () => void
  const dispose = provide('market', { v: 1 })
  assert.deepEqual(resolveProvidedDshService('market'), { v: 1 })
  assert.equal('provide' in ctx, true)
  dispose()
  assert.equal(resolveProvidedDshService('market'), undefined)
})

test('门面：服务名必须是字符串，第三个参数必须是函数', () => {
  const ctx = guardContext({
    pluginId: 'dshmarket',
    injected: [],
    resolve: () => undefined,
    reportFailure: () => undefined,
    provide: () => () => undefined
  })
  const provide = ctx.provide as (name: unknown, value?: unknown, check?: unknown) => unknown
  assert.throws(() => provide(''), /非空字符串/)
  assert.throws(() => provide('market', {}, 'nope'), /可用性谓词/)
})

test('ctx.inject 晚到的服务：provide 上来之后要回调', () => {
  fresh()
  const seat = createDshLifecycleSeat({
    resolve: (name) => resolveProvidedDshService(name),
    trackDisposable: () => undefined,
    onServiceChange: subscribeDshProvided
  })
  let seen: unknown = null
  seat.inject(['late'], (scope) => {
    seen = scope.late
  })
  assert.equal(seen, null)
  const dispose = provideDshService('other-plugin', 'late', 42)
  assert.equal(seen, 42)
  dispose()
})

test('ctx.inject 已经就位时当场回调，不重复回调', () => {
  fresh()
  provideDshService('other-plugin', 'ready', 'now')
  const seat = createDshLifecycleSeat({
    resolve: (name) => resolveProvidedDshService(name),
    trackDisposable: () => undefined,
    onServiceChange: subscribeDshProvided
  })
  let hits = 0
  seat.inject(['ready'], () => {
    hits += 1
  })
  assert.equal(hits, 1)
  provideDshService('third-plugin', 'unrelated', 1)
  assert.equal(hits, 1)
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

console.log(`dsh-service-provide: ${tests.length - failed}/${tests.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
