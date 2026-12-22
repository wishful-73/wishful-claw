/**
 * T-626-101：`uiSession` 服务 —— 会话列表 / 当前会话的标准选择器钩子。
 *
 * 上游 `packages/client/ui-session/src/client/index.ts` 的 `UiSession`（`super(ctx,'uiSession')`）
 * 把 `useSessions` / `useSession`（`SnapshotSelectorHook`）发到各 Slot 作用域，并带
 * `useSessionRetainInfo` / `useSessionAccess`。对照：
 *
 * | 上游成员 | 我们 | 说明 |
 * |---|---|---|
 * | `useSessions(selector, eq?)` | ✅ | 跑在 `sessions.list` 的 `SessionListState` 上（与 T-393 的 `sessions` 服务同一份快照） |
 * | `useSession(selector, eq?)` | ✅（最小快照） | 跑在**当前活动会话**的投影上（`id / displayTitle / running / updatedAt`）。上游 `SessionSnapshot` 是完整会话快照（几十个字段），我们给不出全部；选择器读不到的字段返回 `undefined` |
 * | `useSessionRetainInfo(sessionId)` | ✅ | 只有 `retainedBy`（与 `sessions` 服务同口径：活动会话 `{ mainView: 1 }`，其它 `{}`） |
 * | `useSessionAccess(sessionId, action)` | ✅（最小语义） | 壳没有 ACL：列表里存在就算可访问 |
 * | `whenAccess(...)` / pending interaction 域 / `bindingSource` / `ctx.effect` 记账 | ❌ 未做 | 不编假成员：这些名字不存在（`undefined`），插件真调会在自己的代码里报出来 |
 *
 * 数据由宿主注入（`DshUiSessionInput`）：插件层不 import 渲染层 store。
 * 快照按**字段比较**缓存 —— 流的每帧都会调 `getSnapshot`，引用必须稳定。
 */

import { createSnapshotSelectorHook, type DshSnapshotSelectorHook, type DshObservableSnapshot } from './dsh-observable'
import type { DshSessionListState, DshSessionRow } from './dsh-sessions-service'

/** 当前会话的最小投影（不是上游完整 `SessionSnapshot`，见文件头表格）。 */
export interface DshSessionSnapshot {
  readonly id: string
  readonly displayTitle: string
  readonly running: boolean
  readonly updatedAt: number
}

export interface DshSessionRetainInfo {
  readonly retainedBy: Readonly<Record<string, number>>
}

export interface DshUiSessionInput {
  /** 与 `sessions` 服务同一份列表快照（`DshSessionsService['list']`）。 */
  readonly list: DshObservableSnapshot<DshSessionListState>
  readActiveSessionId(): string | null
  /** 不给就老实从列表行投影（`id / displayTitle / running / updatedAt`）。 */
  readSession?(sessionId: string): DshSessionSnapshot | undefined
  subscribeSessions(listener: () => void): () => void
}

export interface DshUiSessionService {
  readonly useSessions: DshSnapshotSelectorHook<DshSessionListState>
  readonly useSession: DshSnapshotSelectorHook<DshSessionSnapshot | undefined>
  useSessionRetainInfo(sessionId: string): DshSessionRetainInfo
  useSessionAccess(sessionId: string, action: unknown): boolean
  getSession(sessionId: string): DshSessionSnapshot | undefined
}

const NO_RETAIN: Readonly<Record<string, number>> = Object.freeze({})

function snapshotOfRow(row: DshSessionRow): DshSessionSnapshot {
  return { id: row.id, displayTitle: row.displayTitle, running: row.running, updatedAt: row.updatedAt }
}

function sameSession(a: DshSessionSnapshot | undefined, b: DshSessionSnapshot | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.id === b.id &&
    a.displayTitle === b.displayTitle &&
    a.running === b.running &&
    a.updatedAt === b.updatedAt
  )
}

export function createDshUiSession(input: DshUiSessionInput): DshUiSessionService {
  const useSessions = createSnapshotSelectorHook(input.list.subscribe, input.list.getSnapshot)

  const readSession = (sessionId: string): DshSessionSnapshot | undefined => {
    const custom = input.readSession
    if (custom !== undefined) return custom(sessionId)
    const row = input.list.getSnapshot().byId[sessionId]
    return row === undefined ? undefined : snapshotOfRow(row)
  }

  // 活动会话快照：内容没变就回同一个引用（`useSyncExternalStore` 的硬要求）。
  let active: DshSessionSnapshot | undefined = undefined
  const readActiveSession = (): DshSessionSnapshot | undefined => {
    const sessionId = input.readActiveSessionId()
    const next = sessionId === null ? undefined : readSession(sessionId)
    if (sameSession(active, next)) return active
    active = next === undefined ? undefined : { ...next }
    return active
  }
  const subscribeSessions = (listener: () => void): (() => void) => {
    const offList = input.list.subscribe(listener)
    const offSessions = input.subscribeSessions(listener)
    return () => {
      offList()
      offSessions()
    }
  }
  const useSession = createSnapshotSelectorHook(subscribeSessions, readActiveSession)

  const retainCache = new Map<string, { source: Readonly<Record<string, number>>; value: DshSessionRetainInfo }>()
  const missingRetain: DshSessionRetainInfo = { retainedBy: NO_RETAIN }

  return {
    useSessions,
    useSession,

    useSessionRetainInfo(sessionId: string): DshSessionRetainInfo {
      const row = input.list.getSnapshot().byId[sessionId]
      if (row === undefined) return missingRetain
      const previous = retainCache.get(sessionId)
      // `retainedBy` 随行冻结：引用没变就回同一个结果对象。
      if (previous !== undefined && previous.source === row.retainedBy) return previous.value
      const value: DshSessionRetainInfo = { retainedBy: row.retainedBy }
      retainCache.set(sessionId, { source: row.retainedBy, value })
      return value
    },

    /** 壳没有逐会话 ACL：在列表里就视为可访问。`action` 留作上游签名对齐。 */
    useSessionAccess(sessionId: string, _action: unknown): boolean {
      return input.list.getSnapshot().byId[sessionId] !== undefined
    },

    getSession(sessionId: string): DshSessionSnapshot | undefined {
      return readSession(sessionId)
    }
  }
}
