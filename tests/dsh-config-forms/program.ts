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
import { createDshConfigForms } from '../../src/renderer/src/lib/plugins/dsh-config-forms'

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
  const snapshot = form.getSnapshot() as { value?: Record<string, unknown> }
  // 我们没存过偏好 → 如实「跟随系统」，不编成当前语言。
  assert.deepEqual(snapshot, { value: { preference: 'system' } })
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
  assert.deepEqual(form.getSnapshot(), { value: { preference: 'en' } })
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
  assert.deepEqual(form.getSnapshot(), { value: { preference: 'system' } })
})

test('unset：偏好回到 system，返回 true；别的键返回 false', async () => {
  const { locale } = spyLocale()
  const forms = createDshConfigForms(locale)
  const form = forms.get('locale')

  await form.set('preference', 'en')
  assert.equal(await form.unset('preference'), true)
  assert.deepEqual(form.getSnapshot(), { value: { preference: 'system' } })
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

  assert.deepEqual(form.getSnapshot(), {}, '没有 value 就是没有，别编一个 { preference } 出来')
  assert.equal(await form.set('anything', 'x'), false)
  assert.equal(await form.unset('anything'), false)
  // 空订阅要返回可调用的退订函数（插件会无条件调它）。
  const off = form.subscribe(() => undefined)
  assert.equal(typeof off, 'function')
  off()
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
