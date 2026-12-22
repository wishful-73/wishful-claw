// 500 行豁免（2026-10-28，行数以实际为准）：zustand store 聚合入口：切片组合、agent 流式事件分发与跨 store 同步都在同一次 create() 里声明，拆开要把 stream handler、set/get 与切片类型全部重挂，排查「谁改了会话状态」会散到多文件。
// 豁免依据：AGENTS.md 大文件拆分 第 5 条第 2 类（高度内聚的 store / hook）。

import { create } from 'zustand'
import { toast } from 'sonner'
import i18n from 'i18next'

import { immer } from 'zustand/middleware/immer'

import type { AgentStreamEnvelope } from '@shared/agent-stream-protocol'
import { installGoalSyncListener, useGoalStore, type GoalRunState } from '@renderer/stores/goal-store'

import { getAgentStreamReceiver } from '@renderer/lib/ipc/agent-stream-receiver'
import { applyLiveCompressionStreamEvent, useLiveCompressionStore } from '@renderer/stores/live-compression-store'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'

import { isChatStreamEvent } from '@renderer/lib/agent/stream-event-adapter'
import { tryTakeOverQuotaFailure } from '@renderer/lib/agent/provider-auto-fallback'
import {
  buildChatMessageContent,
  getInsertedRunCut,
  getRenderedBlockPosition
} from '@renderer/lib/agent/chat-message-blocks'
import { accumulateUsageSnapshot } from '@renderer/lib/agent/usage-merge'
import { expandPastedBlocks } from '@renderer/lib/select-file-tags'
// T-223：入队时从发给模型的 content 里把图片块还原成附件，队列面板与「取回」都靠它。
import { extractEditableImages } from '@renderer/lib/image-attachments'

import { createSessionSlice, type SessionSlice } from './session-slice'

import { createProjectSlice, type ProjectSlice } from './project-slice'

import { createStreamingSlice, type StreamingSlice } from './streaming-slice'

import type { ChatMessage } from './types'

import {

  applyStreamDelta,

  closeThinkingSegmentOfIteration,

  insertSegment

} from './stream-segments'
import { writeLog } from '@renderer/lib/error-logger'

import {
  getCompactSummaryDisplayText,
  isCompactBoundaryMessage,
  isCompactSummaryLikeMessage,
  mergeCompressedMessagesKeepHistory,
  resolveEffectiveContextCapTokens,
  resolveSessionCompressionThreshold
} from '@renderer/lib/agent/context-compression'
import type { CompressionStatusMeta, ContentBlock, MessageMeta, MessageRunEndMeta, UnifiedMessage } from '@renderer/lib/api/types'

import { dbUpsertMessage, dbUpdateSession, dbDeleteMessage, awaitSessionCreated } from './db-helpers'
import { getCompressionStatus, trackCompressionStatus } from './compression-status-registry'
import { stripImagePayloads } from '@renderer/lib/image-payload'

import { setLastDebugInfo } from '@renderer/lib/debug-store'

import { useSettingsStore } from '@renderer/stores/settings-store'

import { adaptSubAgentEvent } from './adapt-sub-agent-event'

import { backgroundSubAgentCompletions } from '@renderer/lib/agent/sub-agents/background-events'

import { useAgentStore } from '@renderer/stores/agent-store'
import { emitDshAgentInboxInserted } from '@renderer/lib/extensions/agent-events'



// Session-scoped agent Todo tools (OpenCowork semantics). When any of these
// completes, the tasks table is the source of truth — refresh the task store.
const NATIVE_TASK_TOOL_NAMES = new Set(['TodoTaskCreate', 'TodoTaskGet', 'TodoTaskUpdate', 'TodoTaskList'])

/**
 * 停止请求的软超时（S-309 §4.3）。
 *
 * `agent/cancel` 走的是到 worker 的命名管道请求，worker 卡死时它可能**永不返回**。
 * 而 `stopStreaming` 正是在 `await cancelStream()` 之后才解冻队列、派发下一条 ——
 * 一条不返回的请求就能把整条队列一起冻住。到点就照常做本地清理；worker 那边到底
 * 停没停由停止按钮的反馈自证，不靠这条 await 假装已经停了。
 */
const CANCEL_REQUEST_TIMEOUT_MS = 3_000



export type { Session, Project, ChatMessage, SessionMode, SessionScope, CollaborationMode, PermissionMode, CreateSessionOptions, ToolCallInfo, SessionModelSelectionMode } from './types'

export type { SessionSlice } from './session-slice'

export type { ProjectSlice } from './project-slice'

export type { StreamingSlice } from './streaming-slice'



// ─── Agent Actions (sendMessage / cancelStream / handleEnvelope) ───



export interface AgentActions {

  sendMessage: (params: {

    provider: Record<string, unknown>

    /**
     * 发给 Worker 的 wire 消息。`meta` 可选：T-708 用它把 `messageKind` 随 wire 消息带给 C#
     * （只给宿主判据读，provider 请求构造不写它）。
     */
    messages: Array<{
      role: string
      content: string | ContentBlock[] | Record<string, unknown>
      meta?: MessageMeta
    }>

    /**
     * 落库与气泡展示用的干净文本。`messages` 里发给模型的内容可能追加了
     * 选中文件读取块，不传本字段时回落到从 content 反推（既有调用方不受影响）。
     */
    userMessageText?: string

    /** 挂到乐观用户消息上；必须在构造期带出，beginUserTurn 经 immer 会深冻结该对象。 */
    meta?: MessageMeta

    sessionId?: string

    systemPrompt?: string

    workingFolder?: string

    maxIterations?: number

    maxParallelTools?: number

    maxConcurrentSubAgents?: number

    personaId?: string

    language?: string

    userRules?: string
    messageCount?: number
    skipSessionRestore?: boolean
    contextCompressionEnabled?: boolean
    contextCompressionThreshold?: number
    /** 沙箱模式（iter-32 S-79）：工具路径参数必须落在允许的工作目录内。 */
    sandboxEnabled?: boolean
    /** 会话级「请求上下文上限」（iter-32 S-84）：token 数，0 = 不限制。由 sendMessage 盖章。 */
    contextCapTokens?: number
    /**
     * 当前模型是否支持图像输入（S-145）。Worker 的 Read 读图按它决定送像素还是只回路径提示。
     * 由 sendMessage 盖章，透传点不必各自查模型能力。
     */
    supportsVision?: boolean
    sshConnectionId?: string
    permissionMode?: 'default' | 'whitelist' | 'fullAccess'
    nonInteractive?: boolean
    projectId?: string
    scope?: 'global' | 'project'
    collaborationMode?: 'chat' | 'cowork'
    runtimeRole?: 'sessionAgent' | 'goalRunner' | 'subAgent' | 'goalSubAgent' | 'automation'
    /**
     * 用量统计（request_usage_logs.runtime_role）的来源覆盖。后台/自动执行的轮次
     * 与前台会话共用 runtimeRole，靠本字段区分是"谁发起的"。
     */
    usageSource?: string
    pluginId?: string
    pluginType?: string
    pluginChatId?: string
    pluginChatType?: 'p2p' | 'group'
    pluginSenderId?: string
    pluginSenderName?: string
    channelSession?: boolean
    enablePlanMode?: boolean
    sessionMode?: 'normal' | 'goal' | 'global' | 'channel'
    memoryRecallMaxNotes?: number
    memoryRecallMaxChars?: number
    memoryRecallMinScore?: number
    memoryRecallGlobalFallback?: boolean
    memoryRecallVisibility?: boolean

  }) => Promise<boolean>

  cancelStream: (targetSessionId?: string) => Promise<void>

  handleEnvelope: (envelope: AgentStreamEnvelope) => void

}



export type ChatStore = SessionSlice & ProjectSlice & StreamingSlice & AgentActions



// ─── rAF-batched streaming delta buffer ───

// Multiple tokens arrive per animation frame; batching them into a single

// set() call reduces Zustand/React re-renders from ~100/s to ≤60/s.

type StreamDelta =

  | { kind: 'text'; sessionId: string; msgId: string; text: string }

  | { kind: 'thinking'; sessionId: string; msgId: string; thinking: string }



const _pendingStreamDeltas: StreamDelta[] = []

let _streamDeltaRafId: number | null = null

// Assigned after useChatStore is created (avoids temporal dead zone).

let _scheduleStreamDeltaFlush: () => void = () => {}



// S-236（2026-10-27）：这里原本有一个 `resolveSessionSupportsVision(modelId)`，它按 modelId
// 在**全部** provider 里找第一个同名模型来推断「能不能读图」。两个毛病：
// ①跨 provider 串号 —— 同一个 `glm-5.3` 在 bigmodel / opencode-go / minimax 三家之间
//   标法不一（false/false/true），命中谁全看 providers 数组顺序，于是同一个模型
//   有时能读图有时不能（就是「多次出现」的现场）；②它和贴图路径（`use-input-area-selectors.ts`
//   先按 providerId 定位再找 model）是**两套解析**，两条路能得出相反结论 ——
//   那正是「截图能识图、Read 不能」的机械原因。
// 改法不是把这套修准，是**让它消失**：这个值已经不参与任何判断（见 sendMessage 里的说明）。

// Use immer middleware so set((state) => { state.x = y }) works

export const useChatStore = create<ChatStore>()(

  immer((...args) => ({

    ...createSessionSlice(...args as Parameters<typeof createSessionSlice>),

    ...createProjectSlice(...args as Parameters<typeof createProjectSlice>),

    ...createStreamingSlice(...args as Parameters<typeof createStreamingSlice>),



    // ─── Agent Actions ───

    sendMessage: async (params) => {

      const get = args[1] as () => ChatStore

      const set = args[0] as (fn: (state: ChatStore) => void) => void

      const state = get()

      const sessionId = params.sessionId ?? state.activeSessionId

      if (!sessionId) return false



      const lastMsgContent = params.messages[params.messages.length - 1]?.content

      const userContent = lastMsgContent
      const derivedUserText = typeof userContent === 'string'
        ? userContent
        : Array.isArray(userContent)
          ? userContent
              .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text)
              .join('\n')
          : ''
      // 反推路径不做任何剥离：发给模型的内容可能带选中文件读取块，直接落库会让
      // 以 text 为源的消费方（复制、检索）拿到原始 XML。
      const userText = params.userMessageText ?? derivedUserText

      // iter-30 BUG-A/B：该会话已有活跃 run 时，绝不能走下面这条 agent/run 路径。
      // 实测后果有两条，都出在「全局会话给正在跑的项目会话派任务」这一场景：
      //   ① Worker 侧 ActiveSessionRuns 直接拒（"Session already has an active agent
      //      run"）。可用户消息这时已经被乐观写进 store，于是只换来一张报错卡片 ——
      //      消息没进队列。
      //   ② 更糟：下面的 beginUserTurn / setStreamingMessageId 会把
      //      streamingMessages[sessionId] 从「正在跑的 runId」改成本次 runId，失败分支
      //      再把它清成 null —— 正在跑的 run 就此在渲染端消失，它的事件全部路由不到
      //      消息上，聊天窗不再渲染（左上角状态还在动、内容不再出）。
      // 所以这里前置拦下并入队：出队由 dispatchNextQueuedMessageForSession 在当前 run
      // 结束后触发，rawParams 保证 sessionMode / maxIterations 这类参数原样带过去。
      // 放在 sendMessage 内部而不是只靠 handleSendMessage，是因为绕过 hook 的调用方
      // （跨会话派发、渠道自动回复、cron）拿到的就是 store 这一层。
      //
      // 返回值语义（iter-38 S-177）：入队也算「已受理」⇒ 返回 true。只有真正没受理
      // （无 sessionId / Worker 拒绝 / 抛异常）才返回 false。历史上这里返回 false，被渠道
      // 派发侧一律当「未启动」，于是空闲后首条消息误报「Agent run was not started」。
      if (state.streamingMessages[sessionId]) {
        const { enqueuePendingSessionMessage } = await import('@renderer/hooks/use-chat-actions')
        // T-223：这条入队路径过去只把 `userText`（上面 filter 掉图片块后剩下的纯文本）
        // 传进队列，`images` 落成 undefined → []。后果有两处，都在队列这一侧：
        //   ① 队列面板只显示 `[仅图片]` 占位，看不出这条带了图；
        //   ② 点「取回」把消息送回输入框时，`cloneImageAttachments(target.images)` 是空的。
        // 真正发给模型的那份在 rawParams.messages 里（图片块还在，出队原样重放），
        // 所以这里补的是「队列项的展示与外带」这条链，不是模型侧。
        const queuedImages =
          typeof lastMsgContent === 'string' || Array.isArray(lastMsgContent)
            ? extractEditableImages(lastMsgContent as string | ContentBlock[])
            : []
        enqueuePendingSessionMessage(
          { text: userText, images: queuedImages, sessionId, rawParams: params },
          sessionId
        )
        return true
      }

      const now = Date.now()

      // Generate runId on the renderer side so we can set streamingMessages

      // BEFORE awaiting the agent/run response. This prevents a race condition

      // where stream events (including loop_end) arrive before streamingMessages

      // is populated, causing handleEnvelope to skip processing and leaving

      // isStreaming stuck forever.

      const runId = `wc-agent-${now}-${Math.random().toString(36).slice(2, 8)}`

      const userMessage: ChatMessage = {

        id: `user_${now}`,

        role: 'user',

        text: userText,

        ...(Array.isArray(userContent) ? { content: userContent as unknown as ContentBlock[] } : {}),

        // 只能在构造期挂：beginUserTurn 经 immer 会深冻结本对象，事后补挂既改不动
        // 也不会随 dbUpsertMessage 落库（sendMessage 只返回 boolean，调用方拿不到 id）。
        ...(params.meta ? { meta: params.meta } : {}),

        createdAt: now

      }

      const assistantMessage: ChatMessage = {

        id: runId,

        role: 'assistant',

        text: '',

        thinking: '',

        isStreaming: true,

        createdAt: now

      }

      writeLog('info', '[sendMessage] userText: ' + userText + ' sessionId: ' + sessionId + ' runId: ' + runId)



      // Add messages to session

      state.beginUserTurn(sessionId, userMessage, assistantMessage, assistantMessage.id)
      // T-496：用户消息 = dsh 的 inbox 插入（composer-plus 的「队列 / 未读」靠它）。
      emitDshAgentInboxInserted({ id: sessionId, messageId: userMessage.id })
      const _afterTurn = get().sessions.find((s) => s.id === sessionId)
      writeLog('info', '[sendMessage] after beginUserTurn: sessionExists=' + (!!_afterTurn) + ' msgCount=' + (_afterTurn?.messages?.length ?? -1) + ' lastMsgId=' + (_afterTurn?.messages?.[_afterTurn.messages.length - 1]?.id ?? 'none'))



      // Persist user message to DB (fire-and-forget)

      // Use the message's index in the session as sortOrder for correct ordering

      const _sessForUserSort = get().sessions.find((s) => s.id === sessionId)

      const _userSortOrder = _sessForUserSort ? _sessForUserSort.messages.findIndex((m) => m.id === userMessage.id) : 0

      void dbUpsertMessage(sessionId, userMessage, Math.max(0, _userSortOrder))
      writeLog('info', '[sendMessage] dbUpsertMessage called for sessionId: ' + sessionId + ' msgId: ' + userMessage.id)



      // Set streamingMessages BEFORE the await so handleEnvelope can process

      // events that arrive while we're waiting for the agent/run response.

      state.setStreamingMessageId(sessionId, runId)



      // Reset agentStore live session — clear leftover tool calls from previous runs

      // and set this session as the active live session for tool call tracking

      const agentStore = useAgentStore.getState()

      agentStore.resetLiveSessionExecution(sessionId)

      agentStore.switchToolCallSession(null, sessionId)



      // Auto-generate title from first user message

      const titleSession = get().sessions.find((s) => s.id === sessionId)

      if (titleSession && titleSession.title === 'New Conversation' && userText) {

        // T-13: userText may carry `<pasted-block>` chips; the title has to read
        // the pasted body, not the tag JSON.
        const cleanUserText = expandPastedBlocks(userText)
          .replace(/<system-remind(?:er)?>[\s\S]*?<\/system-remind(?:er)?>\s*/gi, '')
          .trim()

        const newTitle = cleanUserText.slice(0, 40) + (cleanUserText.length > 40 ? '...' : '')

        const titleNow = Date.now()

        set((state) => {

          const sess = state.sessions.find((s) => s.id === sessionId)

          if (sess) {

            sess.title = newTitle

            sess.updatedAt = titleNow

          }

        })

        // Ensure the session row exists in DB before updating (createSession's

        // dbCreateSession is fire-and-forget; the worker processes requests

        // concurrently, so db/sessions-update could arrive before db/sessions-create)

        await awaitSessionCreated(sessionId)

        await dbUpdateSession(sessionId, { title: newTitle, updatedAt: titleNow })

      }



      try {

        // Pass runId to the worker so it uses ours instead of generating one.
        // Recall tuning rides along from settings (caller params take precedence).

        const recallSettings = useSettingsStore.getState()

        // userMessageText / meta 只服务渲染端（落库文本与气泡摘要），不进 Worker。
        // 未知键虽被 AgentRuntimeTools 忽略，但会经 parameters.Clone() 驻留整个 run。
        const workerParams = { ...params }
        delete workerParams.userMessageText
        delete workerParams.meta
        const capSession = get().sessions.find((item) => item.id === sessionId)

        // sendMessage is the only door to agent/run and it knows the session, so the
        // identity is stamped here instead of being remembered at every send site.
        //
        // Two consumers, and they do not read the same field (S-89):
        //  - `{{sessionId}}` in requestOverrides headers (codex) is resolved by the Worker
        //    from `provider.sessionId` — that is the value stamped just below.
        //  - opencode-go's `x-opencode-session` header is NOT template-driven: the C#
        //    provider composes it from the TOP-LEVEL `sessionId` of the run request
        //    (OpenAIChatHeaders.cs + OpenAIChatProvider.cs). A sidecar request that set
        //    only `provider.sessionId` therefore still reached opencode-go with no session
        //    and came back 400 — which is what S-89 was.
        if (workerParams.provider) {
          workerParams.provider = { ...workerParams.provider, sessionId }
        }

        // 会话级「请求上下文上限」（iter-32 S-84，iter-34 S-107 加全局继承）同样在这里
        // 盖章。优先级：会话设过（且仍适用于当前模型）就用会话的，否则落到全局设置。
        // 上限记着它是在哪个模型上设的，模型换了就作废（老大口径：切换模型时这个值改成
        // 模型的最大上下文，需要重新设置）——注意这条只约束**会话级**，全局值不绑模型。
        // 比对需要「当前模型 id」，而 sendMessage 是唯一通往 agent/run 的门，
        // provider.model 现成 —— 放这里做，六个透传点就不必各自解析一遍模型，也不会
        // 像当年 provider.sessionId 那样只在某条路径上生效。
        workerParams.contextCapTokens = resolveEffectiveContextCapTokens({
          sessionCapTokens: capSession?.contextCapTokens,
          sessionCapModelId: capSession?.contextCapModelId,
          currentModelId:
            typeof workerParams.provider?.model === 'string' ? workerParams.provider.model : null,
          globalCapTokens: recallSettings.contextCapTokens
        })

        // 会话级「压缩阈值」（iter-32 S-85）同款盖章：会话设过就用会话的，否则用全局的。
        // 覆盖的是同一个 run param，所以 Worker 侧一行都不用改 —— 它本来就只读
        // contextCompressionThreshold 这一个值。其余没走 sendMessage 的路径
        // （cron 等）继续用它们自己传的全局值，行为不变。
        workerParams.contextCompressionThreshold = resolveSessionCompressionThreshold(
          capSession?.compressionThreshold,
          recallSettings.contextCompressionThreshold
        )

        // S-236（2026-10-27）：**不再盖 supportsVision**。
        // 原来的盖章链是「按 modelId 在全部 provider 里找第一个同名模型 → 拿它的
        // supportsVision」，跨 provider 串号（同一个 glm-5.3 在四个渠道里标法不一），
        // 于是出现「截图能识图、Read 不能」的自相矛盾现场。
        // 现在这个值不参与任何判断：C# 侧 ToolExecutionContext.SupportsVision 默认 true，
        // 渲染端不传即放行；上游真不支持图像时由 ImageInputErrors 剥图重试（档 2）。

        const result = await window.api.workerRequest<{ started: boolean; runId: string }>(

          'agent/run',

          {
            ...workerParams,
            runId,
            memoryRecallMaxNotes: params.memoryRecallMaxNotes ?? recallSettings.memoryRecallMaxNotes,
            memoryRecallMaxChars: params.memoryRecallMaxChars ?? recallSettings.memoryRecallMaxChars,
            memoryRecallMinScore: params.memoryRecallMinScore ?? recallSettings.memoryRecallMinScore,
            memoryRecallGlobalFallback: params.memoryRecallGlobalFallback ?? recallSettings.memoryRecallGlobalFallback,
            memoryRecallVisibility: params.memoryRecallVisibility ?? recallSettings.memoryRecallVisibility
          }

        )

        if (!result.started) {

          // Worker rejected the run - clear streaming state

          state.setStreamingMessageId(sessionId, null)

          useAgentStore.getState().resetLiveSessionExecution(sessionId)
          useAgentStore.getState().setSessionStatus(sessionId, null)

          state.updateMessage(sessionId, runId, {

            isStreaming: false,

            // The Worker serializes rejections as result.error (the top-level
            // error field is empty here), so surface the real reason. Kept
            // local to this branch on purpose — many other callers rely on
            // result.error being resolved instead of thrown.
            error: (result as { error?: string }).error || 'Agent run was not started'

          })

          return false

        }

        return true

      } catch (err) {

        state.setStreamingMessageId(sessionId, null)

        useAgentStore.getState().resetLiveSessionExecution(sessionId)
        useAgentStore.getState().setSessionStatus(sessionId, null)

        state.updateMessage(sessionId, runId, {

          isStreaming: false,

          error: err instanceof Error ? err.message : String(err)

        })

        return false

      }

    },



    cancelStream: async (targetSessionId?: string) => {

      const get = args[1] as () => ChatStore

      const state = get()

      // RC-2: allow cancelling a specific session's stream; default to the
      // active session so existing callers are unaffected.
      const sessionId = targetSessionId ?? state.activeSessionId
      const runId = sessionId ? state.streamingMessages[sessionId] : null

      // T-684：streamingMessages 已空但 runningSessions / retry 状态还残留时不能静默
      // 早退 —— 那条路径只会让 hasActiveSessionRunForSession 恒为 true（发消息被入队
      // 挡住、「立即插入」也卡死），唯一恢复手段只剩强关重启。真正空闲才保持早退。
      if (!runId) {
        const agentState = useAgentStore.getState()
        const hasResidualRunState = Boolean(
          sessionId &&
            (agentState.runningSessions[sessionId] === 'running' ||
              agentState.runningSessions[sessionId] === 'retrying' ||
              agentState.sessionRequestRetryState[sessionId])
        )
        if (!hasResidualRunState) return
      }

      if (runId && sessionId) {
        try {
          const { pausePendingSessionDispatch } = await import('@renderer/hooks/use-chat-actions')
          pausePendingSessionDispatch(sessionId)
        } catch (err) {
          console.warn('[chat-store] Failed to pause queued messages before cancel:', err)
        }
      }

      if (runId) {
        try {

          // S-309 §4.3：带软超时，worker 卡死时不把「解冻队列」这一步一起拖死。
          await Promise.race([
            window.api.workerRequest('agent/cancel', { runId }),
            new Promise<void>((resolve) => {
              window.setTimeout(resolve, CANCEL_REQUEST_TIMEOUT_MS)
            })
          ])

        } catch {

          // ignore

        }
      }



      if (sessionId) {

        useAgentStore.getState().setSessionRequestRetryState(sessionId, null)
        useAgentStore.getState().setSessionStatus(sessionId, null)

        state.setStreamingMessageId(sessionId, null)

        // Clear agentStore tool calls for this session

        useAgentStore.getState().resetLiveSessionExecution(sessionId)

        if (!runId) {
          // T-684：无 runId 的残留态清理后解冻队列 —— 与有 runId 时「停止完自动续」
          // 对齐，否则清理完状态也还冻在 pause，队列照旧不动。
          try {
            const { resumePendingSessionDispatch } = await import('@renderer/hooks/use-chat-actions')
            resumePendingSessionDispatch(sessionId)
          } catch (err) {
            console.warn('[chat-store] Failed to resume queued messages after stale-run cancel:', err)
          }
        }

      }



      // Mark streaming messages as no longer streaming and persist to DB

      const session = state.sessions.find((s) => s.id === sessionId)

      if (session) {

        for (const msg of session.messages) {

          if (msg.isStreaming) {

            const hasContent = Boolean(

              msg.text ||

              msg.thinking ||

              msg.error ||

              (msg.toolCalls && msg.toolCalls.length > 0) ||

              (msg.segments && msg.segments.length > 0)

            )



            if (hasContent) {

              state.updateMessage(sessionId!, msg.id, {

                isStreaming: false

              })



              // Persist the cancelled message so it survives session reload

              const sortOrder = session.messages.indexOf(msg)

              void dbUpsertMessage(sessionId!, msg, sortOrder)

            } else {

              // Cancelled before any content arrived — drop the empty message

              // instead of rendering a [cancelled] placeholder

              state.removeMessageById(sessionId!, msg.id)

              void dbDeleteMessage(sessionId!, msg.id)

            }

          }

        }

      }

    },



    handleEnvelope: (envelope) => {

      const set = args[0] as typeof args[0]

      const get = args[1] as () => ChatStore

      const state = get()



      // RC-1: the envelope carries its sessionId from the worker — trust it
      // first. The streamingMessages reverse lookup is only a fallback for
      // envelopes whose sessionId is missing (e.g. older protocol), because
      // the lookup drops events for sessions that aren't currently streaming
      // (background sub-agent completions after a reload, etc.).
      let targetSessionId: string | null = (envelope.sessionId ?? '').trim() || null

      if (!targetSessionId) {
        for (const [sid, msgId] of Object.entries(state.streamingMessages)) {
          if (msgId === envelope.runId) {
            targetSessionId = sid
            break
          }
        }
      }

      for (const event of envelope.events) {

        const eventType = (event as { type?: string }).type ?? ''

        // Route goal_progress events to the goal store BEFORE the targetSessionId check
        // because goal_progress events carry their own sessionId in the payload
        // (emitted by GoalOrchestrator with a custom runId, not matching any streaming message).
        if (eventType === 'goal_progress') {
          const gp = event as { goalId?: string; sessionId?: string; objective?: string; eventType?: string; message?: string; status?: string; currentPlanIndex?: number; planCount?: number; completedPlans?: number; timestamp?: number; input?: Record<string, unknown> }
          // All fields are inside the Input JSON (written by EmitGoalEventAsync),
          // not top-level fields of the stream event
          const input = (gp.input ?? {}) as Record<string, unknown>
          const gpSessionId = (gp.sessionId ?? input.sessionId ?? targetSessionId) as string | undefined
          const gpEventType = (gp.eventType ?? input.eventType) as string | undefined
          if (gpSessionId && gpEventType) {
            useGoalStore.getState().applyGoalProgress({
              sessionId: gpSessionId,
              goalId: (gp.goalId ?? input.goalId) as string ?? '',
              objective: (gp.objective ?? input.objective) as string ?? '',
              eventType: gpEventType,
              message: (gp.message ?? input.message) as string ?? '',
              status: (gp.status ?? input.status) as string ?? '',
              runState: (input.runState) as GoalRunState | undefined,
              currentPlanIndex: (gp.currentPlanIndex ?? input.currentPlanIndex) as number ?? 0,
              planCount: (gp.planCount ?? input.planCount) as number ?? 0,
              completedPlans: (gp.completedPlans ?? input.completedPlans) as number ?? 0,
              timestamp: (gp.timestamp ?? input.timestamp) as number ?? Date.now()
            })
          }
          continue
        }

        // goal_activity push events are retired (background-first redesign):
        // the goal panel is a pull-based checker that polls the DB, so the
        // per-tool-call live feed no longer has a consumer.

      if (!targetSessionId) return

        // T-684：事件归属校验 —— 被停止 / 已结束的旧 run 迟到的 request_retry /
        // loop_end / error / delta 不得改到当前 run 的 streamingMessages /
        // runningSessions / sessionRequestRetryState。
        //  - 当前跟踪的 run 与 envelope.runId 不一致：丢该 envelope 的全部事件；
        //  - 当前没有跟踪的 run（streamingMessages 为空）：不设通用守卫，loop_end /
        //    error 仍按原逻辑自愈清理残留状态；
        //  - envelope.runId 缺失（旧式调用 / 测试）：按原逻辑走；
        //  - sub_agent_* 是会话级卡片事件（S-180 / T-654 允许活得比父 run 长），
        //    由 agent-store 按 toolUseId 自行收敛，不按父 run 的 runId 归属丢弃。
        const envelopeRunId = typeof envelope.runId === 'string' ? envelope.runId.trim() : ''
        const currentRunId = state.streamingMessages[targetSessionId] ?? null
        if (
          currentRunId &&
          envelopeRunId &&
          envelopeRunId !== currentRunId &&
          !eventType.startsWith('sub_agent_')
        ) {
          continue
        }

        if (
          eventType === 'context_compression_started' ||
          eventType === 'context_compression_start' ||
          eventType === 'context_compression_delta' ||
          eventType === 'context_compressed'
        ) {
          const compressionEvent = event as {
            type:
              | 'context_compression_started'
              | 'context_compression_start'
              | 'context_compression_delta'
              | 'context_compressed'
            operationId?: string
            text?: string
            originalCount?: number
            newCount?: number
            keptMessageCount?: number
            trigger?: 'auto' | 'manual'
            preTokens?: number
            estimatedNewTokens?: number
            compressionStatus?: 'compressed' | 'skipped' | 'failed' | 'blocked' | 'cancelled'
            summarizerFailed?: boolean
            /** S-269: worker-side fallback reason, mirrored from the stream event. */
            summarizerFailureReason?:
              | 'rate_limited'
              | 'server_error'
              | 'timeout'
              | 'context_overflow'
              | 'empty_output'
              | 'other'
            messagesSummarized?: number
            error?: string
            compactArtifacts?: UnifiedMessage[]
            displayAnchor?: NonNullable<CompressionStatusMeta['displayAnchor']>
          }
          const now = Date.now()
          if (compressionEvent.type === 'context_compression_delta') {
            applyLiveCompressionStreamEvent(targetSessionId, compressionEvent)
            continue
          }
          const isStarted =
            compressionEvent.type === 'context_compression_started' ||
            compressionEvent.type === 'context_compression_start'
          const operationId =
            compressionEvent.operationId ??
            `${envelope.runId}:compression:${compressionEvent.originalCount ?? 'unknown'}`
          const summaryArtifact = compressionEvent.compactArtifacts?.find((artifact) =>
            isCompactSummaryLikeMessage(artifact)
          )
          const summaryText = summaryArtifact
            ? getCompactSummaryDisplayText(summaryArtifact).trim()
            : undefined
          const sessionForCompression = state.sessions.find((session) => session.id === targetSessionId)
          const activeAssistantForCompression = sessionForCompression?.messages.find(
            (message) => message.id === envelope.runId && message.role === 'assistant'
          )
          const isInlineCompression = Boolean(
            activeAssistantForCompression &&
              (compressionEvent.trigger === 'auto' ||
                state.streamingMessages[targetSessionId] === envelope.runId)
          )
          const compressionDisplayAnchor =
            isStarted && isInlineCompression && activeAssistantForCompression
              ? buildCompressionDisplayAnchor(activeAssistantForCompression)
              : undefined
          if (isStarted) {
            applyLiveCompressionStreamEvent(targetSessionId, {
              ...compressionEvent,
              operationId,
              trigger: compressionEvent.trigger,
              displayAnchor: compressionDisplayAnchor
            })
          }
          updateCompressionStatus(
            targetSessionId,
            {
              operationId,
              state: isStarted
                ? 'compressing'
                : (compressionEvent.compressionStatus ?? 'compressed'),
              startedAt: now,
              ...(isStarted ? {} : { completedAt: now }),
              ...(compressionEvent.originalCount !== undefined
                ? { originalCount: compressionEvent.originalCount }
                : {}),
              ...(compressionEvent.keptMessageCount !== undefined
                ? { keptMessageCount: compressionEvent.keptMessageCount }
                : {}),
              ...(compressionEvent.newCount !== undefined
                ? { newCount: compressionEvent.newCount }
                : {}),
              ...(compressionEvent.preTokens !== undefined
                ? { preTokens: compressionEvent.preTokens }
                : {}),
              ...(compressionEvent.trigger ? { trigger: compressionEvent.trigger } : {}),
              ...(compressionEvent.messagesSummarized !== undefined
                ? { messagesSummarized: compressionEvent.messagesSummarized }
                : {}),
              ...(compressionEvent.summarizerFailed ? { summarizerFailed: true } : {}),
              ...(compressionEvent.summarizerFailureReason
                ? { summarizerFailureReason: compressionEvent.summarizerFailureReason }
                : {}),
              ...(compressionEvent.error ? { error: compressionEvent.error } : {}),
              ...(summaryText ? { summaryText } : {}),
              ...(summaryArtifact ? { summaryMessageId: summaryArtifact.id } : {}),
              ...(compressionDisplayAnchor ? { displayAnchor: compressionDisplayAnchor } : {})
            },
            operationId
          )
          // The completion event carries the boundary + summary artifact pair —
          // merge it into the transcript so the chat window keeps the full
          // history and the independent boundary divider.
          if (!isStarted && compressionEvent.compactArtifacts?.length) {
            applyCompactArtifactsToSession(targetSessionId, compressionEvent.compactArtifacts, operationId)
          }
          if (!isStarted) {
            applyLiveCompressionStreamEvent(targetSessionId, {
              ...compressionEvent,
              operationId,
              trigger: compressionEvent.trigger,
              displayAnchor: compressionDisplayAnchor
            })
          }
          if (
            !isStarted &&
            compressionEvent.compressionStatus === 'compressed' &&
            typeof compressionEvent.estimatedNewTokens === 'number'
          ) {
            updateSessionContextTokens(targetSessionId, compressionEvent.estimatedNewTokens)
          }
          continue
        }

        // Route sub-agent events to the agent store's sub-agent handler

        if (eventType.startsWith('sub_agent_')) {

          const subEvent = adaptSubAgentEvent(event)

          if (subEvent) {

            // 后台子 agent 的父 run 可能在它跑完之前就 finalize 了。那种情况下报告只进
            // Worker 侧的通知区，没有任何东西会主动去取 —— 事件本身却照常送到渲染端。
            // 所以在这里挂号：唤醒 hook 会在会话空闲时把报告取回来，让主会话继续跑。
            // 内联子 agent（Goal 编排器内部同步调用）不走这条：它的报告是调用方自己的返回值，不需要唤醒。
            if (subEvent.type === 'sub_agent_end') {
              const sa = useAgentStore.getState().activeSubAgents[subEvent.toolUseId]
              const wakeSessionId = targetSessionId ?? sa?.sessionId ?? null
              if (sa?.isBackground && wakeSessionId) {
                backgroundSubAgentCompletions.emit({
                  sessionId: wakeSessionId,
                  toolUseId: subEvent.toolUseId,
                  subAgentName: subEvent.subAgentName,
                  displayName: sa.displayName ?? subEvent.subAgentName,
                  result: subEvent.result
                })
              }
            }

            useAgentStore.getState().handleSubAgentEvent(subEvent, targetSessionId)

          }

          continue

        }



        if (!isChatStreamEvent(event)) continue



        // Only clear retry state on events that prove the request succeeded:

        // thinking_delta, text_delta, tool_use_streaming_start, tool_call_start.

        // NOT on request_debug (emitted before each retry attempt),

        // iteration_start, message_end, etc. — those can occur during retry

        // sequences and would cause the banner to flicker.

        if (

          event.type === 'thinking_delta' ||

          event.type === 'text_delta' ||

          event.type === 'tool_use_streaming_start' ||

          event.type === 'tool_call_start'

        ) {

          useAgentStore.getState().setSessionRequestRetryState(targetSessionId, null)

        }



        switch (event.type) {

          case 'text_delta': {

            // Queue delta for rAF batch flush instead of immediate set()

            _pendingStreamDeltas.push({

              kind: 'text',

              sessionId: targetSessionId,

              msgId: envelope.runId,

              text: event.text

            })

            _scheduleStreamDeltaFlush()

            break

          }



          case 'iteration_start': {
            // T-681：Worker 在 iteration 起点先 DrainQueuedMessages 把注入消息读进对话，
            // 随后才发这个事件——这一刻才是「立即插入」真正生效的时刻，在这里落定切点。
            // 切点取那一刻宿主 assistant 已有的全部内容（完整块边界），之后的新输出落在下方。
            // T-681：先把上一轮还没冲出去的增量落进内容，再取切点，否则切点会落后一帧。
            flushPendingStreamDeltas()
            const settledAt = Date.now()
            const settled: string[] = []
            set((state) => {
              const session = state.sessions.find((s) => s.id === targetSessionId)
              if (!session) return
              const msg = session.messages.find((m) => m.id === envelope.runId)
              if (msg) {
                msg.currentIteration = event.iteration
                if (!msg.segments) msg.segments = []
              }
              if (!msg || msg.role !== 'assistant') return
              const pending = session.messages.filter(
                (m) =>
                  m.id !== msg.id &&
                  m.meta?.insertedIntoRun?.assistantMessageId === envelope.runId &&
                  m.meta.insertedIntoRun.afterContentBlockCount === undefined
              )
              if (pending.length === 0) return
              const cut = getInsertedRunCut(
                buildChatMessageContent(msg as unknown as Record<string, unknown>)
              )
              for (const inserted of pending) {
                inserted.meta = {
                  ...inserted.meta,
                  insertedIntoRun: { ...inserted.meta!.insertedIntoRun!, ...cut, cutAt: settledAt }
                }
                settled.push(inserted.id)
              }
            })
            for (const id of settled) {
              const session = get().sessions.find((s) => s.id === targetSessionId)
              const inserted = session?.messages.find((m) => m.id === id)
              if (inserted) void dbUpsertMessage(targetSessionId, inserted, 0)
            }
            break
          }



        case 'thinking_delta':

            // Queue delta for rAF batch flush instead of immediate set()

            _pendingStreamDeltas.push({

              kind: 'thinking',

              sessionId: targetSessionId,

              msgId: envelope.runId,

              thinking: event.thinking

            })

            _scheduleStreamDeltaFlush()

            break



          // 正文 / 思考的块边界事件（worker 的 StreamSegmentBoundary）。它们现在的职责只有一条：
          // 宣告思考块结束 —— `thinking_end` / `text_start` 都给本 iteration 的思考段打上
          // completedAt。「段的归并」不再看它们：段的身份是 (iteration, type)，见
          // flushStreamDeltas。`thinking_start` 因此没有对应 case（它只宣告边界，不参与建段）。

          case 'thinking_end': {

            // 思考块结束：给本 iteration 的思考段打完成标记。

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              const msg = session?.messages.find((m) => m.id === envelope.runId)

              if (!msg) return

              closeOpenThinkingSegment(msg, Date.now())

            })

            break

          }



          case 'text_start': {

            // 正文开始 ⇒ 它之前的思考块结束。正文自己按 (iteration, text) 归并
            // （S-133 及其补完），边界事件只负责关思考块，不强制开新正文段。

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              const msg = session?.messages.find((m) => m.id === envelope.runId)

              if (!msg) return

              closeOpenThinkingSegment(msg, Date.now())

            })

            break

          }



          // message_end = one LLM turn finished, but the loop may continue

          // (tool calls → next iteration). Do NOT set isStreaming=false here.

          // Only persist the message and store usage/timing.

          case 'message_end':

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  const completedAt = Date.now()
                  let completedThinking = false
                  const nextSegments = msg.segments?.map((seg) => {
                    if (!completedThinking && seg.type === 'thinking' && !seg.completedAt) {
                      completedThinking = true
                      return { ...seg, completedAt }
                    }
                    return seg
                  })
                  const nextMessage = {
                    ...msg,
                    usage: accumulateUsageSnapshot(msg.usage, event.usage),
                    timing: event.timing,
                    ...(nextSegments ? { segments: nextSegments } : {})
                  }
                  const sessionIndex = state.sessions.indexOf(session)
                  const nextSession = {
                    ...session,
                    messages: session.messages.map((candidate) =>
                      candidate.id === msg.id ? nextMessage : candidate
                    )
                  }

                  // Store session-cumulative cache counters from backend
                  if (event.usage?.sessionCacheHitTokens != null) {
                    nextSession.sessionCacheHit = event.usage.sessionCacheHitTokens
                  }
                  if (event.usage?.sessionCacheMissTokens != null) {
                    nextSession.sessionCacheMiss = event.usage.sessionCacheMissTokens
                  }
                  // Accumulate whole-session usage totals — the status bar reads
                  // baseline + these, so it no longer depends on how many messages
                  // are currently loaded. `event.usage` is this call's delta, the
                  // same value merged into the message above.
                  nextSession.sessionUsageTotals = accumulateUsageSnapshot(
                    nextSession.sessionUsageTotals,
                    event.usage
                  )

                  // isStreaming stays true — loop_end will set it false
                  if (sessionIndex >= 0) {
                    const nextSessions = [...state.sessions]
                    nextSessions[sessionIndex] = nextSession
                    state.sessions = nextSessions
                  }

                }

              }

            })

            // Persist assistant message to DB

            {

              const sess = get().sessions.find((s) => s.id === targetSessionId)

              const msg = sess?.messages.find((m) => m.id === envelope.runId)

              if (msg) {

                const sortOrder = sess ? sess.messages.indexOf(msg) : 0

                void dbUpsertMessage(targetSessionId, msg, sortOrder)

              }

            }

            break



          case 'text_phase': {

            // Mark the current assistant message as 'pre-tool' phase.

            // The text was generated before tool execution — it's planning/intent,

            // not final conclusions. UI will render it with visual distinction.

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  msg.preToolPhase = true

                }

              }

            })

            break

          }



          case 'iteration_end': {

            // One iteration of the agent loop finished (e.g., after tool calls).

            // In wishful-claw, tool calls and results live in the same assistant message's

            // toolCalls array — no need to insert separate tool_result user messages.

            // The next iteration's thinking_delta will start a new thinking paragraph

            // naturally since it appends to the same message.

            break

          }



          case 'thinking_encrypted': {

            // Encrypted thinking content — store as a marker on the message.

            // Currently we don't decrypt, just note its presence.

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  msg.thinkingEncrypted = true

                }

              }

            })

            break

          }



          case 'tool_use_streaming_start': {

            // Tool use is being streamed by the LLM \u2014 show card with 'streaming' status

            useAgentStore.getState().addToolCall({

              id: event.toolCallId,

              name: event.toolName,

              input: {},

              status: 'streaming',

              requiresApproval: false,

            }, targetSessionId)

            // Also add a placeholder toolCall to ChatMessage so it renders as a tool_use block

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  if (!msg.toolCalls) msg.toolCalls = []

                  if (!msg.toolCalls.find((t) => t.id === event.toolCallId)) {

                    msg.toolCalls.push({

                      id: event.toolCallId,

                      name: event.toolName,

                      input: {},

                      status: 'running'

                    })

                  }

                  // Add to segments for temporal ordering

                  if (!msg.segments) msg.segments = []

                  if (!msg.currentIteration) msg.currentIteration = 1

                  // Mark the last thinking segment as completed when tool use starts

                  const lastSegForTool = msg.segments[msg.segments.length - 1]

                  if (lastSegForTool && lastSegForTool.type === 'thinking' && !lastSegForTool.completedAt) {

                    lastSegForTool.completedAt = Date.now()

                  }

                  if (!msg.segments.find((s) => s.type === 'tool_use' && s.toolCallId === event.toolCallId)) {

                    insertSegment(msg.segments, {

                      type: 'tool_use',

                      iteration: msg.currentIteration,

                      toolCallId: event.toolCallId,

                      toolName: event.toolName,

                      input: {},

                      status: 'running'

                    })

                  }

                }

              }

            })

            break

          }



          case 'tool_use_args_delta': {

            // Ignore partial args — wait for tool_use_generated with full input.

            // Per-delta updates cause excessive re-renders and visual flicker

            // when multiple tools stream concurrently.

            break

          }



          case 'tool_use_generated': {

            // LLM finished emitting tool args \u2014 update with full input, switch to 'running'

            const tuBlock = event.toolUseBlock

            if (tuBlock) {

              useAgentStore.getState().updateToolCall(tuBlock.id, {

                name: tuBlock.name,

                input: tuBlock.input ?? {},

                status: 'running',

                startedAt: Date.now(),

              }, targetSessionId)

              // Update ChatMessage toolCalls and segments too

              set((state) => {

                const session = state.sessions.find((s) => s.id === targetSessionId)

                if (session) {

                  const msg = session.messages.find((m) => m.id === envelope.runId)

                  if (msg) {

                    if (msg.toolCalls) {

                      const tc = msg.toolCalls.find((t) => t.id === tuBlock.id)

                      if (tc) {

                        tc.input = tuBlock.input ?? {}

                        tc.status = 'running'

                      }

                    }

                    if (msg.segments) {

                      const seg = msg.segments.find((s) => s.type === 'tool_use' && s.toolCallId === tuBlock.id)

                      if (seg) {

                        seg.input = tuBlock.input ?? {}

                        seg.status = 'running'

                        seg.startedAt = Date.now()

                      }

                    }

                  }

                }

              })

            }

            break

          }



          case 'tool_call_start': {

            // Worker started executing the tool

            useAgentStore.getState().addToolCall({

              ...event.toolCall,

              status: 'running',

              requiresApproval: false

            }, targetSessionId)

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  if (!msg.toolCalls) msg.toolCalls = []

                  // Update existing or add new

                  const existing = msg.toolCalls.find((t) => t.id === event.toolCall.id)

                  if (existing) {

                    // use_capability proxy: streaming_start arrived with the raw
                    // LLM tool name; tool_call_start carries the rewritten real
                    // tool name, so keep it in sync.
                    existing.name = event.toolCall.name

                    existing.input = event.toolCall.input

                    existing.status = 'running'

                    existing.startedAt = event.toolCall.startedAt

                  } else {

                    msg.toolCalls.push({

                      id: event.toolCall.id,

                      name: event.toolCall.name,

                      input: event.toolCall.input,

                      status: 'running',

                      startedAt: event.toolCall.startedAt

                    })

                  }

                  // Update segments

                  if (!msg.segments) msg.segments = []

                  if (!msg.currentIteration) msg.currentIteration = 1

                  const seg = msg.segments.find((s) => s.type === 'tool_use' && s.toolCallId === event.toolCall.id)

                  if (seg) {

                    // Keep display name in sync (use_capability proxy rewrite)
                    seg.toolName = event.toolCall.name

                    seg.input = event.toolCall.input

                    seg.status = 'running'

                    seg.startedAt = event.toolCall.startedAt

                  } else {

                    insertSegment(msg.segments, {

                      type: 'tool_use',

                      iteration: msg.currentIteration,

                      toolCallId: event.toolCall.id,

                      toolName: event.toolCall.name,

                      input: event.toolCall.input,

                      status: 'running',

                      startedAt: event.toolCall.startedAt

                    })

                  }

                }

              }

            })

            break

          }



          case 'tool_call_result': {

            const resultStatus = event.toolCall.status === 'error' ? 'error' : 'completed'

            // S-247：worker 推的 `output` 里，截图工具的 image 块带着**完整 base64**
            // （一张 2520x1680 的 PNG ≈ 670 KB 字符串）。worker 侧必须留着给模型看图，
            // 但渲染层不需要 —— 落盘后 `filePath` 就在同一个 source 里，`oc-media://` 直接
            // 能加载。以前这份 base64 原样进了 store，于是它同时挂在这条消息的
            // `toolCalls` 和 `segments` 两处，并且 `DesktopActionToolCard` 的 useMemo 每次
            // 依赖变化都要对它 `JSON.parse` 一遍。
            // 这里剥一次、三处赋值共用 —— 后面三处原本都指向同一个字符串，剥完一起变瘦。
            const strippedOutput = stripImagePayloads(event.toolCall.output)

            useAgentStore.getState().updateToolCall(event.toolCall.id, {

              status: resultStatus,

              output: strippedOutput,

              error: event.toolCall.error,

              completedAt: event.toolCall.completedAt

            }, targetSessionId)

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  if (msg.toolCalls) {

                    const tc = msg.toolCalls.find((t) => t.id === event.toolCall.id)

                    if (tc) {

                      tc.status = resultStatus

                      tc.output = strippedOutput

                      tc.error = event.toolCall.error

                      tc.completedAt = event.toolCall.completedAt

                    }

                  }

                  if (msg.segments) {

                    const seg = msg.segments.find((s) => s.type === 'tool_use' && s.toolCallId === event.toolCall.id)

                    if (seg) {

                      seg.status = resultStatus

                      seg.output = strippedOutput

                      seg.error = event.toolCall.error

                      seg.completedAt = event.toolCall.completedAt

                    }

                  }

                }

              }

            })

            // Persist immediately at the tool-completion boundary so finished
            // results (success/error/cancelled/approval-rejected/skipped all
            // flow through tool_call_result) survive a Renderer/Worker crash
            // before the message_end/loop_end flush. Upsert keyed by the stable
            // message id (runId) keeps duplicate events and concurrent tools
            // idempotent — later writes carry the superset of earlier results.

            {

              const sess = get().sessions.find((s) => s.id === targetSessionId)

              const msg = sess?.messages.find((m) => m.id === envelope.runId)

              if (msg) {

                const sortOrder = sess ? sess.messages.indexOf(msg) : 0

                void dbUpsertMessage(targetSessionId, msg, sortOrder)

              }

            }

            // Refresh the session-scoped task store from DB when a task tool
            // finishes (foreground session only — background sessions keep
            // their cache and avoid stealing the visible task list).
            if (
              resultStatus === 'completed' &&
              NATIVE_TASK_TOOL_NAMES.has(event.toolCall.name) &&
              get().activeSessionId === targetSessionId
            ) {
              void import('@renderer/stores/task-store')
                .then(({ useTaskStore }) => {
                  void useTaskStore.getState().loadTasksForSession(targetSessionId)
                })
                .catch((err) => {
                  console.warn('[chat-store] Failed to refresh session tasks:', err)
                })
            }

            break

          }



          // loop_end = entire agent loop finished, now we can stop streaming

          case 'loop_end':

            // Request completed successfully — clear retry state

            useAgentStore.getState().setSessionRequestRetryState(targetSessionId, null)
            useAgentStore.getState().setSessionStatus(targetSessionId, null)

            // Terminal fallback for the live compression card: compression is
            // awaited inside the loop, so by loop_end it either finished
            // (context_compressed already cleared it) or was aborted without a
            // completion event — dropping it here prevents a permanently stuck
            // card above the input area.
            useLiveCompressionStore.getState().clear(targetSessionId)

            // Flush any pending stream deltas before clearing streaming state

            flushPendingStreamDeltas()

            // Move any remaining pending tool calls to executed in agentStore

            {

              const agentState = useAgentStore.getState()

              for (const tc of agentState.pendingToolCalls) {

                agentState.updateToolCall(tc.id, { status: 'completed' }, targetSessionId)

              }

            }

            // T-681：本轮结束时仍在 pending 的插入回显（没等到下一个 iteration 起点）
            const settledInsertedIds: string[] = []

            set((state) => {

              delete state.streamingMessages[targetSessionId]

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                // loop_end 是「这一轮真正跑完」的时刻。把完成时间回写进内存副本，
                // 聊天窗才能显示「结束时间」而不是「开始时间」——DB 的 updated_at
                // 由 worker 时钟在 upsert 时单独盖章，但那份值从不回流到内存，
                // 不重启应用就永远拿不到（iter-29 遗留的 live 消息 fallback）。
                const finishedAt = Date.now()

                // S-210：结束原因是**数据**，跟着这一轮的消息落库。渲染端只照实显示；
                // 不带这一笔，重载后就没法说清这轮到底是用户按了停止、网络断了，
                // 还是到了迭代上限。老消息没有这个字段 = 不知道，不编。
                const runEnd: MessageRunEndMeta = {
                  reason: event.reason ?? 'completed',
                  ...(event.errorType ? { errorType: event.errorType } : {}),
                  ...(typeof event.statusCode === 'number' ? { statusCode: event.statusCode } : {}),
                  // S-299：撞上限时要说清跑了几轮、跑了多久、卡在哪个工具上。
                  // worker 只在 loop_end 带这三个值，缺失就不写 —— 老消息 / 其它出口
                  // 拿不到数据时保持「不知道」，渲染端按无数据兜底。
                  ...(typeof event.iteration === 'number' ? { iterations: event.iteration } : {}),
                  ...(typeof event.elapsedMs === 'number' ? { elapsedMs: event.elapsedMs } : {}),
                  ...(event.toolName ? { lastTool: event.toolName } : {}),
                  at: finishedAt
                }

                const targetMessage = session.messages.find((m) => m.id === envelope.runId)

                if (targetMessage && targetMessage.role === 'assistant') {

                  targetMessage.meta = { ...(targetMessage.meta ?? {}), runEnd }

                  // T-681：这一轮结束了（停止 / 到上限 / 正常完）还没等到 iteration_start 的
                  // 插入回显就按「宿主内容末尾」落定，退化为整条 assistant 之后的普通时间顺序。
                  const endCut = getInsertedRunCut(
                    buildChatMessageContent(targetMessage as unknown as Record<string, unknown>)
                  )
                  for (const inserted of session.messages) {
                    const anchor = inserted.meta?.insertedIntoRun
                    if (!anchor || anchor.assistantMessageId !== envelope.runId) continue
                    if (anchor.afterContentBlockCount !== undefined) continue
                    inserted.meta = {
                      ...inserted.meta,
                      insertedIntoRun: { ...anchor, ...endCut, cutAt: finishedAt }
                    }
                    settledInsertedIds.push(inserted.id)
                  }

                }

                // T-394 刀 F：不管上面有没有命中那条消息，都要给会话盖一笔 —— 插件读它是
                // “上一轮被中止了吗”，与消息 id 对不对得上无关。
                state.lastRunEnds[targetSessionId] = runEnd

                for (const msg of session.messages) {

                  if (msg.isStreaming) {

                    msg.isStreaming = false

                    if (msg.role === 'assistant') msg.updatedAt = finishedAt

                  }

                }

              }

            })

            // Final persist after loop ends

            {

              const sess = get().sessions.find((s) => s.id === targetSessionId)

              const msg = sess?.messages.find((m) => m.id === envelope.runId)

              if (msg) {

                const sortOrder = sess ? sess.messages.indexOf(msg) : 0

                void dbUpsertMessage(targetSessionId, msg, sortOrder)

              }

              for (const id of settledInsertedIds) {

                const inserted = sess?.messages.find((m) => m.id === id)

                if (inserted) void dbUpsertMessage(targetSessionId, inserted, 0)

              }

            }

            // Desktop notification: only if the window is NOT focused
            // (user is away from the app). Skip if user is actively chatting.
            if (!document.hasFocus() && document.visibilityState !== 'visible') {
              const sess = get().sessions.find((s) => s.id === targetSessionId)
              let notifyBody = '工作已完成。'
              if (sess) {
                for (let i = sess.messages.length - 1; i >= 0; i -= 1) {
                  const m = sess.messages[i]
                  if (m.role === 'assistant' && m.content) {
                    const text = typeof m.content === 'string'
                      ? m.content
                      : Array.isArray(m.content)
                        ? m.content
                            .filter((b) => b.type === 'text')
                            .map((b) => ('text' in b ? b.text ?? '' : ''))
                            .join('')
                        : ''
                    const trimmed = text.trim()
                    if (trimmed) {
                      notifyBody = trimmed.length > 200 ? trimmed.slice(0, 200) + '…' : trimmed
                      break
                    }
                  }
                }
              }
              const reason = event.reason ?? 'completed'
              const notifyTitle = reason === 'completed' ? '任务完成'
                : reason === 'max_iterations' ? '达到迭代上限'
                : reason === 'user_cancelled' ? '任务已中止'
                : reason === 'aborted' ? '任务已中断'
                : reason === 'error' ? '任务出错'
                : `任务停止: ${reason}`
              void ipcClient.invoke('notification:show', {
                title: notifyTitle,
                body: notifyBody,
                type: reason === 'completed' ? 'success' : 'info'
              }).catch(() => {
                // Notification failure is non-critical
              })
            }

            // S-210：user_cancelled 也是「被中止的那一轮」—— 用户按停止同样要先冻队列，
            // 等停止按钮自己的自动续来放行；漏掉它会让队列直接往下派发。
            if (
              event.reason === 'aborted' ||
              event.reason === 'user_cancelled' ||
              event.reason === 'error'
            ) {
              void import('@renderer/hooks/use-chat-actions')
                // S-202：这一轮是被中止的，它的收尾补冻会落在停止按钮的自动续 / PM 的
                // resume_session_queue 之后，所以走 interruptedLoop 那条「显式放行优先」的路。
                //
                // 但放行意图还在（尚未兑现）时不能只补冻 —— 那是「放行时这一轮还没收敛、
                // 派发被它挡下」的处境，队列正等着有人推一把。这里必须补一次派发，否则
                // 队列就停在这儿没人管了（resume 时 run 还在跑的话，它自己不会派发）。
                .then(
                  ({
                    dispatchQueuedMessageWithReplay,
                    pausePendingSessionDispatch,
                    isDispatchExplicitlyResumed
                  }) => {
                    if (isDispatchExplicitlyResumed(targetSessionId)) {
                      // 放行意图还没兑现（放行时这一轮尚未收敛、派发被它挡下）—— 这次收尾
                      // 要负责把队列推出去，而且要带重放：收尾事件一轮不止一条，推一次
                      // 很可能被后到的那条重新冻上。
                      void dispatchQueuedMessageWithReplay(targetSessionId)
                      return
                    }
                    pausePendingSessionDispatch(targetSessionId, { interruptedLoop: true })
                  }
                )
                .catch((err) => {
                  console.warn('[chat-store] Failed to settle queued messages after interrupted loop:', err)
                })
            } else {
              void import('@renderer/hooks/use-chat-actions')
                .then(({ dispatchNextQueuedMessageForSession }) => {
                  dispatchNextQueuedMessageForSession(targetSessionId, false)
                })
                .catch((err) => {
                  console.warn('[chat-store] Failed to dispatch queued message after loop end:', err)
                })
            }

            // T-706：一轮真正跑完后触发普通记忆自动抽取（写 memory_entries，不写 MEMORY.md）。
            // 被中止 / 出错的轮次不抽；异步执行，不阻塞 loop_end 收尾。
            if ((event.reason ?? 'completed') === 'completed' || event.reason === 'max_iterations') {
              void import('@renderer/lib/agent/memory-auto-extract')
                .then(({ scheduleMemoryAutoExtraction }) => scheduleMemoryAutoExtraction(targetSessionId))
                .catch((err) => {
                  console.warn('[chat-store] Failed to schedule memory auto extraction:', err)
                })
            }

            break



          case 'request_retry': {

            // T-684：只有当前跟踪的 run 才接受重试状态。没有跟踪中的 run
            //（streamingMessages 已清）或不属于它的 request_retry 丢弃 ——
            //旧 run 不会再送来配对的 loop_end / error，置上 'retrying' 就把
            //会话永久钉成「有活跃 run」。envelope.runId 缺失的旧式调用按原逻辑走。
            if (envelopeRunId && currentRunId !== envelopeRunId) break

            useAgentStore.getState().setSessionRequestRetryState(targetSessionId, {

              attempt: event.attempt,

              maxAttempts: event.maxAttempts,

              delayMs: event.delayMs,

              statusCode: event.statusCode,

              reason: event.reason

            })

            break

          }

          case 'image_input_unsupported': {
            // S-236 档 2：上游明确拒了图像输入，Worker 已剥图重发。旧版这里是静默
            // 不附图，用户看不出少给了东西 —— 这条提示就是补上那点静默。
            // `id` 让同一会话的重复提示合并，不刷屏。
            toast.warning(i18n.t('chat:assistantMessage.imageInputUnsupported'), {
              description: i18n.t('chat:assistantMessage.imageInputUnsupportedDetail'),
              id: `image-input-unsupported:${targetSessionId}`
            })
            break
          }

          case 'provider_request_rejected': {
            // S-262：认不出原因的 HTTP 400。Worker 已把本轮最后一条工具结果换成拒绝说明
            // 并重发 —— 会话没有断，模型也知道自己上一步被拒了。
            //
            // 这条提示的作用是让用户知道「刚才那一下不是白挨的」：为什么慢了一拍、
            // 为什么模型换了个工具。同一会话合并，避免多轮连撞时刷屏。
            toast.warning(i18n.t('chat:assistantMessage.providerRequestRejected'), {
              description: i18n.t('chat:assistantMessage.providerRequestRejectedDetail'),
              id: `provider-request-rejected:${targetSessionId}`
            })
            break
          }



          case 'request_debug': {

            if (event.debugInfo) {

              setLastDebugInfo(envelope.runId, event.debugInfo)

              set((state) => {

                const session = state.sessions.find((s) => s.id === targetSessionId)

                if (session) {

                  const msg = session.messages.find((m) => m.id === envelope.runId)

                  if (msg) {

                    msg.debugInfo = event.debugInfo

                  }

                }

              })

            }

            break

          }



          case 'memory_recall': {

            const recallReason = event.reason ?? 'no_match'

            const recallHits = event.recallHits ?? []

            set((state) => {

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                const msg = session.messages.find((m) => m.id === envelope.runId)

                if (msg) {

                  msg.memoryRecall = { reason: recallReason, hits: recallHits }

                }

              }

            })

            break

          }



          case 'error':

            // Request failed — clear retry state

            useAgentStore.getState().setSessionRequestRetryState(targetSessionId, null)
            useAgentStore.getState().setSessionStatus(targetSessionId, null)

            // Same terminal fallback as loop_end — a failed run must not leave
            // the live compression card pinned above the input area.
            useLiveCompressionStore.getState().clear(targetSessionId)

            // Flush any pending stream deltas before clearing streaming state

            flushPendingStreamDeltas()

            // Clear agentStore pending tool calls on error

            useAgentStore.getState().resetLiveSessionExecution(targetSessionId)

            // iter-29 (S-21): a quota failure in an `auto` session is taken over instead
            // of reported — the provider is switched and the turn is resumed with
            // "继续推进". Decided BEFORE the state update so the error card is never
            // written in the first place; if the handover is abandoned a moment later
            // (user switched the model, session deleted) the card is put back.
            const quotaTakenOver = tryTakeOverQuotaFailure({
              sessionId: targetSessionId,
              runId: envelope.runId,
              errorMessage: event.message,
              errorType: event.errorType,
              statusCode: event.statusCode
            })

            set((state) => {

              delete state.streamingMessages[targetSessionId]

              const session = state.sessions.find((s) => s.id === targetSessionId)

              if (session) {

                // RC-3: clear the streaming flag on ALL messages of the
                // session (not just the runId match) so a stale stream state
                // can't survive when the errored message was already dropped
                // (e.g. after a reload).
                // 与 loop_end 同理：出错也是这一轮的结束时刻，时间戳该显示结束时间。
                const finishedAt = Date.now()

                for (const msg of session.messages) {

                  if (msg.isStreaming) {

                    msg.isStreaming = false

                    if (msg.role === 'assistant') msg.updatedAt = finishedAt

                    if (msg.id === envelope.runId && !quotaTakenOver) {

                      msg.error = event.message

                    }

                  }

                }

                const errored = session.messages.find((m) => m.id === envelope.runId)

                if (errored && !errored.error && !quotaTakenOver) {

                  errored.error = event.message

                }

              }

            })

            void import('@renderer/hooks/use-chat-actions')
              // S-202 补：与上面的 loop_end(aborted/error) 同理 —— `error` 也是这一轮的
              // **收尾事件**，同样经 IPC 异步到达，同样可能落在停止按钮的自动续 / PM 的
              // resume_session_queue **之后**。收尾逻辑与那里保持一致：有放行意图就补派发，
              // 没有才补冻。
              .then(
                ({
                  dispatchQueuedMessageWithReplay,
                  pausePendingSessionDispatch,
                  isDispatchExplicitlyResumed
                }) => {
                  if (isDispatchExplicitlyResumed(targetSessionId)) {
                    void dispatchQueuedMessageWithReplay(targetSessionId)
                    return
                  }
                  pausePendingSessionDispatch(targetSessionId, { interruptedLoop: true })
                }
              )
              .catch((err) => {
                console.warn('[chat-store] Failed to settle queued messages after run error:', err)
              })

            break

        }

      }

    }

  }))

)



// ─── Compression artifacts (Plan 23-3 step 9) ───

function artifactToChatMessage(artifact: UnifiedMessage): ChatMessage {
  const text = typeof artifact.content === 'string' ? artifact.content : ''
  return {
    id: artifact.id,
    role: artifact.role === 'tool' ? 'system' : artifact.role,
    text,
    content: artifact.content,
    createdAt: artifact.createdAt,
    ...(artifact.meta ? { meta: artifact.meta } : {})
  }
}

function chatMessageToUnifiedMessage(message: ChatMessage): UnifiedMessage {
  return {
    id: message.id,
    role: message.role,
    content: message.content ?? message.text,
    createdAt: message.createdAt,
    ...(message.meta ? { meta: message.meta } : {})
  }
}

function buildCompressionDisplayAnchor(
  assistantMessage: ChatMessage
): NonNullable<CompressionStatusMeta['displayAnchor']> {
  // Live runs stream into segments/toolCalls; only the derived block list
  // matches the indexes the message list splits on.
  const position = getRenderedBlockPosition(
    buildChatMessageContent(assistantMessage as unknown as Record<string, unknown>)
  )

  return {
    assistantMessageId: assistantMessage.id,
    ...position
  }
}

/**
 * Track compression progress without adding a synthetic transcript message.
 * Completed compression is represented by its persisted compact artifacts; live
 * presentation remains the responsibility of the automatic/manual caller.
 */
export function updateCompressionStatus(
  _sessionId: string,
  meta: CompressionStatusMeta,
  operationId: string
): void {
  trackCompressionStatus({
    ...meta,
    operationId
  })
}

/**
 * The DB orders messages by (created_at, sort_order). Freshly merged artifacts
 * carry "now" timestamps, which would push them to the end of the transcript
 * on reload — relocate them just before the preserved-tail head so the boundary
 * stays at the compression point.
 */
function withCompactSummaryDisplayAnchor(
  summary: ChatMessage,
  currentMessages: ChatMessage[],
  boundaryMessage: ChatMessage,
  displayAnchor?: NonNullable<CompressionStatusMeta['displayAnchor']>,
  operationId?: string
): ChatMessage {
  const existing = summary.meta?.compactSummary
  if (existing?.displayAnchor?.assistantMessageId) {
    if (!operationId || existing.operationId === operationId) return summary
    return {
      ...summary,
      meta: {
        ...(summary.meta ?? {}),
        compactSummary: { ...existing, operationId }
      }
    }
  }
  // Manual cuts fold through the end of the conversation, so the summary belongs
  // at the transcript tail — exactly where the live compression card sat. The
  // recomputed inline anchor below would yank the divider back into the middle of
  // the history and make it jump on completion.
  if (boundaryMessage.meta?.compactBoundary?.trigger === 'manual') {
    return summary
  }
  if (displayAnchor?.assistantMessageId) {
    return {
      ...summary,
      meta: {
        ...(summary.meta ?? {}),
        compactSummary: {
          messagesSummarized: existing?.messagesSummarized ??
            (boundaryMessage.meta?.compactBoundary?.messagesSummarized ?? 0),
          recentMessagesPreserved: existing?.recentMessagesPreserved ?? false,
          ...existing,
          ...(operationId ? { operationId } : {}),
          displayAnchor
        }
      }
    }
  }

  const preservedHeadId = boundaryMessage.meta?.compactBoundary?.preservedSegment?.headId
  const compactMessages = currentMessages.filter(
    (message) => !isCompactSummaryLikeMessage(chatMessageToUnifiedMessage(message))
  )
  const preservedHeadIndex = preservedHeadId
    ? compactMessages.findIndex((message) => message.id === preservedHeadId)
    : -1
  const assistantMessage = compactMessages
    .slice(0, preservedHeadIndex >= 0 ? preservedHeadIndex : compactMessages.length)
    .reverse()
    .find((message) => message.role === 'assistant')
    ?? [...compactMessages].reverse().find((message) => message.role === 'assistant')

  if (!assistantMessage) {
    if (!operationId || existing?.operationId === operationId) return summary
    return {
      ...summary,
      meta: {
        ...(summary.meta ?? {}),
        compactSummary: {
          messagesSummarized: existing?.messagesSummarized ??
            (boundaryMessage.meta?.compactBoundary?.messagesSummarized ?? 0),
          recentMessagesPreserved: existing?.recentMessagesPreserved ?? false,
          ...existing,
          operationId
        }
      }
    }
  }

  const position = getRenderedBlockPosition(
    buildChatMessageContent(assistantMessage as unknown as Record<string, unknown>)
  )

  return {
    ...summary,
    meta: {
      ...(summary.meta ?? {}),
      compactSummary: {
        messagesSummarized: existing?.messagesSummarized ??
          (boundaryMessage.meta?.compactBoundary?.messagesSummarized ?? 0),
        recentMessagesPreserved: existing?.recentMessagesPreserved ?? false,
        ...existing,
        ...(operationId ? { operationId } : {}),
        displayAnchor: {
          assistantMessageId: assistantMessage.id,
          ...position
        }
      }
    }
  }
}

function adjustCompactArtifactTimestamps(messages: ChatMessage[], boundaryIndex: number): void {
  const summaryIndex = boundaryIndex + 1
  if (summaryIndex >= messages.length) return
  const prev = messages[boundaryIndex - 1]
  const next = messages[summaryIndex + 1]
  if (!next) return // appended at the end — fresh timestamps are already correct
  const boundary = messages[boundaryIndex]
  const summary = messages[summaryIndex]
  // 下面要把 createdAt 改写成「归属位置」上的时刻（重载后排序才不会把工件推到末尾），
  // 此刻它还是真实落刀时刻 —— 先另存进 meta，渲染层排段起点时优先用它。
  const cutAt = Math.max(boundary.createdAt, summary.createdAt)
  const lower = prev ? prev.createdAt : 0
  const upper = next.createdAt
  if (upper - lower >= 3) {
    boundary.createdAt = upper - 2
    summary.createdAt = upper - 1
  } else if (prev) {
    // No millisecond room — share the predecessor's timestamp; the artifacts'
    // sort_order (their transcript index) is higher than the predecessor's
    // upsert index, so the tiebreak still lands them after it.
    boundary.createdAt = prev.createdAt
    summary.createdAt = prev.createdAt
  }
  if (cutAt > 0) {
    const boundaryMeta = boundary.meta?.compactBoundary
    if (boundaryMeta) {
      boundary.meta = { ...boundary.meta, compactBoundary: { ...boundaryMeta, cutAt } }
    }
    const summaryMeta = summary.meta?.compactSummary
    if (summaryMeta) {
      summary.meta = { ...summary.meta, compactSummary: { ...summaryMeta, cutAt } }
    }
  }
}

/**
 * Merge the boundary + summary artifact pair emitted by a completed compression
 * into the session transcript — the full history stays visible, the pair marks
 * where the model context switched to the compressed view — and persist both
 * messages so reloads render the same summary card.
 */
export function applyCompactArtifactsToSession(
  sessionId: string,
  artifacts: UnifiedMessage[],
  operationId?: string
): void {
  const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
  if (!session) return
  const rawArtifactMessages = artifacts.map(artifactToChatMessage)
  const boundaryMessage = rawArtifactMessages.find((message) =>
    isCompactBoundaryMessage(chatMessageToUnifiedMessage(message))
  )
  const summaryMessage = rawArtifactMessages.find((message) =>
    isCompactSummaryLikeMessage(chatMessageToUnifiedMessage(message))
  )
  if (!boundaryMessage || !summaryMessage) return
  const artifactMessages = rawArtifactMessages.map((message) =>
    message.id === summaryMessage.id
      ? withCompactSummaryDisplayAnchor(
          message,
          session.messages,
          boundaryMessage,
          getCompressionStatus(operationId)?.displayAnchor,
          operationId
        )
      : message
  )
  const boundaryId = boundaryMessage.id
  const isNewBoundary = !session.messages.some((m) => m.id === boundaryId)
  const merged = mergeCompressedMessagesKeepHistory(
    session.messages as unknown as UnifiedMessage[],
    artifactMessages as unknown as UnifiedMessage[]
  )
  if (!merged) return
  const mergedMessages = merged as unknown as ChatMessage[]
  if (isNewBoundary) {
    const boundaryIndex = mergedMessages.findIndex((m) => m.id === boundaryId)
    if (boundaryIndex >= 0) {
      adjustCompactArtifactTimestamps(mergedMessages, boundaryIndex)
    }
  }
  const now = Date.now()
  useChatStore.setState((state) => {
    const target = state.sessions.find((s) => s.id === sessionId)
    if (!target) return
    target.messages = mergedMessages
    target.messageCount = mergedMessages.length
    target.messagesLoaded = true
    target.isRuntimeResident = true
    target.updatedAt = now
  })
  const updated = useChatStore.getState().sessions.find((s) => s.id === sessionId)
  if (!updated) return
  for (const artifact of artifactMessages) {
    const index = updated.messages.findIndex((m) => m.id === artifact.id)
    if (index >= 0) {
      void dbUpsertMessage(sessionId, updated.messages[index], index)
    }
  }
}

/**
 * Refresh the contextTokens estimate on the last usage-bearing message so the
 * ContextRing updates immediately after a manual compression — that path emits
 * no message_end event, which is the only other writer of usage.contextTokens.
 * Persists the patched message so reloads keep the refreshed estimate.
 */
export function updateSessionContextTokens(
  sessionId: string,
  contextTokens: number
): void {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return
  const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
  if (!session) return
  const messages = session.messages
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message?.usage) continue
    if ((message.usage.contextTokens ?? 0) === contextTokens) return
    const updatedMessage = {
      ...message,
      usage: { ...message.usage, contextTokens }
    }
    const nextMessages = [...messages]
    nextMessages[index] = updatedMessage
    useChatStore.setState((state) => {
      const target = state.sessions.find((candidate) => candidate.id === sessionId)
      if (!target) return
      target.messages = nextMessages
    })
    void dbUpsertMessage(sessionId, updatedMessage, index)
    return
  }
}



// Start the stream receiver

installGoalSyncListener()

// Manual-compression summary deltas: the worker emits request-scoped
// "agent/compression-delta" events that the main process relays on
// 'agent:compression-delta'. Append them to the live card's draft — the
// session filter happens in the store (the card is keyed by sessionId).
ipcClient.on(IPC.AGENT_COMPRESSION_DELTA, (...args: unknown[]) => {
  const payload = args[0] as
    | { sessionId?: string; text?: string }
    | undefined
  if (!payload?.sessionId || typeof payload.text !== 'string' || !payload.text) return
  const state = useLiveCompressionStore.getState()
  // No live card for this session means the compression already finished or the
  // window reloaded mid-flight — dropping the chunk is correct there.
  if (!state.bySessionId[payload.sessionId]) return
  state.appendDraft(payload.sessionId, payload.text)
})

getAgentStreamReceiver().start((envelope) => {

  useChatStore.getState().handleEnvelope(envelope)

})



// ─── rAF delta flush (wired after store creation to avoid TDZ) ───



// S-142: close the thinking segment that is still open. Driven by the explicit
// `thinking_end` / `text_start` boundaries — previously a thinking segment only
// got its `completedAt` when a text delta happened to land in the same flush
// window, and the check only ever looked at the segment at the tail of the list.

// 段的落位规则（`insertSegment` / `findSegmentSlot` / `closeThinkingSegmentOfIteration`）
// 抽在 ./stream-segments 里 —— 纯函数、可单测（tests/stream-segments）。

function closeOpenThinkingSegment(msg: ChatMessage, at: number): void {

  closeThinkingSegmentOfIteration(msg.segments, msg.currentIteration ?? 1, at)

}



function flushStreamDeltas(): void {

  _streamDeltaRafId = null

  if (_pendingStreamDeltas.length === 0) return



  const deltas = _pendingStreamDeltas.splice(0)



  // Group by session+msgId to batch updates

  const grouped = new Map<string, StreamDelta[]>()

  for (const delta of deltas) {

    const key = `${delta.sessionId}\u0000${delta.msgId}`

    let arr = grouped.get(key)

    if (!arr) {

      arr = []

      grouped.set(key, arr)

    }

    arr.push(delta)

  }



  useChatStore.setState((state) => {

    const now = Date.now()

    for (const [, sessionDeltas] of grouped) {

      const first = sessionDeltas[0]

      const session = state.sessions.find((s) => s.id === first.sessionId)

      if (!session) continue

      const msg = session.messages.find((m) => m.id === first.msgId)

      if (!msg) continue



      if (!msg.segments) msg.segments = []

      if (!msg.currentIteration) msg.currentIteration = 1



      for (const delta of sessionDeltas) {

        // 段的落位与归并都在 applyStreamDelta 里（(iteration, type) 定位 + 按 kind 固定序），
        // 这里只同步 msg 级的整段文本 —— 它供喂模型 / 复制 / 落库用。
        if (delta.kind === 'text') {

          msg.text += delta.text

          applyStreamDelta(msg.segments, msg.currentIteration, { kind: 'text', value: delta.text }, now)

        } else {

          msg.thinking = (msg.thinking ?? '') + delta.thinking

          applyStreamDelta(msg.segments, msg.currentIteration, { kind: 'thinking', value: delta.thinking }, now)

        }

      }

    }

  })

}



/** Synchronous flush — drains pending deltas immediately (used by loop_end/error). */

function flushPendingStreamDeltas(): void {

  if (_streamDeltaRafId !== null) {

    cancelAnimationFrame(_streamDeltaRafId)

    _streamDeltaRafId = null

  }

  flushStreamDeltas()

}



_scheduleStreamDeltaFlush = () => {

  if (_streamDeltaRafId !== null) return

  _streamDeltaRafId = requestAnimationFrame(flushStreamDeltas)

}

