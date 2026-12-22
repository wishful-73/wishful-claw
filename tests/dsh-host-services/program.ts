/*
 * T-626-101..107 回归：七个 dsh 服务面的行为。
 *
 * 钉住的是每条子单的「台账说法要真」：
 *   1. resources —— 登记/订阅开流，最后一个订阅退订回 idle，重名协议抛；
 *   2. uiSession —— 保留人/可访问/会话快照，快照按字段稳定引用；
 *   3. uiWorkspace —— 只认会话 id，startSession 只警告一次 workspace，归档做不到就抛；
 *   4. layout —— 三份快照值缓存引用，beginNavigation 的上一次信号会被 abort；
 *   5. contextMenus —— 贡献解析、异步贡献、select 跑 run、disabled/子菜单不跑、重名抛；
 *   6. uiResponsive —— 两钩子是函数，设备判定不靠窗口宽度；
 *   7. conversation —— 转发 send/cancel/loadOlder，队列只支持 remove，别的 kind 抛。
 */

import assert from 'node:assert/strict'

import { createDshResources, dshResourceProtocolOf } from '../../src/renderer/src/lib/plugins/dsh-resources'
import { createDshContextMenus, type DshMenuContribution } from '../../src/renderer/src/lib/plugins/dsh-context-menus'
import { createDshUiSession, type DshUiSessionInput } from '../../src/renderer/src/lib/plugins/dsh-ui-session'
import { createDshUiWorkspace, type DshUiWorkspaceInput } from '../../src/renderer/src/lib/plugins/dsh-ui-workspace'
import { createDshUiLayout, type DshUiLayoutInput } from '../../src/renderer/src/lib/plugins/dsh-ui-layout'
import {
  createDshUiResponsive,
  detectDshMobileDevice
} from '../../src/renderer/src/lib/plugins/dsh-ui-responsive'
import { createDshUiConversationService } from '../../src/renderer/src/lib/plugins/dsh-ui-conversation-service'
import type { DshSessionListState, DshSessionRow } from '../../src/renderer/src/lib/plugins/dsh-sessions-service'

const tests: Array<[string, () => unknown]> = []

function test(name: string, run: () => unknown): void {
  tests.push([name, run])
}

function row(id: string, retained: boolean): DshSessionRow {
  return {
    id,
    displayTitle: `T-${id}`,
    running: false,
    retainedBy: retained ? { mainView: 1 } : {},
    blank: false,
    updatedAt: 1
  }
}

function listState(ids: string[], active: string | null): DshSessionListState {
  const byId: Record<string, DshSessionRow> = {}
  for (const id of ids) byId[id] = row(id, id === active)
  return { ids, byId, phase: 'ready', projectionsBySession: {} }
}

// ── 1. resources ─────────────────────────────────────────────────────────────

test('resources：订阅开流，读完 live；退订回 idle', async () => {
  const resources = createDshResources()
  let opened = 0
  let aborted = false
  resources.register({
    protocol: 'demo',
    async *open(_address, ctx) {
      opened += 1
      ctx.signal.addEventListener('abort', () => {
        aborted = true
      })
      yield { ok: true as const, value: { hello: 'world' } }
      await new Promise(() => undefined)
    }
  })
  const source = resources.source('dsh-resource://demo/item-1')
  assert.equal(source.getSnapshot().status, 'loading')
  const off = source.subscribe(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(opened, 1)
  assert.equal(source.getSnapshot().status, 'live')
  assert.deepEqual(source.getSnapshot().value, { hello: 'world' })
  off()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(aborted, true)
  assert.equal(source.getSnapshot().status, 'loading')
  // 记录没丢：再订阅拿到同一份 source。
  assert.equal(resources.source('dsh-resource://demo/item-1'), source)
})

test('resources：协议重名抛、非资源 scheme 不算资源地址', () => {
  const resources = createDshResources()
  resources.register({ protocol: 'demo', async *open() {} })
  assert.throws(() => resources.register({ protocol: 'demo', async *open() {} }), /already has a provider/)
  assert.equal(dshResourceProtocolOf('dsh-resource://Demo/a'), 'demo')
  assert.equal(dshResourceProtocolOf('sidebar://main/a'), undefined)
  assert.equal(dshResourceProtocolOf('not a url'), undefined)
})

// ── 2. uiSession ─────────────────────────────────────────────────────────────

test('uiSession：保留人/可访问/快照稳定', () => {
  const state = listState(['s1', 's2'], 's1')
  const listeners = new Set<() => void>()
  const input: DshUiSessionInput = {
    list: { getSnapshot: () => state, subscribe: (l) => (listeners.add(l), () => listeners.delete(l)) },
    readActiveSessionId: () => 's1',
    subscribeSessions: () => () => undefined
  }
  const ui = createDshUiSession(input)
  assert.equal(typeof ui.useSessions, 'function')
  assert.equal(typeof ui.useSession, 'function')
  assert.deepEqual(ui.useSessionRetainInfo('s1').retainedBy, { mainView: 1 })
  assert.deepEqual(ui.useSessionRetainInfo('s2').retainedBy, {})
  // 同一个 row 引用 → 同一个结果对象
  assert.equal(ui.useSessionRetainInfo('s1'), ui.useSessionRetainInfo('s1'))
  assert.equal(ui.useSessionAccess('s1', 'anything'), true)
  assert.equal(ui.useSessionAccess('nope', 'anything'), false)
  const a = ui.getSession('s1')
  const b = ui.getSession('s1')
  assert.deepEqual(a, { id: 's1', displayTitle: 'T-s1', running: false, updatedAt: 1 })
  assert.equal(a?.id, b?.id)
})

// ── 3. uiWorkspace ───────────────────────────────────────────────────────────

test('uiWorkspace：开会话/新会话转发，归档做不到就抛', () => {
  const log: string[] = []
  const opened: string[] = []
  let started = 0
  const input: DshUiWorkspaceInput = {
    readActiveSessionId: () => 's1',
    subscribe: () => () => undefined,
    openSession: (id) => opened.push(id),
    startSession: () => {
      started += 1
    },
    archiveSession: () => false,
    log: (m) => log.push(m)
  }
  const ui = createDshUiWorkspace(input)
  assert.equal(ui.mainSelection.getSnapshot().sessionId, 's1')
  assert.equal(ui.mainSelection.getSnapshot(), ui.mainSelection.getSnapshot())
  ui.openSession('s2')
  ui.openSession({ sessionId: 's3' })
  assert.deepEqual(opened, ['s2', 's3'])
  assert.throws(() => ui.openSession(''), /只支持会话 id/)
  ui.startSession('ws')
  ui.startSession('ws')
  assert.equal(started, 2)
  assert.equal(log.length, 1)
  assert.throws(() => ui.archiveSession('s1'), /没有会话归档/)
})

// ── 4. layout ────────────────────────────────────────────────────────────────

test('layout：快照引用稳定、beginNavigation 掐掉上一次', () => {
  let activePanelId: string | null = 'chat'
  const listeners = new Set<() => void>()
  const calls: string[] = []
  const input: DshUiLayoutInput = {
    readPanelInfo: () => ({ activePanelId }),
    readSidebarCollapsed: () => false,
    readRightbar: () => ({ trackId: null, fullscreen: false }),
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    selectPanel: (id) => calls.push(`select:${String(id)}`),
    toggleSidebar: (force) => calls.push(`side:${String(force)}`),
    openRightbar: (track, full) => calls.push(`right:${track}:${String(full)}`),
    closeRightbar: () => calls.push('closeRight')
  }
  const layout = createDshUiLayout(input)
  const p1 = layout.panelInfo.getSnapshot()
  assert.equal(layout.panelInfo.getSnapshot(), p1)
  activePanelId = 'tasks'
  for (const l of listeners) l()
  const p2 = layout.panelInfo.getSnapshot()
  assert.notEqual(p2, p1)
  assert.equal(p2.activePanelId, 'tasks')

  const first = layout.beginNavigation()
  assert.equal(first.aborted, false)
  const second = layout.beginNavigation()
  assert.equal(first.aborted, true)
  assert.equal(second.aborted, false)

  layout.selectPanel('tasks')
  layout.toggleSidebar(true)
  layout.openRightbar('files', false)
  layout.closeRightbar()
  assert.deepEqual(calls, ['select:tasks', 'side:true', 'right:files:false', 'closeRight'])
  layout.dispose()
  assert.equal(second.aborted, true)
  assert.throws(() => layout.selectPanel('chat'), /已释放/)
})

// ── 5. contextMenus ──────────────────────────────────────────────────────────

test('contextMenus：同步+异步贡献解析，动作路径带贡献 id', async () => {
  const notices: string[] = []
  const menus = createDshContextMenus({ notify: (t, ok) => notices.push(`${ok ? 'ok' : 'err'}:${t}`) })
  const ran: string[] = []
  const contrib: DshMenuContribution = {
    id: 'session-menu',
    target: 'session',
    resolve: () => [{ id: 'pin', label: 'Pin', run: () => { ran.push('pin') } }]
  }
  const off = menus.register(contrib)
  assert.throws(() => menus.register(contrib), /Duplicate menu contribution/)
  assert.deepEqual(menus.registeredKinds.getSnapshot(), ['session'])

  const resolution = menus.resolve({ kind: 'session', value: { id: 's1' } })
  await resolution.ready
  const views = resolution.source.getSnapshot()
  assert.equal(views.length, 1)
  assert.equal(views[0].label, 'Pin')
  assert.equal(views[0].id, `${encodeURIComponent('session-menu')}/${encodeURIComponent('pin')}`)
  resolution.select(views[0].id)
  assert.deepEqual(ran, ['pin'])
  off()
  assert.deepEqual(menus.registeredKinds.getSnapshot(), [])
})

test('contextMenus：异步贡献、disabled 与子菜单不跑、run 抛走 notify', async () => {
  const notices: string[] = []
  const menus = createDshContextMenus({ notify: (t, ok) => notices.push(`${ok ? 'ok' : 'err'}:${t}`) })
  const ran: string[] = []
  menus.register({
    id: 'async',
    target: 'file',
    resolve: async () => [
      { id: 'disabled', label: 'D', disabled: true, run: () => { ran.push('disabled') } },
      { id: 'sub', label: 'Sub', children: [{ id: 'child', label: 'C', run: () => { ran.push('child') } }] },
      {
        id: 'boom',
        label: 'Boom',
        failureLabel: '用不了',
        run: () => {
          throw new Error('kaput')
        }
      },
      { id: 'ok', label: 'Ok', run: () => { ran.push('ok') } }
    ]
  })
  const resolution = menus.resolve({ kind: 'file', value: 'a.ts' })
  await resolution.ready
  const views = resolution.source.getSnapshot()
  assert.equal(views.length, 4)
  // 先点不可用的与子菜单：不跑、也不关菜单
  resolution.select(views[0].id)
  resolution.select(views[1].id)
  assert.deepEqual(ran, [])
  resolution.select(views[3].id)
  assert.deepEqual(ran, ['ok'])
  // 选完即关：同一份 resolution 再选不生效
  resolution.select(views[0].id)
  assert.deepEqual(ran, ['ok'])

  // run 抛错：失败提示走 notify（failureLabel 优先）
  const second = menus.resolve({ kind: 'file', value: 'b.ts' })
  await second.ready
  second.select(second.source.getSnapshot()[2].id)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(notices, ['err:用不了'])
})

test('contextMenus：不认识的 target 解析出空表，open/close 更新快照', async () => {
  const menus = createDshContextMenus({ notify: () => undefined })
  menus.register({ id: 'x', target: 'session', resolve: () => [{ id: 'a', label: 'A' }] })
  const empty = menus.resolve({ kind: 'unknown', value: null })
  await empty.ready
  assert.deepEqual(empty.source.getSnapshot(), [])
  menus.open({ kind: 'session', value: { id: 's1' } }, { x: 1, y: 1 }, { opener: 'op' })
  assert.equal(menus.active.getSnapshot()?.kind, 'session')
  assert.equal(menus.opener.getSnapshot(), 'op')
  menus.close()
  assert.equal(menus.active.getSnapshot(), null)
  assert.equal(menus.opener.getSnapshot(), null)
})

// ── 6. uiResponsive ──────────────────────────────────────────────────────────

test('uiResponsive：两钩子是函数，设备判定不靠窗口宽度', () => {
  const responsive = createDshUiResponsive({ matchMedia: undefined, isMobileDevice: () => false })
  assert.equal(typeof responsive.useMediaQuery, 'function')
  assert.equal(typeof responsive.useMobile, 'function')
  // 没有 matchMedia 时 useMediaQuery 走 false 分支（此处只验不炸：booleans 由 React 渲染时给）
  assert.equal(typeof detectDshMobileDevice(), 'boolean')
})

// ── 7. conversation ──────────────────────────────────────────────────────────

test('conversation：转发 send/cancel/loadOlder，队列只认 remove', async () => {
  const sent: string[] = []
  const removed: string[] = []
  let cancelled = 0
  let older = 0
  const conversation = createDshUiConversationService({
    send: async (text) => {
      sent.push(text)
    },
    cancel: () => {
      cancelled += 1
    },
    loadOlder: async () => {
      older += 1
    },
    removeQueued: (id) => {
      removed.push(id)
      return id === 'q1'
    }
  })
  await conversation.send('你好')
  assert.deepEqual(sent, ['你好'])
  conversation.updateQueue('q1', { kind: 'remove' })
  assert.deepEqual(removed, ['q1'])
  assert.throws(() => conversation.updateQueue('q1', { kind: 'edit' }), /只支持 remove/)
  assert.throws(() => conversation.updateQueue('nope', { kind: 'remove' }), /没有这条待发消息/)
  conversation.cancel()
  assert.equal(cancelled, 1)
  await conversation.loadOlder()
  assert.equal(older, 1)
  conversation.dispose()
  await assert.rejects(() => conversation.send('x'), /已释放/)
})

let failed = 0
void (async () => {
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ✓ ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  ✗ ${name}`)
      console.error(error)
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exit(1)
})()
