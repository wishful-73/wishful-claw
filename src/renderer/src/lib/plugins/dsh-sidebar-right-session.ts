/**
 * T-626-86：`sidebarRight` 的会话作用域 tab 账本。
 *
 * 上游 `SidebarRightController` 每个会话有一份自己的 tab 布局（`TabDomain`）：
 * `tabsIn(sessionId)` / `openTabIn` / `closeIn` / `tabDomain.occurrence(...).navigation`
 * 都按会话回答。本仓右侧栏原本只有一本全局账（插件 tab 按 kind 去重，见 `RightPanel`），
 * 这里补一层**最小的会话账**：会话 id → 一列 tab 记录（id / kind / contentId / navigation）。
 * UI 仍只画当前激活的那一个，会话账只负责把上游这些成员的形状答对。
 *
 * 地址口径照抄上游 `contract/seed.ts`：页面型 tab 记在 `sidebar://<kind>` 下，
 * 瞬态内容记在 `sidebar://<kind>/content/<key>` 下。
 */

/** 一个 tab 的导航快照（上游 `occurrence.navigation.getSnapshot()` 的消费面）。 */
export interface DshSidebarRightNavigation {
  address: string
  revision: number
  params?: Record<string, unknown>
}

/** 会话账里的一条 tab 记录（上游 `TabRecord` 的消费面：id / kind / contentId / sessionId）。 */
export interface DshSidebarRightTabRecord {
  id: string
  kind: string
  contentId: string
  sessionId: string
  title: string
  navigation: DshSidebarRightNavigation
}

/** `tabDomain.occurrence(sessionId, { id })` 的返回值。 */
export interface DshSidebarRightOccurrence {
  id: string
  navigation: { getSnapshot(): DshSidebarRightNavigation }
}

/** 打开一条会话 tab 需要的入参。 */
export interface DshSidebarRightTabOpenInput {
  kind: string
  title: string
  /** 导航地址（`sidebar://<kind>` 或 `dsh-resource://…`）。 */
  address: string
  params?: Record<string, unknown>
  /** `true` = 每次都是新实例；缺省按 kind 去重（上游语义）。 */
  multiple?: boolean
  /** 内容身份；缺省用地址。 */
  contentId?: string
}

export interface DshSidebarRightSessionTabs {
  /** 打开 / 复用一个 tab 记录；非 `multiple` 的 kind 复用已有那条并更新导航。 */
  open(sessionId: string, input: DshSidebarRightTabOpenInput): DshSidebarRightTabRecord
  navigate(sessionId: string, tabId: string, navigation: DshSidebarRightNavigation): void
  tab(sessionId: string, tabId: string): DshSidebarRightTabRecord | undefined
  tabsIn(sessionId: string): DshSidebarRightTabRecord[]
  /** 所有会话的 tab（引用稳定，变了才换数组）。 */
  all(): readonly DshSidebarRightTabRecord[]
  occurrence(sessionId: string, key: { id: string }): DshSidebarRightOccurrence
  closeIn(sessionId: string, tabId: string): DshSidebarRightTabRecord | undefined
}

/** 上游 `pageAddress(kind)`：页面型 tab 的记账地址。 */
export function dshSidebarRightPageAddress(kind: string): string {
  return `sidebar://${kind}`
}

/** 上游 `contentPrefix(kind)` + 内容 key 拼出的瞬态内容地址。 */
export function dshSidebarRightContentAddress(kind: string, key: string): string {
  return `sidebar://${kind}/content/${key}`
}

/** 查不到 tab 时 `occurrence.navigation.getSnapshot()` 给的稳定空快照。 */
const EMPTY_NAVIGATION: DshSidebarRightNavigation = Object.freeze({ address: '', revision: 0 })

export function createDshSidebarRightSessionTabs(): DshSidebarRightSessionTabs {
  const bySession = new Map<string, DshSidebarRightTabRecord[]>()
  let counter = 0
  let snapshot: readonly DshSidebarRightTabRecord[] = []

  const rebuild = (): void => {
    const next: DshSidebarRightTabRecord[] = []
    for (const list of bySession.values()) next.push(...list)
    snapshot = next
  }

  const listOf = (sessionId: string): DshSidebarRightTabRecord[] => {
    let list = bySession.get(sessionId)
    if (list === undefined) {
      list = []
      bySession.set(sessionId, list)
    }
    return list
  }

  const find = (sessionId: string, tabId: string): DshSidebarRightTabRecord | undefined =>
    bySession.get(sessionId)?.find((tab) => tab.id === tabId)

  return {
    open(sessionId, input) {
      const list = listOf(sessionId)
      const held =
        input.multiple === true
          ? input.contentId === undefined
            ? undefined
            : list.find((tab) => tab.contentId === input.contentId)
          : list.find((tab) => tab.kind === input.kind)
      if (held !== undefined) {
        held.title = input.title
        held.contentId = input.contentId ?? input.address
        held.navigation = {
          address: input.address,
          revision: held.navigation.revision + 1,
          ...(input.params === undefined ? {} : { params: input.params })
        }
        rebuild()
        return held
      }
      counter += 1
      const record: DshSidebarRightTabRecord = {
        id: `sidebar-tab-${counter}`,
        kind: input.kind,
        contentId: input.contentId ?? input.address,
        sessionId,
        title: input.title,
        navigation: {
          address: input.address,
          revision: 1,
          ...(input.params === undefined ? {} : { params: input.params })
        }
      }
      list.push(record)
      rebuild()
      return record
    },

    navigate(sessionId, tabId, navigation) {
      const record = find(sessionId, tabId)
      if (record === undefined) return
      record.navigation = navigation
      rebuild()
    },

    tab: find,

    tabsIn(sessionId) {
      return [...(bySession.get(sessionId) ?? [])]
    },

    all() {
      return snapshot
    },

    occurrence(sessionId, key) {
      return {
        id: key.id,
        navigation: {
          getSnapshot: () => find(sessionId, key.id)?.navigation ?? EMPTY_NAVIGATION
        }
      }
    },

    closeIn(sessionId, tabId) {
      const list = bySession.get(sessionId)
      if (list === undefined) return undefined
      const index = list.findIndex((tab) => tab.id === tabId)
      if (index < 0) return undefined
      const [removed] = list.splice(index, 1)
      if (list.length === 0) bySession.delete(sessionId)
      rebuild()
      return removed
    }
  }
}
