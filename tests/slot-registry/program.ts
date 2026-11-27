/*
 * T-386 回归：座位注册表。
 *
 * 钉四件事：
 *   1. `single` 座优先级高者胜、同优先级后注册者胜，撤掉插件项后内置项自动回落；
 *   2. `list` 座按 priority 升序（判据 3）；
 *   3. 卸载/崩溃按 pluginId 一次撤干净，不影响别家（判据 5）；
 *   4. 座位名写错当场炸 —— 静默忽略才是最难查的那种失败。
 */

import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  createSlotRegistry,
  resolveList,
  resolveSingle,
  SLOTS,
  type SlotEntry,
  type SlotRegistry
} from '../../src/renderer/src/lib/slots/registry'
import { createSlotSeat } from '../../src/renderer/src/lib/slots/slot-seat'
import { SlotOutlet } from '../../src/renderer/src/lib/slots/slot-outlet'
import { createCrashedSeatLedger, unimplementedSlots } from '../../src/renderer/src/lib/slots/dsh-slot-names'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

/** 座位组件只需要是个函数；内容不重要，测的是注册表。 */
const Box = (): null => null

function seed(registry: SlotRegistry, count = 1): SlotEntry[] {
  for (let i = 0; i < count; i += 1) {
    registry.register({ name: 'shell.overlay', pluginId: 'p', priority: i, component: Box })
  }
  return [...registry.entries('shell.overlay')]
}

test('座位都在表里，且 kind 与单据一致', () => {
  assert.deepEqual(Object.keys(SLOTS).sort(), [
    'chat.frame',
    'composer.input.left',
    'composer.input.right',
    // T-497 刀 1：补进来的 8 个（先前只有 12 个），前 7 个出处 T-497 §三，
    // `conversation.input.model.label` 是 composer-plus 实测在要的第八个。
    'conversation.composer.dock',
    'conversation.input.dock',
    'conversation.input.model.label',
    'conversation.session.header.utilities',
    'layout.main',
    'message.bubble.tail',
    'plugins.bundle.config',
    'settings.plugin.item',
    'settings.section',
    'settings.section.icon',
    'shell.overlay',
    'sidebar',
    'sidebar.footer',
    'sidebar.item',
    // T-478：壁纸引擎的右侧栏 tab 身体 —— 服务给 tab 类型，座位给身体，靠 `key` 配对。
    'sidebar.right.pane.tab',
    'sidebar.workspaces.session.menu.item',
    'sidebar.workspaces.session.row.action'
  ])
  assert.equal(SLOTS.sidebar.kind, 'single')
  // T-441：dsh 的 `sidebar.panellist` 是「侧栏里的面板项列表」，不是整块侧栏。
  // 整块侧栏占我们自己的 `sidebar`（dsh 的 `sidebar`），面板项走 `sidebar.item`，
  // 主区面板走 `layout.main`（dsh 的 `main`，靠 key 切换）。
  assert.equal(SLOTS.sidebar.dsh, 'sidebar')
  assert.equal(SLOTS['sidebar.item'].kind, 'list')
  assert.equal(SLOTS['sidebar.item'].dsh, 'sidebar.panellist')
  assert.equal(SLOTS['layout.main'].kind, 'list')
  assert.equal(SLOTS['layout.main'].dsh, 'main')
  assert.equal(SLOTS['chat.frame'].kind, 'single')
  assert.equal(SLOTS['message.bubble.tail'].kind, 'list')
  assert.equal(SLOTS['shell.overlay'].kind, 'list')
  // T-391 刀 2：市场插件 inject 的三个座位，少了它整块界面不渲染。
  assert.equal(SLOTS['composer.input.left'].kind, 'list')
  assert.equal(SLOTS['settings.section'].kind, 'list')
  assert.equal(SLOTS['plugins.bundle.config'].kind, 'list')
  // T-393 刀 3：市场 ui 套件（会话 ID 面板）挂的座位；它与其他条一样是 list。
  assert.equal(SLOTS['sidebar.footer'].kind, 'list')
  assert.equal(SLOTS['sidebar.footer'].dsh, 'sidebar.footer.action')
  // T-394 刀 A：输入框右侧按钮区 —— resumeButton 就挂这儿。
  assert.equal(SLOTS['composer.input.right'].kind, 'list')
  assert.equal(SLOTS['composer.input.right'].dsh, 'conversation.input.right')
  // T-431：`settings.general.item` 已从座位表撤掉（设置→外观不再承载插件行），
  // 它不能再悄悄回来 —— 回来的话同一批开关又会分居两处。
  assert.equal(Object.prototype.hasOwnProperty.call(SLOTS, 'settings.general.item'), false)
  // T-478：右侧栏 tab 座位是 list（一个 tab 一条），dsh 名同名。
  assert.equal(SLOTS['sidebar.right.pane.tab'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.pane.tab'].dsh, 'sidebar.right.pane.tab')
})

test('空座没有任何条目（Outlet 据此渲染 null，不留占位）', () => {
  const registry = createSlotRegistry()
  assert.equal(registry.entries('sidebar').length, 0)
  assert.equal(resolveSingle(registry.entries('sidebar')), null)
})

test('single：优先级高者胜，撤掉后回落到内置（判据 4）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'sidebar', pluginId: 'builtin', priority: 0, component: Box })
  const dispose = registry.register({ name: 'sidebar', pluginId: 'skin', priority: 10, component: Box })

  assert.equal(resolveSingle(registry.entries('sidebar'))?.pluginId, 'skin')
  dispose()
  assert.equal(resolveSingle(registry.entries('sidebar'))?.pluginId, 'builtin')
})

test('single：同优先级后注册者胜', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'chat.frame', pluginId: 'a', priority: 5, component: Box })
  registry.register({ name: 'chat.frame', pluginId: 'b', priority: 5, component: Box })
  assert.equal(resolveSingle(registry.entries('chat.frame'))?.pluginId, 'b')
})

test('list：按 priority 升序，同优先级按注册顺序（判据 3）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'message.bubble.tail', pluginId: 'late', priority: 30, component: Box })
  registry.register({ name: 'message.bubble.tail', pluginId: 'early', priority: 10, component: Box })
  registry.register({ name: 'message.bubble.tail', pluginId: 'mid', priority: 20, component: Box })

  assert.deepEqual(
    resolveList(registry.entries('message.bubble.tail')).map((entry) => entry.pluginId),
    ['early', 'mid', 'late']
  )
})

test('list：resolveList 不改原数组顺序', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'shell.overlay', pluginId: 'b', priority: 20, component: Box })
  registry.register({ name: 'shell.overlay', pluginId: 'a', priority: 10, component: Box })
  const before = registry.entries('shell.overlay').map((entry) => entry.pluginId)
  resolveList(registry.entries('shell.overlay'))
  assert.deepEqual(registry.entries('shell.overlay').map((entry) => entry.pluginId), before)
})

test('disposeByPlugin 只撤该插件，返回条数（判据 5）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'shell.overlay', pluginId: 'builtin', priority: 0, component: Box })
  registry.register({ name: 'shell.overlay', pluginId: 'skin', priority: 4, component: Box })
  registry.register({ name: 'sidebar', pluginId: 'skin', priority: 4, component: Box })

  assert.equal(registry.disposeByPlugin('skin'), 2)
  assert.equal(registry.entries('shell.overlay').length, 1)
  assert.equal(registry.entries('sidebar').length, 0)
  // 再撤一次什么都不动（幂等）
  assert.equal(registry.disposeByPlugin('skin'), 0)
})

test('dispose 幂等，且每次都推版本号', () => {
  const registry = createSlotRegistry()
  const before = registry.version()
  const dispose = registry.register({ name: 'sidebar', pluginId: 'p', priority: 1, component: Box })
  assert.ok(registry.version() > before)
  dispose()
  const after = registry.version()
  dispose()
  assert.equal(registry.version(), after)
  assert.equal(registry.entries('sidebar').length, 0)
})

test('订阅者收到通知，退订后不再收', () => {
  const registry = createSlotRegistry()
  let hits = 0
  const unsubscribe = registry.subscribe(() => {
    hits += 1
  })
  registry.register({ name: 'sidebar', pluginId: 'p', priority: 1, component: Box })
  assert.equal(hits, 1)
  unsubscribe()
  registry.register({ name: 'sidebar', pluginId: 'p', priority: 2, component: Box })
  assert.equal(hits, 1)
})

test('座位名写错当场抛（静默忽略等于「装了没反应」）', () => {
  const registry = createSlotRegistry()
  assert.throws(
    () =>
      registry.register({
        name: 'nope' as unknown as keyof typeof SLOTS,
        pluginId: 'p',
        component: Box
      }),
    /未知座位/
  )
})

test('slotSeat：默认优先级要高过内置档，spec 给出 kind', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'skin' })
  seat.register({ name: 'sidebar' }, Box)

  const entry = registry.entries('sidebar')[0]
  assert.ok(entry, '应该落进注册表')
  assert.equal(entry.priority > 0, true)
  assert.equal(entry.pluginId, 'skin')
  assert.deepEqual(seat.spec?.('sidebar'), { kind: 'single' })
  assert.equal(seat.spec?.('nope'), undefined)
})

test('T-401：注册时的 title 与清单名落到条目上', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'dsh-550c-boot', pluginName: 'dsh-550c-boot' })
  seat.register({ name: 'plugins.bundle.config', title: '开机动画' }, Box)
  seat.register({ name: 'plugins.bundle.config', label: '登录授权' }, Box)

  const [first, second] = registry.entries('plugins.bundle.config')
  assert.equal(first?.title, '开机动画')
  assert.equal(first?.pluginName, 'dsh-550c-boot')
  // dsh 插件有时直觉上写 `label`，名字来源要接住它
  assert.equal(second?.title, '登录授权')

  // 不报名字时不许凭空造一个 —— 锚点导航那一级自己决定要不要用清单名
  const bare = createSlotRegistry()
  createSlotSeat({ registry: bare, pluginId: 'x' }).register({ name: 'plugins.bundle.config' }, Box)
  assert.equal(bare.entries('plugins.bundle.config')[0]?.title, undefined)
})

test('slotSeat：未知座位 / 非组件都抛', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'skin' })
  assert.throws(() => seat.register({ name: 'nope' }, Box), /座位名不认识/)
  assert.throws(() => seat.register({ name: 'sidebar' }, 'not-a-component' as unknown as never))
})

test('slotSeat：dispose 交给宿主账本', () => {
  const registry = createSlotRegistry()
  const disposers: Array<() => void> = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'skin',
    trackDisposable: (dispose) => disposers.push(dispose)
  })
  seat.register({ name: 'shell.overlay' }, Box)
  assert.equal(disposers.length, 1)
  disposers[0]()
  assert.equal(registry.entries('shell.overlay').length, 0)
})

test('reset 清空全部座位', () => {
  const registry = createSlotRegistry()
  seed(registry, 3)
  registry.reset()
  assert.equal(registry.entries('shell.overlay').length, 0)
})

test('座位标准 props：renderSlot 认 dsh 名、认不出安静返回 null 并记账', () => {
  const registry = createSlotRegistry()
  const seen: Array<Record<string, unknown>> = []
  const Probe = (props: Record<string, unknown>): null => {
    seen.push(props)
    return null
  }
  registry.register({ name: 'settings.section', pluginId: 'probe', priority: 0, component: Probe })
  renderToStaticMarkup(createElement(SlotOutlet, { name: 'settings.section', registry }))

  const props = seen[0]
  assert.equal(typeof props?.renderSlot, 'function', '座位组件没拿到 renderSlot（dsh-550c-boot 就是这么崩的）')

  const renderSlot = props.renderSlot as (name: string, p?: Record<string, unknown>) => unknown

  // 1. dsh 座位名要能映射到我们自己的座位（`conversation.input.right` → `composer.input.right`）。
  const mapped = renderSlot('conversation.chat.turnTail')
  assert.notEqual(mapped, null, 'dsh 座位名没被认出来')

  // 2. 认不出的名字：安静返回 null，并记进「未实现座位」账本 —— 不许抛。
  unimplementedSlots.reset()
  assert.equal(renderSlot('settings.some.future.seat'), null)
  assert.deepEqual(
    unimplementedSlots.entries().map((entry) => entry.dshName),
    ['settings.some.future.seat'],
    '未实现座位没记账'
  )

  // 3. 自我递归：座位渲染自己 → null（否则 `settings.section` 里嵌自己会把栈打穿）。
  assert.equal(renderSlot('settings.section'), null, 'renderSlot 允许了自我递归')

  // 4. 同一条目两次渲染拿到同一个函数引用（插件会把它塞进 effect 依赖）。
  seen.length = 0
  renderToStaticMarkup(createElement(SlotOutlet, { name: 'settings.section', registry }))
  assert.equal(seen[0]?.renderSlot, props.renderSlot, 'renderSlot 每次渲染都换了新引用')
})

test('T-431：`settings.general.item` 座已撤 —— inject 不跑回调、进未实现账本，register 当场抛', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-composer-ease',
    onUnimplementedSlot: (dshName) => notes.push(dshName)
  })

  const inject = seat.inject
  assert.notEqual(inject, undefined, '座位没提供 inject —— 市场 ui 插件全靠它探一下')
  if (inject === undefined) throw new Error('unreachable: 上面已经断言过')

  inject('settings.general.item', () => {
    throw new Error('已撤座位的回调不该被调用')
  })
  assert.deepEqual(notes, ['settings.general.item'], '撤掉的座位要进「未实现」账本')

  // 直接注册也必须挡：宿主没有出口，注册成功就是静默丢失。
  assert.throws(() => seat.register({ name: 'settings.general.item' }, Box), /座位名不认识/)
})

test('T-396：已实现座位的 inject 真跑回调，撤掉后座位清空', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-some-plugin',
    onUnimplementedSlot: (dshName) => notes.push(dshName)
  })

  const disposers: Array<() => void> = []
  let ran = 0
  const inject = seat.inject
  assert.notEqual(inject, undefined, '座位没提供 inject')
  if (inject === undefined) throw new Error('unreachable: 上面已经断言过')
  const dispose = inject('plugins.bundle.config', () => {
    ran += 1
    const off = seat.register({ name: 'plugins.bundle.config' }, Box)
    disposers.push(off)
    return off
  })
  disposers.push(dispose)

  assert.equal(ran, 1, '已实现座位的 inject 回调没跑 —— 插件会以为自己装上了')
  assert.equal(registry.entries('plugins.bundle.config').length, 1, '条目没落到座位里')
  assert.deepEqual(notes, [], '已实现的座位不该进「未实现」账本')

  // 真未实现的座位：回调不跑，但必须记账（以前连账都没有）。
  inject('settings.some.future.seat', () => {
    throw new Error('未实现座位的回调不该被调用')
  })
  assert.deepEqual(notes, ['settings.some.future.seat'])

  // 撤掉后座位清空，账本仍归插件（卸载时由 client-host 统一 forget）。
  for (const off of disposers) off()
  assert.equal(registry.entries('plugins.bundle.config').length, 0)
})

test('T-429：父条目的 children 声明出子座位，且 inject 晚到会补跑（550c 的真实顺序）', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const resolved: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-550c-boot',
    onUnimplementedSlot: (dshName) => notes.push(dshName),
    onSlotResolved: (dshName) => resolved.push(dshName)
  })
  const inject = seat.inject
  if (inject === undefined) throw new Error('座位没提供 inject')

  // 1. 550c 的真实顺序：**先** inject 子座位，父页（带 children）后注册。
  //    以前这种顺序会得到「子座位永远不存在」，整页行一个都插不上。
  let ran = 0
  const stopChild = inject('settings.550c.item', () => {
    ran += 1
    return seat.register({ name: 'settings.550c.item' }, Box)
  })
  assert.equal(ran, 0, '子座位还没声明，回调不该跑')
  assert.deepEqual(notes, ['settings.550c.item'], '没声明的座位要记账，不能静默')
  assert.equal(registry.childSeats().size, 0)

  // 2. 父页注册并声明 children —— 等着的 inject 要补跑。
  const stopParent = seat.register(
    {
      name: 'settings.section',
      label: () => '550C',
      children: { 'settings.550c.item': { kind: 'list' } }
    },
    Box
  )

  assert.equal(ran, 1, '父页声明后子座位的回调要补跑')
  assert.deepEqual(resolved, ['settings.550c.item'], '补跑后要销账，否则面板永远显示缺座位')
  assert.equal(registry.entries('settings.550c.item').length, 1, '子行没落到子座位里')

  // 3. `label` 是函数也要变成 title（dsh 的页签名就是这个形状）。
  assert.equal(registry.entries('settings.section')[0]?.title, '550C')
  // 4. 子座位的 kind 从声明里读。
  assert.equal(registry.childSeats().get('settings.550c.item')?.kind, 'list')

  // 5. 最后一个声明者撤了，子座位名也要跟着消失（不然它会永远以为自己能用）。
  stopParent()
  assert.equal(registry.childSeats().size, 0)
  stopChild()
})

test('T-456：同一插件在同一座位崩多个部件，只留一条崩溃账（红条不铺满屏）', () => {
  const ledger = createCrashedSeatLedger()
  // 现场：dsh-composer-plus 在 composer.input.right 注册了 8 个部件，全都崩。
  assert.equal(
    ledger.note({ slot: 'composer.input.right', pluginId: 'dsh-composer-plus', entryId: 'e1', reason: 'useSession is not a function' }),
    true,
    '第一条要返回 true（只有它该打日志）'
  )
  for (let i = 2; i <= 8; i += 1) {
    assert.equal(
      ledger.note({ slot: 'composer.input.right', pluginId: 'dsh-composer-plus', entryId: `e${i}`, reason: 'useSession is not a function' }),
      false,
      '后续每条都要返回 false（不重复打日志）'
    )
  }
  assert.equal(ledger.countFor('composer.input.right', 'dsh-composer-plus'), 8)
  // 渲染侧据 first() 决定：第一条画红条、其余返回 null。
  assert.equal(ledger.first('composer.input.right', 'dsh-composer-plus')?.entryId, 'e1')

  // 座位之间互不干扰：同一个插件在别处崩了，不影响这个座位。
  assert.equal(ledger.has('message.bubble.tail', 'dsh-composer-plus'), false)
  ledger.note({ slot: 'message.bubble.tail', pluginId: 'dsh-composer-plus', entryId: 'b1', reason: 'boom' })
  assert.equal(ledger.has('message.bubble.tail', 'dsh-composer-plus'), true)
  assert.equal(ledger.countFor('composer.input.right', 'dsh-composer-plus'), 8, '另一个座位不该改动这里的计数')

  // 别的插件在同座位崩了，不能被这个插件挡住。
  assert.equal(ledger.has('composer.input.right', 'dsh-other'), false)

  // 重装/重新启用：销账后必须重新给一次机会。
  assert.equal(ledger.forget('dsh-composer-plus'), 9)
  assert.equal(ledger.has('composer.input.right', 'dsh-composer-plus'), false)
  assert.equal(ledger.countFor('message.bubble.tail', 'dsh-composer-plus'), 0)
  assert.equal(ledger.entries().length, 0)
})

test('T-456：崩溃账本 reset 清空，且不误伤未崩溃的插件', () => {
  const ledger = createCrashedSeatLedger()
  ledger.note({ slot: 'settings.section', pluginId: 'a', entryId: 'a1', reason: 'x' })
  ledger.note({ slot: 'settings.section', pluginId: 'b', entryId: 'b1', reason: 'y' })
  assert.deepEqual(ledger.entries().map((e) => e.pluginId).sort(), ['a', 'b'])
  assert.equal(ledger.forget('a'), 1)
  assert.deepEqual(ledger.entries().map((e) => e.pluginId), ['b'], '销一个不能带走另一个')
  ledger.reset()
  assert.equal(ledger.entries().length, 0)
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

console.log(`slot-registry: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
