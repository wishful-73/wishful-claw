/*
 * T-390 刀 1 / 刀 2 / 刀 4 的纯逻辑回归。
 *
 * 这一层的错都长得像「插件的问题」：
 *   - `create` 被叫两次 → 两份 require 表 → 插件拿到第二个 react，报 Invalid hook call；
 *   - require 未命中返回 `undefined` → 插件里炸出 `undefined is not a function`，位置指向插件源码；
 *   - 未实现的座位被静默丢弃 → 插件装对了，界面什么都没出现，面板还说一切正常。
 * 所以这里守的不是「能不能跑」，是「坏的时候说不说得清」。
 */

import assert from 'node:assert/strict'

import {
  createModuleLoaderHost,
  installGlobalModuleLoader,
  missingModuleMessage
} from '../../src/renderer/src/lib/plugins/dsh-module-loader'
import {
  DSH_PLATFORM_MODULE_KEYS,
  createPlatformModuleTable
} from '../../src/renderer/src/lib/plugins/dsh-platform-modules'
import {
  createUnimplementedSlotLedger,
  dshSlotToOurSlot,
  implementedDshSlots,
  ourSlotToDshSlot
} from '../../src/renderer/src/lib/slots/dsh-slot-names'
import { evaluateClientBundle } from '../../src/renderer/src/lib/plugins/dsh-client-bundle'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 一个只返回固定值的假平台表 —— 真 React 不该进单测。 */
function table(): ReturnType<typeof createPlatformModuleTable> {
  return createPlatformModuleTable({ react: { fake: 'react' }, 'react/jsx-runtime': { fake: 'jsx' } })
}

const reactRegistration = (id = 'demo', requireSeen: string[] = []): Parameters<ReturnType<typeof createModuleLoaderHost>['target']['load']>[0] => ({
  id,
  factory: (require) => {
    const react = require('react') as { fake: string }
    requireSeen.push(react.fake)
    return { apply: () => undefined }
  }
})

test('queue：系统没起之前只入队，不求值', () => {
  const host = createModuleLoaderHost()
  let evaluated = false
  host.target.load({
    id: 'demo',
    factory: () => {
      evaluated = true
    }
  })
  assert.equal(host.target.mode, 'queue')
  assert.deepEqual(host.target.pendingQueue.map((item) => item.id), ['demo'])
  assert.equal(evaluated, false)
  assert.equal(host.registeredIds().includes('demo'), true, '入队了也算注册过')
})

test('activate：mode 转 live，队列里的立刻求值', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const seen: string[] = []
  host.target.load(reactRegistration('demo', seen))
  host.activate({ resolve: platform.resolve, availableKeys: platform.availableKeys })
  assert.equal(host.target.mode, 'live')
  assert.deepEqual(seen, ['react'])
  assert.deepEqual(host.system()?.loadedIds(), ['demo'])
})

test('create 第二次必须抛：双实例意味着两份 require 表', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  host.activate({ resolve: platform.resolve })
  assert.throws(() => host.target.create({ resolve: platform.resolve }), /只能有一份 require 表/)
  // activate 幂等（接线重跑不该炸）
  assert.equal(host.activate({ resolve: platform.resolve }), host.system())
})

test('live 之后 load 立即注册，不进队列', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  host.activate({ resolve: platform.resolve })
  host.target.load(reactRegistration('late'))
  assert.deepEqual(host.target.pendingQueue, [])
  assert.deepEqual(host.system()?.loadedIds(), ['late'])
})

test('require 未命中：带清单的明确错误，不是 undefined', () => {
  const platform = table()
  const errors: string[] = []
  const host = createModuleLoaderHost()
  host.activate({
    resolve: platform.resolve,
    availableKeys: platform.availableKeys,
    onError: (failure) => errors.push(failure.reason)
  })
  host.target.load({
    id: 'needs-primitives',
    factory: (require) => {
      require('@deepseek-ai/dsh-client-ui-primitives')
      return {}
    }
  })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /dsh-client-ui-primitives/)
  assert.match(errors[0], /react \/ react\/jsx-runtime/, '要列出可用的键')
})

test('missingModuleMessage：空表也要说人话', () => {
  assert.equal(missingModuleMessage('x', []), '插件 require("x") 拿不到模块。壳提供的平台模块：（空）')
})

test('require.async：没 loadBundle 时明确说不支持', async () => {
  const host = createModuleLoaderHost()
  const system = host.activate({ resolve: () => undefined })
  await assert.rejects(() => system.require.async('./chunk'), /还不支持异步取包内 chunk/)
})

test('require.async：给了 loadBundle 就走它', async () => {
  const host = createModuleLoaderHost()
  const system = host.activate({
    resolve: () => undefined,
    loadBundle: async (specifier) => ({ specifier, ok: true })
  })
  assert.deepEqual(await system.require.async('./chunk'), { specifier: './chunk', ok: true })
})

test('同一 id 重复注册：后者胜，且不报失败（T-393 刀 2：覆盖是正常路径）', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const system = host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: 'dup', factory: () => 'first' })
  host.target.load({ id: 'dup', factory: () => 'second' })
  assert.equal(system.exportsOf('dup'), 'second')
  // StrictMode 双跑、dev 热更、重装新版都会走到重复注册 —— 报到 onError 会让每条
  // 正常插件都显示「装上但没激活」，真错被淡没。所以这里断言「一条都不报」。
  assert.equal(failures.length, 0)
})

test('一个工厂抛错只坏这一个，别的照常在', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const system = host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: 'bad', factory: () => { throw new Error('boom') } })
  host.target.load({ id: 'good', factory: () => 'ok' })
  assert.deepEqual(failures, ['boom'])
  assert.equal(system.exportsOf('bad'), undefined)
  assert.equal(system.exportsOf('good'), 'ok')
})

test('注册项不合法：不吞，记一笔', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: '', factory: () => undefined })
  assert.match(failures[0], /缺 id 或 factory/)
})

test('dispose：产物与工厂一起撤，卸载不留账', () => {
  const host = createModuleLoaderHost()
  const system = host.activate({ resolve: () => ({}) })
  host.target.load({ id: 'gone', factory: () => 'x' })
  assert.equal(host.dispose('gone'), true)
  assert.equal(system.exportsOf('gone'), undefined)
  assert.deepEqual(host.registeredIds(), [])
  assert.equal(host.dispose('gone'), false)
})

test('挂全局：自家的旧门面会被新 host 接管（dev 热更后插件才看得见新账本）', () => {
  const first = createModuleLoaderHost()
  const scope: Record<string, unknown> = {}
  installGlobalModuleLoader(first, scope)
  // 热更 = 本模块重新执行：新 host 拿到空账本，旧 target 还挂在门面上。
  const second = createModuleLoaderHost()
  installGlobalModuleLoader(second, scope)
  assert.deepEqual(scope.__ModuleLoader__, second.target, '门面要换成新 host 的 target')
  assert.notDeepEqual(scope.__ModuleLoader__, first.target, '不能让插件继续注册到旧账本')
})

test('挂全局：别人的门面不抢（认不出账本就当第三方）', () => {
  const stranger = { load() {}, mode: 'live', pendingQueue: [] }
  const scope: Record<string, unknown> = { __ModuleLoader__: stranger }
  installGlobalModuleLoader(createModuleLoaderHost(), scope)
  assert.deepEqual(scope.__ModuleLoader__, stranger)
})

test('平台表：9 个键登记齐，只有 react 三件套就绪', () => {
  const platform = table()
  assert.deepEqual(platform.missingKeys(), [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-dockkit',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
    'react-dom',
    'react-dom/client'
  ])
  assert.equal(DSH_PLATFORM_MODULE_KEYS.length, 9)
  assert.deepEqual(platform.availableKeys(), ['react', 'react/jsx-runtime'])
  assert.equal(platform.state('react'), 'ready')
  assert.equal(platform.state('@deepseek-ai/cordis'), 'pending')
  assert.equal(platform.state('vue'), 'unknown')
})

test('平台表：运行期补实现立刻生效（vendor 后到的场景）', () => {
  const platform = table()
  assert.equal(platform.resolve('@deepseek-ai/cordis'), undefined)
  platform.register('@deepseek-ai/cordis', { Context: 'real' })
  assert.deepEqual(platform.resolve('@deepseek-ai/cordis'), { Context: 'real' })
  assert.equal(platform.missingKeys().includes('@deepseek-ai/cordis'), false)
})

test('座位名：dsh 名能反查到我们的座位，双向一致', () => {
  assert.equal(dshSlotToOurSlot('conversation.chat.turnTail'), 'message.bubble.tail')
  assert.equal(dshSlotToOurSlot('sidebar.panellist'), 'sidebar.item')
  // T-441：`sidebar` 这个座位改成接 dsh 的 `sidebar`（整块接管），`sidebar.panellist` 让给侧栏项。
  assert.equal(dshSlotToOurSlot('sidebar'), 'sidebar')
  // T-394 刀 A：`conversation.input.right` 已经开出来了，插件（resumeButton）真能落到座位上。
  assert.equal(dshSlotToOurSlot('conversation.input.right'), 'composer.input.right')
  assert.equal(ourSlotToDshSlot('composer.input.right'), 'conversation.input.right')
  assert.equal(ourSlotToDshSlot('chat.frame'), 'conversation')
  // T-471：`conversation` 是自造名（上游 131 个 key 里没有它），反查仍在，但不计入「已实现座位」。
  assert.equal(dshSlotToOurSlot('conversation'), 'chat.frame')
  assert.equal(implementedDshSlots().includes('conversation'), false)
  assert.deepEqual(implementedDshSlots(), [
    'conversation.chat.turnTail',
    // T-497 刀 1：新补的 8 个座位（dsh 名与座位 key 同名，故直接出现在这里）。
    'conversation.composer.dock',
    'conversation.input.dock',
    'conversation.input.left',
    'conversation.input.model.label',
    'conversation.input.right',
    'conversation.session.header.utilities',
    'main',
    'plugins.bundle.config',
    'settings.plugin.item',
    'settings.section',
    'settings.section.icon',
    'shell.overlay',
    'sidebar',
    'sidebar.footer.action',
    'sidebar.panellist',
    // T-478：壁纸引擎的右侧栏 tab 座位（座位给身体，服务给 tab 类型）。
    'sidebar.right.pane.tab',
    'sidebar.workspaces.session.menu.item',
    'sidebar.workspaces.session.row.action'
  ])
  // T-391 刀 2：市场插件真写的三个座位名都能落到我们的座位上。
  assert.equal(dshSlotToOurSlot('conversation.input.left'), 'composer.input.left')
  assert.equal(dshSlotToOurSlot('settings.section'), 'settings.section')
  assert.equal(dshSlotToOurSlot('plugins.bundle.config'), 'plugins.bundle.config')
  // T-393 刀 3：会话 ID 面板的座位。
  assert.equal(dshSlotToOurSlot('sidebar.footer.action'), 'sidebar.footer')
  // T-431：`settings.general.item` 座已撤（插件设置行改走 `settings.section` 页签），
  // 这里必须归零 —— 不然同一批开关又会有两个出口。
  assert.equal(dshSlotToOurSlot('settings.general.item'), null)
})

test('未实现座位账本：去重、按插件销账、新出现才返回 true', () => {
  const ledger = createUnimplementedSlotLedger()
  assert.equal(ledger.note('conversation.input.right', 'p1'), true)
  assert.equal(ledger.note('conversation.input.right', 'p1'), false, '同一插件重复要，不算新')
  assert.equal(ledger.note('conversation.input.right', 'p2'), false, '座位已被见过')
  assert.deepEqual(ledger.entries(), [
    { dshName: 'conversation.input.right', pluginIds: ['p1', 'p2'] }
  ])
  assert.equal(ledger.forget('p1'), 1)
  assert.deepEqual(ledger.entries(), [{ dshName: 'conversation.input.right', pluginIds: ['p2'] }])
  assert.equal(ledger.forget('p2'), 1)
  assert.deepEqual(ledger.entries(), [], '两个插件都走了，账要销干净')
})

test('产物：dsh 真实形状（window.__ModuleLoader__.load + {inject, apply}）能取到导出', async () => {
  const source = `
window.__ModuleLoader__.load({
  id: 'client-resume-button',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var react = require('react')
    exports.inject = ['remote']
    exports.apply = async function (ctx) { return react.fake }
    return module.exports
  }
})
`
  const host = createModuleLoaderHost()
  const platform = table()
  const scope: Record<string, unknown> = {}
  const outcome = await evaluateClientBundle({ pluginId: 'client-resume-button', source, host, platform, scope })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (!outcome.ok) return
  assert.deepEqual(outcome.exports.inject, ['remote'])
  assert.equal(typeof outcome.exports.apply, 'function')
  assert.equal(outcome.registeredId, 'client-resume-button')
  assert.deepEqual(scope.__ModuleLoader__, host.target, '门面要真的挂到作用域上')
  outcome.dispose()
  assert.deepEqual(host.registeredIds(), [])
})

test('产物：注册 id 和我们推的扩展 id 不同也能取到（按新增项）', async () => {
  const host = createModuleLoaderHost()
  const source = `window.__ModuleLoader__.load({ id: 'real-pkg-name', factory: () => ({ apply: function () {} }) })`
  const outcome = await evaluateClientBundle({
    pluginId: 'guessed-id',
    source,
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (outcome.ok) assert.equal(outcome.registeredId, 'real-pkg-name')
})

test('产物：脚本跑了但没注册 → 明确说没注册（不报 undefined）', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'quiet',
    source: 'var x = 1',
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /没有注册任何模块/)
})

test('产物：导出里没有 apply → 说清楚，不静默当成功', async () => {
  const host = createModuleLoaderHost()
  const source = `window.__ModuleLoader__.load({ id: 'noop', factory: () => ({ hello: 1 }) })`
  const outcome = await evaluateClientBundle({ pluginId: 'noop', source, host, platform: table(), scope: {} })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /没有 apply/)
  assert.deepEqual(host.registeredIds(), [], '失败要把注册的产物撤掉')
})

test('产物：require 平台表没给的模块 → 报错落到 onError，不静默', async () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const source = `
window.__ModuleLoader__.load({
  id: 'needs-primitives',
  factory: (require) => {
    require('@deepseek-ai/dsh-client-ui-primitives')
    return { apply: function () {} }
  }
})
`
  const outcome = await evaluateClientBundle({
    pluginId: 'needs-primitives',
    source,
    host,
    platform: table(),
    scope: {},
    onError: (failure) => failures.push(failure.reason)
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /dsh-client-ui-primitives/)
  assert.equal(outcome.ok, false)
  // 报「没有任何导出」只能让人去检查产物是不是 dsh 插件；真正的原因（缺模块）更有用。
  if (!outcome.ok) assert.match(outcome.reason, /dsh-client-ui-primitives/)
})

test('产物：重复装载同一份 → 后者胜，不报重复', async () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const source = `window.__ModuleLoader__.load({ id: 'twice', factory: () => ({ apply: function () {} }) })`
  const first = await evaluateClientBundle({ pluginId: 'twice', source, host, platform, scope: {} })
  assert.equal(first.ok, true)
  if (first.ok) first.dispose()
  const second = await evaluateClientBundle({ pluginId: 'twice', source, host, platform, scope: {} })
  assert.equal(second.ok, true, second.ok ? '' : second.reason)
})

/*
 * T-394 刀 G：npm 包名带 scope 的那类插件。
 *
 * 产物注册的是 `@linxin666/dsh-client-ui-session-id`，清单里的扩展 id 是
 * `linxin666-dsh-client-ui-session-id` —— 按字面比永远不相等，于是第二次求值
 * （重载 / 热更 / 另一个窗口）报「没有注册任何模块」，插件进失败表就再也不激活。
 * 真机上 `linxin666-dsh-client-ui-session-id` 就是这么一直不醒的。
 */
const SCOPED_SOURCE = `window.__ModuleLoader__.load({
  id: '@linxin666/dsh-client-ui-session-id',
  factory: () => ({ inject: [], apply: function () { return function () {} } })
})`

test('产物：注册 id 带 npm scope、扩展 id 是去 scope 的 → 首次就算装上', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'linxin666-dsh-client-ui-session-id',
    source: SCOPED_SOURCE,
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (outcome.ok) assert.equal(outcome.registeredId, '@linxin666/dsh-client-ui-session-id')
})

test('产物：同一份带 scope 的产物再求值一次 → 仍算装上（不进失败表）', async () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const input = {
    pluginId: 'linxin666-dsh-client-ui-session-id',
    source: SCOPED_SOURCE,
    host,
    platform,
    scope: {}
  }
  const first = await evaluateClientBundle(input)
  assert.equal(first.ok, true, first.ok ? '' : first.reason)
  if (first.ok) first.dispose()
  const second = await evaluateClientBundle(input)
  assert.equal(second.ok, true, second.ok ? '' : second.reason)
  if (second.ok) assert.equal(second.registeredId, '@linxin666/dsh-client-ui-session-id')
})

test('产物：全局门面被别的实现占着 → 当场拒，不换个假的去跑', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'x',
    source: 'var x = 1',
    host,
    platform: table(),
    scope: { __ModuleLoader__: { load: 'not-a-function' } }
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /已被占用/)
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`dsh-module-loader: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
