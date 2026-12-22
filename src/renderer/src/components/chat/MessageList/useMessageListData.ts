import * as React from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { TFunction } from 'i18next'
import type { UnifiedMessage } from '@renderer/lib/api/types'
import { useChatStore } from '@renderer/stores/chat-store'
import { useLiveCompressionStore } from '@renderer/stores/live-compression-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { selectSessionScopedAgentState } from '@renderer/lib/agent/session-scoped-agent-state'
import { isCompactSummaryLikeMessage, isRealUserTurn } from '@renderer/lib/agent/context-compression'
import { isBackgroundWakeMessage } from '@renderer/lib/agent/sub-agents/background-wake-message'
import { isTerminalTaskWakeMessage } from '@renderer/lib/agent/terminal-wake-message'
import {
  buildRenderableChatItems,
  type RenderableChatItem
} from '../renderable-chat-items'
import { invokeMessagePackBinary } from '@renderer/lib/ipc/messagepack-ipc-client'
import { DB_MESSAGES_LIST_LOCATOR_MSGPACK_CHANNEL } from '../../../../../shared/messagepack/binary-ipc'
import {
  buildTranscriptStaticAnalysis,
  type TailToolExecutionState
} from '../transcript-utils'
import { type MessageListRow, type MessageLocatorIndexRow, type MessageLocatorSource, type AssistantRailLayout, type AssistantReplyRailItem, type AssistantRailLayoutRow, getMessageToolUseIds, collectDuplicatePlanReviewToolUseIds, buildAssistantRailLayout, findPendingAskUserQuestion, compareLocatorChronology, EMPTY_MESSAGE_LOCATOR_ROWS } from './utils'
import {
  selectMessageListSession,
} from './utils'

export interface MessageListDataInput {
  targetSessionId: string | null
  streamingMessageId: string | null
  hasActiveToolCallOutput: boolean
  mode: string
  t: TFunction
  measuredMessageHeightsRef: React.RefObject<Map<string, number>>
  assistantRailMeasureVersion: number
}

export interface MessageListDataOutput {
  messages: UnifiedMessage[]
  messagesLoaded: boolean
  messageCount: number
  workingFolder: string | null
  loadedRangeStart: number
  totalTurns: number
  loadedTurns: number
  projectId: string | null
  transcriptAnalysis: ReturnType<typeof buildTranscriptStaticAnalysis>
  renderableMessages: RenderableChatItem[]
  assistantChangeTargets: Array<{ messageId: string; toolUseIds: string[] }>
  sessionAssistantMessageIds: string[]
  sessionToolUseIds: string[]
  messageLocatorSources: MessageLocatorSource[]
  messageLocatorRows: MessageLocatorIndexRow[]
  hiddenAssistantRailCompactSummaryIds: Set<string>
  assistantRailLayout: AssistantRailLayout
  assistantRailItems: AssistantReplyRailItem[]
  assistantRailItemById: Map<string, AssistantReplyRailItem>
  assistantRailLayoutRows: AssistantRailLayoutRow[]
  rows: MessageListRow[]
  hasLoadOlderRow: boolean
  pinnedTurnMessage: UnifiedMessage | null
  duplicatePlanReviewToolUseIds: Set<string>
  pendingAskUserQuestion: ReturnType<typeof findPendingAskUserQuestion>
  isAwaitingInitialMessages: boolean
  messageLookup: Map<string, UnifiedMessage>
  toolResultsLookup: Map<string, unknown>
  tailToolExecutionState: TailToolExecutionState | null
  isAgentSessionRunning: boolean
  hasStreamingMessage: boolean
  isPrimarySessionRunning: boolean
  isAgentExecutionActive: boolean
  isSessionRunning: boolean
  isSessionOutputting: boolean
  canSessionTriggerStreamingAutoScroll: boolean
  primarySessionStatus: string | null
  sessionRequestRetryState: unknown
  hasAgentOrchestrationData: boolean
  activeSubAgents: unknown
  completedSubAgents: unknown
  subAgentHistory: unknown
  isMainChatSession: boolean
  isDetachedSessionView: boolean
  activeSessionId: string | null
  activeProjectId: string | null
  activeProjectName: string | null
  activeWorkingFolder: string | null
  activeSessionMessageCount: number
}

export function useMessageListData(input: MessageListDataInput): MessageListDataOutput {
  const { targetSessionId, streamingMessageId, hasActiveToolCallOutput, t, measuredMessageHeightsRef, assistantRailMeasureVersion } = input

  // ── Store selectors ──────────────────────────────────────────────
  const sessionSelection = useChatStore(
    useShallow((s) => selectMessageListSession(s, targetSessionId))
  )
  const {
    messages,
    messagesLoaded: activeSessionLoaded,
    messageCount: activeSessionMessageCount,
    workingFolder: activeWorkingFolder,
    loadedRangeStart,
    totalTurns,
    projectId: activeProjectId
  } = sessionSelection

  // Loaded turns = user messages currently in memory (one turn per user message).
  //
  // T-234d：只数**真实用户轮**，压缩摘要卡不算。原来这里直接比 `role === 'user'`，
  // 而摘要卡写库时 role 也是 'user'（worker `CreateSummaryWireMessage` 刻意如此），
  // 于是窗口里每有一张卡分子就多半轮 —— 实测设置 15 轮、按钮显示「已加载 17/100」。
  // 分母 `totalTurns` 走 SQL 的 `TurnWindowUserPredicate`（已排除卡与执行中插入回显），
  // 两边口径必须一致，否则数字永远对不上。判据统一走 `isRealUserTurn`。
  const loadedTurns = React.useMemo(
    () => messages.reduce((count, message) => (isRealUserTurn(message) ? count + 1 : count), 0),
    [messages]
  )

  const activeProjectName = useChatStore((s) => {
    if (!activeProjectId) return null
    return s.projects.find((project) => project.id === activeProjectId)?.name ?? null
  })

  const hasStreamingMessage = useChatStore((s) =>
    targetSessionId ? Boolean(s.streamingMessages[targetSessionId]) : false
  )

  const currentActiveSessionId = useChatStore((s) => s.activeSessionId)
  const activeSessionId = targetSessionId
  const isMainChatSession =
    Boolean(activeSessionId) && activeSessionId === currentActiveSessionId
  const isDetachedSessionView = Boolean(activeSessionId && activeSessionId !== currentActiveSessionId)

  const {
    activeSubAgents,
    completedSubAgents,
    subAgentHistory,
    isSessionRunning: isAgentSessionRunning,
    hasOrchestrationData: hasAgentOrchestrationData
  } = useAgentStore((s) => selectSessionScopedAgentState(s, activeSessionId))

  const primarySessionStatus = useAgentStore((s) =>
    activeSessionId ? (s.runningSessions[activeSessionId] ?? null) : null
  )

  const liveCompression = useLiveCompressionStore((state) =>
    targetSessionId ? state.bySessionId[targetSessionId] : undefined
  )
  const isCompressing = Boolean(liveCompression)
  const isPrimarySessionRunning =
    primarySessionStatus === 'running' || primarySessionStatus === 'retrying'
  const isAgentExecutionActive =
    !isCompressing && (isPrimarySessionRunning || hasStreamingMessage)
  const isSessionRunning =
    !isCompressing && (isAgentSessionRunning || hasStreamingMessage)

  const sessionRequestRetryState = useAgentStore((s) =>
    activeSessionId ? (s.sessionRequestRetryState[activeSessionId] ?? null) : null
  )

  const isSessionOutputting = hasStreamingMessage || hasActiveToolCallOutput
  const canSessionTriggerStreamingAutoScroll =
    (isMainChatSession || isDetachedSessionView) && isSessionOutputting

  // ── Transcript analysis ──────────────────────────────────────────
  const transcriptAnalysis = React.useMemo(
    () => buildTranscriptStaticAnalysis(messages),
    [messages]
  )
  const {
    messageLookup,
    toolResultsLookup,
    tailToolExecutionState,
  } = transcriptAnalysis

  const duplicatePlanReviewToolUseIds = React.useMemo(
    () => collectDuplicatePlanReviewToolUseIds(messages, toolResultsLookup),
    [messages, toolResultsLookup]
  )


  const renderableMessages = React.useMemo(
    () =>
      buildRenderableChatItems(
        messages,
        transcriptAnalysis.renderableMessageIds,
        liveCompression
      ),
    [messages, transcriptAnalysis.renderableMessageIds, liveCompression]
  )

  // ── Assistant change targets ────────────────────────────────────
  const assistantChangeTargets = React.useMemo(
    () =>
      messages
        .filter((message) => message.role === 'assistant')
        .map((message) => ({
          messageId: message.id,
          toolUseIds: getMessageToolUseIds(message)
        })),
    [messages]
  )
  const sessionAssistantMessageIds = React.useMemo(
    () => assistantChangeTargets.map((target) => target.messageId),
    [assistantChangeTargets]
  )
  const sessionToolUseIds = React.useMemo(
    () => Array.from(new Set(assistantChangeTargets.flatMap((target) => target.toolUseIds))),
    [assistantChangeTargets]
  )

  // ── Message locator ─────────────────────────────────────────────
  const [messageLocatorSnapshot, setMessageLocatorSnapshot] = React.useState<{
    sessionId: string | null
    rows: MessageLocatorIndexRow[]
  }>({ sessionId: null, rows: EMPTY_MESSAGE_LOCATOR_ROWS })

  const messageLocatorRows =
    messageLocatorSnapshot.sessionId === activeSessionId
      ? messageLocatorSnapshot.rows
      : EMPTY_MESSAGE_LOCATOR_ROWS

  React.useEffect(() => {
    let cancelled = false
    if (!activeSessionId) {
      setMessageLocatorSnapshot({ sessionId: null, rows: EMPTY_MESSAGE_LOCATOR_ROWS })
      return
    }
    const loadMessageLocatorRows = async (): Promise<void> => {
      try {
        const rawRows = await invokeMessagePackBinary<Record<string, unknown>[] | null>(
          DB_MESSAGES_LIST_LOCATOR_MSGPACK_CHANNEL,
          activeSessionId
        )
        if (!cancelled) {
          // Map camelCase fields from Worker to snake_case expected by MessageLocatorIndexRow
          const mapped: MessageLocatorIndexRow[] = Array.isArray(rawRows)
            ? rawRows.map((r) => ({
                id: r.id as string,
                session_id: r.sessionId as string,
                role: r.role as string,
                content: r.content as string,
                meta: (r.meta as string | null) ?? null,
                created_at: r.createdAt as number,
                sort_order: r.sortOrder as number
              }))
            : EMPTY_MESSAGE_LOCATOR_ROWS
          setMessageLocatorSnapshot({
            sessionId: activeSessionId,
            rows: mapped
          })
        }
      } catch (err) {
        console.error('[MessageList] Failed to load message locator rows:', err)
        if (!cancelled) {
          setMessageLocatorSnapshot({
            sessionId: activeSessionId,
            rows: EMPTY_MESSAGE_LOCATOR_ROWS
          })
        }
      }
    }
    void loadMessageLocatorRows()
    return () => { cancelled = true }
  }, [activeSessionId, activeSessionMessageCount])

  // ── Assistant rail sources ──────────────────────────────────────
  //
  // T-235：rail 只覆盖**内存窗口内**的消息，不再把库里的全会话摊上去。
  //
  // 原来这里先把 `messageLocatorRows`（`db/messages-list-locator`，worker 侧
  // `SELECT * FROM messages WHERE session_id = @sid`，**无 LIMIT**）整批塞进 map，
  // 再拿内存 `messages` 按 id 覆盖 —— 窗口外的行因此原样留下，
  // `buildAssistantRailLayout` 于是按**整个会话**建标记：实测 100 轮的会话 rail 上
  // 就是 100 条，看着像「加载无上限」，其实是导航条把看不见的历史也画了。
  //
  // 而且窗口外的标记**点不动**：`createJumpToAssistantMessage` 找不到 DOM 节点时走
  // `loadMessageWindowAround(..., 30)` 整窗替换，跳完原窗口就没了。一个只能触发
  // 窗口替换的标记，不该以「导航」的样子出现在 rail 上。
  //
  // 所以数据源收窄成内存窗口本身。宽度信息（`sortOrder`）仍然取自 locator 行，
  // 保证排序与库一致；locator 通道保留 —— 它还有别的用处（见 worker 侧注释），
  // 只是不再喂 rail 的标记集。
  //
  // T-612（2026-12-08）：**顺序只认时间**。原来比较器是 `sortOrder` 优先、`createdAt` 只当
  // tie-break，而 `sort_order` 是渲染层数组下标快照（`chat-store/index.ts` 的
  // `session.messages.indexOf`），压缩插边界时会整体错位、部分路径写死 0 ——
  // 于是一条 0 号行会排到所有有时间戳的行前面（0 < 1.7e12），rail 顺序整体乱掉。
  // 改判据前先想清楚：rail 上唯一有意义的序是「聊天顺序」，也就是 `createdAt`。
  const messageLocatorSources = React.useMemo<MessageLocatorSource[]>(() => {
    const sortOrderById = new Map<string, number>()
    for (const row of messageLocatorRows) {
      if (typeof row.sort_order === 'number') sortOrderById.set(row.id, row.sort_order)
    }
    const sources = messages.map<MessageLocatorSource>((message, messageIndex) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      meta: message.meta,
      createdAt: message.createdAt,
      // T-612：fallback 用 `messageIndex`，**不是** `loadedRangeStart + messageIndex` ——
      // 后者是「时间戳 + 条数」，量纲已经错了（见 session-slice.ts 的
      // `loadedRangeStart = trimmed.messages[0]?.createdAt`）。
      sortOrder: sortOrderById.get(message.id) ?? messageIndex,
      source: message.source
    }))
    return sources.sort(compareLocatorChronology)
  }, [messageLocatorRows, messages])
  // ── Assistant rail layout ───────────────────────────────────────
  const hiddenAssistantRailCompactSummaryIds = React.useMemo(() => {
    const hiddenIds = new Set<string>()
    for (const source of messageLocatorSources) {
      if (source.meta?.compactSummary || source.meta?.compactBoundary || source.meta?.compressionStatus) {
        hiddenIds.add(source.id)
      }
    }
    return hiddenIds
  }, [messageLocatorSources])

  const assistantRailLayout = React.useMemo<AssistantRailLayout>(() => {
    void assistantRailMeasureVersion
    return buildAssistantRailLayout({
      sources: messageLocatorSources,
      streamingMessageId,
      measuredHeights: measuredMessageHeightsRef.current ?? new Map(),
      hiddenCompactSummaryIds: hiddenAssistantRailCompactSummaryIds,
      t
    })
  }, [
    assistantRailMeasureVersion,
    hiddenAssistantRailCompactSummaryIds,
    measuredMessageHeightsRef,
    messageLocatorSources,
    streamingMessageId,
    t
  ])

  const assistantRailItems = assistantRailLayout.items
  const assistantRailItemById = React.useMemo(
    () => new Map(assistantRailItems.map((item) => [item.id, item])),
    [assistantRailItems]
  )

  // ── Rows ────────────────────────────────────────────────────────
  const rows = React.useMemo<MessageListRow[]>(() => {
    return renderableMessages.map<MessageListRow>((item) => ({
      type: 'message',
      key: item.kind === 'message' ? item.displayId : item.id,
      data: item
    }))
  }, [renderableMessages])

  const hasLoadOlderRow = loadedRangeStart > 0

  // ── Pinned current-turn user message ────────────────────────────
  // 仅在执行中的当前轮次启用：最后一条普通 user 消息作为任务锚点；
  // 历史折叠会话（无运行态）与压缩摘要/团队消息不参与吸附。
  const pinnedTurnMessage = React.useMemo(() => {
    if (!isAgentExecutionActive) return null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role !== 'user') continue
      if (isCompactSummaryLikeMessage(message)) continue
      if (isBackgroundWakeMessage(message)) continue
      if (isTerminalTaskWakeMessage(message)) continue
      return message
    }
    return null
  }, [isAgentExecutionActive, messages])

  // ── Pending ask user question ───────────────────────────────────
  const pendingAskUserQuestion = React.useMemo(
    () => findPendingAskUserQuestion(rows, toolResultsLookup, messageLookup),
    [messageLookup, rows, toolResultsLookup]
  )

  // ── Await initial messages ──────────────────────────────────────
  const isAwaitingInitialMessages =
    Boolean(activeSessionId) &&
    messages.length === 0 &&
    (!activeSessionLoaded || activeSessionMessageCount > 0 || loadedRangeStart > 0)

  return {
    messages,
    messagesLoaded: activeSessionLoaded,
    messageCount: activeSessionMessageCount,
    workingFolder: activeWorkingFolder ?? null,
    loadedRangeStart,
    totalTurns,
    loadedTurns,
    projectId: activeProjectId ?? null,
    transcriptAnalysis,
    renderableMessages,
    assistantChangeTargets,
    sessionAssistantMessageIds,
    sessionToolUseIds,
    messageLocatorSources,
    messageLocatorRows,
    hiddenAssistantRailCompactSummaryIds,
    assistantRailLayout,
    assistantRailItems,
    assistantRailItemById,
    assistantRailLayoutRows: assistantRailLayout.rows,
    rows,
    hasLoadOlderRow,
    pinnedTurnMessage,
    duplicatePlanReviewToolUseIds,
    pendingAskUserQuestion,
    isAwaitingInitialMessages,
    messageLookup,
    toolResultsLookup,
    tailToolExecutionState,
    isAgentSessionRunning,
    hasStreamingMessage,
    isPrimarySessionRunning,
    isAgentExecutionActive,
    isSessionRunning,
    isSessionOutputting,
    canSessionTriggerStreamingAutoScroll,
    primarySessionStatus,
    sessionRequestRetryState,
    hasAgentOrchestrationData,
    activeSubAgents,
    completedSubAgents,
    subAgentHistory,
    isMainChatSession,
    isDetachedSessionView,
    activeSessionId,
    activeProjectId: activeProjectId ?? null,
    activeProjectName,
    activeWorkingFolder: activeWorkingFolder ?? null,
    activeSessionMessageCount,
  }
}
