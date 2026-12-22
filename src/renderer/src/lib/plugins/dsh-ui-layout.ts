/**
 * T-626-104：`layout` 服务 —— 面板选中 / 侧栏开关 / 右栏开合 / 导航取消信号。
 *
 * 上游 `packages/client/ui-layout/src/client/service.ts` 的 `ILayout`：
 *
 * | 上游成员 | 我们 |
 * |---|---|
 * | `panelInfo: HostObservable<PanelInfo>`（`activePanelId`） | ✅ 读宿主注入 |
 * | `selectPanel(panelId)` | ✅ 转发宿主 |
 * | `beginNavigation(): AbortSignal` | ✅ 本地 AbortController：下一次 `beginNavigation()` 时把上一次的 abort 掉（宿主开始新一轮导航 = 上一轮在途的该取消）；服务释放时也 abort |
 * | `toggleSidebar()` | ✅ 转发宿主 |
 * | `openRightbar(track, fullscreen)` / `closeRightbar()` | ✅ 转发宿主 |
 * | `HostObservable<T>` 来自 `@deepseek-ai/dsh-client-ui-slots/client` | 同构最小面 `{ getSnapshot, subscribe }`（文案/结构与上游一致） |
 *
 * 与上游的差异：面板 id 的词表（`panelId` 有哪些取值、哪个是插件市场/设置…）在上游是各插件
 * 自己注册的；我们这里不存在面板注册表，**只转发、不校验**——宿主认识就切，不认识什么都不发生。
 * 快照对象用值比较缓存同一引用（`useSyncExternalStore` 要求 getSnapshot 稳定）。
 */

export interface DshHostObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface DshPanelInfo {
  readonly activePanelId: string | null
}

export interface DshRightbarInfo {
  readonly trackId: string | null
  readonly fullscreen: boolean
}

/** 宿主喂给 layout 服务的数据面（渲染层靠 `sharedDshServices` 的命名空间调用它）。 */
export interface DshUiLayoutInput {
  readPanelInfo(): DshPanelInfo
  readSidebarCollapsed(): boolean
  readRightbar(): DshRightbarInfo
  subscribe(listener: () => void): () => void
  selectPanel(panelId: string | null): void
  toggleSidebar(force?: boolean): void
  openRightbar(trackId: string, fullscreen?: boolean): void
  closeRightbar(): void
}

export interface DshUiLayoutService {
  readonly panelInfo: DshHostObservable<DshPanelInfo>
  readonly sidebarCollapsed: DshHostObservable<boolean>
  readonly rightbar: DshHostObservable<DshRightbarInfo>
  selectPanel(panelId: string | null): void
  beginNavigation(): AbortSignal
  toggleSidebar(force?: boolean): void
  openRightbar(trackId: string, fullscreen?: boolean): void
  closeRightbar(): void
  dispose(): void
}

function memoized<T>(
  subscribe: (listener: () => void) => () => void,
  read: () => T,
  same: (a: T, b: T) => boolean
): DshHostObservable<T> {
  let cached: T | undefined
  let primed = false
  return {
    getSnapshot() {
      const next = read()
      if (!primed || cached === undefined || !same(cached, next)) {
        cached = next
        primed = true
      }
      return cached
    },
    subscribe
  }
}

export function createDshUiLayout(input: DshUiLayoutInput): DshUiLayoutService {
  let navigation: AbortController | null = null
  let disposed = false

  const panelInfo = memoized(
    input.subscribe,
    input.readPanelInfo,
    (a, b) => a.activePanelId === b.activePanelId
  )
  const sidebarCollapsed = memoized(
    input.subscribe,
    input.readSidebarCollapsed,
    (a, b) => a === b
  )
  const rightbar = memoized(
    input.subscribe,
    input.readRightbar,
    (a, b) => a.trackId === b.trackId && a.fullscreen === b.fullscreen
  )

  const requireOpen = (): void => {
    if (disposed) throw new Error('layout 服务已释放')
  }

  return {
    panelInfo,
    sidebarCollapsed,
    rightbar,

    selectPanel(panelId) {
      requireOpen()
      input.selectPanel(panelId)
    },

    beginNavigation() {
      requireOpen()
      navigation?.abort()
      navigation = new AbortController()
      return navigation.signal
    },

    toggleSidebar(force) {
      requireOpen()
      input.toggleSidebar(force)
    },

    openRightbar(trackId, fullscreen) {
      requireOpen()
      input.openRightbar(trackId, fullscreen)
    },

    closeRightbar() {
      requireOpen()
      input.closeRightbar()
    },

    dispose() {
      if (disposed) return
      disposed = true
      navigation?.abort()
      navigation = null
    }
  }
}
