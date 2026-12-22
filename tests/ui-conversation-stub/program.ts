/*
 * T-453 回归：`uiConversation` 桩不能被门面误判成 Cordis Context。
 *
 * 背景：桩对任何属性都返回函数，恰好凑齐 `plugin` / `provide` / `get` 三件套，
 * 于是 guard 把「我们自己发的服务」判成「宿主 Context」拒掉，插件激活被打断，
 * 报错却把矛头指向插件。这里钉住三件事：
 *   1. 桩不再被判成 Context；
 *   2. 真 Context（三件套齐全、无标记）仍然被拒 —— 别把守卫拆松了；
 *   3. 桩的契约不变：`in` 探针看得见、真调用抛人话。
 */

import assert from 'node:assert/strict'

import { guardContext, looksLikeContext, type GuardEnvironment } from '../../src/renderer/src/lib/extensions/guard'
import {
  createDshUiConversation,
  DSH_STUB_MARK
} from '../../src/renderer/src/lib/plugins/dsh-ui-conversation'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

function throws(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('预期抛错，实际没有')
}

function harness(services: Record<string, unknown>): {
  failures: string[]
  ctx: ReturnType<typeof guardContext>
} {
  const failures: string[] = []
  const env: GuardEnvironment = {
    pluginId: 'dsh-composer-plus',
    injected: ['uiConversation'],
    resolve: (name: string) => services[name],
    reportFailure: (error) => failures.push(error.message)
  }
  return { failures, ctx: guardContext(env) }
}

test('桩带标记：looksLikeContext 回 false', () => {
  const stub = createDshUiConversation()
  assert.equal((stub as Record<symbol, unknown>)[DSH_STUB_MARK], true)
  assert.equal(looksLikeContext(stub), false)
})

test('真 Context（三件套齐全）仍然判为 Context', () => {
  assert.equal(looksLikeContext({ plugin() {}, provide() {}, get() {} }), true)
})

test('桩的契约不变：in 看得见、真调用抛人话', () => {
  const stub = createDshUiConversation()
  assert.equal('uiConversation' in stub, true)
  const message = throws(() => (stub.binding as (id: string) => unknown)('x'))
  assert.ok(message.includes('没有实现'), message)
  assert.ok(message.includes('uiConversation'), message)
})

test('门面取桩服务不再被拒', () => {
  const { failures, ctx } = harness({ uiConversation: createDshUiConversation() })
  const value = (ctx as Record<string, unknown>).uiConversation
  assert.equal(failures.length, 0, failures.join(' | '))
  assert.equal(typeof value, 'object')
})

test('门面取真 Context 仍然被拒，且文案指向正确的排查方向', () => {
  const { failures, ctx } = harness({ uiConversation: { plugin() {}, provide() {}, get() {} } })
  // has 探针先问一次，真正取值时才走 denyContext —— 这里显式取一次。
  assert.equal('uiConversation' in ctx, true)
  const message = throws(() => (ctx as Record<string, unknown>).uiConversation)
  assert.ok(message.includes('Cordis Context'), message)
  assert.ok(message.includes('DSH_STUB_MARK'), message)
  assert.equal(failures.length > 0, true)
})

test('events.register：收定义、kind 必填、重复抛、撤销后可重注册', () => {
  const stub = createDshUiConversation()
  const events = (stub as Record<string, unknown>).events as { register: (definition: unknown) => () => void }
  assert.equal(typeof events.register, 'function')
  const dispose = events.register({ kind: 'cheso:preview', title: '预览', match: () => null })
  assert.equal(typeof dispose, 'function')
  assert.throws(
    () => events.register({ kind: 'cheso:preview', match: () => null }),
    /already registered/
  )
  dispose()
  dispose()
  const again = events.register({ kind: 'cheso:preview', match: () => null })
  assert.equal(typeof again, 'function')
  assert.throws(() => events.register({}), /definition\.kind/)
  again()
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

console.log(`ui-conversation-stub: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
