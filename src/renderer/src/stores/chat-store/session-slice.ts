// 500 行豁免（2026-10-28，行数以实际为准）：单一 zustand store slice —— `SessionSlice` 接口与它的
// 实现是同一次声明，80 余个方法共享 set/get/immer 的同一份状态，拆开会把「谁改了会话状态」
// 摊到多个文件里。豁免依据：AGENTS.md §大文件拆分 第 5 条第 2 类（高度内聚的 store / hook）。

import { nanoid } from 'nanoid'
import type { StateCreator } from 'zustand'
import type { Session, CreateSessionOptions, ChatMessage } from './types'
import type { TokenUsage } from '@renderer/lib/api/types'
import { dbCreateSession, dbDeleteSession, dbUpdateSession, dbGetMessageCount, dbUpdateProject, dbListMessagesByTurns, dbGetSessionUsageStats, dbResetSessionUsageStats, dbUpsertMessage, dbClearMessages, dbLoadMessages } from './db-helpers'
import type { SessionUsageStatsRow } from './db-helpers'
import { removeSessionInputDraft } from '@renderer/lib/input-drafts'
import { normalizeSessionContext, resolveSessionProjectId } from '@renderer/lib/session-context'
import { clampSessionCompressionThreshold } from '@renderer/lib/agent/context-compression-config'
// S-276：轮次窗口收缩的纯函数实现（轮次只数真实用户消息，压缩摘要卡不吃名额）。
import { trimMessagesToRecentTurns } from '@renderer/lib/agent/turn-window'
import {
  MAX_RESIDENT_SESSION_WINDOWS,
  nextRecentlyViewed,
  selectSessionsToEvict
} from './message-window-eviction'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { writeLog } from '@renderer/lib/error-logger'

// S-204：会话「清空」的 in-flight guard。
//
// 清空 = 内存置空 + 异步删库。删库落定之前，任何回读（loadRecentSessionMessages /
// fetchOlderMessages / loadMessageWindowAround）都可能把 DB 里还没删掉的旧消息倒灌回内存，
// 让刚清空的会话当场复活；上下文也会在首次发送时从 DB 懒重建回来。
// 删除在途期间挡掉回读即可：落定后 DB 已干净，回读拿到的就是空 —— 两头都对上。
const clearingSessions = new Set<string>()

// T-3: 运行时驻留会话的内存窗口收缩。
//
// 会话一旦在本进程内产生过消息（isRuntimeResident）就会跳过 DB 重载
// （见 loadRecentSessionMessages 的守卫），消息只增不减。用户主动上滚可以
// 临时加载更多历史（fetchOlderMessages / prependMessages），但每发一条新消息
// 就把窗口收缩回最近 N 轮 —— 更早的消息留在 DB，仍可经「加载更早」拉回。
//
// 轮 = 一条 user 消息，以及它之后的 assistant / tool 消息；
// N = 设置项 maxResidentTurns（「运行与性能」页，默认 15，范围 5–50）。

/**
 * 首屏加载要取多少轮（T-234c）。
 *
 * 调用方显式给了 `_limit` 就用它，否则读设置项 `maxResidentTurns`。
 *
 * 为什么不是写死 5：`maxResidentTurns` 是「内存保留轮数」，它同时管两件事 ——
 * 首屏取多少（这里）和发消息后裁到多少（`beginUserTurn`）。两处必须是同一个数，
 * 否则用户设了 15 轮、进去只有 5 轮，发一条消息才补到 15，观感就是「加载量忽大忽小」。
 *
 * 兜底：设置项读不到（未初始化 / 旧配置）时退回 5 —— 与改造前的行为一致，
 * 至少不会因为缺字段把 `turns` 传成 `undefined` 让 worker 用默认值。
 */
function resolveInitialLoadTurns(explicitLimit: number | undefined, settingsTurns: number | undefined): number {
  if (typeof explicitLimit === 'number' && Number.isFinite(explicitLimit) && explicitLimit > 0) {
    return Math.trunc(explicitLimit)
  }
  if (typeof settingsTurns === 'number' && Number.isFinite(settingsTurns) && settingsTurns > 0) {
    return Math.trunc(settingsTurns)
  }
  return 5
}

/**
 * 把 DB 的整会话用量汇总（`db/messages-usage-stats`）换算成状态栏用的 baseline。
 *
 * S-193 抽出来让「首次加载会话」和「重置用量统计」共用同一套口径，避免两处漂移。
 * 换算原因：rollup 的 totalInput 是可计费值（不含缓存），而状态栏按 inputTokens
 * 全额累加，所以要把缓存计数加回去 —— 否则会话总量会少算 input。
 */
function baselineFromUsageRollup(rollup: SessionUsageStatsRow): TokenUsage {
  return {
    inputTokens: rollup.totalInput + rollup.totalCacheRead + rollup.totalCacheCreation,
    outputTokens: rollup.totalOutput,
    cacheReadTokens: rollup.totalCacheRead,
    cacheCreationTokens: rollup.totalCacheCreation,
    reasoningTokens: rollup.totalReasoning,
    totalDurationMs: rollup.totalDurationMs,
    // Kept for consumers that read it directly; addUsageToTotals recomputes
    // billable input as inputTokens minus the cache counters.
    billableInputTokens: rollup.totalInput
  }
}

/**
 * S-193：重置之后的「全零 baseline」。
 *
 * 不能把 `usageBaseline` 直接置成 `undefined` —— `runtime-status.tsx:101` 在两个字段
 * 都为空时会退到「把已加载消息的 usage 逐条相加」的兜底分支（`:110-114`），于是刚点完
 * 重置反而显示驻留窗口那十几轮的合计（切走再回来、重启后同样）。给一个全零真值，
 * 状态栏才走正常路径、真的显示 0。
 */
const ZERO_USAGE_BASELINE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  billableInputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
  totalDurationMs: 0
}

export interface SessionSlice {
  sessions: Session[]
  sessionsById: Record<string, number>
  activeSessionId: string | null
  forkSessionFromMessage: (sessionId: string, messageId: string) => Promise<string | null>
  loadMessageWindowAround?: (sessionId: string, options?: { messageId?: string; sortOrder?: number }, windowSize?: number) => Promise<void>
  getLatestSessionByPlanId?: (planId: string) => Session | null

  createSession: (
    mode: Session['mode'],
    projectId?: string | null,
    options?: CreateSessionOptions
  ) => string
  deleteSession: (id: string) => Promise<void>
  setActiveSession: (id: string | null) => Promise<boolean>
  updateSessionTitle: (id: string, title: string) => void
  renameSession: (id: string, title: string) => void
  updateSessionIcon: (id: string, icon: string) => void
  updateSessionMode: (id: string, mode: Session['mode']) => void
  updateSessionCollaborationMode: (id: string, mode: Session['collaborationMode']) => void
  updateSessionPermissionMode: (id: string, mode: Session['permissionMode']) => void
  /** iter-32 S-73/S-84：会话级「请求上下文上限」，tokens = 0 表示不限制。 */
  updateSessionContextCap: (id: string, tokens: number, modelId: string | null) => void
  /** iter-32 S-85：会话级「压缩阈值」，比例 0.3~0.9；传 0 表示跟随全局设置。 */
  updateSessionCompressionThreshold: (id: string, threshold: number) => void
  setSessionModelManual: (sessionId: string, providerId: string, modelId: string) => void
  setSessionModelAuto: (sessionId: string) => void
  /** iter-29 / S-21: auto 模式下换服务商+模型，mode 保持 auto（不清绑定）。 */
  setSessionAutoFallbackTarget: (
    sessionId: string,
    providerId: string,
    modelId: string
  ) => void
  setSessionModelInherit: (sessionId: string) => void
  clearSessionMessages: (sessionId: string) => void
  /**
   * S-193：把会话的底部用量统计归零 —— 只写一个起点时间戳（不删消息、不动
   * messages.usage），然后重拉一次 baseline，因此重启后依然有效。
   */
  resetSessionUsageStats: (sessionId: string) => Promise<void>
  applyBackgroundSnapshot?: (sessionId: string, snapshot: { patchedMessagesById: Record<string, unknown>; addedMessagesById: Record<string, unknown>; addedMessageIds: string[] }) => void
  togglePinSession: (sessionId: string) => void
  /** T-103：缺消息窗口时要先从库里取全量，因此改成异步。 */
  duplicateSession: (sessionId: string) => Promise<string | null>
  restoreSession: (session: Session) => void
  clearAllSessions: () => void

  // Message operations
  addMessage: (sessionId: string, msg: ChatMessage) => void
  /**
   * S-57：把「立即插入」送进当前轮的那条用户消息回显到聊天窗。
   * 不开新一轮、不碰 streaming 状态，只做插入 + 时间戳/计数维护。
   */
  insertUserMessageIntoRunningTurn: (sessionId: string, msg: ChatMessage) => void
  beginUserTurn: (
    sessionId: string,
    userMsg: ChatMessage | null,
    assistantMsg: ChatMessage | null,
    streamingMessageId: string | null
  ) => void
  /**
   * T-593：把一条「将要发的」用户消息提前落进会话 + 库，但不开始 run。
   * 用于会话忙时 —— 消息不该因为要等队列而看不见。
   * @returns 是否真的插进去了（会话不在内存时为 false，调用方应退回原路）
   */
  recordUserMessageForQueuedTurn: (sessionId: string, msg: ChatMessage) => boolean
  updateMessage: (sessionId: string, msgId: string, patch: Partial<ChatMessage>) => void
  removeMessageById: (sessionId: string, msgId: string) => boolean
  appendTextDelta: (sessionId: string, msgId: string, text: string) => void
  appendThinkingDelta: (sessionId: string, msgId: string, thinking: string) => void
  removeLastAssistantMessage: (sessionId: string) => boolean
  removeLastUserMessage: (sessionId: string) => void
  truncateMessagesFrom: (sessionId: string, fromIndex: number) => void
  replaceSessionMessages: (sessionId: string, messages: ChatMessage[]) => void

  // Helpers
  getActiveSession: () => Session | undefined
  getSessionMessages: (sessionId: string) => ChatMessage[]

  // Message loading
  loadRecentSessionMessages: (sessionId: string, force?: boolean, limit?: number) => Promise<void>
  fetchOlderMessages: (sessionId: string, limit?: number) => Promise<{ messages: ChatMessage[]; rangeStart: number; hasMore: boolean; totalTurns: number }>
  prependMessages: (sessionId: string, messages: ChatMessage[], rangeStart: number, hasMore: boolean, totalTurns?: number) => void
}

function syncSessionsById(state: { sessions: Session[]; sessionsById: Record<string, number> }): void {
  state.sessionsById = {}
  for (let i = 0; i < state.sessions.length; i++) {
    state.sessionsById[state.sessions[i].id] = i
  }
}

function findSessionIndex(sessions: Session[], id: string): number {
  return sessions.findIndex((s) => s.id === id)
}

let pendingSessionSwitch: { id: string | null; promise: Promise<boolean> } | null = null

/**
 * T-103：最近访问过的会话（MRU 在前）。
 *
 * 模块级而不是放进 store 状态：它只服务于淘汰，没有任何组件需要订阅它 ——
 * 放进状态会让每次切会话都触发一轮与界面无关的 re-render。
 * 上限就是常驻窗口上限，所以长度恒定很小。
 */
const recentlyViewedSessions: string[] = []

/** 把 `sessionId` 记入最近访问队列（MRU 在前，长度封顶）。 */
function rememberViewedSession(sessionId: string | null): void {
  const next = nextRecentlyViewed(recentlyViewedSessions, sessionId)
  recentlyViewedSessions.length = 0
  recentlyViewedSessions.push(...next)
}

type SessionSliceSet = (
  partial:
    | Partial<SessionSlice>
    | ((state: { sessions: Session[] } & Record<string, unknown>) => void)
) => void

/**
 * T-103：切走之后把「不在最近访问窗口里」的会话消息窗口清掉。
 *
 * 清的是三样：消息数组、`messagesLoaded`、已加载区间。保留 `messageCount` /
 * `totalTurns` / 用量基线 —— 那些是廉价的汇总数字，侧边栏与状态栏都在读，
 * 清掉会让界面闪一下「0 条消息」。
 *
 * 清完之后切回来会走 `loadRecentSessionMessages` 的 DB 路径（最近 5 轮），
 * 与冷启动完全同一条路：不会出现「有的会话有历史、有的没有」。
 */
function releaseStaleMessageWindows(
  sessions: readonly Session[],
  set: SessionSliceSet,
  activeSessionId: string | null
): void {
  const victims = selectSessionsToEvict(
    sessions,
    recentlyViewedSessions,
    activeSessionId,
    MAX_RESIDENT_SESSION_WINDOWS
  )
  if (victims.length === 0) return
  const victimIds = new Set(victims)
  // 留一行 debug：这套淘汰是静默的，出问题时唯一能对上的线索是「哪几个会话被清过」。
  // 走 writeLog 而非 console.debug —— 打包版 renderer 的 console 不落盘，等于没留。
  void writeLog('info', '[chat-store] released message windows: ' + victims.join(','))
  set((state) => {
    for (const session of state.sessions) {
      if (!victimIds.has(session.id)) continue
      session.messages = []
      session.messagesLoaded = false
      session.loadedRangeStart = 0
      session.loadedRangeEnd = 0
    }
  })
}

export const createSessionSlice: StateCreator<SessionSlice, [['zustand/immer', never]], [], SessionSlice> = (set, get) => ({
  sessions: [],
  sessionsById: {},
  activeSessionId: null,

  createSession: (mode, projectId, options) => {
    const id = nanoid()
    const now = Date.now()
    const settings = useSettingsStore.getState()
    const requestedScope = options?.scope ??
      (options?.preserveProjectless === true || !projectId ? 'global' : 'project')
    const context = normalizeSessionContext(
      {
        scope: requestedScope,
        collaborationMode: options?.collaborationMode,
        permissionMode: options?.permissionMode,
        contextCapTokens: options?.contextCapTokens,
        contextCapModelId: options?.contextCapModelId,
        compressionThreshold: options?.compressionThreshold,
        projectId
      },
      {
        projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
        coworkPermissionMode: settings.coworkDefaultPermissionMode
      }
    )
    const targetProjectId = context.projectId ?? null

    const newSession: Session = {
      id,
      title: 'New Conversation',
      mode,
      ...context,
      messages: [],
      messageCount: 0,
      messagesLoaded: true,
      loadedRangeStart: 0,
      loadedRangeEnd: 0,
      totalTurns: 0,
      lastKnownMessageCount: 0,
      isRuntimeResident: false,
      createdAt: now,
      updatedAt: now,
      projectId: targetProjectId ?? undefined,
      workingFolder: options?.workingFolder ?? undefined,
      sshConnectionId: options?.sshConnectionId ?? undefined,
      planId: options?.planId ?? undefined,
      modelSelectionMode: 'inherit'
    }

    set((state) => {
      state.sessions.push(newSession)
      syncSessionsById(state)
      if (targetProjectId) {
        const proj = (state as unknown as { projects: Array<{ id: string; updatedAt: number }> }).projects.find((p) => p.id === targetProjectId)
        if (proj) proj.updatedAt = now
      }
    })

    void dbCreateSession(newSession)
    if (targetProjectId) {
      void dbUpdateProject(targetProjectId, { updatedAt: now })
    }
    if (options?.activate !== false) {
      void get().setActiveSession(id)
    }
    return id
  },

  deleteSession: async (id) => {
    const wasActive = get().activeSessionId === id
    const nextActiveId = wasActive
      ? get().sessions.find((session) => session.id !== id)?.id ?? null
      : null
    if (wasActive) {
      const switched = await get().setActiveSession(nextActiveId)
      if (!switched) return
    }

    set((state) => {
      const idx = findSessionIndex(state.sessions, id)
      if (idx !== -1) {
        state.sessions.splice(idx, 1)
        syncSessionsById(state)
      }
    })
    void dbDeleteSession(id)
    void window.api.workerRequest('agent/clear-session', { sessionId: id })
    // Cascade: drop the deleted session's agent Todo rows (DB + memory cache).
    // Dynamic import avoids a chat-store → task-store → chat-store cycle.
    void import('@renderer/stores/task-store')
      .then(({ useTaskStore }) => {
        useTaskStore.getState().deleteSessionTasks(id)
        // The fallback switch to sessions[0] above bypasses setActiveSession,
        // so load the new active session's tasks here.
        const nextActive = get().activeSessionId
        if (nextActive) {
          void useTaskStore.getState().loadTasksForSession(nextActive)
        }
      })
      .catch((err) => {
        console.warn('[chat-store] Failed to clean tasks for deleted session:', err)
      })
    // Drop the persisted composer draft so deleted sessions leave no orphans.
    void removeSessionInputDraft(id)
    void import('@renderer/hooks/use-chat-actions')
      .then(({ clearPendingSessionMessages }) => clearPendingSessionMessages(id))
      .catch((err) => {
        console.warn('[chat-store] Failed to clear queued messages for deleted session:', err)
      })
    // Close any right-panel tabs still bound to the deleted session (dynamic
    // import avoids a chat-store → ui-store circular dependency at load time).
    void import('@renderer/stores/ui-store')
      .then(({ useUIStore }) => {
        // 上面的回落在 immer 事务里直写 activeSessionId、不经 setActiveSession，
        // 作用域锚点必须在这里补一次，否则删掉当前会话后锚点停在已删 id，右侧
        // 面板的 tab 过滤结果恒空（面板空白，直到用户手动再切一次会话）。
        const nextActiveId = get().activeSessionId
        const ui = useUIStore.getState()
        ui.syncSessionScopedState(nextActiveId, resolveSessionProjectId(get().sessions, nextActiveId))
        // 先同步作用域再清 tab：closeRightPanelTab 的收起判据读的是当前作用域。
        ui.removeRightPanelTabsForSession(id)
      })
      .catch((err) => {
        console.warn('[chat-store] Failed to clean right-panel tabs for deleted session:', err)
      })
    // S-21 收口：限额切换链路是内存态、按会话 id 存 —— 会话删了就随它一起丢，
    // 否则该表只会靠 TTL 惰性回收，删掉的会话会一直挂着。
    void import('@renderer/lib/agent/provider-auto-fallback')
      .then(({ clearAutoFallbackAttempts }) => clearAutoFallbackAttempts(id))
      .catch((err) => {
        console.warn('[chat-store] Failed to clear failover chain for deleted session:', err)
      })
  },

  setActiveSession: (id) => {
    const currentId = get().activeSessionId
    if (currentId === id) return Promise.resolve(true)
    if (pendingSessionSwitch?.id === id) return pendingSessionSwitch.promise

    const promise = (async (): Promise<boolean> => {
      const { useUIStore } = await import('@renderer/stores/ui-store')
      const ui = useUIStore.getState()
      const prepared = await ui.prepareSessionSwitch(id)
      if (!prepared) return false

      set({ activeSessionId: id })
      // T-103：记入最近访问队列，并回收「窗口体量」之外会话的消息数组。
      // 顺序不能反：先记再淘汰，否则刚切到的这个会话自己也进不了保留名单。
      rememberViewedSession(id)
      releaseStaleMessageWindows(get().sessions, set, id)
      ui.syncSessionScopedState(id, resolveSessionProjectId(get().sessions, id))

      // Keep the session-scoped task store in sync with the visible session.
      void import('@renderer/stores/task-store')
        .then(({ useTaskStore }) => {
          if (id) {
            void useTaskStore.getState().loadTasksForSession(id)
          } else {
            useTaskStore.getState().clearTasks()
          }
        })
        .catch((err) => {
          console.warn('[chat-store] Failed to sync session tasks:', err)
        })
      return true
    })()
    pendingSessionSwitch = { id, promise }
    void promise.then(
      () => {
        if (pendingSessionSwitch?.promise === promise) pendingSessionSwitch = null
      },
      () => {
        if (pendingSessionSwitch?.promise === promise) pendingSessionSwitch = null
      }
    )
    return promise
  },

  updateSessionTitle: (id, title) => {
    const now = Date.now()
    set((state) => {
      const session = state.sessions.find((s) => s.id === id)
      if (session) {
        session.title = title
        session.updatedAt = now
      }
    })
    void dbUpdateSession(id, { title, updatedAt: now })
  },

  updateSessionIcon: (id, icon) => {
    const now = Date.now()
    set((state) => {
      const session = state.sessions.find((s) => s.id === id)
      if (session) {
        session.icon = icon
        session.updatedAt = now
      }
    })
    void dbUpdateSession(id, { icon, updatedAt: now })
  },

  renameSession: (id, title) => {
    const now = Date.now()
    set((state) => {
      const session = state.sessions.find((s) => s.id === id)
      if (session) {
        session.title = title
        session.updatedAt = now
      }
    })
    void dbUpdateSession(id, { title, updatedAt: now })
  },

  updateSessionMode: (id, mode) => {
    const now = Date.now()
    set((state) => {
      const session = state.sessions.find((s) => s.id === id)
      if (session) {
        session.mode = mode
        session.updatedAt = now
      }
    })
    void dbUpdateSession(id, { mode, updatedAt: now })
  },

  updateSessionCollaborationMode: (id, mode) => {
    const session = get().sessions.find((item) => item.id === id)
    if (!session) return
    const settings = useSettingsStore.getState()
    const context = normalizeSessionContext(
      { ...session, collaborationMode: mode },
      {
        projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
        coworkPermissionMode: settings.coworkDefaultPermissionMode
      }
    )
    const now = Date.now()
    set((state) => {
      const target = state.sessions.find((item) => item.id === id)
      if (!target) return
      Object.assign(target, context, { updatedAt: now })
    })
    void dbUpdateSession(id, { ...context, updatedAt: now })
  },

  updateSessionPermissionMode: (id, mode) => {
    const session = get().sessions.find((item) => item.id === id)
    if (!session) return
    const settings = useSettingsStore.getState()
    const context = normalizeSessionContext(
      { ...session, permissionMode: mode },
      {
        projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
        coworkPermissionMode: settings.coworkDefaultPermissionMode
      }
    )
    const now = Date.now()
    set((state) => {
      const target = state.sessions.find((item) => item.id === id)
      if (!target) return
      Object.assign(target, context, { updatedAt: now })
    })
    void dbUpdateSession(id, { ...context, updatedAt: now })
  },

  updateSessionContextCap: (id, tokens, modelId) => {
    const session = get().sessions.find((item) => item.id === id)
    if (!session) return
    const settings = useSettingsStore.getState()
    const context = normalizeSessionContext(
      { ...session, contextCapTokens: tokens, contextCapModelId: modelId },
      {
        projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
        coworkPermissionMode: settings.coworkDefaultPermissionMode
      }
    )
    const now = Date.now()
    set((state) => {
      const target = state.sessions.find((item) => item.id === id)
      if (!target) return
      Object.assign(target, context, { updatedAt: now })
    })
    void dbUpdateSession(id, { ...context, updatedAt: now })
  },

  updateSessionCompressionThreshold: (id, threshold) => {
    const session = get().sessions.find((item) => item.id === id)
    if (!session) return
    const settings = useSettingsStore.getState()
    // 越界/非法一律落成 0 = 跟随全局，界面与存储同一口径。
    const normalized = clampSessionCompressionThreshold(threshold)
    const context = normalizeSessionContext(
      { ...session, compressionThreshold: normalized },
      {
        projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
        coworkPermissionMode: settings.coworkDefaultPermissionMode
      }
    )
    const now = Date.now()
    set((state) => {
      const target = state.sessions.find((item) => item.id === id)
      if (!target) return
      Object.assign(target, context, { updatedAt: now })
    })
    void dbUpdateSession(id, { ...context, updatedAt: now })
  },

  clearSessionMessages: (sessionId) => {
    // S-204：清空要真的落库。旧实现只清渲染层内存 + 调 agent/clear-session（那只清 worker
    // 内存里的会话上下文），messages 表一条没删 —— 于是
    //   ①切走再切回，loadRecentSessionMessages 从 DB 原样拉回消息；
    //   ②首次发送时 worker 会话被懒重建（见 loadRecentSessionMessages 尾部注释），上下文也从 DB 建了回来。
    // 现在补上 db/messages-clear（事务内删 messages + detach 压缩快照）。
    // 走 messages-clear 而非 session-reset-conversation：后者会把标题重置为 "New Conversation"，
    // 而 S-204 裁定 1 = 标题不动。
    // guard 必须先于 set：挡掉「清空 → 删库落定」之间发生的任何回读。
    clearingSessions.add(sessionId)
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) {
        session.messages = []
        session.messageCount = 0
        session.messagesLoaded = true
        session.loadedRangeStart = 0
        session.loadedRangeEnd = 0
        session.totalTurns = 0
        session.lastKnownMessageCount = 0
        session.isRuntimeResident = false
        session.updatedAt = Date.now()
      }
    })
    void dbClearMessages(sessionId)
      .then(({ success }) => {
        if (!success) {
          // 不静默失败：worker 返回的 success=false 进不了 catch，而这是用户点过的不可逆
          // 动作 —— 至少要留下一条线索。口径同 resetSessionUsageStats。
          console.warn('[DB] clearSessionMessages rejected by worker:', sessionId)
        }
      })
      .catch((err) => {
        console.warn('[DB] clearSessionMessages failed:', err)
      })
      .finally(() => {
        // 删库落定（成功或失败）后解除 guard：DB 此时要么已干净、要么保持原样，
        // 后续回读无论如何都是「以 DB 为准」的正确行为。
        clearingSessions.delete(sessionId)
      })
    void window.api.workerRequest("agent/clear-session", { sessionId })
    // Clearing the conversation also drops its session-scoped agent Todos
    // (DB rows are removed via db:tasks:delete-by-session inside the store).
    void import('@renderer/stores/task-store')
      .then(({ useTaskStore }) => {
        useTaskStore.getState().deleteSessionTasks(sessionId)
      })
      .catch((err) => {
        console.warn('[chat-store] Failed to clear tasks for cleared session:', err)
      })
    void import('@renderer/hooks/use-chat-actions')
      .then(({ clearPendingSessionMessages }) => clearPendingSessionMessages(sessionId))
      .catch((err) => {
        console.warn('[chat-store] Failed to clear queued messages for cleared session:', err)
      })
  },

  resetSessionUsageStats: async (sessionId) => {
    try {
      const { success } = await dbResetSessionUsageStats(sessionId)
      if (!success) {
        // 不静默失败：外层 catch 只抓异常，Worker 返回的 success=false 进不来，
        // 而这是用户刚点过的一个不可逆动作 —— 至少要留下一条线索。
        console.warn('[DB] resetSessionUsageStats rejected by worker:', sessionId)
        return
      }
      // 起点时间戳已落库：聚合端点会跳过更早的消息，所以这里重拉到的就是「归零后」的值。
      // 内存里的实时累加器同时清掉 —— 重置前这一轮跑出来的量也算在其中。
      const usageBaseline = await dbGetSessionUsageStats(sessionId)
      set((state) => {
        const target = state.sessions.find((s) => s.id === sessionId)
        if (!target) return
        // 零值兜底，不置 undefined —— 理由见 ZERO_USAGE_BASELINE 的注释。
        target.usageBaseline = usageBaseline
          ? baselineFromUsageRollup(usageBaseline)
          : ZERO_USAGE_BASELINE
        target.sessionUsageTotals = undefined
      })
    } catch (err) {
      console.error('[DB] resetSessionUsageStats failed:', err)
    }
  },

  togglePinSession: (sessionId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) {
        session.pinned = !session.pinned
        session.updatedAt = Date.now()
      }
    })
  },

  duplicateSession: async (sessionId) => {
    const session = get().sessions.find((s) => s.id === sessionId)
    if (!session) return null
    // T-103：切走的会话消息窗口可能已被回收（messages 为空）。复制必须以完整历史为准，
    // 否则复制出来的是个空壳，而且用户看不出是复制失败还是原本就没有内容 —— 缺窗口时从库里取。
    const sourceMessages =
      session.messages.length > 0 ? session.messages : await dbLoadMessages(sessionId)
    const newId = nanoid()
    const now = Date.now()
    const copy: Session = {
      ...session,
      id: newId,
      title: `${session.title} (copy)`,
      messages: sourceMessages.map((m) => ({ ...m, id: `${m.id}_copy_${nanoid(6)}` })),
      createdAt: now,
      updatedAt: now,
      pinned: false
    }
    set((state) => {
      state.sessions.push(copy)
      syncSessionsById(state)
    })
    void dbCreateSession(copy)
    void get().setActiveSession(newId)
    return newId
  },

  forkSessionFromMessage: async (sessionId, messageId) => {
    // 分叉 = 截至目标消息（含本身）的完整副本。只换 message.id，内部引用
    // （toolUseId / toolResultId 等）保持原值 —— 分叉会话引用的是同一段历史
    // 工具调用，重写这些 id 反而会让工具结果对不上调用。
    const source = get().sessions.find((s) => s.id === sessionId)
    if (!source) return null

    const messageIndex = source.messages.findIndex((message) => message.id === messageId)
    if (messageIndex < 0) return null

    const newId = nanoid()
    const now = Date.now()
    const clonedMessages = source.messages
      .slice(0, messageIndex + 1)
      .map((message) => ({ ...message, id: `${message.id}_fork_${nanoid(6)}` }))
    const userTurns = clonedMessages.reduce(
      (count, message) => count + (message.role === 'user' ? 1 : 0),
      0
    )

    const forkedSession: Session = {
      ...source,
      id: newId,
      title: `${source.title}（分支）`,
      messages: clonedMessages,
      messageCount: clonedMessages.length,
      // 分叉是独立副本：消息天然全量到手，不继承源会话的加载窗口与驻留状态。
      messagesLoaded: true,
      loadedRangeStart: 0,
      loadedRangeEnd: clonedMessages.length,
      totalTurns: userTurns,
      lastKnownMessageCount: clonedMessages.length,
      isRuntimeResident: true,
      createdAt: now,
      updatedAt: now,
      pinned: false
    }

    set((state) => {
      state.sessions.push(forkedSession)
      syncSessionsById(state)
    })

    // dbCreateSession 只写会话元数据（db/sessions-create），消息必须逐条落库，
    // 否则刷新 / 重启后新会话是个空壳。先 await 会话行落地，消掉 worker 端
    // 「消息先到、会话后到」的竞态，再异步批量补消息。
    try {
      await dbCreateSession(forkedSession)
      for (let index = 0; index < clonedMessages.length; index += 1) {
        void dbUpsertMessage(newId, clonedMessages[index], index)
      }
    } catch (error) {
      console.error('[chat-store] failed to persist forked session', newId, error)
    }

    void get().setActiveSession(newId)
    return newId
  },

  restoreSession: (session) => {
    set((state) => {
      const existing = state.sessions.find((s) => s.id === session.id)
      if (existing) {
        Object.assign(existing, session)
      } else {
        state.sessions.push(session)
        syncSessionsById(state)
      }
    })
  },

  clearAllSessions: () => {
    const sessionIds = get().sessions.map((session) => session.id)
    set((state) => {
      state.sessions = []
      state.sessionsById = {}
    })
    void get().setActiveSession(null)
    void import('@renderer/hooks/use-chat-actions')
      .then(({ clearPendingSessionMessages }) => {
        for (const sessionId of sessionIds) clearPendingSessionMessages(sessionId)
      })
      .catch((err) => {
        console.warn('[chat-store] Failed to clear queued messages for all sessions:', err)
      })
  },

  addMessage: (sessionId, msg) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) {
        session.messages.push(msg)
        session.messageCount = session.messages.length
        session.messagesLoaded = true
        session.isRuntimeResident = true
        session.updatedAt = Date.now()
      }
    })
  },

  insertUserMessageIntoRunningTurn: (sessionId, msg) => {
    const now = Date.now()
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      // 插在正在流式输出的那条 assistant 之前：用户是在 agent 输出到一半时插的话，
      // 追加到末尾会变成两条 user 连在一起。找不到流式消息（例如已 loop_end）就退回落末尾。
      const streamingId = (state as unknown as { streamingMessages?: Record<string, string> })
        .streamingMessages?.[sessionId]
      const at = streamingId ? session.messages.findIndex((m) => m.id === streamingId) : -1
      if (at >= 0) session.messages.splice(at, 0, msg)
      else session.messages.push(msg)
      session.messageCount = session.messages.length
      session.messagesLoaded = true
      session.isRuntimeResident = true
      session.updatedAt = now
    })
  },

  recordUserMessageForQueuedTurn: (sessionId, msg) => {
    const now = Date.now()
    const maxResidentTurns = useSettingsStore.getState().maxResidentTurns
    let recorded = false
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      recorded = true
      session.messages.push(msg)
      session.messageCount = session.messages.length
      session.messagesLoaded = true
      session.isRuntimeResident = true
      session.updatedAt = now
      // 与 beginUserTurn 同一个窗口口径：落一条就裁一次，否则忙的时候连发十条
      // 会把整个长会话搬进内存。
      const trimmed = trimMessagesToRecentTurns(session.messages, maxResidentTurns)
      if (trimmed.removed > 0) {
        session.messages = trimmed.messages
        session.loadedRangeStart = trimmed.messages[0]?.createdAt ?? 0
      }
    })
    return recorded
  },

  beginUserTurn: (sessionId, userMsg, assistantMsg, streamingMessageId) => {
    const now = Date.now()
    // T-3: 每次发消息读一次最新配置（「运行与性能」页可调），立即生效。
    const maxResidentTurns = useSettingsStore.getState().maxResidentTurns
    let sessionProjectId: string | undefined
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      sessionProjectId = session.projectId
      if (userMsg) {
        session.messages.push(userMsg)
      }
      if (assistantMsg) {
        session.messages.push(assistantMsg)
      }
      session.messageCount = session.messages.length
      session.messagesLoaded = true
      session.isRuntimeResident = true
      session.updatedAt = now
      // T-3: 发新消息时把驻留窗口收缩回最近 maxResidentTurns 轮。
      // 只裁内存，DB 不动；游标（loadedRangeStart）跟到新的最早一条，
      // 否则「加载更早」会越过被裁掉的这一段。
      //
      // T-234a：`messageCount` 不能跟着改。它的语义是**库里的全会话条数**
      // （见 loadRecentSessionMessages 的 `target.messageCount = actualCount`，
      // 取自 db/messages-count），裁剪只是内存窗口变窄、库一条没少。
      // 之前这里写 `= trimmed.messages.length`，把分母压成窗口长度，
      // 「已加载 X/Y 轮」于是显示成 X/X，看起来像历史被吞了 —— 这正是
      // 兄弟反馈「保留轮数简直无上限」的观感来源之一。
      const trimmed = trimMessagesToRecentTurns(session.messages, maxResidentTurns)
      if (trimmed.removed > 0) {
        session.messages = trimmed.messages
        session.loadedRangeStart = trimmed.messages[0]?.createdAt ?? 0
      }
      if (sessionProjectId) {
        const proj = (state as unknown as { projects: Array<{ id: string; updatedAt: number }> }).projects.find((p) => p.id === sessionProjectId)
        if (proj) proj.updatedAt = now
      }
      if (streamingMessageId) {
        const streaming = state as unknown as {
          streamingMessages: Record<string, string>
          streamingMessageId: string | null
        }
        // iter-30 BUG-B：同 setStreamingMessageId —— 已挂着的活跃 run 不能被顶掉，
        // 否则正在跑的那条流会失去渲染端入口。
        if (!streaming.streamingMessages[sessionId]) {
          streaming.streamingMessages[sessionId] = streamingMessageId
        }
        streaming.streamingMessageId = streamingMessageId
      }
    })
    if (sessionProjectId) {
      void dbUpdateProject(sessionProjectId, { updatedAt: now })
    }
  },

  updateMessage: (sessionId, msgId, patch) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      const msg = session.messages.find((m) => m.id === msgId)
      if (msg) {
        Object.assign(msg, patch)
      }
    })
  },

  removeMessageById: (sessionId, msgId) => {
    let removed = false
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      const idx = session.messages.findIndex((m) => m.id === msgId)
      if (idx !== -1) {
        session.messages.splice(idx, 1)
        session.messageCount = session.messages.length
        removed = true
      }
    })
    return removed
  },

  appendTextDelta: (sessionId, msgId, text) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      const msg = session.messages.find((m) => m.id === msgId)
      if (msg) {
        msg.text += text
      }
    })
  },

  appendThinkingDelta: (sessionId, msgId, thinking) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      const msg = session.messages.find((m) => m.id === msgId)
      if (msg) {
        msg.thinking = (msg.thinking ?? '') + thinking
      }
    })
  },

  removeLastAssistantMessage: (sessionId) => {
    let removed = false
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      for (let i = session.messages.length - 1; i >= 0; i--) {
        if (session.messages[i].role === 'assistant') {
          session.messages.splice(i, 1)
          session.messageCount = session.messages.length
          removed = true
          break
        }
      }
    })
    return removed
  },

  removeLastUserMessage: (sessionId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      for (let i = session.messages.length - 1; i >= 0; i--) {
        if (session.messages[i].role === 'user') {
          session.messages.splice(i, 1)
          session.messageCount = session.messages.length
          break
        }
      }
    })
  },

  truncateMessagesFrom: (sessionId, fromIndex) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      session.messages = session.messages.slice(0, fromIndex)
      session.messageCount = session.messages.length
    })
  },

  replaceSessionMessages: (sessionId, messages) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      session.messages = messages
      session.messageCount = messages.length
      session.updatedAt = Date.now()
    })
  },

  setSessionModelManual: (sessionId, providerId, modelId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      session.providerId = providerId
      session.modelId = modelId
      session.modelSelectionMode = 'manual'
      session.updatedAt = Date.now()
    })
    const session = get().sessions.find((s) => s.id === sessionId)
    if (session) void dbUpdateSession(sessionId, { providerId, modelId, modelSelectionMode: 'manual' })
  },

  setSessionAutoFallbackTarget: (sessionId, providerId, modelId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      // auto 模式保持不变：下一次失败还要继续往下切。
      session.providerId = providerId
      session.modelId = modelId
      session.modelSelectionMode = 'auto'
      session.updatedAt = Date.now()
    })
    void dbUpdateSession(sessionId, { providerId, modelId, modelSelectionMode: 'auto' })
  },

  setSessionModelAuto: (sessionId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      session.modelSelectionMode = 'auto'
      session.updatedAt = Date.now()
    })
    void dbUpdateSession(sessionId, { modelSelectionMode: 'auto' })
  },

  setSessionModelInherit: (sessionId) => {
    set((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      session.modelSelectionMode = 'inherit'
      session.providerId = undefined
      session.modelId = undefined
      session.updatedAt = Date.now()
    })
    void dbUpdateSession(sessionId, { modelSelectionMode: 'inherit', providerId: undefined, modelId: undefined })
  },

  getActiveSession: () => {
    const state = get()
    return state.sessions.find((s) => s.id === state.activeSessionId)
  },

  getSessionMessages: (sessionId) => {
    const session = get().sessions.find((s) => s.id === sessionId)
    return session?.messages ?? []
  },

  loadRecentSessionMessages: async (sessionId, _force, _limit) => {
    // S-204：清空会话的删库在途期间挡掉回读 —— 否则会把 DB 里尚未删掉的旧消息灌回内存。
    if (clearingSessions.has(sessionId)) return
    const state = get()
    const session = state.sessions.find((s) => s.id === sessionId)
    if (!session) return

    if (session.isRuntimeResident) {
      return
    }

    // Already loaded and no change
    if (!_force && session.messagesLoaded && session.messages.length > 0) {
      return
    }

    try {
      // Load the most recent N conversation turns (user -> assistant round-trips).
      // This replaces the old offset-based pagination with turn-based loading.
      const actualCount = await dbGetMessageCount(sessionId)

      // No messages in DB
      if (actualCount === 0) {
        set((state) => {
          const target = state.sessions.find((s) => s.id === sessionId)
          if (!target || target.isRuntimeResident) return
          target.messages = []
          target.messagesLoaded = true
          target.messageCount = 0
          target.loadedRangeStart = 0
          target.loadedRangeEnd = 0
          target.totalTurns = 0
          target.lastKnownMessageCount = 0
        })
        return
      }

      // T-234c：首屏窗口跟进设置项 `maxResidentTurns`。
      //
      // 原来这里写死 `turns: _limit ?? 5`，而四个调用方（MainLayout / MessageList
      // / search-dialog / floating-chat-window）都不传 `_limit` ⇒ 永远 5 轮。
      // 结果是「设置里设 15 轮，进去只有 5 轮」，用户看到的是**比设置少**，
      // 与「无上限」的观感方向相反但同源：加载量与实际配置对不上。
      // 现在显式传参优先，其次读设置（发消息裁剪用的也是同一个值，两处口径一致）。
      const { messages, rangeStart, hasMore, totalTurns } = await dbListMessagesByTurns({
        sessionId,
        turns: resolveInitialLoadTurns(_limit, useSettingsStore.getState().maxResidentTurns)
      })

      // Whole-session usage baseline (status bar), rebased on every load.
      //
      // T-14: the DB rollup already covers every persisted message, so the live
      // accumulator (fed by `message_end`) is cleared in the same pass — leaving it
      // in place double-counts the messages the baseline just counted. The previous
      // "only take a baseline when no live total exists yet" rule silently dropped
      // the whole history for any session that had already run a turn before its
      // messages were first loaded, which is why output/total did not add up while
      // the backend-owned cache counters still looked right.
      const usageBaseline = await dbGetSessionUsageStats(sessionId)

      set((state) => {
        const target = state.sessions.find((s) => s.id === sessionId)
        if (!target || target.isRuntimeResident) return
        target.messages = messages
        target.messageCount = actualCount
        target.messagesLoaded = true
        // loadedRangeStart = created_at timestamp of the earliest loaded message.
        // If hasMore is false, we've loaded everything from the beginning.
        target.loadedRangeStart = hasMore ? rangeStart : 0
        target.loadedRangeEnd = rangeStart + messages.length
        target.totalTurns = totalTurns
        target.lastKnownMessageCount = actualCount
        if (usageBaseline) {
          target.usageBaseline = baselineFromUsageRollup(usageBaseline)
          // The baseline supersedes everything accumulated so far (see above).
          target.sessionUsageTotals = undefined
        }
      })
      // No backend rebuild here: the Worker conversation is restored lazily
      // inside agent/run on the first send of the session.
    } catch (err) {
      console.error('[DB] loadRecentSessionMessages failed:', err)
      set((state) => {
        const target = state.sessions.find((s) => s.id === sessionId)
        if (!target) return
        target.messagesLoaded = true
      })
    }
  },

  fetchOlderMessages: async (sessionId, _limit) => {
    // S-204：同 loadRecentSessionMessages，删库在途期间挡掉回读。
    if (clearingSessions.has(sessionId)) return { messages: [], rangeStart: 0, hasMore: false, totalTurns: 0 }
    const state = get()
    const session = state.sessions.find((s) => s.id === sessionId)
    if (!session) return { messages: [], rangeStart: 0, hasMore: false, totalTurns: 0 }
    if (session.loadedRangeStart <= 0) return { messages: [], rangeStart: 0, hasMore: false, totalTurns: 0 }

    try {
      const { messages, rangeStart, hasMore, totalTurns } = await dbListMessagesByTurns({
        sessionId,
        turns: _limit ?? 5,
        beforeCreatedAt: session.loadedRangeStart
      })
      if (messages.length === 0) return { messages: [], rangeStart: 0, hasMore: false, totalTurns }
      const existingIds = new Set(session.messages.map((m) => m.id))
      const newMessages = messages.filter((m) => !existingIds.has(m.id))
      return { messages: newMessages, rangeStart, hasMore, totalTurns }
    } catch (err) {
      console.error('[DB] fetchOlderMessages failed:', err)
      return { messages: [], rangeStart: 0, hasMore: false, totalTurns: 0 }
    }
  },

  prependMessages: (sessionId, messages, rangeStart, hasMore, totalTurns) => {
    set((state) => {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      target.messages = [...messages, ...target.messages]
      target.loadedRangeStart = hasMore ? rangeStart : 0
      target.loadedRangeEnd = target.loadedRangeStart + target.messages.length
      if (totalTurns !== undefined) {
        target.totalTurns = totalTurns
      }
    })
  },

  loadMessageWindowAround: async (sessionId, options, _windowSize) => {
    // S-204：同 loadRecentSessionMessages，删库在途期间挡掉回读。
    if (clearingSessions.has(sessionId)) return
    const state = get()
    const session = state.sessions.find((s) => s.id === sessionId)
    if (!session) return

    // If the target message is already loaded, do nothing — the scroll utility handles the jump.
    if (options?.messageId && session.messages.some((m) => m.id === options.messageId)) {
      return
    }

    // Use the target's createdAt to load a window of turns around it.
    const targetCreatedAt = options?.sortOrder
    if (targetCreatedAt === undefined) return

    try {
      // Load 5 turns ending just after the target (so the target is included)
      const { messages, rangeStart, hasMore, totalTurns } = await dbListMessagesByTurns({
        sessionId,
        turns: _windowSize ?? 5,
        // beforeSortOrder = target + 1 so the target is included in the range
        beforeCreatedAt: targetCreatedAt + 1
      })

      if (messages.length === 0) return

      set((state) => {
        const target = state.sessions.find((s) => s.id === sessionId)
        if (!target) return
        if (target.isRuntimeResident) {
          const existingIds = new Set(target.messages.map((message) => message.id))
          target.messages = [...target.messages, ...messages.filter((message) => !existingIds.has(message.id))]
            .sort((left, right) => left.createdAt - right.createdAt)
          target.messageCount = Math.max(target.messageCount, target.messages.length)
          target.messagesLoaded = true
          target.totalTurns = Math.max(target.totalTurns ?? 0, totalTurns)
          return
        }
        target.messages = messages
        target.messagesLoaded = true
        target.loadedRangeStart = hasMore ? rangeStart : 0
        target.loadedRangeEnd = rangeStart + messages.length
        target.totalTurns = totalTurns
      })
    } catch (err) {
      console.error('[DB] loadMessageWindowAround failed:', err)
    }
  }
})
