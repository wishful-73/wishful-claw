/**
 * T-626-102：`uiWorkspace` 服务 —— 会话导航（开会话 / 新会话 / 归档）+ 主区选中快照。
 *
 * 上游 `packages/client/ui-workspace/src/client/navigation.ts` 的 `UiWorkspace`（`super(ctx,'uiWorkspace')`）
 * 是工作区/会话导航门面，方法很多（`openWorkspace` / `forkSession` / `connectWorkspace` /
 * `unarchiveSession` / `pinSession` …）。我们这层**只做壳真能做的事**，其余名字干脆不存在
 * （插件调了就在插件自己那儿报错，不是我们假装成功）：
 *
 * | 上游成员 | 我们 | 说明 |
 * |---|---|---|
 * | `openSession(target)` | ✅（只认会话 id / `{ sessionId }`） | `SessionTarget` 里的 `SubagentAddress` 壳里没有对应页，**抛明确错误** |
 * | `startSession(workspaceId?, options?)` | ✅（忽略 workspace） | 壳没有 workspace 概念：给了 `workspaceId` 只记一句、照常态新开一条会话 |
 * | `archiveSession(sessionId)` | ✅（宿主真归档才成功） | 宿主说做不到就抛，不静默 |
 * | `mainSelection`（谁占着主区） | ✅ 最小快照 `{ sessionId }` | 对应壳的 `activeSessionId` |
 * | `openWorkspace` / `forkSession` / `connectWorkspace` / `unarchiveSession` / `pinSession` | ❌ 不做 | 壳没有这些页面/动作 |
 *
 * `HostObservable<T>` 用 `dsh-ui-layout` 里那份同构最小面。
 */

import type { DshHostObservable } from './dsh-ui-layout'

export interface DshMainSelection {
  readonly sessionId: string | null
}

export interface DshUiWorkspaceInput {
  readActiveSessionId(): string | null
  subscribe(listener: () => void): () => void
  openSession(sessionId: string): void
  startSession(): void
  /** 宿主真归档成功返回 true；壳没有归档就返回 false。 */
  archiveSession(sessionId: string): boolean
  /** 诊断日志（默认 console.warn）。 */
  log?: (message: string) => void
}

export interface DshUiWorkspaceService {
  readonly mainSelection: DshHostObservable<DshMainSelection>
  openSession(target: string | { readonly sessionId: string }): void
  startSession(workspaceId?: string): void
  archiveSession(sessionId: string): void
  dispose(): void
}

export function createDshUiWorkspace(input: DshUiWorkspaceInput): DshUiWorkspaceService {
  const log = input.log ?? ((message: string) => console.warn(`[uiWorkspace] ${message}`))
  let disposed = false
  let warnedWorkspace = false

  let cached: DshMainSelection = { sessionId: input.readActiveSessionId() }
  const mainSelection: DshHostObservable<DshMainSelection> = {
    getSnapshot() {
      const sessionId = input.readActiveSessionId()
      if (sessionId !== cached.sessionId) cached = { sessionId }
      return cached
    },
    subscribe: input.subscribe
  }

  const requireOpen = (): void => {
    if (disposed) throw new Error('uiWorkspace 服务已释放')
  }

  return {
    mainSelection,

    openSession(target) {
      requireOpen()
      const sessionId = typeof target === 'string' ? target : target?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('uiWorkspace.openSession: 只支持会话 id（子会话地址壳里没有对应页面）')
      }
      input.openSession(sessionId)
    },

    startSession(workspaceId) {
      requireOpen()
      if (workspaceId !== undefined && !warnedWorkspace) {
        warnedWorkspace = true
        log('壳没有 workspace 概念：startSession 忽略 workspaceId，按常态新开一条会话')
      }
      input.startSession()
    },

    archiveSession(sessionId) {
      requireOpen()
      if (!input.archiveSession(sessionId)) {
        throw new Error(`uiWorkspace.archiveSession: 壳没有会话归档（${sessionId}）`)
      }
    },

    dispose() {
      disposed = true
    }
  }
}
