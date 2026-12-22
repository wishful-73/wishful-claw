/*
 * T-626-86：`sidebarRight` 面补上游实际调用成员（会话作用域那组）。
 *
 * 钉三件事：
 *   1. `mounted` / `openTabs` / `tabsIn` 跟着会话账走，UI（adapter）没挂时没有「当前会话」；
 *   2. `openResourceIn` / `openContent` / `closeIn` 读写的是同一本会话账，close handler 只在该 tab 被关时跑；
 *   3. `commandTarget` / `openTabFromTarget` 只认当前会话；tab 类型撤销时把它的会话记录一并清掉（不留幽灵 tab）。
 */

import assert from 'node:assert/strict'

import { createDshSidebarRight } from '../../src/renderer/src/lib/plugins/dsh-sidebar-right'

type RegisterTest = (name: string, run: () => Promise<void> | void) => void
type Adapter = Parameters<ReturnType<typeof createDshSidebarRight>['bindAdapter']>[0]

function fakeSessionAdapter(): {
  adapter: Adapter
  calls: { openTab: string[]; toggles: number; expanded: boolean; activeKind: string | null }
  session: { id: string | null }
  notify: () => void
} {
  const calls = {
    openTab: [] as string[],
    toggles: 0,
    expanded: false,
    activeKind: null as string | null
  }
  const session = { id: null as string | null }
  const listeners = new Set<() => void>()
  const adapter: Adapter = {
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
      return (): void => {
        listeners.delete(listener)
      }
    },
    currentSessionId: () => session.id
  }
  return { adapter, calls, session, notify: () => { for (const listener of [...listeners]) listener() } }
}

export function registerSidebarRightSessionApiTests(test: RegisterTest): void {
  test('T-626-86：mounted / openTabs / tabsIn 跟着会话账走，UI 未挂时会话为空', () => {
    const service = createDshSidebarRight()
    service.register({ id: 'a/notes', kind: 'notes', title: '笔记' })
    assert.equal(service.mounted.getSnapshot(), undefined)
    assert.equal(service.tabsIn('sess-1').length, 0)

    const { adapter, calls, session } = fakeSessionAdapter()
    session.id = 'sess-1'
    service.bindAdapter(adapter)
    assert.equal(service.mounted.getSnapshot(), 'sess-1')

    let notified = 0
    const off = service.openTabs.subscribe(() => {
      notified += 1
    })
    assert.equal(service.openTabIn('sess-1', 'notes', { params: { page: 1 } }), true)
    assert.deepEqual(calls.openTab, ['notes'])
    const first = service.tabsIn('sess-1')[0]
    assert.ok(first)
    assert.equal(first.kind, 'notes')
    assert.equal(first.title, '笔记')
    assert.equal(first.navigation.address, 'sidebar://notes')
    assert.deepEqual(first.navigation.params, { page: 1 })
    assert.ok(notified > 0, '会话账变了要通知 openTabs 订阅者')
    off()

    // 非 multiple 的 kind：再开一次复用同一条，导航 revision 递增。
    service.openTabIn('sess-1', 'notes', { params: { page: 2 } })
    assert.equal(service.tabsIn('sess-1').length, 1)
    assert.equal(service.tabsIn('sess-1')[0]!.id, first.id)
    assert.equal(service.tabsIn('sess-1')[0]!.navigation.revision, 2)
    assert.equal(service.openTabs.getSnapshot().length, 1)

    // 别的会话：记录在它名下，但不抢当前屏幕的 UI。
    const before = calls.openTab.length
    assert.equal(service.openTabIn('sess-2', 'notes'), true)
    assert.equal(service.tabsIn('sess-2').length, 1)
    assert.equal(calls.openTab.length, before, '非当前会话不该展开当前 UI')
    assert.equal(service.tabsIn('sess-1').length, 1)
    assert.equal(service.openTabs.getSnapshot().length, 2)

    const occurrence = service.tabDomain.occurrence('sess-1', { id: first.id })
    assert.equal(occurrence.navigation.getSnapshot().address, 'sidebar://notes')
    assert.equal(service.tabsIn('missing').length, 0)
  })

  test('T-626-86：openResourceIn / openContent 记进会话账，closeIn 只对该 tab 跑 close handler', () => {
    const service = createDshSidebarRight()
    service.register({
      id: 'a/preview',
      kind: 'preview',
      multiple: true,
      patterns: ['dsh-resource://cheso/**'],
      title: (address) => `预览 ${address}`
    })
    const { adapter, calls, session } = fakeSessionAdapter()
    session.id = 'sess-1'
    service.bindAdapter(adapter)

    const closed: Array<{ sessionId: string; tabId: string; kind: string }> = []
    const offHandler = service.registerCloseHandler('preview', (sessionId, tab) => {
      closed.push({ sessionId, tabId: tab.id, kind: tab.kind })
    })

    assert.equal(service.openResourceIn('sess-1', 'dsh-resource://cheso/a.md', { params: { line: 1 } }), true)
    assert.deepEqual(calls.openTab, ['preview'])
    const resourceTab = service.tabsIn('sess-1')[0]
    assert.ok(resourceTab)
    assert.equal(resourceTab.title, '预览 dsh-resource://cheso/a.md')
    assert.deepEqual(resourceTab.navigation.params, { line: 1 })
    assert.equal(service.resourceForKind('preview')?.address, 'dsh-resource://cheso/a.md')
    assert.throws(() => service.openResourceIn('sess-1', 'https://example.com'), /dsh-resource:\/\//)

    // multiple 的 kind：同 key 复用，不同 key 新开。
    assert.equal(service.openContent('preview', { body: 'a' }, { key: 'card' }), true)
    assert.equal(service.openContent('preview', { body: 'b' }, { key: 'card' }), true)
    assert.equal(service.tabsIn('sess-1').length, 2)
    const card = service.tabsIn('sess-1').find((tab) => tab.navigation.address === 'sidebar://preview/content/card')
    assert.ok(card, '内容地址按 sidebar://<kind>/content/<key> 记账')
    assert.deepEqual(card.navigation.params, { body: 'b' })
    assert.equal(service.openContent('preview', { body: 'c' }, { key: 'other' }), true)
    assert.equal(service.tabsIn('sess-1').length, 3)

    assert.equal(service.closeIn('sess-1', card.id), true)
    assert.deepEqual(closed.map((item) => item.tabId), [card.id])
    assert.equal(closed[0]!.sessionId, 'sess-1')
    assert.equal(service.tabsIn('sess-1').length, 2)
    assert.equal(service.openTabs.getSnapshot().length, 2)

    assert.equal(service.closeIn('sess-1', card.id), false)
    assert.equal(closed.length, 1, '关不存在的 tab 不跑 handler')
    offHandler()
    assert.equal(service.closeIn('sess-1', resourceTab.id), true)
    assert.equal(closed.length, 1, '退订后的 handler 不再被叫')
  })

  test('T-626-86：commandTarget / openTabFromTarget 只认当前会话；撤销 kind 清掉会话记录', () => {
    const service = createDshSidebarRight()
    const dispose = service.register({ id: 'a/notes', kind: 'notes' })
    const { adapter, calls, session } = fakeSessionAdapter()
    session.id = 'sess-1'
    service.bindAdapter(adapter)

    assert.equal(service.openTab('notes', { params: { q: 'hi' } }), true)
    assert.deepEqual(calls.openTab, ['notes'])
    const tab = service.tabsIn('sess-1')[0]
    assert.ok(tab)
    const target = service.commandTarget()
    assert.ok(target)
    assert.equal(target.sessionId, 'sess-1')
    assert.equal(target.host, 'dock')
    assert.equal(target.tabId, tab.id)
    assert.equal(target.paneId, 'sidebar-right:notes')
    assert.equal(target.occurrence?.id, tab.id)
    assert.equal(target.navigationRevision, 1)

    assert.equal(service.openTabFromTarget('notes', { ...target, sessionId: 'sess-2' }), false, '当前会话不匹配不许开')
    assert.equal(service.tabsIn('sess-2').length, 0)
    assert.equal(service.openTabFromTarget('notes', undefined), false)
    // 捕获后导航又前进过 ⇒ 目标陈旧，拒绝。
    service.openTabIn('sess-1', 'notes', { params: { q: 'moved' } })
    assert.equal(service.openTabFromTarget('notes', target), false, '导航 revision 变了的旧目标要拒绝')
    const fresh = service.commandTarget()
    assert.ok(fresh)
    const beforeOpen = calls.openTab.length
    assert.equal(service.openTabFromTarget('notes', fresh), true)
    assert.equal(calls.openTab.length, beforeOpen + 1)

    dispose()
    assert.equal(service.tabsIn('sess-1').length, 0, 'kind 撤销后会话记录也要清掉，不留幽灵 tab')
    assert.equal(service.openTabs.getSnapshot().length, 0)
    assert.ok(calls.toggles >= 1, '撤掉的正是当前激活 tab 时收起面板')
    assert.equal(service.commandTarget(), undefined, '右侧栏收起后没有屏幕上的页面')
  })
}
