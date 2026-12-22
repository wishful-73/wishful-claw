/**
 * T-626-86：`sidebarRight` 服务面的**会话作用域成员**。
 *
 * 上游插件实际调用、而本仓 T-478 那版只给 9 个成员时缺的那些：
 * `openContent` / `mounted` / `openTabs` / `tabsIn` / `tabDomain` / `closeIn` / `openTabIn` /
 * `openResourceIn` / `commandTarget` / `openTabFromTarget` / `registerCloseHandler`。
 *
 * 实现口径（写进 T-626-86 §八）：
 * - 会话账见 `dsh-sidebar-right-session.ts`（`sidebar://<kind>` / `sidebar://<kind>/content/<key>`）；
 * - UI 仍只画当前激活的那一个插件 tab（`RightPanel` 老路径），会话账只把上游这些成员的形状答对；
 * - 与 UI 的接线全走 `host`（`dsh-sidebar-right.ts` 提供），本文件不碰 React 也不碰 store。
 */
import type { DshSidebarRightOpenOptions, DshSidebarRightResource } from './dsh-sidebar-right'
import {
  createDshSidebarRightSessionTabs,
  dshSidebarRightContentAddress,
  dshSidebarRightPageAddress,
  type DshSidebarRightOccurrence,
  type DshSidebarRightTabRecord
} from './dsh-sidebar-right-session'

/** 可订阅快照（对齐上游 `ObservableSnapshot` 的最小消费面：`getSnapshot` + `subscribe`）。 */
export interface DshSidebarRightObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/**
 * `commandTarget` 交回的焦点目标 —— 形状照抄上游 `SidebarRightTarget`（`ui-sidebar-right/src/client/focus.ts:7`）。
 * 本仓右侧栏只有一列停靠（无浮窗），`host` 恒为 `'dock'`，`paneId` 用 `sidebar-right:<kind>`。
 */
export interface DshSidebarRightTarget {
  readonly sessionId: string
  readonly paneId: string
  readonly host: 'dock'
  readonly tabId: string | undefined
  readonly occurrence: DshSidebarRightOccurrence | undefined
  readonly navigationRevision: number | undefined
}

/** `registerCloseHandler(kind, handler)` 的钩子（上游 `SidebarRightCloseHandler` 同款参数）。 */
export type DshSidebarRightCloseHandler = (sessionId: string, tab: DshSidebarRightTabRecord) => void

/** 服务面上属于「会话作用域」的那组成员（并进 `DshSidebarRightService`）。 */
export interface DshSidebarRightSessionApi {
  /** 屏幕上的会话 id；UI 没接 `currentSessionId` / 没开会话时 `undefined`。 */
  mounted: DshSidebarRightObservable<string | undefined>
  /** 所有会话里打开的 tab 元数据（引用稳定的数组快照）。 */
  openTabs: DshSidebarRightObservable<readonly DshSidebarRightTabRecord[]>
  /** `tabDomain.occurrence(sessionId, { id })` → `navigation.getSnapshot()`。 */
  tabDomain: { occurrence(sessionId: string, key: { id: string }): DshSidebarRightOccurrence }
  tabsIn(sessionId: string): DshSidebarRightTabRecord[]
  openTabIn(sessionId: string, kind: string, options?: DshSidebarRightOpenOptions): boolean
  openResourceIn(sessionId: string, address: string, options?: DshSidebarRightOpenOptions): boolean
  openContent(kind: string, content: Record<string, unknown>, options?: { key?: string }): boolean
  closeIn(sessionId: string, tabId: string): boolean
  commandTarget(element?: Element | null): DshSidebarRightTarget | undefined
  openTabFromTarget(kind: string, target: DshSidebarRightTarget | undefined): boolean
  registerCloseHandler(kind: string, handler: DshSidebarRightCloseHandler): () => void
}

/** `dsh-sidebar-right.ts` 提供的接线。 */
export interface DshSidebarRightSessionHost {
  mountedSessionId(): string | undefined
  subscribe(listener: () => void): () => void
  notify(): void
  activeKind(): string | null
  /** 右侧栏是否展开（收起 = 没有「屏幕上的页面」，`commandTarget` 给 undefined）。 */
  expanded(): boolean
  /** 该 kind 的标题（`resolveDshSidebarRightTitle`，宿主那份）。 */
  titleOf(kind: string, address: string): string
  /** 该 kind 是否 `multiple`（每次开新实例）。 */
  multipleOf(kind: string): boolean
  /** 认领资源地址（校验 / patterns / canOpen / rank）；不认领就抛。 */
  claim(
    address: string,
    options: DshSidebarRightOpenOptions
  ): { kind: string; title: string; resource: DshSidebarRightResource }
  /** 记进老账（`resourceForKind` / `activeResource` 用）。 */
  remember(kind: string, resource: DshSidebarRightResource): void
  /** 把一个 kind 的 tab 在 UI 打开（原 `openTab` 语义：UI 未就位返回 false 并攒着）。 */
  show(kind: string): boolean
  /** 按资源打开后在 UI 落地（原 `openResource` 语义：带 notify 与 pending）。 */
  showResource(kind: string): boolean
}

/** 服务内部句柄：`api` 进服务对象，其余给宿主老成员记账用。 */
export interface DshSidebarRightSessionHandle {
  api: DshSidebarRightSessionApi
  /** `openTab(kind, options)` 的完整实现；`sessionId=undefined` = 当前屏幕上的会话。 */
  openTab(sessionId: string | undefined, kind: string, options?: DshSidebarRightOpenOptions): boolean
  /** `openResource(address, options)` 的完整实现；`sessionId=undefined` = 当前屏幕上的会话。 */
  openResource(sessionId: string | undefined, address: string, options?: DshSidebarRightOpenOptions): boolean
  /** 某 kind 的 tab 类型被撤销时清掉它在各会话里的记录（不留幽灵 tab）。 */
  forgetKind(kind: string): void
}

export function createDshSidebarRightSession(host: DshSidebarRightSessionHost): DshSidebarRightSessionHandle {
  const tabs = createDshSidebarRightSessionTabs()
  const closeHandlers = new Map<string, Set<DshSidebarRightCloseHandler>>()

  const runCloseHandlers = (sessionId: string, record: DshSidebarRightTabRecord): void => {
    const handlers = closeHandlers.get(record.kind)
    if (handlers === undefined) return
    for (const handler of [...handlers]) handler(sessionId, record)
  }

  const recordOpen = (
    sessionId: string,
    kind: string,
    address: string,
    params?: Record<string, unknown>,
    contentId?: string
  ): DshSidebarRightTabRecord =>
    tabs.open(sessionId, {
      kind,
      title: host.titleOf(kind, address),
      address,
      ...(params === undefined ? {} : { params }),
      ...(contentId === undefined ? {} : { contentId }),
      ...(host.multipleOf(kind) ? { multiple: true } : {})
    })

  const openTab = (sessionId: string | undefined, kind: string, options: DshSidebarRightOpenOptions = {}): boolean => {
    if (typeof kind !== 'string' || kind.length === 0) return false
    const target = sessionId ?? host.mountedSessionId()
    if (target === undefined) return host.show(kind)
    recordOpen(target, kind, dshSidebarRightPageAddress(kind), options.params)
    host.notify()
    if (sessionId !== undefined && sessionId !== host.mountedSessionId()) return true
    return host.show(kind)
  }

  const openResource = (
    sessionId: string | undefined,
    address: string,
    options: DshSidebarRightOpenOptions = {}
  ): boolean => {
    const { kind, resource } = host.claim(address, options)
    host.remember(kind, resource)
    const target = sessionId ?? host.mountedSessionId()
    if (target !== undefined) recordOpen(target, kind, address, options.params)
    return host.showResource(kind)
  }

  const api: DshSidebarRightSessionApi = {
    mounted: {
      getSnapshot: () => host.mountedSessionId(),
      subscribe: (listener) => host.subscribe(listener)
    },

    openTabs: {
      getSnapshot: () => tabs.all(),
      subscribe: (listener) => host.subscribe(listener)
    },

    tabDomain: {
      occurrence: (sessionId, key) => tabs.occurrence(sessionId, key)
    },

    tabsIn: (sessionId) => tabs.tabsIn(sessionId),

    openTabIn: (sessionId, kind, options) => openTab(sessionId, kind, options),

    openResourceIn: (sessionId, address, options) => openResource(sessionId, address, options),

    openContent(kind, content, options = {}) {
      if (typeof kind !== 'string' || kind.length === 0) return false
      const sessionId = host.mountedSessionId()
      if (sessionId === undefined) return false
      const key = typeof options.key === 'string' && options.key.length > 0 ? options.key : kind
      const address = dshSidebarRightContentAddress(kind, key)
      recordOpen(sessionId, kind, address, content, address)
      host.notify()
      return host.show(kind)
    },

    closeIn(sessionId, tabId) {
      const removed = tabs.closeIn(sessionId, tabId)
      if (removed === undefined) return false
      runCloseHandlers(sessionId, removed)
      if (host.activeKind() === removed.kind) host.notify()
      return true
    },

    commandTarget(_element) {
      const sessionId = host.mountedSessionId()
      if (sessionId === undefined || !host.expanded()) return undefined
      const kind = host.activeKind()
      const tab = kind === null ? undefined : tabs.tabsIn(sessionId).find((item) => item.kind === kind)
      const occurrence = tab === undefined ? undefined : tabs.occurrence(sessionId, { id: tab.id })
      return {
        sessionId,
        paneId: `sidebar-right:${kind ?? 'root'}`,
        host: 'dock',
        tabId: tab?.id,
        occurrence,
        navigationRevision: occurrence?.navigation.getSnapshot().revision
      }
    },

    openTabFromTarget(kind, target) {
      if (target === undefined || typeof target.sessionId !== 'string' || target.sessionId.length === 0) {
        return false
      }
      const current = host.mountedSessionId()
      if (current === undefined || current !== target.sessionId) return false
      if (target.tabId !== undefined) {
        const live = tabs.tab(target.sessionId, target.tabId)
        if (live === undefined) return false
        if (target.navigationRevision !== undefined && live.navigation.revision !== target.navigationRevision) {
          return false
        }
      }
      return openTab(target.sessionId, kind)
    },

    registerCloseHandler(kind, handler) {
      let handlers = closeHandlers.get(kind)
      if (handlers === undefined) {
        handlers = new Set()
        closeHandlers.set(kind, handlers)
      }
      handlers.add(handler)
      return (): void => {
        handlers.delete(handler)
        if (handlers.size === 0) closeHandlers.delete(kind)
      }
    }
  }

  return {
    api,
    openTab,
    openResource,
    forgetKind(kind) {
      const seen = new Set<string>()
      for (const record of tabs.all()) {
        if (record.kind !== kind) continue
        seen.add(record.sessionId)
        runCloseHandlers(record.sessionId, record)
        tabs.closeIn(record.sessionId, record.id)
      }
    }
  }
}
