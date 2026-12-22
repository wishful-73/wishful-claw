// 500 行豁免（2026-10-28，行数以实际为准，含文件头）：聊天 action 层，发送 / 中断 / 排队插话 /
// 手动压缩 / 计划实施与修订共用同一套 store 选择器、`agentBridge` 请求约定和模块级队列状态
// （`_pendingMessages`、`_pausedPendingSessionDispatch`），彼此互相调用；拆开会制造循环依赖并
// 把上下文割裂到十几个文件。豁免依据：AGENTS.md §大文件拆分 第 5 条第 2 类（高度内聚的 hook）。
import { useCallback, useEffect } from 'react'
import { toast } from 'sonner'
import {
  useChatStore,
  updateCompressionStatus,
  applyCompactArtifactsToSession,
  updateSessionContextTokens,
  type ChatStore
} from '@renderer/stores/chat-store'
import { useLiveCompressionStore } from '@renderer/stores/live-compression-store'
import { useActivityStore } from '@renderer/stores/activity-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useTaskStore } from '@renderer/stores/task-store'
import { registerExternalChannelReply } from '@renderer/hooks/use-channel-auto-reply'
import { getSendModelUnavailableInfo, resolveSendModel } from '@renderer/lib/send-model-resolution'
import { getCachedTools, fetchToolDefinitions } from '@renderer/lib/tools/tool-cache'
import { compressMessages } from '@renderer/lib/agent/context-compression'
import type { CompressionStatusMeta, ContentBlock, ImageBlock, ProviderConfig, UnifiedMessage } from '@renderer/lib/api/types'
import { imageAttachmentToContentBlock, hydrateImageAttachmentsFromFilePaths, type ImageAttachment, type ReadBinaryFileFn } from '@renderer/lib/image-attachments'
import { attachChatImagePaths } from '@renderer/lib/image-persist-chat'
import { buildQueuedInsertContent, queuedImageAttachmentToBlock } from '@renderer/lib/queued-message-content'
import { isLocalMediaUrl } from '@renderer/lib/local-media-url'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { getCompactSummaryDisplayText, isCompactSummaryLikeMessage } from '@renderer/lib/agent/context-compression'
import { buildSelectedFileContext } from '@renderer/lib/agent/selected-file-context'
import { expandPastedBlocks } from '@renderer/lib/select-file-tags'
import { buildProviderPayload } from '@renderer/lib/agent/provider-payload'
import type { ChatMessage } from '@renderer/stores/chat-store/types'
import { dbUpsertMessage } from '@renderer/stores/chat-store/db-helpers'

// S-224：历史图片附件读回 base64 的唯一入口。
// 判据（读不到就丢弃并 warn）在 hydrateImageAttachmentsFromFilePaths 里，
// 这里只负责把 IPC 包成它要的函数形状 —— 别在调用点内联一份。
const readBinaryFileViaIpc: ReadBinaryFileFn = (filePath) =>
  ipcClient.invoke(IPC.FS_READ_FILE_BINARY, { path: filePath }) as Promise<{
    data?: string
    error?: string
  }>

export interface SendMessageOptions {
  clearCompletedTasksOnTurnStart?: boolean
  enablePlanMode?: boolean
  sessionMode?: 'normal' | 'goal' | 'global' | 'channel'
  collaborationMode?: 'chat' | 'cowork'
  permissionMode?: 'default' | 'fullAccess'
  selectedFileReferences?: unknown[]
  imageEdit?: unknown
  [key: string]: unknown
}

interface SendMessageRequest {
  text: string | {
    text: string
    images?: unknown[]
    skill?: string | null
    selectedFiles?: unknown[]
  }
  images?: unknown[]
  sessionId?: string
  opts?: SendMessageOptions
  queuedDispatch?: boolean
  /**
   * iter-30 BUG-A：出队时原样重发的 store 级参数。
   *
   * 「全局会话给项目会话派任务」这类调用方走的是 store.sendMessage(params)，
   * 它的 params 里有 sessionMode:'goal' / maxIterations:0 这种 handleSendMessage
   * 从 SendMessageRequest 反推不出来的东西。只存 requestText 会静默降级成普通轮，
   * 所以整份 params 一起存下来，出队时优先走它。
   */
  rawParams?: Parameters<ChatStore['sendMessage']>[0]
}

type SendMessageHandler = (request: SendMessageRequest) => Promise<boolean>

const _sendMessageHandlers = new Set<SendMessageHandler>()
const _startingSessionSends = new Set<string>()
const _dispatchingPendingSessions = new Set<string>()
const _pausedPendingSessionDispatch = new Set<string>()
// 「队列已被显式放行」的戳（S-202）。UI 停止按钮的自动续（`stopStreaming`）、PM 的
// `resume_session_queue`、队列面板的「继续」都在解冻那一刻盖一个。
//
// 为什么需要它：停止一轮时先**同步**冻结队列，而 Worker 收尾的 `loop_end(reason='aborted')`
// 要等异步 import 回来才补冻（`chat-store/index.ts` 的 loop_end 分支）—— 那次补冻会落在
// 放行**之后**，把刚解冻的队列重新冻上，且不再有出口（自动派发路径一律传
// `resumePaused=false`，被这个标记挡住）。实机表现就是「resume 返回 dispatching now，
// 队列却仍是 paused + 满员，必须 resume 两次」。
//
// 冻结与放行是同一份状态，按「谁更晚谁说了算」定：迟到的补冻遇到更晚的放行戳就让位。
const _explicitDispatchResumeAt = new Map<string, number>()

export function useChatActions() {
  const sendMessage = useChatStore((s) => s.sendMessage)
  const cancelStream = useChatStore((s) => s.cancelStream)

  const handleSendMessage = useCallback(
    async ({ text, images: _images, sessionId, opts, queuedDispatch = false }: SendMessageRequest): Promise<boolean> => {
      const chatStore = useChatStore.getState()
      const targetSessionId = sessionId ?? chatStore.activeSessionId
      if (!targetSessionId) {
        console.error('[ChatActions] No active session')
        return false
      }

      const request: SendMessageRequest = { text, images: _images, sessionId: targetSessionId, opts }
      if (
        hasActiveSessionRunForSession(targetSessionId) ||
        (!queuedDispatch && hasPendingSessionMessagesForSession(targetSessionId))
      ) {
        if (queuedDispatch) {
          // S-202：队列派发走到这里 = 排期已返回 true、会话却又忙了 —— 调用方据此报
          // 「dispatching now」，队列却原地不动。记一条，别让它无声无息。
          console.warn(
            '[ChatActions] Queued dispatch refused: the session already has an active run',
            targetSessionId
          )
        }
        if (!queuedDispatch) enqueuePendingSessionMessage(request, targetSessionId)
        return false
      }

      _startingSessionSends.add(targetSessionId)
      try {
      // Resolve provider/model through the same session-aware path the UI
      // displays (ModelSwitcher / InputArea). Previously this read the global
      // provider store directly, so a session-bound model switch updated the
      // UI but the request still went out with the stale global model.
      const settingsStore = useSettingsStore.getState()
      const resolved = resolveSendModel(targetSessionId)
      if (!resolved) {
        const unavailable = getSendModelUnavailableInfo(targetSessionId)
        if (unavailable) {
          console.warn(
            '[ChatActions] 会话绑定的插件模型暂不可用：',
            unavailable.providerId,
            unavailable.modelId
          )
          toast.error('模型暂不可用', {
            description: '会话绑定的插件模型目录尚未就绪，请稍后重试'
          })
        } else {
          console.error('[ChatActions] No provider/model selected')
        }
        pausePendingSessionDispatch(targetSessionId)
        return false
      }
      const activeProvider = resolved.provider
      const modelId = resolved.modelId

      // Clear activities for new turn
      useActivityStore.getState().clearActivities()

      // OpenCowork semantics: at the start of a fresh normal turn, wipe the
      // session's agent Todos only when every task is already completed.
      // Incomplete / blocked / in-review Todos must survive across turns;
      // queued dispatches and special paths (continue/team/subagent) never clear.
      if (opts?.clearCompletedTasksOnTurnStart && !queuedDispatch) {
        const taskStore = useTaskStore.getState()
        const sessionTasks = taskStore.getTasksBySession(targetSessionId)
        if (sessionTasks.length > 0 && sessionTasks.every((t) => t.status === 'completed')) {
          taskStore.deleteSessionTasks(targetSessionId)
        }
      }

      // Get session's working folder — fall back to project's workingFolder
      const session = chatStore.sessions.find((s) => s.id === targetSessionId)
      // Channel-bound session: every reply echoes back to the external chat
      // (Feishu/Weixin), regardless of whether the turn was triggered by an
      // inbound channel message, a manual message here, or a scheduled task.
      if (session?.pluginId && session?.externalChatId) {
        registerExternalChannelReply(targetSessionId, session.pluginId, session.externalChatId)
      }
      if (!session) {
        console.error('[ChatActions] Target session does not exist:', targetSessionId)
        return false
      }
      const isChannelSession = Boolean(session.pluginId && session.externalChatId)
      const projectId = session.scope === 'project' ? session.projectId : undefined
      const project = projectId ? chatStore.projects.find((p) => p.id === projectId) : null
      const workingFolder = session.scope === 'project'
        ? session.workingFolder ?? project?.workingFolder ?? undefined
        : undefined
      const sshConnectionId = session.scope === 'project'
        ? session.sshConnectionId ?? project?.sshConnectionId ?? undefined
        : undefined

      // Backend manages the session conversation (Reasonix pattern).
      // Frontend only sends the new user message; the backend appends
      // it to the in-memory session and handles all history.

      // Tool definitions: use whatever is already cached/registered.
      // App startup (registerAllTools + ensureConversationReady) handles
      // initialization; if tools aren't ready yet, send without them —
      // the agent can still respond, just without tool-calling capability.
      //
      // 发给 LLM 的工具清单由 Worker 侧按 run context 与各工具自己的 VisibleScopes 解析；
      // 渲染端只负责预热缓存。渲染端注册的 handler 仍可按名字执行，只是定义不下发。
      const settings = settingsStore

      getCachedTools()
      fetchToolDefinitions() // fire-and-forget background fetch

      const messageText = typeof text === 'string' ? text : text.text
      const imageAttachments = Array.isArray(_images)
        ? _images as ImageAttachment[]
        : typeof text !== 'string' && Array.isArray(text.images)
          ? text.images as ImageAttachment[]
          : []
      // S-224：历史消息编辑重发时附件只剩 filePath（dataUrl 是 oc-media://），
      // 先读回 base64 —— 否则会被当成 url 型附件发出去，模型拿不到图。
      const hydratedAttachments = await hydrateImageAttachmentsFromFilePaths(
        imageAttachments,
        readBinaryFileViaIpc
      )
      // S-224：图片全部读不回来（文件被删 / 权限失效）而文本又是空的，
      // 发出去就是一条空白消息 + 一次莫名其妙的模型响应，直接拦下。
      if (imageAttachments.length > 0 && hydratedAttachments.length === 0 && !messageText.trim()) {
        console.warn('[use-chat-actions] 图片全部失效且无文本，放弃发送')
        return false
      }
      // S-224：先落盘拿 filePath，base64 仍留在块里供本次请求使用，
      // 落库时由 serializeMessage 剥掉 data 只留路径。
      const imageBlocks: ContentBlock[] = await attachChatImagePaths(
        hydratedAttachments.map(imageAttachmentToContentBlock),
        (args) => window.api.persistChatImage(args)
      )

      // Resolve thinking config from the model definition
      const modelConfig = activeProvider.models.find((m: any) => m.id === modelId)

      // 注入挂在「文本 → userContent」这一步：排队消息重放把原文存进
      // PendingSessionMessageItem 后出队仍回到本函数，挂在 composer 侧会漏注入。
      const selectedFileContext = await buildSelectedFileContext({
        text: messageText,
        workingFolder,
        sshConnectionId,
        modelConfig
      })
      // 读盘结果只进发给模型的内容；落库与气泡用 messageText，
      // 经下面的 userMessageText 传给 store，避免 `<system-reminder>` 污染 DB 文本。
      // T-13: messageText 保留 `<pasted-block>` 标签（聊天窗要按 chip 渲染），
      // 所以发给模型前必须展开回原文 —— 模型收到的仍是全文，不因折叠丢内容。
      const modelSourceText = expandPastedBlocks(messageText)
      const modelText = selectedFileContext.contextText
        ? `${modelSourceText}\n\n${selectedFileContext.contextText}`
        : modelSourceText
      const userContent: string | ContentBlock[] = imageBlocks.length > 0
        ? [{ type: 'text', text: modelText }, ...imageBlocks]
        : modelText

      // The provider payload — including the thinking flags — is built in one
      // place; see lib/agent/provider-payload.ts.
      const provider = buildProviderPayload(activeProvider, modelId, settings)

      const started = await sendMessage({
        provider,
        messages: [{ role: 'user', content: userContent }],
        userMessageText: messageText,
        ...(selectedFileContext.meta ? { meta: { selectedFileReads: selectedFileContext.meta } } : {}),
        sessionId: targetSessionId,
        workingFolder,
        maxIterations: 0, // 0 = unlimited, agent runs until no more tool calls
        maxParallelTools: settings.maxParallelToolCalls,
        maxConcurrentSubAgents: settings.maxConcurrentSubAgents,
        personaId: session?.personaId ?? settings.defaultPersonaId ?? undefined,
        language: settings.language,
        userRules: settings.systemPrompt || undefined,
        contextCompressionEnabled: settings.contextCompressionEnabled,
        contextCompressionThreshold: settings.contextCompressionThreshold,
        sandboxEnabled: settings.sandboxEnabled,
        sshConnectionId,
        projectId,
        scope: session.scope,
        collaborationMode: session.collaborationMode,
        runtimeRole: opts?.sessionMode === 'goal' ? 'goalRunner' : 'sessionAgent',
        ...(opts?.enablePlanMode && !isChannelSession ? { enablePlanMode: true } : {}),
        sessionMode: isChannelSession ? 'channel' as const : opts?.sessionMode,
        // Permission mode is per-session and no longer forced per collaboration mode
        // (iter-31 S-59). Channel sessions land on YOLO through their own default.
        permissionMode: session.permissionMode,
        ...(isChannelSession ? {
          pluginId: session.pluginId,
          pluginType: session.pluginType,
          pluginChatId: session.externalChatId,
          channelSession: true
        } : {})
      })
      // 只有「未受理」才暂停派发：入队属已受理（iter-38 S-177 起 sendMessage 返 true），
      // 由 dispatchNextQueuedMessageForSession 在当前 run 结束后自动派发，不该在这里卡住。
      if (!started) pausePendingSessionDispatch(targetSessionId)
      return started
      } catch (error) {
        console.error('[ChatActions] Failed to send message', error)
        pausePendingSessionDispatch(targetSessionId)
        return false
      } finally {
        _startingSessionSends.delete(targetSessionId)
      }
    },
    [sendMessage]
  )

  useEffect(() => {
    _sendMessageHandlers.add(handleSendMessage)
    return () => {
      _sendMessageHandlers.delete(handleSendMessage)
    }
  }, [handleSendMessage])

  const stopStreaming = useCallback(async () => {
    const sessionId = useChatStore.getState().activeSessionId
    // 停之前先把队列冻住：旧 run 尚在收尾，这期间不该放行下一条。
    if (sessionId) pausePendingSessionDispatch(sessionId)
    await cancelStream()
    // S-192：停完自动放行 —— 解冻并派发队列里的下一条，用户不必再去队列点「继续」。
    // cancelStream 已把 streaming / sessionStatus 清干净，此处主动派发不会与旧 run 抢跑；
    // 若这一轮尚未真正收敛（仍被判活跃），本次调用只负责解冻，派发交给它的 loop_end。
    if (sessionId) dispatchNextQueuedMessageForSession(sessionId)
  }, [cancelStream])

  return {
    sendMessage: handleSendMessage,
    stopStreaming
  }
}

export function abortSession(sessionId: string): void {
  const store = useChatStore.getState()
  store.setStreamingMessageId(sessionId, null)
}

export function clearPendingSessionMessages(sessionId: string): number {
  const count = _pendingMessages.get(sessionId)?.length ?? 0
  if (count === 0 && !_pausedPendingSessionDispatch.has(sessionId)) return 0
  _pendingMessages.delete(sessionId)
  _pausedPendingSessionDispatch.delete(sessionId)
  notifyPendingSessionMessageListeners()
  return count
}

export function getPendingSessionMessageCountForSession(sessionId: string): number {
  return _pendingMessages.get(sessionId)?.length ?? 0
}

export function subscribePendingSessionMessages(onStoreChange: () => void): () => void {
  _pendingListeners.add(onStoreChange)
  return () => { _pendingListeners.delete(onStoreChange) }
}

// resolveSendModel 已移到 lib/send-model-resolution.ts（S-167）。原因：本模块在顶层
// 反向 import 了 use-channel-auto-reply（registerExternalChannelReply），函数留在这里
// 会让「渠道自动回复」那条路径没法无环复用统一解析，只能自己再手写一遍兜底序 ——
// 那次手写就是模型串台的来源。下面仍 re-export，既有的调用方（cron-runtime 等）不用动。

// The provider payload sent to agent/run is built in exactly one place — see
// lib/agent/provider-payload.ts for what it contains and why. Re-exported here
// because existing callers (cron-runtime, goal-session-views, the background
// sub-agent wakeup) import it from this module.
export { buildProviderPayload }

// Same story as buildProviderPayload: the implementation moved to
// lib/send-model-resolution.ts (S-167) so every send path — including channel
// auto-reply, which cannot import this module without a cycle — can share it.
// Re-exported here for existing callers.
export { resolveSendModel }

export async function sendImplementPlan(sessionId: string, planId: string): Promise<void> {
  const planStore = (await import('@renderer/stores/plan-store')).usePlanStore.getState()
  const uiStore = (await import('@renderer/stores/ui-store')).useUIStore.getState()
  const chatStore = useChatStore.getState()
  const settingsStore = (await import('@renderer/stores/settings-store')).useSettingsStore.getState()

  const plan = planStore.plans[planId]
  if (!plan || plan.status !== 'awaiting_review') return

  // Approve plan
  planStore.approvePlan(planId)
  planStore.beginImplementation(planId)

  // Exit plan mode
  uiStore.exitPlanMode(sessionId)

  // Get provider and session info — session-aware, same resolution the UI shows
  const resolved = resolveSendModel(sessionId)
  if (!resolved) return
  const { provider: activeProvider, modelId } = resolved
  const session = chatStore.sessions.find((s) => s.id === sessionId)
  if (!session) return
  // S-144：会话行可能没带 workingFolder，回退到项目表的 workingFolder —— 漏传这一处，
  // 整个 run 的沙箱根集合与工具基准路径就同时落空，项目内的写入会被判越界。
  const workingFolder = session.scope === 'project'
    ? session.workingFolder ?? chatStore.projects.find((p) => p.id === session.projectId)?.workingFolder ?? undefined
    : undefined
  const sshConnectionId = session.scope === 'project' ? session.sshConnectionId ?? undefined : undefined
  const projectId = session.scope === 'project' ? session.projectId ?? undefined : undefined

  // Clear activities for new turn
  useActivityStore.getState().clearActivities()

  // Build provider the same way handleSendMessage does
  const provider = buildProviderPayload(activeProvider, modelId, settingsStore)

  // Send implementation message
  await chatStore.sendMessage({
    provider,
    messages: [{ role: 'user', content: `The plan has been approved. The plan file is at: ${plan.filePath ?? '(unknown path)'}. Read the plan file, then execute it step by step using the Task tool to dispatch sub-agents -- do NOT implement steps yourself. For each step: (1) call UpdatePlanStep to mark it in_progress, (2) use the Task tool with subagent_type "custom" to dispatch a background sub-agent with a self-contained prompt containing all context needed for that step -- the call returns immediately, so do NOT wait, sleep, or poll for it, (3) after dispatching, tell the user what is running and end your turn; when the sub-agent's completion report arrives automatically, call UpdatePlanStep to mark the step completed or failed based on the result and continue. If a step fails, assess whether the remaining plan needs adjustment before continuing.` }],
    sessionId,
    workingFolder,
    sshConnectionId,
    projectId,
    scope: session.scope,
    collaborationMode: session.collaborationMode,
    runtimeRole: 'sessionAgent',
    permissionMode: session.permissionMode,
    maxIterations: 0,
    maxParallelTools: settingsStore.maxParallelToolCalls,
    maxConcurrentSubAgents: settingsStore.maxConcurrentSubAgents,
    personaId: session?.personaId ?? settingsStore.defaultPersonaId ?? undefined,
    language: settingsStore.language,
    userRules: settingsStore.systemPrompt || undefined,
    contextCompressionEnabled: settingsStore.contextCompressionEnabled,
    contextCompressionThreshold: settingsStore.contextCompressionThreshold,
    sandboxEnabled: settingsStore.sandboxEnabled
  })
}

export async function sendPlanRevision(sessionId: string, planId: string, feedback: string): Promise<void> {
  const planStore = (await import('@renderer/stores/plan-store')).usePlanStore.getState()
  const uiStore = (await import('@renderer/stores/ui-store')).useUIStore.getState()
  const chatStore = useChatStore.getState()
  const settingsStore = (await import('@renderer/stores/settings-store')).useSettingsStore.getState()

  const plan = planStore.plans[planId]
  if (!plan) return

  // Reject plan
  planStore.rejectPlan(planId)

  // Re-enter plan mode for revision
  uiStore.enterPlanMode(sessionId)

  // Get provider and session info — session-aware, same resolution the UI shows
  const resolved = resolveSendModel(sessionId)
  if (!resolved) return
  const { provider: activeProvider, modelId } = resolved
  const session = chatStore.sessions.find((s) => s.id === sessionId)
  if (!session) return
  // S-144：会话行可能没带 workingFolder，回退到项目表的 workingFolder —— 漏传这一处，
  // 整个 run 的沙箱根集合与工具基准路径就同时落空，项目内的写入会被判越界。
  const workingFolder = session.scope === 'project'
    ? session.workingFolder ?? chatStore.projects.find((p) => p.id === session.projectId)?.workingFolder ?? undefined
    : undefined
  const sshConnectionId = session.scope === 'project' ? session.sshConnectionId ?? undefined : undefined
  const projectId = session.scope === 'project' ? session.projectId ?? undefined : undefined

  // Clear activities for new turn
  useActivityStore.getState().clearActivities()

  // Build provider the same way handleSendMessage does
  const provider = buildProviderPayload(activeProvider, modelId, settingsStore)

  // Send rejection feedback
  await chatStore.sendMessage({
    provider,
    messages: [{ role: 'user', content: `The plan was rejected. The plan file is at: ${plan.filePath ?? '(unknown path)'}. Please revise the plan in the plan file based on this feedback: ${feedback}` }],
    sessionId,
    workingFolder,
    sshConnectionId,
    projectId,
    scope: session.scope,
    collaborationMode: session.collaborationMode,
    runtimeRole: 'sessionAgent',
    permissionMode: session.permissionMode,
    maxIterations: 0,
    maxParallelTools: settingsStore.maxParallelToolCalls,
    maxConcurrentSubAgents: settingsStore.maxConcurrentSubAgents,
    personaId: session?.personaId ?? settingsStore.defaultPersonaId ?? undefined,
    language: settingsStore.language,
    userRules: settingsStore.systemPrompt || undefined,
    contextCompressionEnabled: settingsStore.contextCompressionEnabled,
    contextCompressionThreshold: settingsStore.contextCompressionThreshold,
    sandboxEnabled: settingsStore.sandboxEnabled,
    enablePlanMode: true
  })
}

/**
 * Exit plan mode — called when user clicks "Exit Plan Mode" on the banner.
 *
 * Two scenarios:
 * 1. Agent is actively streaming (exploring / planning / executing) —
 *    no pending reverse request. We must cancel the agent loop first,
 *    then send a user message so the agent knows the plan was cancelled.
 * 2. Agent is waiting for plan review (SubmitPlanReview reverse request
 *    pending) — cancelPlanReview resolves the reverse request with
 *    cancelled=true. The agent loop resumes and gets the cancellation.
 *    No new message needed — the agent handles it.
 */
export async function exitPlanMode(sessionId: string | null): Promise<void> {
  if (!sessionId) return

  const uiStore = (await import('@renderer/stores/ui-store')).useUIStore.getState()
  const planStore = (await import('@renderer/stores/plan-store')).usePlanStore.getState()

  // 1. Cancel any pending plan review reverse request
  const plan = planStore.getPlanBySession(sessionId)
  if (plan) {
    const { cancelPlanReview } = await import('@renderer/lib/tools/plan-native-ui')
    cancelPlanReview(sessionId)
  }

  // 2. Exit plan mode UI (remove banner)
  uiStore.exitPlanMode(sessionId)

  // 3. If agent is streaming, cancel the loop and send a message
  const chatStore = useChatStore.getState()
  const wasStreaming = !!chatStore.streamingMessageId

  if (wasStreaming) {
    // Cancel the running agent loop
    await chatStore.cancelStream()

    // Send a user message so the agent knows the plan was cancelled
    const settingsStore = (await import('@renderer/stores/settings-store')).useSettingsStore.getState()
    // S-167 同族：这是往**已知 sessionId** 发消息，必须读会话绑定。原先读全局
    // getActiveProvider() —— 用户在会话里手切过模型时，这条取消通知会用全局
    // 模型发出去，与 UI 显示对不上账。
    const resolved = resolveSendModel(sessionId)
    if (!resolved) return
    const session = chatStore.sessions.find((s) => s.id === sessionId)
    if (!session) return
    // S-144：会话行可能没带 workingFolder，回退到项目表的 workingFolder —— 漏传这一处，
  // 整个 run 的沙箱根集合与工具基准路径就同时落空，项目内的写入会被判越界。
  const workingFolder = session.scope === 'project'
    ? session.workingFolder ?? chatStore.projects.find((p) => p.id === session.projectId)?.workingFolder ?? undefined
    : undefined
    const sshConnectionId = session.scope === 'project' ? session.sshConnectionId ?? undefined : undefined
    const projectId = session.scope === 'project' ? session.projectId ?? undefined : undefined

    useActivityStore.getState().clearActivities()

    const provider = buildProviderPayload(resolved.provider, resolved.modelId, settingsStore)

    await chatStore.sendMessage({
      provider,
      messages: [{ role: 'user', content: '用户退出了计划模式，计划已取消。不再需要计划流程，请正常对话。' }],
      sessionId,
      workingFolder,
      sshConnectionId,
      projectId,
      scope: session.scope,
      collaborationMode: session.collaborationMode,
      runtimeRole: 'sessionAgent',
      permissionMode: session.permissionMode,
      maxIterations: 0,
      maxParallelTools: settingsStore.maxParallelToolCalls,
      maxConcurrentSubAgents: settingsStore.maxConcurrentSubAgents,
      personaId: session?.personaId ?? settingsStore.defaultPersonaId ?? undefined,
      language: settingsStore.language,
      userRules: settingsStore.systemPrompt || undefined,
      contextCompressionEnabled: settingsStore.contextCompressionEnabled,
      contextCompressionThreshold: settingsStore.contextCompressionThreshold,
      sandboxEnabled: settingsStore.sandboxEnabled
    })
  }
}

// === Additional exports needed by WishfulClaw InputArea ===

export interface PendingSessionMessageItem {
  id: string
  sessionId: string
  role: 'user'
  content: string
  text: string
  command?: { name: string; content: string } | null
  images: import('@renderer/lib/image-attachments').ImageAttachment[]
  skill?: string | null
  selectedFiles?: unknown[]
  opts?: SendMessageOptions
  requestText: string | {
    text: string
    images?: unknown[]
    skill?: string | null
    selectedFiles?: unknown[]
  }
  createdAt: number
  draft?: string
  /** 见 SendMessageRequest.rawParams —— 有它时出队直接重放这份参数。 */
  rawParams?: Parameters<ChatStore['sendMessage']>[0]
}

export type ManualCompressionResult = 'compressed' | 'skipped' | 'blocked' | 'restore_failed' | 'failed'

/**
 * Manual context compression for a session (floating block / ContextRing entry).
 * The Worker compresses its own authoritative conversation, rebuilding it from the
 * DB first when the Worker is cold — so a compression right after an app restart
 * works on the full context instead of the renderer's paged transcript.
 * Returns an explicit status so the UI can distinguish compressed / skipped /
 * blocked / restore_failed / failed instead of collapsing everything into an error.
 */
export async function compressSessionContext(sessionId: string): Promise<ManualCompressionResult> {
  const chatStore = useChatStore.getState()
  const session = chatStore.sessions.find((s) => s.id === sessionId)
  if (!session) return 'blocked'

  const operationId = `manual:${sessionId}:${Date.now()}`
  const startedAt = Date.now()
  const updateStatus = (meta: CompressionStatusMeta): void => {
    updateCompressionStatus(sessionId, meta, operationId)
    if (meta.state !== 'compressing') {
      useLiveCompressionStore.getState().clear(sessionId)
    }
  }
  useLiveCompressionStore.getState().start(sessionId, { trigger: 'manual' })
  updateStatus({ operationId, state: 'compressing', startedAt, trigger: 'manual' })

  // Never compress while the session has an active run — the Worker would
  // reject it too, but checking here gives instant feedback without a round trip.
  if (chatStore.streamingMessages[sessionId]) {
    updateStatus({
      operationId,
      state: 'blocked',
      startedAt,
      completedAt: Date.now(),
      trigger: 'manual',
      error: 'session has an active agent run'
    })
    return 'blocked'
  }

  // No local "transcript is empty" gate: the Worker rebuilds the session's
  // authoritative conversation from the DB when it is cold, and the renderer
  // transcript is only a paged slice of it.
  const resolved = resolveSendModel(sessionId)
  if (!resolved) {
    updateStatus({
      operationId,
      state: 'blocked',
      startedAt,
      completedAt: Date.now(),
      trigger: 'manual',
      error: 'no provider or model selected'
    })
    return 'blocked'
  }

  const settingsStore = useSettingsStore.getState()
  const providerPayload = buildProviderPayload(resolved.provider, resolved.modelId, settingsStore)
  const modelConfig = resolved.provider.models.find((m: any) => m.id === resolved.modelId)
  const provider = {
    ...providerPayload,
    contextLength: modelConfig?.contextLength ?? undefined
  } as unknown as ProviderConfig

  // Only consumed by the Worker when the request carries no sessionId; a session
  // request compresses the conversation the Worker restores from the DB.
  const fallbackMessages: UnifiedMessage[] = (session.messages ?? []).map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content ?? m.text ?? '',
    createdAt: m.createdAt,
    ...(m.meta ? { meta: m.meta } : {})
  }))

  try {
    const { result, compactArtifacts } = await compressMessages(
      fallbackMessages,
      provider,
      undefined,
      0,
      undefined,
      undefined,
      'manual',
      0,
      sessionId,
      settingsStore.contextCompressionThreshold
    )
    const status = result.status ?? (result.compressed ? 'compressed' : 'skipped')
    if (status === 'compressed') {
      const summaryArtifact = compactArtifacts?.find((artifact) =>
        isCompactSummaryLikeMessage(artifact)
      )
      const now = Date.now()
      if (compactArtifacts?.length) {
        applyCompactArtifactsToSession(sessionId, compactArtifacts, operationId)
      }
      updateStatus({
        operationId,
        state: 'compressed',
        startedAt,
        completedAt: now,
        trigger: result.trigger ?? 'manual',
        originalCount: result.originalCount,
        newCount: result.newCount,
        preTokens: result.estimatedPreTokens,
        ...(typeof result.messagesSummarized === 'number'
          ? { messagesSummarized: result.messagesSummarized }
          : {}),
        ...(result.summarizerFailed ? { summarizerFailed: true } : {}),
        ...(result.summarizerFailureReason
          ? { summarizerFailureReason: result.summarizerFailureReason }
          : {}),
        ...(summaryArtifact
          ? {
              summaryText: getCompactSummaryDisplayText(summaryArtifact).trim(),
              summaryMessageId: summaryArtifact.id
            }
          : {})
      })
      // Manual compression emits no message_end event — refresh the last
      // usage-bearing message's contextTokens so ContextRing updates now
      // instead of after the next turn.
      if (typeof result.estimatedNewTokens === 'number' && result.estimatedNewTokens > 0) {
        updateSessionContextTokens(sessionId, result.estimatedNewTokens)
      }
      return 'compressed'
    }
    const terminalState = status === 'blocked'
      ? 'blocked'
      : status === 'cancelled'
        ? 'cancelled'
        : status === 'skipped'
          ? 'skipped'
          : 'failed'
    updateStatus({
      operationId,
      state: terminalState,
      startedAt,
      completedAt: Date.now(),
      trigger: result.trigger ?? 'manual',
      originalCount: result.originalCount,
      newCount: result.newCount,
      preTokens: result.estimatedPreTokens,
      ...(result.error ? { error: result.error } : {})
    })
    if (status === 'blocked') {
      // The card keeps the generic blocked state; the entry control needs to know
      // this one specifically means "the Worker cannot rebuild this context".
      return result.reason === 'restore_failed' ? 'restore_failed' : 'blocked'
    }
    if (status === 'skipped' || status === 'cancelled') return 'skipped'
    console.warn('[ChatActions] Manual compression failed', result.error)
    return 'failed'
  } catch (error) {
    console.error('[ChatActions] Manual compression error', error)
    updateStatus({
      operationId,
      state: 'failed',
      startedAt,
      completedAt: Date.now(),
      trigger: 'manual',
      error: error instanceof Error ? error.message : 'compression failed'
    })
    return 'failed'
  }
}

const _pendingMessages = new Map<string, PendingSessionMessageItem[]>()
const _pendingListeners = new Set<() => void>()

function notifyPendingSessionMessageListeners(): void {
  _pendingListeners.forEach((listener) => listener())
}

function getRequestText(request: SendMessageRequest): {
  text: string
  images: unknown[]
  skill?: string | null
  selectedFiles?: unknown[]
} {
  if (typeof request.text === 'string') {
    return { text: request.text, images: request.images ?? [] }
  }
  return {
    text: request.text.text,
    images: request.images ?? request.text.images ?? [],
    skill: request.text.skill,
    selectedFiles: request.text.selectedFiles
  }
}

export function enqueuePendingSessionMessage(request: SendMessageRequest, sessionId: string): void {
  const normalized = getRequestText(request)
  const now = Date.now()
  const item: PendingSessionMessageItem = {
    id: `pending-${now}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId,
    role: 'user',
    content: normalized.text,
    text: normalized.text,
    images: normalized.images as import('@renderer/lib/image-attachments').ImageAttachment[],
    skill: normalized.skill,
    selectedFiles: normalized.selectedFiles,
    opts: request.opts ? { ...request.opts } : undefined,
    requestText: typeof request.text === 'string' ? request.text : { ...request.text },
    createdAt: now,
    ...(request.rawParams ? { rawParams: request.rawParams } : {})
  }
  const list = _pendingMessages.get(sessionId) ?? []
  _pendingMessages.set(sessionId, [...list, item])
  notifyPendingSessionMessageListeners()
}

export function getPendingSessionMessages(sessionId: string): PendingSessionMessageItem[] {
  return _pendingMessages.get(sessionId) ?? []
}

/**
 * S-33：把队列里某条消息直接塞进当前正在跑的那一轮。
 *
 * 与「排队等当前轮结束」不同，这条走 Worker 的 message queue —— 注入后 AgentLoop
 * 会在下一次 iteration 起点把它读进对话。它**不打断**正在执行的工具调用，只是让
 * agent 下一轮就看见这条消息。
 *
 * 成功后从队列移除；任何一步失败都保持原样，用户还能退回排队那条路。
 */
export async function insertPendingSessionMessageNow(
  sessionId: string,
  messageId: string
): Promise<boolean> {
  const list = _pendingMessages.get(sessionId) ?? []
  const item = list.find((message) => message.id === messageId)
  if (!item) return false

  const chatState = useChatStore.getState()
  const runId = chatState.streamingMessages[sessionId]
  if (!runId) return false

  // T-681：点击那一刻什么都不切，只挂 pending 锚点——Worker 是在下一个 iteration 起点
  // （`DrainQueuedMessages`）才把这条消息读进对话的，真正的切分在 `iteration_start` 落定。
  // 生效前回显按普通时间顺序贴在聊天窗最底，带轻提示说明「已插入，等当前步骤结束生效」。
  const insertedIntoRun = { assistantMessageId: runId }

  // 原文优先：rawParams.messages 才是真正发给模型的那份（含选中文件上下文与
  // 展开后的粘贴块）；requestText 只服务展示和「编辑后再排队」。
  const rawMessages = item.rawParams?.messages
  const rawContent = rawMessages?.length ? rawMessages[rawMessages.length - 1].content : item.text
  let content: string | ContentBlock[] =
    typeof rawContent === 'string' || Array.isArray(rawContent) ? rawContent : item.text
  // T-711：输入框排队（handleSendMessage）不带 rawParams，过去回退成纯文本 item.text，
  // 图片块整块丢掉（队列面板有缩略图，插入后聊天窗与模型都看不到图）。
  // 没 rawParams 又有图时，用 item.images（与面板显示同源）补成正常发送同形的数组。
  if (!rawMessages?.length && item.images?.length) {
    try {
      const usable = (await hydrateImageAttachmentsFromFilePaths(item.images, readBinaryFileViaIpc)).filter(
        (image) => !isLocalMediaUrl(image.dataUrl)
      )
      if (usable.length > 0) {
        const blocks = await attachChatImagePaths(usable.map(queuedImageAttachmentToBlock), (args) =>
          window.api.persistChatImage(args)
        )
        content = buildQueuedInsertContent(
          item.text,
          blocks.filter((block): block is ImageBlock => block.type === 'image')
        )
      } else if (!item.text.trim()) {
        // 图片全失效（文件被删/读回失败）且没有文本：与正常发送同口径放弃，留在队列里让用户处理。
        console.warn('[ChatActions] 排队图片全部失效且无文本，放弃插入')
        return false
      }
    } catch (error) {
      console.warn('[ChatActions] 排队图片准备失败，退回纯文本插入', error)
    }
  }

  try {
    const result = await window.api.workerRequest<{ appended: boolean; count: number }>(
      'agent/append-messages',
      { runId, messages: [{ role: 'user', content }] }
    )
    if (!result?.appended) return false
  } catch (error) {
    console.warn('[ChatActions] Failed to insert queued message into the running turn', error)
    return false
  }

  removePendingSessionMessage(sessionId, messageId)

  // S-57：插入成功还得回显到聊天窗。原先只往 Worker 塞、再从队列删，界面上什么都
  // 看不到（agent 下一轮确实读得到，用户却以为点了没反应）。落库走正常发送同一条
  // 路，重启后历史里也有它。
  const now = Date.now()
  const chatMessage: ChatMessage = {
    id: `user_${now}_injected`,
    role: 'user',
    text: item.text,
    ...(Array.isArray(content) ? { content: content as ContentBlock[] } : {}),
    createdAt: now,
    meta: { insertedIntoRun }
  }
  try {
    useChatStore.getState().insertUserMessageIntoRunningTurn(sessionId, chatMessage)
    void dbUpsertMessage(sessionId, chatMessage, 0)
  } catch (error) {
    console.warn('[ChatActions] Failed to echo the inserted message into the transcript', error)
  }
  return true
}

export function isPendingSessionDispatchPaused(sessionId: string): boolean {
  return _pausedPendingSessionDispatch.has(sessionId)
}

/**
 * 冻结队列的自动派发（S-188 第三刀）。
 *
 * @param opts.interruptedLoop 调用方是「中止那一轮的迟到收尾」（`loop_end(aborted/error)`）。
 * 这类补冻发生在**放行之后**，只是把停止瞬间已经冻好的状态再冻一遍；若这期间已经有人显式
 * 放行过（UI 停止按钮的自动续 / PM 的 `resume_session_queue`），就说明用户或 PM 已经确认过，
 * 这次补冻必须让位 —— 否则队列被冻上且再没有出口（S-202）。
 */
export function pausePendingSessionDispatch(
  sessionId: string,
  opts?: { interruptedLoop?: boolean }
): void {
  if (opts?.interruptedLoop && _explicitDispatchResumeAt.has(sessionId)) {
    // 显式放行（UI 停止按钮的自动续 / PM 的 resume_session_queue）之后，这一轮的收尾补冻
    // 要**全部**让位。注意这里**不消费**戳：取消一轮会连着送来多个收尾事件（写错误卡片的
    // `error` 一条 + `loop_end(aborted)` 一条），消费掉第一个，第二个就会把队列冻回去 ——
    // 表现就是「resume 一次不生效、必须按两次」。戳一直留到「真的派发成功」或「下一次普通冻结」。
    console.warn(
      '[ChatActions] Ignored a late interrupted-loop pause: the queue was explicitly resumed after it',
      sessionId
    )
    return
  }
  if ((_pendingMessages.get(sessionId)?.length ?? 0) === 0) return
  if (_pausedPendingSessionDispatch.has(sessionId)) return
  _pausedPendingSessionDispatch.add(sessionId)
  // 重新冻上 ⇒ 上一轮的放行戳作废（否则下一次自然 error 中止会被它误挡）。
  _explicitDispatchResumeAt.delete(sessionId)
  console.warn(
    '[ChatActions] Queue dispatch paused',
    sessionId,
    opts?.interruptedLoop ? '(interrupted loop)' : '(plain)'
  )
  notifyPendingSessionMessageListeners()
}

/**
 * Lift a pause set by `pausePendingSessionDispatch`（S-188 第三刀）。
 *
 * 停止一轮（UI 的停止按钮 / 全局 PM 的 `stop_session_run`）会顺手把队列冻住 ——
 * 这是给用户「停完先确认再放行」的保护。但这个冻结**没有出口**：所有自动派发路径
 * 传的都是 `resumePaused = false`（`chat-store/index.ts` 的 loop_end 分支、
 * `dispatchNextQueuedMessageForSession` 自身的尾递归），所以冻上之后队列永远不会自己
 * 动起来；此前只有 UI 的「继续」按钮能解。PM 侧没有输入框、也点不到那个按钮，
 * 于是就有了这个与它等价的导出。
 *
 * 只解冻，不派发：调用方接着调 `dispatchNextQueuedMessageForSession`，或者交给
 * 正在跑的那一轮 —— 它的 loop_end 派发不再被这个标记挡住。
 *
 * @returns 会话此前是否确实处于冻结状态。
 */
export function resumePendingSessionDispatch(sessionId: string): boolean {
  const wasPaused = _pausedPendingSessionDispatch.has(sessionId)
  _pausedPendingSessionDispatch.delete(sessionId)
  // 无条件盖戳：调用方表达的是「显式放行」这个意图，无论此刻有没有冻上，之后的收尾补冻
  // 都该让位。只在「确实冻着」时才盖的话，停止那一刻的冻结稍晚一点到达（pause 走的是
  // 异步 import），这次放行就落了空，队列随后被收尾补冻重新冻上。
  _explicitDispatchResumeAt.set(sessionId, Date.now())
  notifyPendingSessionMessageListeners()
  return wasPaused
}

/**
 * 该会话是否处在「已被显式放行、但还没兑现」的状态（S-202）。
 *
 * 收尾事件（`loop_end(aborted/error)` / 写错误卡片的 `error`）用它区分两种处境：
 * 没有放行意图 ⇒ 这是「停完先确认」，照旧冻住队列；有放行意图 ⇒ 这是「放行之后
 * 该跑的下一轮还没跑起来」（放行时那一轮尚未收敛，派发被它挡下了），得补一次派发，
 * 否则队列就停在这儿没人管。
 */
export function isDispatchExplicitlyResumed(sessionId: string): boolean {
  return _explicitDispatchResumeAt.has(sessionId)
}

export function removePendingSessionMessage(sessionId: string, messageId: string): boolean {
  const list = _pendingMessages.get(sessionId) ?? []
  const filtered = list.filter((message) => message.id !== messageId)
  if (filtered.length === list.length) return false
  if (filtered.length > 0) _pendingMessages.set(sessionId, filtered)
  else {
    _pendingMessages.delete(sessionId)
    _pausedPendingSessionDispatch.delete(sessionId)
  }
  notifyPendingSessionMessageListeners()
  return true
}

export function quotePendingSessionMessageIntoConversation(
  _sessionId: string,
  _messageId: string
): false {
  return false
}

export function dispatchNextQueuedMessageForSession(
  sessionId: string,
  resumePaused = true
): boolean {
  if (_dispatchingPendingSessions.has(sessionId)) return false
  if (_pausedPendingSessionDispatch.has(sessionId)) {
    if (!resumePaused || hasActiveSessionRunForSession(sessionId)) return false
    _pausedPendingSessionDispatch.delete(sessionId)
    _explicitDispatchResumeAt.set(sessionId, Date.now())
    notifyPendingSessionMessageListeners()
  }
  if (hasActiveSessionRunForSession(sessionId)) return false
  const head = _pendingMessages.get(sessionId)?.[0]
  if (!head) return false
  // rawParams 项出队走 store.sendMessage，不经过 handleSendMessage，所以没挂载
  // InputArea 时也能出队 —— 跨会话派发的队列不该被 UI 挂载状态卡住。
  if (!head.rawParams && _sendMessageHandlers.size === 0) {
    pausePendingSessionDispatch(sessionId)
    return false
  }

  _dispatchingPendingSessions.add(sessionId)
  setTimeout(async () => {
    let retryAfterDelay = false
    try {
      if (_pausedPendingSessionDispatch.has(sessionId)) {
        // S-202：以前这里是裸 return。排期在 `:914` 就已返回 true，调用方（`resume_session_queue`、
        // 停止按钮）据此报「dispatching now」，而队列在这里被静默挡下 —— 回执与真实状态对不上账，
        // 查起来毫无线索。留一条痕迹，至少能看见「排期落空」。
        console.warn('[ChatActions] Queued dispatch skipped: the queue was paused again after scheduling', sessionId)
        return
      }
      if (hasActiveSessionRunForSession(sessionId)) {
        retryAfterDelay = true
        return
      }
      const item = _pendingMessages.get(sessionId)?.[0]
      const handler = Array.from(_sendMessageHandlers).at(-1)
      if (!item) return
      // rawParams 项原样重放 store 级参数（跨会话派发带着 sessionMode / maxIterations
      // 这类 handleSendMessage 表达不出的东西）；其余仍走 handler 重新解析。
      const started = item.rawParams
        ? await useChatStore.getState().sendMessage(item.rawParams)
        : handler
          ? await handler({
              text: item.requestText,
              images: item.images,
              sessionId,
              opts: item.opts,
              queuedDispatch: true
            })
          : false
      // 未受理才暂停（保留队列头等重试）；入队属已受理（S-177 起 sendMessage 返 true），
      // 出队前 :875 / :890 已确认不忙，正常不会走到入队分支。
      if (!started) {
        // S-202：这条同样是「排期在 :914 已返回 true、这里却被挡下」的路径，且它会顺手
        // 清掉放行戳。发消息方为什么没收下（忙 / 无 sessionId / 无可用 provider-model）由
        // handleSendMessage 自己打日志，这里只标记「队列又被冻上了」。
        console.warn(
          '[ChatActions] Queued dispatch was not accepted by the send path; re-freezing the queue',
          sessionId
        )
        pausePendingSessionDispatch(sessionId)
        return
      }
      const current = _pendingMessages.get(sessionId) ?? []
      if (current[0]?.id === item.id) {
        const remaining = current.slice(1)
        if (remaining.length > 0) _pendingMessages.set(sessionId, remaining)
        else _pendingMessages.delete(sessionId)
        // 显式放行的意图到此兑现（队头真的出队了）—— 撤掉戳，之后这一轮的自然收尾
        // 该照常冻队列（例如下一条跑起来又出错）。
        _explicitDispatchResumeAt.delete(sessionId)
        notifyPendingSessionMessageListeners()
      }
    } catch (error) {
      console.error('[ChatActions] Failed to dispatch queued message', error)
      pausePendingSessionDispatch(sessionId)
    } finally {
      _dispatchingPendingSessions.delete(sessionId)
      const hasPending = (_pendingMessages.get(sessionId)?.length ?? 0) > 0
      if (
        hasPending &&
        !_pausedPendingSessionDispatch.has(sessionId) &&
        (retryAfterDelay || !hasActiveSessionRunForSession(sessionId))
      ) {
        setTimeout(() => dispatchNextQueuedMessageForSession(sessionId, false), 50)
      }
    }
  }, 50)
  return true
}

/**
 * 把队列里的下一条真正推出去，排期落空就自己重放（S-202）。
 *
 * `dispatchNextQueuedMessageForSession` 返回 `true` 只是「已受理排期」，真正的出队发生在
 * 50ms 定时器里；而且停止一轮会**连着**送来多个收尾事件（写错误卡片的 `error` 一条 +
 * `loop_end(aborted)` 一条），它们都可能落在放行之后，把刚解冻的队列重新冻上。结果就是
 * 「resume 一次不生效、必须按两次」—— 这是竞态，不该甩给调用方去重按，这里自己重放。
 *
 * 幂等：重放时队列头还没被消费，重新排期不会重复发同一条消息。
 *
 * @returns `dispatched` 队头已出队；`paused` 重放额度用尽仍被冻着；`stalled` 没被冻但也没动。
 */
export async function dispatchQueuedMessageWithReplay(
  sessionId: string,
  maxReplays = 3
): Promise<'dispatched' | 'paused' | 'stalled'> {
  const queuedBefore = _pendingMessages.get(sessionId)?.length ?? 0
  if (queuedBefore === 0) return 'dispatched'

  let sawPaused = false
  for (let round = 0; round <= maxReplays; round += 1) {
    dispatchNextQueuedMessageForSession(sessionId)
    // 正常情况 50ms 定时器 + 一次 sendMessage 就会把队头摘掉；给足 600ms 再下结论。
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      if ((_pendingMessages.get(sessionId)?.length ?? 0) < queuedBefore) return 'dispatched'
      if (_pausedPendingSessionDispatch.has(sessionId)) {
        sawPaused = true
        break
      }
    }
    if (!sawPaused || round === maxReplays) break
    // 又被冻上了：解冻再排一次。收尾事件一轮最多两条，重放几次就能盖过它。
    resumePendingSessionDispatch(sessionId)
  }

  if ((_pendingMessages.get(sessionId)?.length ?? 0) < queuedBefore) return 'dispatched'
  return sawPaused ? 'paused' : 'stalled'
}

export function hasActiveSessionRunForSession(sessionId: string): boolean {
  if (_startingSessionSends.has(sessionId)) return true
  if (useChatStore.getState().streamingMessages[sessionId]) return true
  const status = useAgentStore.getState().runningSessions[sessionId]
  return status === 'running' || status === 'retrying'
}

export function hasPendingSessionMessagesForSession(sessionId: string): boolean {
  return (_pendingMessages.get(sessionId)?.length ?? 0) > 0
}


export function stopSessionStreaming(sessionId: string): void {
  abortSession(sessionId)
}
