/*
 * T-478 回归：右侧栏两个服务（`sidebarRightTabs` / `sidebarRight`）+ `shortcuts`。
 *
 * 病根：壁纸引擎按 dsh 的公开路径要「tab 类型（服务）+ tab 身体（座位）+ 控制器 + 键位」
 * 四样东西，我们一样都没给 —— 于是它悄悄落回抽屉态，用户看到的是「这插件没用」。
 *
 * 钉七件事：
 *   1. `register` 进去能查出来、撤销后查不到（不留幽灵 tab）；
 *   2. 同 id 重复注册要当场抛 —— 静默覆盖等于「两个插件共用一个 tab」；
 *   3. UI 未就位时的 `openTab` 不假装成功（返回 false），绑上 UI 后补做一次；
 *   4. `isExpanded` / `active` 跟着 UI 走（插件靠它决定吉祥物点击行为）；
 *   5. 撤掉正显示的那个 tab 要顺手收起面板（否则留一块空白）；
 *   6. 键位：code + 修饰键都对上才算；`resolve` 说 pass 就不拦；
 *   7. 没声明 `editable` 的键位不许在输入框里抢键（数据丢失级事故）。测试直接对照壁纸引擎的真实形状。
 */

import assert from 'node:assert/strict'

import {
  createDshSidebarRight,
  dshSidebarRightTabInfo,
  resolveDshSidebarRightTitle
} from '../../src/renderer/src/lib/plugins/dsh-sidebar-right'
import { createSlotSeat } from '../../src/renderer/src/lib/slots/slot-seat'
import { createSlotRegistry, resolveKeyed } from '../../src/renderer/src/lib/slots/registry'
import { createDshShortcuts, scopedDshShortcuts, shortcutMatches } from '../../src/renderer/src/lib/plugins/dsh-shortcuts'
import { registerSidebarRightSessionApiTests } from './session-api'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

registerSidebarRightSessionApiTests(test)

function fakeAdapter(): {
  adapter: Parameters<ReturnType<typeof createDshSidebarRight>['bindAdapter']>[0]
  calls: { openTab: string[]; toggles: number; expanded: boolean; activeKind: string | null }
  notify: () => void
} {
  const calls = {
    openTab: [] as string[],
    toggles: 0,
    expanded: false,
    activeKind: null as string | null
  }
  const listeners = new Set<() => void>()
  const adapter = {
    isExpanded: () => calls.expanded,
    activeKind: () => calls.activeKind,
    openTab: (kind: string) => {
      calls.openTab.push(kind)
      calls.expanded = true
      calls.activeKind = kind
    },
    toggleExpanded: () => {
      calls.toggles += 1
      calls.expanded = !calls.expanded
      if (!calls.expanded) calls.activeKind = null
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  return { adapter, calls, notify: () => { for (const l of [...listeners]) l() } }
}

// ── sidebarRightTabs / sidebarRight ─────────────────────────────────────────

test('注册一个 tab 能查出来，撤销后查不到', () => {
  const service = createDshSidebarRight()
  const before = service.version()
  const dispose = service.register({
    id: 'dsh-plugin-wallpaper-engine/library',
    kind: 'wallpaper-library',
    keepMounted: true,
    title: () => '壁纸'
  })
  assert.equal(service.listTabs().length, 1)
  assert.equal(service.listTabs()[0]?.kind, 'wallpaper-library')
  assert.ok(service.version() > before, '注册后版本号要变')
  dispose()
  assert.equal(service.listTabs().length, 0)
  // 幂等：再撤一次不出错，也不会多减一条。
  dispose()
  assert.equal(service.listTabs().length, 0)
})

test('同 id 重复注册当场抛（不静默覆盖）', () => {
  const service = createDshSidebarRight()
  service.register({ id: 'a/library', kind: 'lib' })
  assert.throws(() => service.register({ id: 'a/library', kind: 'lib2' }), /已经注册过了/)
})

test('缺 id / kind 的 spec 当场抛', () => {
  const service = createDshSidebarRight()
  assert.throws(() => service.register({ id: '', kind: 'x' }), /spec\.id/)
  assert.throws(() => service.register({ id: 'a', kind: '' }), /spec\.kind/)
})

test('UI 未就位时 openTab 不假装成功，绑上 UI 后补做一次', () => {
  const service = createDshSidebarRight()
  assert.equal(service.openTab('wallpaper-library'), false)
  assert.equal(service.isExpanded(), false)
  const { adapter, calls } = fakeAdapter()
  const unbind = service.bindAdapter(adapter)
  assert.deepEqual(calls.openTab, ['wallpaper-library'], '挂上 UI 那一刻要把攒下的请求补做')
  unbind()
  assert.equal(service.isExpanded(), false, '解绑后不再假装知道自己展开着')
})

test('isExpanded / active 跟着 UI 走', () => {
  const service = createDshSidebarRight()
  service.register({ id: 'we/library', kind: 'wallpaper-library', title: () => '壁纸' })
  const { adapter, calls } = fakeAdapter()
  service.bindAdapter(adapter)
  assert.equal(service.isExpanded(), false)
  assert.equal(service.active(), null)
  calls.expanded = true
  calls.activeKind = 'wallpaper-library'
  assert.equal(service.isExpanded(), true)
  assert.equal(service.active()?.id, 'we/library')
  // 激活的是别的（内置）tab 时，active 不冒充插件 tab
  calls.activeKind = null
  assert.equal(service.active(), null)
})

test('撤掉正显示的那个 tab 会收起面板（不留空白）', () => {
  const service = createDshSidebarRight()
  const dispose = service.register({ id: 'we/library', kind: 'wallpaper-library' })
  const { adapter, calls } = fakeAdapter()
  service.bindAdapter(adapter)
  service.openTab('wallpaper-library')
  assert.equal(calls.toggles, 0)
  dispose()
  assert.equal(calls.toggles, 1, '当前正显示它 ⇒ 收起')
})

test('UI 侧变化会通知插件的订阅者', () => {
  const service = createDshSidebarRight()
  let notified = 0
  service.subscribe(() => {
    notified += 1
  })
  const { adapter, notify } = fakeAdapter()
  service.bindAdapter(adapter)
  const baseline = notified
  notify()
  assert.ok(notified > baseline, 'UI 自己的变化（切 tab / 收起）要能让插件知道')
})

// ── shortcuts ───────────────────────────────────────────────────────────────

test('修饰键逐项比对：primary 在 Windows 是 Ctrl', () => {
  const binding = { code: 'KeyW', modifiers: ['primary', 'alt'] }
  assert.equal(
    shortcutMatches(binding, { code: 'KeyW', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }),
    true
  )
  assert.equal(
    shortcutMatches(binding, { code: 'KeyW', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    false,
    '少一个 alt 不算命中'
  )
  assert.equal(
    shortcutMatches(binding, { code: 'KeyW', ctrlKey: true, metaKey: false, altKey: true, shiftKey: true }),
    false,
    '多一个 shift 不算命中'
  )
})

test('注册的键位按下 → run 被调用并返回 handled', () => {
  const service = createDshShortcuts()
  let ran = 0
  const dispose = service.register({
    id: 'wallpaper.sidebar.toggle',
    label: () => '壁纸侧栏（呼出 / 关闭）',
    defaults: { 'desktop:windows': { code: 'KeyW', modifiers: ['primary', 'alt'] } },
    regions: ['page', 'editable', 'terminal'],
    resolve: () => ({ status: 'handled', run: () => { ran += 1 } })
  })
  const event = { code: 'KeyW', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }
  assert.equal(service.handleKey(event, { editable: false }), true)
  assert.equal(ran, 1)
  dispose()
  assert.equal(service.handleKey(event, { editable: false }), false, '撤销后不再拦按键')
})

test('resolve 说 pass 就不拦（不吞按键）', () => {
  const service = createDshShortcuts()
  service.register({
    id: 'x.pass',
    defaults: { 'desktop:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] } },
    resolve: () => ({ status: 'pass' })
  })
  assert.equal(
    service.handleKey({ code: 'KeyB', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }, { editable: false }),
    false
  )
})

test('没声明 editable 的键位不许在输入框里抢键', () => {
  const service = createDshShortcuts()
  let ran = 0
  service.register({
    id: 'x.page-only',
    defaults: { 'desktop:windows': { code: 'KeyK', modifiers: ['primary'] } },
    regions: ['page'],
    resolve: () => ({ status: 'handled', run: () => { ran += 1 } })
  })
  const event = { code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }
  assert.equal(service.handleKey(event, { editable: true }), false)
  assert.equal(ran, 0)
  assert.equal(service.handleKey(event, { editable: false }), true)
  assert.equal(ran, 1)
})

test('没给当前平台档则不响应', () => {
  const service = createDshShortcuts()
  service.register({
    id: 'x.mac-only',
    defaults: { 'desktop:macos': { code: 'KeyW', modifiers: ['primary', 'alt'] } },
    resolve: () => ({ status: 'handled', run: () => undefined })
  })
  assert.equal(
    service.handleKey({ code: 'KeyW', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }, { editable: false }),
    false
  )
})

test('重复 id 的键位注册当场抛', () => {
  const service = createDshShortcuts()
  service.register({ id: 'dup', defaults: {} })
  assert.throws(() => service.register({ id: 'dup', defaults: {} }), /已经注册过了/)
})

// ── T-483：用户覆盖层（设置页能看见、能关、能改） ─────────────────────────────

const CTRL_ALT_W = { code: 'KeyW', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }
const CTRL_ALT_Q = { code: 'KeyQ', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }

function wallpaperShortcut(service: ReturnType<typeof createDshShortcuts>): { disposed: () => void; hits: () => number } {
  let hits = 0
  const disposed = service.registerOwned(
    {
      id: 'wallpaper.sidebar.toggle',
      label: () => '壁纸侧栏（呼出 / 关闭）',
      defaults: { 'desktop:windows': { code: 'KeyW', modifiers: ['primary', 'alt'] } },
      regions: ['page', 'editable', 'terminal'],
      resolve: () => ({ status: 'handled', run: () => { hits += 1 } })
    },
    'dsh-plugin-wallpaper-engine'
  )
  return { disposed, hits: () => hits }
}

test('T-483：注册时记下归属，设置页才说得清「谁塞的」', () => {
  const service = createDshShortcuts()
  const { disposed } = wallpaperShortcut(service)
  assert.equal(service.list()[0]?.owner, 'dsh-plugin-wallpaper-engine')
  const label = service.list()[0]?.label
  assert.equal(typeof label === 'function' ? label() : label, '壁纸侧栏（呼出 / 关闭）')
  disposed()
  assert.equal(service.list().length, 0)
})

test('T-483：关掉之后按键不再被拦，插件连问都不被问', () => {
  const service = createDshShortcuts()
  const { hits } = wallpaperShortcut(service)
  assert.equal(service.handleKey(CTRL_ALT_W, { editable: false }), true)
  service.setOverride('wallpaper.sidebar.toggle', { disabled: true })
  assert.equal(service.handleKey(CTRL_ALT_W, { editable: false }), false, '关掉的键不许再 preventDefault')
  assert.equal(hits(), 1, '关掉之后 run 一次都不该再被调用')
})

test('T-483：改键后旧键失效、新键生效', () => {
  const service = createDshShortcuts()
  const { hits } = wallpaperShortcut(service)
  service.setOverride('wallpaper.sidebar.toggle', { binding: { code: 'KeyQ', modifiers: ['primary', 'alt'] } })
  assert.equal(service.handleKey(CTRL_ALT_W, { editable: false }), false, '旧键要让回去')
  assert.equal(service.handleKey(CTRL_ALT_Q, { editable: false }), true)
  assert.equal(hits(), 1)
})

test('T-483：clearOverride 回落到插件 defaults', () => {
  const service = createDshShortcuts()
  wallpaperShortcut(service)
  service.setOverride('wallpaper.sidebar.toggle', { binding: { code: 'KeyQ', modifiers: ['primary', 'alt'] } })
  service.clearOverride('wallpaper.sidebar.toggle')
  assert.equal(service.handleKey(CTRL_ALT_W, { editable: false }), true)
  assert.equal(service.handleKey(CTRL_ALT_Q, { editable: false }), false)
})

test('T-483：hydrate 坏数据整条跳过，不许把启动带沟里', () => {
  const service = createDshShortcuts()
  wallpaperShortcut(service)
  service.hydrateOverrides({
    'wallpaper.sidebar.toggle': { disabled: true },
    garbage: 'not-an-object',
    'weird-binding': { binding: { code: 42 } }
  } as unknown as Parameters<typeof service.hydrateOverrides>[0])
  assert.equal(service.getOverride('wallpaper.sidebar.toggle')?.disabled, true)
  assert.equal(service.getOverride('garbage'), undefined)
  assert.deepEqual(service.getOverride('weird-binding'), {}, 'code 不是字符串 ⇒ 不认这个 binding')
})

test('T-483：插件卸载带着它的覆盖项一起清（不留幽灵设置）', () => {
  const service = createDshShortcuts()
  const { disposed } = wallpaperShortcut(service)
  service.setOverride('wallpaper.sidebar.toggle', { disabled: true })
  let notified = 0
  service.subscribeOverrides(() => { notified += 1 })
  disposed()
  assert.equal(service.getOverride('wallpaper.sidebar.toggle'), undefined)
  assert.ok(notified > 0, '设置页要收到「这条没了」的通知')
})

test('T-483：scoped 面形状与契约一致，且同一 owner 复用同一个对象', () => {
  const base = createDshShortcuts()
  const a = scopedDshShortcuts(base, 'dsh-plugin-wallpaper-engine')
  const b = scopedDshShortcuts(base, 'dsh-plugin-wallpaper-engine')
  assert.equal(a, b, '插件比 `ctx.get` 的身份时不许看到「服务换了」')
  const dispose = a.register({ id: 'x.scoped', defaults: { 'desktop:windows': { code: 'KeyZ', modifiers: ['primary'] } } })
  assert.equal(base.list()[0]?.owner, 'dsh-plugin-wallpaper-engine', '包装面注册的条目也要带归属')
  dispose()
  assert.equal(base.list().length, 0)
})

// ── T-626-85：sidebarRightTabs 补 get / candidates / subscribe ────────────────

test('T-626-85：get(kind) 取在用的注册，撤销后 undefined', () => {
  const service = createDshSidebarRight()
  const dispose = service.register({ id: 'a/terminal', kind: 'terminal', priority: 'builtin', title: () => '终端' })
  assert.equal(service.get('terminal')?.id, 'a/terminal')
  assert.equal(service.get('nope'), undefined)
  dispose()
  assert.equal(service.get('terminal'), undefined)
})

test('T-626-85：candidates 按优先级带 → 最长命中 → 注册顺序排，canOpen 否决的不出现', () => {
  const service = createDshSidebarRight()
  service.register({ id: 'a/loose', kind: 'loose', patterns: ['dsh-resource://cheso/**'], priority: 'fallback' })
  service.register({ id: 'a/exact', kind: 'exact', patterns: ['dsh-resource://cheso/file.md'], priority: 'builtin' })
  service.register({ id: 'a/veto', kind: 'veto', patterns: ['dsh-resource://cheso/**'], canOpen: () => false })
  service.register({ id: 'a/ext', kind: 'ext', patterns: ['dsh-resource://cheso/**'] })
  const kinds = service.candidates('dsh-resource://cheso/file.md').map((spec) => spec.kind)
  assert.deepEqual(kinds, ['ext', 'exact', 'loose'], '缺省优先级带是 extension，最高的排最前')
})

test('T-626-85：无斜杠的模式按 basename 在任意深度命中（上游 matcherFor 口径）', () => {
  const service = createDshSidebarRight()
  service.register({ id: 'a/md', kind: 'md', patterns: ['*.md'] })
  assert.deepEqual(
    service.candidates('dsh-resource://file/session/s1/home/me/notes.md').map((spec) => spec.kind),
    ['md']
  )
  assert.equal(service.candidates('dsh-resource://file/session/s1/notes.txt').length, 0)
})

test('T-626-85：subscribe 在注册 / 撤销时通知，退订后不再通知', () => {
  const service = createDshSidebarRight()
  let hits = 0
  const off = service.subscribe(() => {
    hits += 1
  })
  const dispose = service.register({ id: 'a/x', kind: 'x' })
  assert.ok(hits > 0, '注册后要通知订阅者')
  off()
  const before = hits
  dispose()
  assert.equal(hits, before, '退订之后不该再被叫')
})

// ── T-626-72：openResource / patterns / title 两态 / useTabInfo 数据 ────────────

test('T-626-72：title 支持字符串和地址函数，空串或抛错退 id', () => {
  const service = createDshSidebarRight()
  service.register({ id: 'dsh-cheso-design-preview', kind: 'cheso-preview', title: '设计预览' })
  assert.equal(resolveDshSidebarRightTitle(service.listTabs()[0]!, 'dsh-resource://cheso/a'), '设计预览')
  const dispose = service.listTabs()[0]
  assert.ok(dispose)
  service.register({
    id: 'dsh-fn/preview',
    kind: 'fn-preview',
    title: (address) => `预览 ${address}`
  })
  const fnSpec = service.listTabs().find((tab) => tab.kind === 'fn-preview')!
  assert.equal(resolveDshSidebarRightTitle(fnSpec, 'dsh-resource://cheso/a'), '预览 dsh-resource://cheso/a')
  assert.equal(resolveDshSidebarRightTitle({ id: 'x', title: () => '   ' }, 'a'), 'x')
  assert.equal(
    resolveDshSidebarRightTitle(
      {
        id: 'x',
        title: () => {
          throw new Error('boom')
        }
      },
      'a'
    ),
    'x'
  )
})

test('T-626-72：openResource 按 patterns 认领并生成 useTabInfo 快照', () => {
  const service = createDshSidebarRight()
  service.register({
    id: 'dsh-cheso-design-preview',
    kind: 'cheso-preview',
    title: (address) => `预览:${address}`,
    patterns: ['dsh-resource://cheso/**']
  })
  const { adapter, calls } = fakeAdapter()
  service.bindAdapter(adapter)
  assert.equal(service.openResource('dsh-resource://cheso/file.md', { params: { line: 3 } }), true)
  assert.deepEqual(calls.openTab, ['cheso-preview'])
  const info = dshSidebarRightTabInfo(service, 'dsh-cheso-design-preview')
  assert.ok(info)
  assert.equal(info.sidebar.expanded, true)
  assert.equal(info.tab.visible, true)
  assert.equal(info.tab.title, '预览:dsh-resource://cheso/file.md')
  assert.equal(info.tab.navigation.address, 'dsh-resource://cheso/file.md')
  assert.deepEqual(info.tab.navigation.params, { line: 3 })
  assert.equal(info.tab.navigation.revision, 1)
  assert.throws(
    () => service.openResource('dsh-resource://other/file.md'),
    /no registered tab type claims/
  )
  assert.throws(() => service.openResource('https://example.com'), /dsh-resource:\/\//)
  assert.equal(dshSidebarRightTabInfo(service, 'not-a-tab'), null)
})

test('T-626-72：slot 注册向 tab 内容座注入 useTabInfo，其它座位不注', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'cheso-slot-test' })
  const Box = (): null => null
  seat.register({ name: 'sidebar.right.pane.tab', key: 'dsh-cheso-design-preview' }, Box)
  seat.register({ name: 'sidebar' }, Box)
  assert.equal(
    typeof registry.entries('sidebar.right.pane.tab')[0]?.composeProps?.().useTabInfo,
    'function',
    'tab 内容座缺 useTabInfo，预览正文会崩'
  )
  assert.equal(registry.entries('sidebar')[0]?.composeProps, undefined, '普通座位不该多出 props')
})

// ── T-626-73：sidebar.right.pane.tab.title 标题座（keyed）──────────────────────

test('T-626-73：标题座按 tab id 派发，并同样注入 useTabInfo', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'cheso-slot-test' })
  const Title = (): null => null
  seat.register({ name: 'sidebar.right.pane.tab.title', key: 'dsh-cheso-design-preview' }, Title)
  seat.register({ name: 'sidebar.right.pane.tab.title', key: 'other-preview' }, Title)
  const Later = (): null => null
  seat.register({ name: 'sidebar.right.pane.tab.title', key: 'dsh-cheso-design-preview' }, Later)
  const entries = registry.entries('sidebar.right.pane.tab.title')
  assert.equal(resolveKeyed(entries, 'dsh-cheso-design-preview')?.component, Later, '同 key 后注册者替换')
  assert.equal(resolveKeyed(entries, 'other-preview')?.component, Title)
  assert.equal(resolveKeyed(entries, 'missing-preview'), null)
  assert.equal(resolveKeyed(entries, undefined), null)
  for (const entry of entries) {
    assert.equal(
      typeof entry.composeProps?.().useTabInfo,
      'function',
      '标题组件依赖 useTabInfo 取 tab.navigation，缺了会崩'
    )
  }
  assert.throws(
    () => seat.register({ name: 'sidebar.right.pane.tab.title' }, Title),
    /keyed 座/
  )
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}`)
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
