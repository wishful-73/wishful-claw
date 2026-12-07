// 500 行豁免（2026-10-28，行数以实际为准，含文件头）：渠道自动回复的整条链路——IPC 事件订阅、
// 会话与渠道绑定校验、provider 装载、流式回复缓冲、入站内容落库与回填，全部围绕同一份
// `activeAutoReplies` 模块状态流转；拆开会把一次投递的生命周期切成互不相关的几段。
// 豁免依据：AGENTS.md §大文件拆分 第 5 条第 2 类（高度内聚的 hook）。
/**
 * Channel Auto-Reply Hook
 *
 * Listens for `plugin:session-task` IPC events from the main process
 * (triggered by incoming channel messages via auto-reply.ts) and:
 *   1. Ensures the session exists in the chat store
 *   2. Builds provider config from channel settings or global default
 *   3. Calls chatStore.sendMessage() to trigger the Agent Loop
 *   4. Sends each completed LLM response segment on message_end
 *   5. Sends any remaining text and releases the channel queue on loop_end
 *
 * This replaces OpenCowork's use-plugin-auto-reply.ts (1512 lines) with a
 * lean implementation that reuses wishful-claw's sendMessage + agent/run pipeline.
 */

import { useEffect } from 'react'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { agentStream } from '@renderer/lib/ipc/agent-stream-receiver'
import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { IPC } from '@renderer/lib/ipc/channels'
import type { AgentStreamEvent } from '../../../shared/agent-stream-protocol'
import { pickRunReplyText } from '@renderer/lib/channel/run-reply-window'
import { dbGetSession } from '@renderer/stores/chat-store/db-helpers'
import { normalizeSessionContext } from '@renderer/lib/session-context'
import { buildProviderPayload } from '@renderer/lib/agent/provider-payload'
import { resolveSendModel } from '@renderer/lib/send-model-resolution'
import {
  isChannelReplyEvent,
  isChannelReplyTextDelta
} from '@renderer/lib/channel/channel-reply-event-policy'
import { resolvePendingChannelShellApproval } from '@renderer/lib/channel/channel-shell-approval'
import { buildInboundUserContent } from '@renderer/lib/channel/inbound-content'
import { attachChatImagePaths } from '@renderer/lib/image-persist-chat'

// ── Types ──

interface SessionTaskPayload {
  sessionId: string
  pluginId: string
  pluginType: string
  chatId: string
  senderId?: string
  senderName?: string
  chatName?: string
  sessionTitle?: string
  content: string
  messageId?: string
  supportsStreaming: boolean
  images?: Array<{ base64: string; mediaType: string }>
  audio?: { fileKey: string; fileName?: string; mediaType?: string; durationMs?: number }
  chatType?: 'p2p' | 'group'
  projectId?: string
  workingFolder?: string
  sshConnectionId?: string | null
  channelTaskId?: string
  /** T-603：这句只是审批回执（host 判定为审批用词且该会话正在跑），不许当新指令起 run。 */
  approvalReply?: boolean
}

// ── State: track active auto-reply sessions ──

interface SessionCancelPayload {
  sessionId: string
  pluginId: string
  chatId: string
  taskId?: string
}

export interface ExternalChannelReplyResult {
  success: boolean
  error?: string
}

interface ActiveAutoReply {
  pluginId: string
  chatId: string
  messageId: string
  textBuffer: string
  supportsStreaming: boolean
  runId: string | null  // Set after sendMessage generates it
  channelTaskId?: string
  replySendChain: Promise<void>
  sentReplyCount: number
  successfulReplyCount: number
  failedReplyCount: number
  /**
   * S-291：本次运行开始前会话里已有的消息数。
   *
   * 兜底逻辑「本次没流式输出就取最后一条 assistant 消息」原先扫的是**整条会话历史** ——
   * 本轮零文本时会一路翻到上一轮、甚至昨晚那条，把历史内容当本次结果推给渠道。
   * 记下基线后兜底只看 `slice(baselineMessageCount)`：本次区间内没文本，就老实说没文本。
   */
  baselineMessageCount: number
  onComplete?: (result: ExternalChannelReplyResult) => void
}

const activeAutoReplies = new Map<string, ActiveAutoReply>()
const pendingChannelCancels = new Set<string>()

/**
 * Register an externally triggered run (e.g. Automation in-session execution)
 * so its streamed reply is forwarded back to the channel chat on loop_end.
 * Uses the same stream-listener pipeline as normal incoming channel messages.
 */
export function registerExternalChannelReply(
  sessionId: string,
  pluginId: string,
  chatId: string,
  onComplete?: (result: ExternalChannelReplyResult) => void
): void {
  activeAutoReplies.set(sessionId, {
    pluginId,
    chatId,
    messageId: '',
    textBuffer: '',
    supportsStreaming: false,
    runId: null,
    replySendChain: Promise.resolve(),
    sentReplyCount: 0,
    successfulReplyCount: 0,
    failedReplyCount: 0,
    baselineMessageCount: countSessionMessages(sessionId),
    onComplete
  })
}

/** S-291：注册回复时记下「本次运行开始前已有多少条消息」，兜底只在这个区间里找。 */
function countSessionMessages(sessionId: string): number {
  const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
  return session?.messages.length ?? 0
}

/** Unregister without sending (used when the run fails before starting). */
export function unregisterExternalChannelReply(sessionId: string): void {
  activeAutoReplies.delete(sessionId)
}

/** Whether this session already has a pending channel echo registration. */
export function hasActiveExternalChannelReply(sessionId: string): boolean {
  return activeAutoReplies.has(sessionId)
}

// ── Core: handle a single session task ──

async function handleSessionTask(task: SessionTaskPayload): Promise<boolean> {
  const { sessionId, pluginId, chatId, content } = task

  // A cancel event can overtake task processing while the renderer is busy
  // restoring the session/provider. Consume it before starting a new Agent run.
  if (task.channelTaskId && pendingChannelCancels.delete(task.channelTaskId)) {
    return false
  }

  // A pending channel shell approval consumes this message: the user's 同意/拒绝
  // reply resolves it rather than starting a new run. A non-verdict message falls
  // through to the normal path, so an unrelated message is never swallowed.
  if (resolvePendingChannelShellApproval(sessionId, content)) {
    return false
  }

  // T-603：host 把这句当审批回执绕过了串行队列直接投过来，但那条审批已经不在等了
  // （超时/已解/或另有回复先到）。绝不能再当新指令起一轮 run —— 会话里还跑着一轮，
  // 两轮抢同一个会话比丢一句话严重。明确回一句，别让人干等。
  if (task.approvalReply) {
    await sendChannelNotice(task, '当前没有等待确认的请求。')
    return false
  }

  // 1. No global auto-reply switch: a configured channel that is running replies. The
  //    per-channel enable flag (the start/stop button) is the real gate.
  //    （渠道实例的查找已收进 resolveSendModel —— 它按 session.pluginId 找 channel，
  //    与原先在这里自己查的 channelMeta 同源。）


  // 2. Ensure session exists in chat store
  const chatStore = useChatStore.getState()
  let session = chatStore.sessions.find((s) => s.id === sessionId)
  if (!session) {
    const storedSession = await dbGetSession(sessionId).catch(() => null)
    const settings = useSettingsStore.getState()
    const context = storedSession
      ? null
      : normalizeSessionContext(
          {
            scope: task.projectId ? 'project' : 'global',
            projectId: task.projectId,
            // Channel sessions default to YOLO (iter-31 S-59): nobody is sitting in front
            // of the app to answer an approval prompt, so a gated run would just hang.
            // Mirrors the Worker-side default in DbPluginSessionRouting.
            permissionMode: 'fullAccess'
          },
          {
            projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
            coworkPermissionMode: settings.coworkDefaultPermissionMode
          }
        )
    session = storedSession ?? {
      id: sessionId,
      title: task.sessionTitle || task.chatId,
      mode: 'cowork',
      ...context!,
      messages: [],
      messageCount: 0,
      messagesLoaded: true,
      loadedRangeStart: 0,
      loadedRangeEnd: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      workingFolder: context?.scope === 'project' ? task.workingFolder : undefined,
      sshConnectionId: context?.scope === 'project' ? task.sshConnectionId ?? undefined : undefined,
      pluginId,
      pluginType: task.pluginType,
      externalChatId: chatId,
      pluginChatType: task.chatType,
      pluginSenderId: task.senderId,
      pluginSenderName: task.senderName,
      modelSelectionMode: 'inherit'
    }
    useChatStore.setState((state) => {
      if (!state.sessions.some((candidate) => candidate.id === sessionId)) {
        state.sessions.push(session!)
        state.sessionsById[sessionId] = state.sessions.length - 1
      }
    })
  }

  // 3. Resolve provider/model through the single entry point the UI uses.
  //    S-167：渠道自动回复同样属于「外部投递」，模型与思考设置必须与会话自身一致。
  //    这里原先自己拼了一遍兜底序（channel 绑定 > 全局激活 > provider 默认），漏掉了
  //    会话绑定 —— 用户在渠道会话里手切过模型时，UI 显示会话的模型、实际请求发的却是
  //    这里拼出来的那个。resolveSendModel 的兜底序是同一套，外加会话绑定优先。
  const resolved = resolveSendModel(sessionId)
  if (!resolved) {
    console.error('[ChannelAutoReply] No provider/model for session')
    await sendChannelNotice(task, 'Model provider not configured. Please configure in Settings.')
    return false
  }

  // After an app restart the store session exists but its message list is
  // empty — reload it for rendering. The Worker's SessionConversation is
  // rebuilt lazily and synchronously inside agent/run on this send, so no
  // explicit restore call is needed (InitializeIfEmpty guards the race).
  if ((session?.messages.length ?? 0) === 0) {
    await useChatStore.getState().loadRecentSessionMessages(sessionId)
  }

  const settings = useSettingsStore.getState()
  // One builder for the agent/run provider payload; see lib/agent/provider-payload.ts.
  // It derives the thinking flags exactly the way this path used to.
  const provider = buildProviderPayload(resolved.provider, resolved.modelId, settings)

  // The cancel event may arrive while session/provider setup is awaiting.
  if (task.channelTaskId && pendingChannelCancels.delete(task.channelTaskId)) {
    return false
  }

  // 4. Register this as an active auto-reply (before calling sendMessage)
  //    so the stream listener can pick it up
  activeAutoReplies.set(sessionId, {
    pluginId,
    chatId,
    messageId: task.messageId ?? '',
    textBuffer: '',
    supportsStreaming: task.supportsStreaming,
    runId: null,
    channelTaskId: task.channelTaskId,
    replySendChain: Promise.resolve(),
    sentReplyCount: 0,
    successfulReplyCount: 0,
    failedReplyCount: 0,
    baselineMessageCount: countSessionMessages(sessionId)
  })

  // 5. Call sendMessage to trigger the Agent Loop
  //    sendMessage will set streamingMessages[sessionId] = runId
  //    which handleEnvelope uses to route stream events
  //
  //    beginUserTurn runs synchronously inside sendMessage, adding user +
  //    assistant messages to the store before the first await. We split
  //    the call so we can sync messageCount / messagesLoaded right after.
  try {
    // S-211：入站图片是 `task.images` 带上来的 base64，此前从未被消费 —— 只把
    // content 字符串交出去，模型就只看到 `[User sent an image]`。有图时拼成与聊天窗
    // 同构的块数组（`[text, image…]`），模型 / 落库 / 渲染三侧都走既有链路。
    // S-224：入站图片与聊天窗同口径 —— 先落盘拿路径，base64 留给本次请求。
    const builtContent = buildInboundUserContent(content, task.images)
    const userContent =
      typeof builtContent === 'string'
        ? builtContent
        : await attachChatImagePaths(builtContent, (args) => window.api.persistChatImage(args))

    const sendPromise = useChatStore.getState().sendMessage({
      provider,
      messages: [{ role: 'user', content: userContent }],
      sessionId,
      workingFolder: session.scope === 'project' ? session.workingFolder : undefined,
      sshConnectionId: session.scope === 'project' ? session.sshConnectionId : undefined,
      projectId: session.scope === 'project' ? session.projectId : undefined,
      scope: session.scope,
      collaborationMode: session.collaborationMode,
      runtimeRole: 'sessionAgent',
      sessionMode: 'channel',
      pluginId,
      pluginType: task.pluginType,
      pluginChatId: chatId,
      pluginChatType: task.chatType,
      pluginSenderId: task.senderId,
      pluginSenderName: task.senderName,
      channelSession: true,
      // 渠道会话跑 YOLO（iter-31 S-59）：对面没人守着，弹审批只会把这一轮挂死。
      // 档位以会话自身为准（DB 里渠道会话默认 fullAccess，见 DbPluginSessionRouting）。
      permissionMode: session.permissionMode ?? 'fullAccess',
      skipSessionRestore: session.messageCount === 0,
      maxIterations: 0,
      maxParallelTools: settings.maxParallelToolCalls,
      maxConcurrentSubAgents: settings.maxConcurrentSubAgents,
      personaId: settings.defaultPersonaId ?? undefined,
      language: settings.language,
      userRules: settings.systemPrompt || undefined,
      contextCompressionEnabled: settings.contextCompressionEnabled,
      contextCompressionThreshold: settings.contextCompressionThreshold,
      sandboxEnabled: settings.sandboxEnabled
    })

    // beginUserTurn has already run synchronously inside sendMessage,
    // adding user + assistant messages to the store. Sync messageCount
    // so loadRecentSessionMessages won't skip loading with knownCount === 0.
    useChatStore.setState((state) => {
      const sess = state.sessions.find((s) => s.id === sessionId)
      if (sess) {
        sess.messageCount = sess.messages.length
        sess.messagesLoaded = true
      }
    })

    const started = await sendPromise
    if (!started) {
      throw new Error('Agent run was not started')
    }
    return true
  } catch (err) {
    activeAutoReplies.delete(sessionId)
    console.error('[ChannelAutoReply] sendMessage failed:', err)
    await sendChannelNotice(task, `Agent error: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

// ── Helper: send a notice message back to the channel ──

async function sendChannelNotice(task: SessionTaskPayload, message: string): Promise<void> {
  try {
    await ipcClient.invoke(IPC.PLUGIN_EXEC, {
      pluginId: task.pluginId,
      action: 'sendMessage',
      params: { chatId: task.chatId, content: message }
    })
  } catch (err) {
    console.error('[ChannelAutoReply] Failed to send notice:', err)
  }
}

// ── Helper: send agent reply segments back to the channel ──

function enqueueChannelReply(autoReply: ActiveAutoReply, content: string): void {
  const text = content.trim()
  if (!text) return

  autoReply.sentReplyCount += 1
  autoReply.replySendChain = autoReply.replySendChain.then(async () => {
    try {
      await ipcClient.invoke(IPC.PLUGIN_EXEC, {
        pluginId: autoReply.pluginId,
        action: 'sendMessage',
        params: { chatId: autoReply.chatId, content: text }
      })
      autoReply.successfulReplyCount += 1
    } catch (err) {
      autoReply.failedReplyCount += 1
      console.error('[ChannelAutoReply] Failed to send reply:', err)
    }
  })
}

function flushAutoReplyText(sessionId: string): void {
  const autoReply = activeAutoReplies.get(sessionId)
  if (!autoReply) return

  const text = autoReply.textBuffer.trim()
  autoReply.textBuffer = ''
  enqueueChannelReply(autoReply, text)
}

async function sendAgentReply(sessionId: string): Promise<void> {
  const autoReply = activeAutoReplies.get(sessionId)
  if (!autoReply) return

  // Flush any text that did not have a preceding message_end event.
  flushAutoReplyText(sessionId)

  // If no streamed segment was observed, fall back to the completed assistant message.
  // S-291：只在**本次运行区间**里找 —— 扫整条历史会在本轮零文本时捞到上一轮的内容。
  if (autoReply.sentReplyCount === 0) {
    const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
    const finalText = session
      ? pickRunReplyText(session.messages, autoReply.baselineMessageCount)
      : ''
    // 本次区间内也没有文本 ⇒ 说清楚，绝不把历史当成本次结果推出去。
    enqueueChannelReply(autoReply, finalText || emptyReplyNotice())
  }

  await autoReply.replySendChain
  activeAutoReplies.delete(sessionId)
  if (autoReply.onComplete) {
    const success = autoReply.successfulReplyCount > 0 && autoReply.failedReplyCount === 0
    autoReply.onComplete({
      success,
      error: success
        ? undefined
        : autoReply.failedReplyCount > 0
          ? 'One or more channel replies failed to send'
          : 'No channel reply content was produced'
    })
  }
  await completeChannelTaskId(autoReply.channelTaskId)
}

/**
 * S-291：本轮确实没有任何可回复文本时的说明。
 *
 * 以前这种情况会一路翻历史捞上一条推出去，用户看到的是「重复的旧内容」；现在老实说清楚，
 * 用户才知道该去软件里看执行过程（多半是轮次掐断或纯工具调用）。
 */
function emptyReplyNotice(): string {
  const isEn = useSettingsStore.getState().language === 'en'
  return isEn
    ? 'The run finished without producing any text to reply with.'
    : '本轮执行结束，没有产生可回复的文本输出。'
}

async function completeChannelTaskId(taskId?: string): Promise<void> {
  if (!taskId) return
  try {
    await ipcClient.invoke(IPC.PLUGIN_SESSION_TASK_COMPLETE, { taskId })
  } catch (err) {
    console.error('[ChannelAutoReply] Failed to acknowledge channel task:', err)
  }
}

async function completeChannelTask(task: SessionTaskPayload): Promise<void> {
  await completeChannelTaskId(task.channelTaskId)
}

async function processChannelTask(task: SessionTaskPayload): Promise<void> {
  try {
    const started = await handleSessionTask(task)
    if (!started) {
      await completeChannelTask(task)
    }
  } catch (err) {
    console.error('[ChannelAutoReply] Task failed:', err)
    await completeChannelTask(task)
  }
}

async function processChannelCancel(payload: SessionCancelPayload): Promise<void> {
  const autoReply = activeAutoReplies.get(payload.sessionId)
  if (!autoReply) {
    if (payload.taskId) pendingChannelCancels.add(payload.taskId)
    return
  }
  if (autoReply.pluginId !== payload.pluginId || autoReply.chatId !== payload.chatId) {
    return
  }

  if (payload.taskId) pendingChannelCancels.delete(payload.taskId)

  try {
    await useChatStore.getState().cancelStream(payload.sessionId)
  } catch (err) {
    console.error('[ChannelAutoReply] Failed to cancel channel run:', err)
  } finally {
    activeAutoReplies.delete(payload.sessionId)
    await completeChannelTaskId(autoReply.channelTaskId)
  }
}

// ── Hook: mount the listener ──

export function useChannelAutoReply(): void {
  useEffect(() => {
    // Subscribe to all agent stream events to detect loop_end for auto-reply sessions
    const unsubStream = agentStream.subscribeAll(
      (_runId: string, sessionId: string, event: AgentStreamEvent) => {
        const autoReply = activeAutoReplies.get(sessionId)
        if (!autoReply || !isChannelReplyEvent(event)) return

        if (isChannelReplyTextDelta(event)) {
          autoReply.textBuffer += event.text
          return
        }

        switch (event.type) {

          case 'message_end':
            // Incoming channel tasks send each LLM segment immediately. Keep
            // externally registered/manual channel runs on their old final
            // loop_end aggregation behavior.
            if (autoReply.channelTaskId) {
              flushAutoReplyText(sessionId)
            }
            break

          case 'loop_end':
            // Defer to next microtask so handleEnvelope (envelope-level callback)
            // runs first and sets isStreaming=false on the assistant message.
            // subscribeAll fires before envelopeCallbacks in acceptEnvelope.
            queueMicrotask(() => {
              void sendAgentReply(sessionId)
            })
            break

          case 'error':
            if (autoReply.channelTaskId) {
              flushAutoReplyText(sessionId)
            }
            activeAutoReplies.delete(sessionId)
            void autoReply.replySendChain
              .then(() =>
                sendChannelNotice(
                  {
                    pluginId: autoReply.pluginId,
                    chatId: autoReply.chatId,
                    content: '',
                    sessionId,
                    pluginType: '',
                    supportsStreaming: false,
                    messageId: autoReply.messageId
                  } as SessionTaskPayload,
                  `Agent error: ${event.message}`
                )
              )
              .finally(() => {
                autoReply.onComplete?.({ success: false, error: event.message })
                return completeChannelTaskId(autoReply.channelTaskId)
              })
            break
        }
      }
    )

    // Listen for plugin:session-task IPC events
    const unsubTask = ipcClient.on('plugin:session-task', (...args: unknown[]) => {
      const task = args[0] as SessionTaskPayload
      if (!task?.sessionId) return
      void processChannelTask(task)
    })

    const unsubCancel = ipcClient.on(IPC.PLUGIN_SESSION_CANCEL, (...args: unknown[]) => {
      const payload = args[0] as SessionCancelPayload
      if (!payload?.sessionId || !payload.pluginId || !payload.chatId) return
      void processChannelCancel(payload)
    })

    return () => {
      unsubStream()
      unsubTask()
      unsubCancel()
    }
  }, [])
}
