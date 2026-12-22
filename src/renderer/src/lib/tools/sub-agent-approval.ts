/**
 * Sub-agent tool approval handler.
 *
 * When a sub-agent executes a tool that requires approval (Write, Edit, Bash, etc.),
 * the Worker sends a reverse-request via the renderer tool bridge. This module
 * registers a pending approval promise and returns it. The SubAgentCard UI
 * renders approve/reject buttons, and resolving the promise sends the response
 * back to the Worker.
 *
 * Race condition handling: the stream event (tool_call_start with pending_approval
 * status) may arrive at the renderer before the reverse-request reaches the
 * renderer tool bridge. To handle this, early resolutions are cached: if the
 * user clicks approve/reject before the reverse-request arrives, the result
 * is stored and applied when the request arrives.
 */

import { confirm } from '@renderer/components/ui/confirm-dialog'
import { inputSummary } from '@renderer/components/chat/tool-call-summary'
import { useChatStore } from '@renderer/stores/chat-store'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { requestChannelShellApproval } from '@renderer/lib/channel/channel-shell-approval'

const pendingApprovals = new Map<
  string,
  { resolve: (approved: boolean) => void; toolName: string; input: Record<string, unknown> }
>()

/** Early resolutions: user clicked before reverse-request arrived. */
const earlyResolutions = new Map<string, boolean>()

export interface SubAgentApprovalRequest {
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}

export interface SubAgentApprovalResponse {
  approved: boolean
}

/**
 * 渠道会话的审批投递目标。
 *
 * T-594 §四：**不能只看 `record.channelSession`** —— worker 漏传一处，这里就退化成弹窗，
 * 而对面的用户根本看不到。会话本身就知道答案：绑了 `pluginId` + `externalChatId`
 * 就是渠道会话，不依赖 worker 把标记带上。
 */
interface ChannelApprovalTarget {
  sessionId: string
  pluginId: string
  chatId: string
}

function resolveChannelApprovalTarget(
  record: Record<string, unknown>
): ChannelApprovalTarget | null {
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  if (!sessionId) return null

  const session = useChatStore.getState().sessions.find((item) => item.id === sessionId)
  const pluginId = session?.pluginId
  const chatId = session?.externalChatId
  const boundToChannel = Boolean(pluginId && chatId)
  if (record.channelSession !== true && !boundToChannel) return null
  if (!pluginId || !chatId) return null

  return { sessionId, pluginId, chatId }
}

/** 把审批转发进渠道，等用户回「同意 / 拒绝」。 */
function approveViaChannel(
  target: ChannelApprovalTarget,
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>
): Promise<boolean> {
  return requestChannelShellApproval({
    sessionId: target.sessionId,
    toolCallId,
    toolName,
    summary: inputSummary(toolName, input),
    send: async (message) => {
      try {
        await ipcClient.invoke(IPC.PLUGIN_EXEC, {
          pluginId: target.pluginId,
          action: 'sendMessage',
          params: { chatId: target.chatId, content: message }
        })
      } catch (error) {
        console.error('[SubAgentApproval] Failed to relay channel approval:', error)
      }
    }
  })
}

/**
 * Called by the renderer tool bridge when a sub-agent:approve-tool
 * reverse-request arrives. Returns a promise that resolves when the
 * user clicks approve/reject in the SubAgentCard UI.
 *
 * If the user already clicked (early resolution), resolves immediately.
 */
export async function handleSubAgentApprovalRequest(
  params: unknown
): Promise<SubAgentApprovalResponse> {
  const record = isRecord(params) ? params : {}
  const toolCallId =
    typeof record.toolCallId === 'string' ? record.toolCallId.trim() : ''
  const toolName = typeof record.toolName === 'string' ? record.toolName.trim() : ''
  const input = isRecord(record.input) ? record.input : {}

  if (!toolCallId) {
    return { approved: false }
  }

  // Default permission mode (main agent loop): no card UI is mounted for these
  // approvals, so resolve synchronously via a confirm dialog. sequence keeps
  // concurrent dialogs in tool-card order despite IPC arrival randomness.
  if (record.source === 'default-mode') {
    // Channel runs have no dialog to render. Relay the prompt back into the
    // channel and let the user's reply decide it — otherwise the run hangs on a
    // confirmation the user can never see.
    const channel = resolveChannelApprovalTarget(record)
    if (channel) {
      return { approved: await approveViaChannel(channel, toolCallId, toolName, input) }
    }

    // 标了 channelSession 却找不到绑定：会话还没落到 store 里，或者插件解绑了。
    // 这时弹窗没人看、文本也发不出去，只能按「未批准」走安全默认。
    if (record.channelSession === true) {
      console.warn(
        `[SubAgentApproval] 渠道审批缺少会话绑定，按未批准处理 sessionId=${String(record.sessionId ?? '')}`
      )
      return { approved: false }
    }

    const detail = inputSummary(toolName, input)
    const approved = await confirm({
      title: `工具调用确认 — ${toolName}`,
      description: detail ? `即将执行：${detail}` : '此工具需要你的确认后才会执行。',
      // 正文是命令全文：保留换行、等宽显示，否则长命令既看不出结构也会横向溢出
      descriptionVariant: 'code',
      confirmLabel: '允许执行',
      cancelLabel: '拒绝',
      variant: 'warning',
      // T-595：切 YOLO 时这一类弹窗要能被自动关掉（其它确认不行）
      kind: 'tool-approval',
      // T-626-38：关联的工具调用 id，供审批卡片·工具调用详情座位使用
      callId: toolCallId,
      sequence: typeof record.startedAt === 'number' ? record.startedAt : undefined
    })
    return { approved }
  }

  // T-594：子 agent 的审批（`source: 'sub-agent'`）以前只有卡片这一条路 ——
  // 渠道会话里没人点得到卡片，只能等到超时。渠道会话一律走文本。
  const subAgentChannel = resolveChannelApprovalTarget(record)
  if (subAgentChannel) {
    return { approved: await approveViaChannel(subAgentChannel, toolCallId, toolName, input) }
  }

  // Check if user already resolved before the request arrived
  if (earlyResolutions.has(toolCallId)) {
    const approved = earlyResolutions.get(toolCallId)!
    earlyResolutions.delete(toolCallId)
    return { approved }
  }

  return new Promise<SubAgentApprovalResponse>((resolve) => {
    pendingApprovals.set(toolCallId, {
      resolve: (approved: boolean) => resolve({ approved }),
      toolName,
      input
    })

    // Auto-reject after 5 minutes to prevent infinite hangs
    setTimeout(() => {
      if (pendingApprovals.has(toolCallId)) {
        pendingApprovals.delete(toolCallId)
        resolve({ approved: false })
      }
    }, 300_000)
  })
}

/**
 * Returns a specific pending approval by toolCallId, or null if not pending.
 */
export function getPendingApproval(toolCallId: string): SubAgentApprovalRequest | null {
  const entry = pendingApprovals.get(toolCallId)
  if (!entry) return null
  return { toolCallId, toolName: entry.toolName, input: entry.input }
}

/**
 * Resolves a pending approval. Called by SubAgentCard when user clicks
 * approve or reject.
 *
 * If the reverse-request hasn't arrived yet (early resolution), the result
 * is cached and applied when the request arrives.
 */
export function resolveSubAgentApproval(toolCallId: string, approved: boolean): void {
  const entry = pendingApprovals.get(toolCallId)
  if (entry) {
    pendingApprovals.delete(toolCallId)
    entry.resolve(approved)
  } else {
    // Early resolution: cache until the reverse-request arrives
    earlyResolutions.set(toolCallId, approved)
  }
}

/**
 * Checks if a tool call has been early-resolved (user clicked before
 * the reverse-request arrived). Used by UI to show "processing" state.
 */
export function isEarlyResolved(toolCallId: string): boolean {
  return earlyResolutions.has(toolCallId)
}

/**
 * Cancels all pending approvals (e.g. when session is closed).
 */
export function cancelAllPendingApprovals(): void {
  for (const [, entry] of pendingApprovals) {
    entry.resolve(false)
  }
  pendingApprovals.clear()
  earlyResolutions.clear()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
