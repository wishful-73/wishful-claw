/*
 * T-385 刀 3 回归：ctx 门面白名单。
 *
 * 钉三件必须拒绝的事（判据 3）：
 *   1. 没声明就取服务；
 *   2. 顺着服务返回值摸到宿主 Context；
 *   3. 冒充别家的主题来源。
 *
 * 再加一条「拒绝必须点到包名」—— 报错里没有 pluginId 的话，
 * 用户只会看到一段「怎么调都不对」，找不到是谁干的。
 */

import assert from 'node:assert/strict'

import { guardContext, looksLikeContext, type GuardEnvironment } from '../../src/renderer/src/lib/extensions/guard'
import {
  countDshClientEventListeners,
  resetDshClientEventsForTests
} from '../../src/renderer/src/lib/extensions/client-events'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

interface Harness {
  env: GuardEnvironment
  failures: Array<{ pluginId: string; message: string }>
  ctx: ReturnType<typeof guardContext>
}

function harness(overrides: Partial<GuardEnvironment> & { services?: Record<string, unknown> } = {}): Harness {
  const failures: Array<{ pluginId: string; message: string }> = []
  const services = overrides.services ?? {}
  const env: GuardEnvironment = {
    pluginId: 'demo',
    injected: [],
    resolve: (name: string) => services[name],
    reportFailure: (error, pluginId) => failures.push({ pluginId, message: error.message }),
    ...overrides
  }
  return { env, failures, ctx: guardContext(env) }
}

function throws(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('期望抛错，但没有抛')
}

test('没声明就取服务：拒绝且点到包名', () => {
  const h = harness({ services: { slots: { register: () => () => undefined } } })
  const message = throws(() => h.ctx.slots)
  assert.ok(message.includes('demo'), message)
  assert.ok(message.includes('inject'), message)
  assert.equal(h.failures.length, 1)
  assert.equal(h.failures[0].pluginId, 'demo')
})

test('读完全不存在的东西：说清楚有什么可用', () => {
  const h = harness()
  const message = throws(() => h.ctx.database)
  assert.ok(message.includes('database'), message)
  assert.ok(message.includes('ctx.get'), message)
})

test('服务返回值带 Cordis Context 特征：拒绝', () => {
  const fakeContext = { plugin: () => undefined, provide: () => undefined, get: () => undefined }
  const h = harness({ injected: ['tools'], services: { tools: () => fakeContext } })
  const message = throws(() => (h.ctx.get('tools') as () => unknown)())
  assert.ok(message.includes('Context'), message)
})

test('looksLikeContext：三个函数齐了才算 Context', () => {
  assert.equal(looksLikeContext({ plugin() {}, provide() {}, get() {} }), true)
  assert.equal(looksLikeContext({ plugin() {}, provide() {} }), false)
  assert.equal(looksLikeContext(null), false)
  assert.equal(looksLikeContext('x'), false)
})

test('get 不要求声明，但没提供时返回 undefined', () => {
  const h = harness()
  assert.equal(h.ctx.get('nothing'), undefined)
})

test('主题来源被强制替换成当前插件 —— 冒充不成立', () => {
  const calls: Array<[string, unknown]> = []
  const h = harness({
    injected: ['theme'],
    theme: {
      overrideTokens: (source, tokens) => {
        calls.push([source, tokens])
        return () => undefined
      }
    }
  })
  const theme = h.ctx.theme as { overrideTokens: (s: string, t: unknown) => unknown }
  theme.overrideTokens('别家', { '--app-background': 'red' })
  assert.deepEqual(calls, [['demo', { '--app-background': 'red' }]])
})

test('theme.overrideTokens 单参调用：提示两参形状', () => {
  const h = harness({
    injected: ['theme'],
    theme: { overrideTokens: () => () => undefined }
  })
  const theme = h.ctx.theme as { overrideTokens: (s: unknown, t: unknown) => unknown }
  const message = throws(() => theme.overrideTokens({ '--x': 1 }, undefined))
  assert.ok(message.includes('两个参数'), message)
})

test('slots.register 没有 name：拒绝', () => {
  const h = harness({ injected: ['slots'], slots: { register: () => () => undefined } })
  const slots = h.ctx.slots as { register: (o: unknown, c: unknown) => unknown }
  const message = throws(() => slots.register({}, 'component'))
  assert.ok(message.includes('name'), message)
})

test('slots.register 正常：强制分配 priority 并记账', () => {
  const seen: Array<Record<string, unknown>> = []
  const ledger: Array<{ slot: string; priority: number | undefined }> = []
  const h = harness({
    injected: ['slots'],
    slots: {
      register: (options) => {
        seen.push(options)
        return () => undefined
      }
    },
    allocatePriority: () => 7,
    ledger
  })
  const slots = h.ctx.slots as { register: (o: unknown, c: unknown) => unknown }
  slots.register({ name: 'main' }, 'comp')
  assert.deepEqual(seen, [{ name: 'main', priority: 7 }])
  assert.deepEqual(ledger, [{ slot: 'main', priority: 7 }])
})

test('chain 座不参与优先级排序', () => {
  const seen: Array<Record<string, unknown>> = []
  const h = harness({
    injected: ['slots'],
    slots: {
      register: (options) => {
        seen.push(options)
        return () => undefined
      },
      spec: () => ({ kind: 'chain' })
    },
    allocatePriority: () => 7
  })
  const slots = h.ctx.slots as { register: (o: unknown, c: unknown) => unknown }
  slots.register({ name: 'chain.slot' }, 'comp')
  assert.deepEqual(seen, [{ name: 'chain.slot' }])
})

test('定时器未声明 timer：拒绝', () => {
  const h = harness()
  const message = throws(() => (h.ctx.timeout as (fn: () => void, ms: number) => unknown)(() => undefined, 1))
  assert.ok(message.includes('timer'), message)
})

test('声明 timer 后 timeout 返回 dispose', () => {
  const h = harness({ injected: ['timer'] })
  const dispose = (h.ctx.timeout as (fn: () => void, ms: number) => unknown)(() => undefined, 5)
  assert.equal(typeof dispose, 'function')
  ;(dispose as () => void)()
})

test('throttle 未实现：报未实现，不给假套子', () => {
  const h = harness({ injected: ['timer'] })
  const message = throws(() => (h.ctx.throttle as (fn: () => void, ms: number) => unknown)(() => undefined, 5))
  assert.ok(message.includes('还没实现'), message)
})

test('生命周期动词：报未接线而不是静默成功', () => {
  const h = harness()
  const message = throws(() => (h.ctx.effect as (fn: () => void) => unknown)(() => undefined))
  assert.ok(message.includes('还没接线'), message)
})

test('ctx 只读：赋值被拒', () => {
  const h = harness()
  const message = throws(() => {
    ;(h.ctx as Record<string, unknown>).anything = 1
  })
  assert.ok(message.includes('只读'), message)
})

test('has：只承认声明过的服务与已开放的动词', () => {
  const h = harness({ injected: ['theme'], theme: { overrideTokens: () => () => undefined } })
  assert.equal('get' in h.ctx, true)
  assert.equal('theme' in h.ctx, true)
  assert.equal('slots' in h.ctx, false)
  assert.equal('timeout' in h.ctx, false)
})

test('T-496：agent/* 订阅走真接线，卸载后监听归零（装两次也不叠加）', () => {
  resetDshClientEventsForTests()
  const disposers: Array<() => void> = []
  const h = harness({ trackDisposable: (dispose) => disposers.push(dispose) })
  const on = h.ctx.on as (name: string, listener: () => void) => () => void
  const off = on('agent/status', () => undefined)
  assert.equal(countDshClientEventListeners('agent/status'), 1)
  assert.equal(disposers.length, 1, '订阅必须被宿主记账，否则卸载时没人撤')
  // 插件自己再撤一次：别的订阅方的监听不能被带走
  off()
  assert.equal(countDshClientEventListeners('agent/status'), 0)
  // 重装一次，再用宿主记账的 disposer 卸载 —— 归零
  on('agent/status', () => undefined)
  assert.equal(countDshClientEventListeners('agent/status'), 1)
  for (const dispose of disposers) dispose()
  assert.equal(countDshClientEventListeners('agent/status'), 0)
  resetDshClientEventsForTests()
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

console.log(`plugin-guard: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
