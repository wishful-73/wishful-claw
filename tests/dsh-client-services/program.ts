/*
 * T-391 刀 2 回归：市场插件 `inject` 里那串服务的真实语义。
 *
 * 钉的是**插件真会碰到的三处**（不是我们想象的接口）：
 *   1. `ctx.locale.register(ns, { zh, en })` + `ctx.locale.bind(ns)` → 回退链与 `{name}` 替换；
 *   2. `ctx.effect(fn, label)` → 跑一次就够，返回的 dispose 必须被宿主记账（卸载时撤得掉）；
 *   3. `ctx.inject(names, cb)` → 服务缺一个就整段不回调（市场插件靠这个决定哪些栏画不画）。
 *
 * 三处里任何一处语义走偏，表现都是「市场装上了、界面出来了、点不动」——
 * 最难查的一类，所以用单测钉死。
 */

import assert from 'node:assert/strict'

import {
  createDshLifecycleSeat,
  createDshLocale,
  createDshRemoteStub
} from '../../src/renderer/src/lib/plugins/dsh-client-services'
import { DSH_PRIMITIVE_CONTROLS } from '../../src/renderer/src/lib/plugins/dsh-primitives-controls'
import { createDshPrimitives } from '../../src/renderer/src/lib/plugins/dsh-primitives-min'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

test('locale：中文缺键回退到英文，再缺就回 key 本身', () => {
  const locale = createDshLocale('zh')
  locale.register('market', { zh: { title: '市场', onlyEn: undefined as unknown as string }, en: { title: 'Market', onlyEn: 'EN only' } })

  const t = locale.bind('market')
  assert.equal(t('title'), '市场')
  // 中文那份里没有 onlyEn，dsh 的语义是「看英文」，不是「显示 key」。
  assert.equal(t('onlyEn'), 'EN only')
  assert.equal(t('missing.key'), 'missing.key')
})

test('locale：`{name}` 占位替换只吃参数里有的字段', () => {
  const locale = createDshLocale('zh')
  locale.register('market', { zh: { greet: '你好 {name}，{unknown} 保留' } })
  assert.equal(locale.bind('market')('greet', { name: '小妲' }), '你好 小妲，{unknown} 保留')
})

test('locale：同一命名空间重复 bind 拿到同一个函数（插件会把它塞进 memo 依赖）', () => {
  const locale = createDshLocale('zh')
  assert.equal(locale.bind('market'), locale.bind('market'))
})

test('locale：register 的两种签名都认，返回的 dispose 能撤掉字典', () => {
  const locale = createDshLocale('zh')
  const disposeA = locale.register('a', { zh: { k: 'A' } })
  // 三参签名：`register(ns, 'zh', dict)`。
  const disposeB = locale.register('b', 'zh', { k: 'B' })
  assert.equal(locale.bind('a')('k'), 'A')
  assert.equal(locale.bind('b')('k'), 'B')
  disposeA()
  disposeB()
  assert.equal(locale.bind('a')('k'), 'k')
  assert.equal(locale.bind('b')('k'), 'k')
})

test('locale：common 命名空间的键会被别的命名空间兜底查到', () => {
  const locale = createDshLocale('zh')
  locale.register('common', { zh: { cancel: '取消' } })
  assert.equal(locale.bind('market')('cancel'), '取消')
})

test('effect：当场跑、返回值记进宿主账本', () => {
  const tracked: Array<() => void> = []
  const seat = createDshLifecycleSeat({ resolve: () => undefined, trackDisposable: (d) => tracked.push(d) })
  let ran = 0
  const dispose = seat.effect(() => {
    ran += 1
    return () => undefined
  }, 'dictionaries')
  assert.equal(ran, 1, 'effect 必须当场执行 —— 插件注册字典靠的就是这一下')
  assert.equal(tracked.length, 1, '返回的 dispose 必须记账，否则卸载时字典留着')
  dispose()
})

test('effect：返回 undefined 也不炸（绝大多数 effect 就是这样）', () => {
  const tracked: Array<() => void> = []
  const seat = createDshLifecycleSeat({ resolve: () => undefined, trackDisposable: (d) => tracked.push(d) })
  const dispose = seat.effect(() => undefined)
  assert.equal(tracked.length, 0)
  dispose()
})

test('inject：服务齐了才回调，缺一个就整段跳过', () => {
  const seat = createDshLifecycleSeat({
    resolve: (name) => (name === 'sessions' ? { id: 's' } : undefined),
    trackDisposable: () => undefined
  })
  let called = 0
  seat.inject(['sessions', 'inputTriggers'], () => {
    called += 1
  })
  assert.equal(called, 0, 'inputTriggers 没提供 —— 市场插件就是靠这个把那一栏收起来')
  seat.inject(['sessions'], (scope) => {
    called += 1
    assert.deepEqual(scope, { sessions: { id: 's' } })
  })
  assert.equal(called, 1)
})

test('primitives：市场插件的准入五件套必须是真组件，不能是占位', () => {
  for (const name of ['Button', 'Input', 'Modal', 'Toast', 'Tooltip']) {
    const component = DSH_PRIMITIVE_CONTROLS[name]
    assert.equal(typeof component, 'function', `${name} 缺了市场插件整个 section 都不渲染`)
  }
})

test('primitives：门面里能取到这五件，且图标仍是占位（不炸）', () => {
  const primitives = createDshPrimitives({ onMissing: () => undefined })
  for (const name of ['Button', 'Input', 'Modal', 'Toast', 'Tooltip']) {
    assert.equal(typeof primitives[name], 'function')
  }
  assert.equal(typeof primitives.IconSearchOutlineMedium, 'function')
})

test('remote：没有 RPC 通道时如实回 unsupported，而不是空数据', async () => {
  const remote = createDshRemoteStub() as {
    credentials: { describe: () => Promise<{ ok: boolean; code?: string }> }
  }
  const described = await remote.credentials.describe()
  assert.equal(described.ok, false)
  assert.equal(described.code, 'unsupported')
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok  ${name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${name}`)
      console.log(`      ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`\ndsh-client-services: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
