/**
 * T-393 刀 3：`sessions` 服务的最小面 —— 让「纯浏览器」的 ui 插件真能画出来。
 *
 * ## 面是怎么定出来的（不是抄接口）
 *
 * dsh 的 `ISessions`（`packages/api/session-controller/src/client/sessions/service.ts`）
 * 有 retain / retainInfo / scope / sessionOf / binding / search / refresh / handle* 二十来项，
 * 底下还压着 Remote 命名空间和 SessionManager。**整份抄过来就是把 dsh host 搬进渲染层**。
 *
 * 装到本机的 `@linxin666/dsh-client-ui-session-id@?` 是市场里最「纯」的一类
 * （README 自述「纯浏览器、只读」），它 `inject` 写的是
 *
 * ```js
 * inject = ['slots', 'locale', 'sessions']
 * ```
 *
 * 而 `apply` 里对 `ctx.get('sessions')` 的用法只有两行：
 *
 * ```js
 * getSnapshot: () => sessions.list.getSnapshot(),
 * subscribe:   (fn) => sessions.list.subscribe(fn)
 * ```
 *
 * 所以这一刀只做 `list` 这一个 SnapshotStore，形状照 `SessionListState`
 * （`ids` / `byId` / `phase` / `projectionsBySession`），行照 `SessionSummary`
 * 的必填字段：`id` / `displayTitle` / `running` / `retainedBy` / `blank` / `updatedAt`。
 * 其余方法**一个都不假装有** —— 插件 `inject` 了就会在 `ctx.get` 那里拿到 undefined 并自己跳过，
 * 比给一个空壳对象、让它在 `retain()` 上炸掉好查得多。
 *
 * ## `retainedBy.mainView` 是「当前主视图会话」的唯一线索
 *
 * dsh 里插件的判断是 `row.retainedBy?.mainView > 0`（见 `ui-session` 与市场插件的实现）。
 * 我们壳没有 cordis 的引用计数，但**「当前打开的那个会话」这个事实是有的**，
 * 所以只如实投影这一条：活动会话记 1，其余为空对象。别的 source 一概不编。
 */

/** `SessionSummary` 的必填面（可选字段有就拿，没有就不写键）。 */
export interface DshSessionRow {
  id: string
  title?: string
  displayTitle: string
  cwd?: string
  /** 这条会话此刻在跑 agent 吗。壳侧暂时拿不到逐会话运行态，恒 false 比乱猜好。 */
  running: boolean
  /** 谁按住了它：我们只填 `mainView`（活动会话）。 */
  readonly retainedBy: Readonly<Record<string, number>>
  /** 还没有内容的空会话（dsh 用它决定工作区浏览器里要不要显示）。 */
  blank: boolean
  updatedAt: number
}

export interface DshSessionListState {
  ids: string[]
  byId: Record<string, DshSessionRow>
  /** 我们是同步读 store，一上手就是 ready。 */
  phase: 'ready'
  /** 每个会话的投影值我们还没有，如实给空表。 */
  projectionsBySession: Readonly<Record<string, never>>
}

export interface DshSessionSnapshotStore {
  getSnapshot: () => DshSessionListState
  subscribe: (listener: () => void) => () => void
}

export interface DshSessionsService {
  readonly list: DshSessionSnapshotStore
  /** per-session 的最小 ctx（见 `DshSessionScope`）。 */
  scope: (sessionId: string) => DshSessionScope
}

/**
 * `sessions.scope(id)` 的返回值。
 *
 * dsh 里它是 **per-session 的 Context**（`get('conversation')` →`conversation.input.for(actx)`）。
 * 我们没有会话级服务树，**如实给最小面**：身份 + `get`，而 `get` 现阶段恒 `undefined`（一个
 * 会话级服务都没有），插件的 `conversation === undefined` 分支照常走空。
 *
 * **不能不给这个函数**：`dsh-composer-plus` 在构造座位 props 时直接调
 * `ctx.sessions.scope(sessionId)` 且**没有 try/catch**（`client.js:10961`），抛出去会冒到
 * `SlotOutlet`，被 ErrorBoundary 吃掉整块 `InputArea` —— 用户看到的就是「启动就渲染报错」（T-451）。
 */
export interface DshSessionScope {
  readonly sessionId: string
  get: (name: string) => unknown
}

/** 宿主侧只要给出这两件事，服务就能成立。 */
export interface DshSessionsInput {
  read: () => {
    sessions: ReadonlyArray<{ id: string; title?: string; updatedAt?: number; createdAt?: number }>
    activeSessionId: string | null
  }
  subscribe: (listener: () => void) => () => void
}

const NO_PROJECTIONS: Readonly<Record<string, never>> = Object.freeze({})

/** 只覆盖插件真读到的字段；签名不变就不通知，避免流式帧把插件按帧重渲染。 */
function signatureOf(
  sessions: ReadonlyArray<{ id: string; title?: string; updatedAt?: number }>,
  activeSessionId: string | null
): string {
  return (
    sessions.map((s) => `${s.id}\u0001${s.title ?? ''}\u0001${s.updatedAt ?? 0}`).join('\u0002') +
    `\u0003${activeSessionId ?? ''}`
  )
}

export function createDshSessions(input: DshSessionsInput): DshSessionsService {
  const listeners = new Set<() => void>()
  let unsubscribeSource: (() => void) | null = null
  let signature = '\u0000never'
  let snapshot: DshSessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: NO_PROJECTIONS }

  const project = (): void => {
    const { sessions, activeSessionId } = input.read()
    const next = signatureOf(sessions, activeSessionId)
    if (next === signature) return
    signature = next

    const byId: Record<string, DshSessionRow> = {}
    const ids: string[] = []
    for (const session of sessions) {
      const title = session.title?.trim() ?? ''
      ids.push(session.id)
      byId[session.id] = {
        id: session.id,
        // 空标题不写这个键：dsh 的语义是「host 还没给标题」，与空串不是一回事。
        ...(title ? { title } : {}),
        displayTitle: title || session.id,
        running: false,
        retainedBy: session.id === activeSessionId ? Object.freeze({ mainView: 1 }) : NO_PROJECTIONS,
        blank: title === '',
        updatedAt: session.updatedAt ?? session.createdAt ?? 0
      }
    }
    snapshot = { ids, byId, phase: 'ready', projectionsBySession: NO_PROJECTIONS }
    for (const listener of [...listeners]) listener()
  }

  return {
    list: {
      getSnapshot: () => {
        // 第一次读的时候把当前状态投影出来（此时还没有订阅者，通知是空转）。
        project()
        return snapshot
      },
      subscribe(listener) {
        // 先把当前状态投影好、再把人加进来：订阅的那一瞬间不算一次「变化」，
        // 否则每个插件一订阅就先白渲一帧（useSyncExternalStore 自己会读 getSnapshot）。
        project()
        listeners.add(listener)
        if (unsubscribeSource === null) unsubscribeSource = input.subscribe(project)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0 && unsubscribeSource !== null) {
            unsubscribeSource()
            unsubscribeSource = null
          }
        }
      }
    },
    /** 会话级服务一个都没有（没有 `conversation`），但形状必须成立，理由见 `DshSessionScope`。 */
    scope: (sessionId: string): DshSessionScope => ({
      sessionId,
      get: () => undefined
    })
  }
}
