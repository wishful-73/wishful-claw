/*
 * T-463 回归：`ctx.configForms` 服务 —— 插件真会碰的那几发。
 *
 * 钉的是**市场里出过事的那条链**：
 *   `dsh-composer-plus/client.js` 写着
 *   `inject: [… 'configForms']`、`ctx.configForms.get('locale')`，
 *   拿到 form 后只调 `subscribe` / `getSnapshot` / `set('preference', id)`。
 *
 * 服务缺席时它被门面拒掉，市场把结果读成「composer-plus 的设置面板读不到配置」。
 * 所以这里钉三件事：**get 永不返回 undefined**、**语言偏好真能写下去**、**没实现的命名空间降级但不炸**。
 */

import assert from 'node:assert/strict'

import { createDshLocale } from '../../src/renderer/src/lib/plugins/dsh-client-services'
import {
  createDshConfigForms,
  type DshConfigFormsBridge
} from '../../src/renderer/src/lib/plugins/dsh-config-forms'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 一份能记账的本地 locale，替掉渲染层那实力。 */
function spyLocale(active: 'zh' | 'en' = 'zh'): {
  locale: ReturnType<typeof createDshLocale>
  setCalls: Array<'zh' | 'en'>
} {
  const locale = createDshLocale(active)
  const setCalls: Array<'zh' | 'en'> = []
  const original = locale.setLocale.bind(locale)
  locale.setLocale = (id) => {
    setCalls.push(id)
    original(id)
  }
  return { locale, setCalls }
}

test('get：locale 那条永远返回对象，快照里带 preference（官方 controller 同形）', () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)

  const form = forms.get('locale')
  assert.notEqual(form, undefined, 'get 返回 undefined 时插件读 .subscribe 当场 TypeError')
  assert.equal(form.namespace, 'locale')
  const snapshot = form.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  // 我们没存过偏好 → 如实「跟随系统」，不编成当前语言。
  assert.deepEqual(snapshot.value, { preference: 'system' })
})

test('get：同一个命名空间两次拿到同一个对象（插件会拿它当 memo 依赖）', () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)
  assert.equal(forms.get('locale'), forms.get('locale'))
  assert.equal(forms.get('some-ns'), forms.get('some-ns'))
})

test('set：选英文真的切过去，返回 true，订阅者被喊醒', async () => {
  const { locale, setCalls } = spyLocale('zh')
  const forms = createDshConfigForms(locale)
  const form = forms.get('locale')

  let notified = 0
  const off = form.subscribe(() => {
    notified += 1
  })

  assert.equal(await form.set('preference', 'en'), true)
  assert.deepEqual(setCalls, ['en'], 'set 必须真的调 locale.setLocale，否则插件自己的字典不跟着变')
  assert.equal(locale.getSnapshot().active, 'en')
  assert.deepEqual(form.getSnapshot().value, { preference: 'en' })
  assert.equal(notified, 1)

  // 没注册的键、非字符串、不认识的语言：一律 false，不写脏值。
  assert.equal(await form.set('theme', 'dark'), false)
  assert.equal(await form.set('preference', 42), false)
  assert.equal(await form.set('preference', 'ja'), false)
  assert.deepEqual(setCalls, ['en'], '被拒的写入不能漏到 locale 上')
  assert.equal(notified, 1)

  off()
  await form.set('preference', 'zh')
  assert.equal(notified, 1, '退订之后不该再收到通知')
})

test('set：选「跟随系统」不下发语言（语言本来就跟 navigator 走）', async () => {
  const { locale, setCalls } = spyLocale('zh')
  const forms = createDshConfigForms(locale)
  const form = forms.get('locale')

  await form.set('preference', 'en')
  assert.equal(await form.set('preference', 'system'), true)
  assert.deepEqual(setCalls, ['en'], 'system 只是把偏好记回去，不该反过来改语言')
  assert.deepEqual(form.getSnapshot().value, { preference: 'system' })
})

test('unset：偏好回到 system，返回 true；别的键返回 false', async () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)
  const form = forms.get('locale')

  await form.set('preference', 'en')
  assert.equal(await form.unset('preference'), true)
  assert.deepEqual(form.getSnapshot().value, { preference: 'system' })
  assert.equal(await form.unset('nope'), false)
})

test('订阅：语言被别处改掉（设置页 / 另一个插件）时这里也响', () => {
  const { locale } = spyLocale('zh')
  const forms = createDshConfigForms(locale)
  const form = forms.get('locale')

  let notified = 0
  const off = form.subscribe(() => {
    notified += 1
  })
  locale.setLocale('en')
  assert.equal(notified, 1, '不转发 locale 通知的话，面板上显示的是旧语言')
  off()
})

test('没实现的命名空间：给惰性空表单 —— 不抛、不编配置项', async () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)
  const form = forms.get('modelSettings')

  // 宿主没服务这个命名空间 → 如实 `unavailable`，别编一个 { preference } 出来。
  assert.equal(form.getSnapshot().status, 'unavailable')
  assert.deepEqual(form.getSnapshot().value, undefined, '没有 value 就是没有')
  assert.equal(await form.set('anything', 'x'), false)
  assert.equal(await form.unset('anything'), false)
  // 空订阅要返回可调用的退订函数（插件会无条件调它）。
  const off = form.subscribe(() => undefined)
  assert.equal(typeof off, 'function')
  off()
})

/*
 * T-507：`describe()` 那一面 —— `dsh-connect-trae` 的卡片就靠它认领自己。
 *
 * 它的原话（`client.js`）：
 *   served = (forms?.describe().getSnapshot().view?.namespaces ?? []).find(e => e.ns === 'trae' …)
 *   forms?.describe().load?.()
 *   forms?.describe().subscribe?.(rebind)
 * 我们给的对象只要缺 `getSnapshot`，那条 `?.` 拦不住，`apply()` 当场中断，
 * 连 `slots.inject('settings.section', …)` 都跑不到 —— 设置页里根本没有它。
 */

/** 一份照着宿主 `settings.describe` 答案造的桥，记账两件事：describe 几次、mutate 收了什么。 */
interface SpyBridge {
  bridge: DshConfigFormsBridge
  describeCalls: () => number
  mutateCalls: Array<{ ns: string; ops: readonly unknown[]; revision?: number }>
  /** 下一次（以及之后）写入的答案，用来造冲突 / 拒绝。 */
  rejectWith: (answer: { success: boolean; code?: string | null; error?: string }) => void
}

function spyBridge(
  answer: () => { success: boolean; writable?: boolean; hasDocument?: boolean; namespaces?: unknown[]; error?: string } = () => ({
    success: true,
    writable: true,
    hasDocument: true,
    namespaces: [
      { ns: 'trae', value: { pat: '', account: 'x' }, revision: 7, applies: 'live', autoGenerate: true },
      { ns: 'webServer', value: { port: 0 }, revision: 2, applies: 'live', autoGenerate: true }
    ]
  })
): SpyBridge {
  let describeCalls = 0
  const mutateCalls: SpyBridge['mutateCalls'] = []
  let mutateAnswer: { success: boolean; code?: string | null; error?: string } = { success: true }
  return {
    bridge: {
      describe: async () => {
        describeCalls += 1
        return (await answer()) as Awaited<ReturnType<DshConfigFormsBridge['describe']>>
      },
      mutate: async (input) => {
        mutateCalls.push({ ns: input.ns, ops: input.ops, revision: input.revision })
        return mutateAnswer
      }
    },
    describeCalls: () => describeCalls,
    mutateCalls,
    rejectWith: (next) => {
      mutateAnswer = next
    }
  }
}

test('describe：没有宿主通道时停在 idle，不装作「这台机器没有可配置插件」', async () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)
  const describe = forms.describe()

  assert.equal(typeof describe.getSnapshot, 'function', 'describe() 必须给面，否则 trae 那句 ?. 拦不住')
  const snapshot = describe.getSnapshot()
  assert.equal(snapshot.status, 'idle')
  assert.equal(snapshot.view, undefined)
  assert.equal(snapshot.error, null)
  // ensure 必须立即结算：没得读就是没得读，不能把插件吊死在一个永不 resolve 的 await 上。
  await describe.ensure()
  await describe.load()
  assert.equal(describe.getSnapshot().status, 'idle')
  assert.equal(describe.namespace('trae'), undefined)
})

test('describe：读宿主答案后原样供出，同名条目与 revision 都不改写', async () => {
  const { locale } = spyLocale()
  const spy = spyBridge()
  const forms = createDshConfigForms(locale, spy.bridge)
  const describe = forms.describe()

  let notified = 0
  describe.subscribe(() => {
    notified += 1
  })
  await describe.load()

  const snapshot = describe.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.view?.writable, true)
  assert.equal(snapshot.view?.hasDocument, true)
  assert.deepEqual(
    snapshot.view?.namespaces.map((entry) => entry.ns),
    ['trae', 'webServer']
  )
  // 宿主没说 revision → 我们不编一个 0 出来（编了等于替插件跳过冲突检查）。
  assert.equal(describe.namespace('trae')?.revision, 7)
  // 首次读会走 idle → loading → ready 两次快照替换，所以这里只钉「至少喊了」。
  assert.ok(notified >= 1, '读回答案必须喊一声，否则卡片永远显示旧的')
})

test('get：宿主服务的命名空间返回真值、可写，并带上 revision 围栏', async () => {
  const { locale } = spyLocale()
  const spy = spyBridge()
  const forms = createDshConfigForms(locale, spy.bridge)
  const form = forms.get('trae')

  await forms.describe().load()
  const snapshot = form.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.deepEqual(snapshot.value, { pat: '', account: 'x' })
  assert.equal(snapshot.revision, 7)
  assert.equal(snapshot.writable, true)

  assert.equal(await form.set('pat', 'abc'), true)
  assert.deepEqual(spy.mutateCalls, [{ ns: 'trae', ops: [{ op: 'set', path: ['pat'], value: 'abc' }], revision: 7 }])
  assert.equal(await form.unset('pat'), true)
  assert.deepEqual(spy.mutateCalls[1].ops, [{ op: 'unset', path: ['pat'] }])
})

test('get：宿主拒绝写入时返回 false（不报成功），并重读一次把 revision 追上', async () => {
  const { locale } = spyLocale()
  const spy = spyBridge()
  const forms = createDshConfigForms(locale, spy.bridge)
  const form = forms.get('trae')
  await forms.describe().load()

  spy.rejectWith({ success: false, code: 'SETTINGS_CONFLICT', error: '冲突' })
  const before = spy.describeCalls()
  assert.equal(await form.set('pat', 'abc'), false)
  assert.equal(spy.describeCalls(), before + 1, '冲突后不重读，下一次写还会撞同一个 revision')
})

test('get：宿主没服务这个命名空间 → 写不出去，也不编「写成功」', async () => {
  const { locale } = spyLocale()
  const spy = spyBridge()
  const forms = createDshConfigForms(locale, spy.bridge)
  const form = forms.get('nobody-serves-this')
  await forms.describe().load()

  assert.equal(form.getSnapshot().status, 'unavailable')
  assert.equal(await form.set('x', 1), false)
  assert.deepEqual(spy.mutateCalls, [], '宿主没有这条就不该往线上发写')
})

test('describe：宿主报错时如实留 error，有旧视图就继续供着', async () => {
  const { locale } = spyLocale()
  let fail = false
  const spy = spyBridge(() =>
    fail ? { success: false, error: '宿主还没有 settings 服务' } : { success: true, writable: true, hasDocument: false, namespaces: [{ ns: 'trae', value: {}, revision: 1 }] }
  )
  const forms = createDshConfigForms(locale, spy.bridge)
  const describe = forms.describe()

  await describe.load()
  assert.equal(describe.getSnapshot().status, 'ready')

  fail = true
  await describe.load()
  const snapshot = describe.getSnapshot()
  assert.equal(snapshot.status, 'ready', '旧视图不能因为一次失败重读就消失')
  assert.equal(snapshot.error, '宿主还没有 settings 服务')
  assert.equal(snapshot.view?.namespaces.length, 1)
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
  console.log(`\ndsh-config-forms: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
