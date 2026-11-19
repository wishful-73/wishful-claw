/*
 * T-395 回归：`ctx.inputTriggers` 的四条语义。
 *
 * 钉的是插件**真会依赖**的四件事（不是我们想象的接口）：
 *   1. `registerSource(src)` 收下、按 `trigger + name` 去重、重复要抛（dsh 就是这么定的）；
 *   2. 返回的 disposer 幂等，撤掉之后同名还能再注册（插件重装/HMR 会走这条路）；
 *   3. `sessionOf()` 给的控制器读的是同一份源快照、能退订、退订后不再收通知；
 *   4. 缺 `trigger` / `name` 当场抛 —— 静默收下等于「插件以为挂上了，用户永远看不到」。
 */

import assert from 'node:assert/strict'

import {
  createDshInputTriggers,
  type DshInputTriggerSource
} from '../../src/renderer/src/lib/plugins/dsh-input-triggers'
import { createInputTriggerLedger } from '../../src/renderer/src/lib/plugins/dsh-input-trigger-ledger'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

function source(trigger: string, name: string, order?: number): DshInputTriggerSource {
  return order === undefined ? { trigger, name } : { trigger, name, order }
}

test('registerSource：收下、给 disposer、listSources 里能查到', () => {
  const svc = createDshInputTriggers()
  const dispose = svc.registerSource(source('/', 'skills'))
  assert.deepEqual(
    svc.listSources().map((item) => `${item.trigger}${item.name}`),
    ['/skills']
  )
  dispose()
  assert.deepEqual(svc.listSources(), [])
})

test('registerSource：同一 trigger+name 重复注册要抛（dsh 的语义）', () => {
  const svc = createDshInputTriggers()
  svc.registerSource(source('@', 'files'))
  assert.throws(() => svc.registerSource(source('@', 'files')), /补全源已存在/)
  // trigger 不同不算重复：`/files` 与 `@files` 是两个不同的源。
  svc.registerSource(source('/', 'files'))
  assert.equal(svc.listSources().length, 2)
})

test('registerSource：缺 trigger 或 name 当场抛，不静默收下', () => {
  const svc = createDshInputTriggers()
  assert.throws(() => svc.registerSource({ trigger: '', name: 'x' }), /非空字符串/)
  assert.throws(() => svc.registerSource({ trigger: '/', name: '  ' }), /非空字符串/)
  assert.equal(svc.listSources().length, 0)
})

test('registerSource：disposer 幂等，撤掉后同名可再注册', () => {
  const svc = createDshInputTriggers()
  const dispose = svc.registerSource(source('/', 'skills'))
  dispose()
  dispose() // 再调一次不该抛、也不该影响后来者
  const again = svc.registerSource(source('/', 'skills'))
  assert.equal(svc.listSources().length, 1)
  again()
  assert.equal(svc.listSources().length, 0)
})

test('listSources：先按 trigger、再按 order、最后按注册序，稳定不漂', () => {
  const svc = createDshInputTriggers()
  svc.registerSource(source('@', 'b', 20))
  svc.registerSource(source('/', 'z'))
  svc.registerSource(source('@', 'a', 10))
  svc.registerSource(source('@', 'c', 10)) // 与 a 同 order：注册晚的排后面
  assert.deepEqual(
    svc.listSources().map((item) => `${item.trigger}${item.name}`),
    ['/z', '@a', '@c', '@b']
  )
})

test('onRegister：每收一条喊一次，带总数（宿主拿它说「菜单还没接」）', () => {
  const seen: string[] = []
  const svc = createDshInputTriggers({
    onRegister: (item, total) => seen.push(`${item.trigger}${item.name}@${total}`)
  })
  svc.registerSource(source('/', 'one'))
  svc.registerSource(source('@', 'two'))
  assert.deepEqual(seen, ['/one@1', '@two@2'])
})

test('sessionOf：控制器读同一份快照，能退订，退订后不再收通知', () => {
  const svc = createDshInputTriggers()
  const before = svc.registerSource(source('/', 'a'))
  const controller = svc.sessionOf()

  assert.deepEqual(
    controller.sources.map((item) => item.name),
    ['a']
  )

  let hits = 0
  const off = controller.subscribe(() => {
    hits += 1
  })
  svc.registerSource(source('/', 'b'))
  assert.equal(hits, 1)
  assert.deepEqual(
    controller.sources.map((item) => item.name),
    ['a', 'b']
  )

  off()
  svc.registerSource(source('/', 'c'))
  assert.equal(hits, 1, '退订之后不该再收到通知')

  // 控制器 dispose = 它自己的订阅全撤；**源不归它注销**（源归注册者）。
  const controller2 = svc.sessionOf()
  controller2.dispose()
  assert.equal(svc.listSources().length, 3)

  before()
})

test('sessionOf：dispose 之后的 subscribe 是空操作（插件晚挂的监听不残留）', () => {
  const svc = createDshInputTriggers()
  const controller = svc.sessionOf()
  controller.dispose()
  let hits = 0
  const off = controller.subscribe(() => {
    hits += 1
  })
  svc.registerSource(source('/', 'x'))
  off()
  assert.equal(hits, 0)
})

test('账本：按插件记归属，重复同一条不重复计', () => {
  const ledger = createInputTriggerLedger()
  ledger.note('p1', { trigger: '/', name: 'skill' })
  ledger.note('p1', { trigger: '/', name: 'skill' })
  ledger.note('p1', { trigger: '@', name: 'file' })
  ledger.note('p2', { trigger: '/', name: 'theme' })
  assert.equal(ledger.countOf('p1'), 2)
  assert.equal(ledger.countOf('p2'), 1)
  assert.deepEqual(ledger.entriesOf('p1'), [
    { trigger: '/', name: 'skill' },
    { trigger: '@', name: 'file' }
  ])
})

test('账本：卸载销账不留地址，未记过的插件读 0', () => {
  const ledger = createInputTriggerLedger()
  ledger.note('p1', { trigger: '/', name: 'skill' })
  assert.equal(ledger.forget('p1'), 1)
  assert.equal(ledger.countOf('p1'), 0)
  assert.deepEqual(ledger.entriesOf('p1'), [])
  assert.equal(ledger.forget('never-seen'), 0)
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
