/**
 * Channel-side shell approval.
 *
 * A channel run (WeChat / Feishu / ...) has no desktop UI to render the tool
 * approval dialog, so relaying `sub-agent:approve-tool` to the renderer used to
 * dead-end there. Instead the request is sent back to the channel as a message
 * and the user's next text reply decides it.
 *
 * Deliberately free of store/IPC imports: the caller injects the `send` callback
 * so this dispatch stays unit-testable in a bare node environment (the same
 * reason `quota-failure.ts` was split out).
 */

/**
 * How long a channel approval waits before it is treated as a rejection.
 *
 * T-594：必须与 Worker 侧 `ToolCallTimeout.HumanWaitLimit`（300 s）同值。
 * 原来是 10 分钟 —— 而 Worker 300 秒就不等了，用户第 6 分钟回「同意」也放行不了，
 * 表现就是「超时无法使用」。这两个数改一个必须同时改另一个。
 */
export const SHELL_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

/** 文案里的分钟数从常量推，不写字面量 —— 改超时就不会留下过期的说明。 */
const TIMEOUT_MINUTES = Math.round(SHELL_APPROVAL_TIMEOUT_MS / 60_000)

/** Words that mean "run it". Kept tight: an ambiguous reply is not a verdict. */
const APPROVE_WORDS = new Set(['同意', '批准', '允许', '是', 'yes', 'y', 'ok', '1'])

/** Words that mean "do not run it". */
const REJECT_WORDS = new Set(['拒绝', '取消', '否', 'no', 'n', '0'])

interface PendingApproval {
  toolCallId: string
  resolve: (approved: boolean) => void
  timeout: ReturnType<typeof setTimeout>
}

const pendingBySession = new Map<string, PendingApproval>()

/** Whether this session is currently waiting on a channel shell approval. */
export function hasPendingChannelShellApproval(sessionId: string): boolean {
  return pendingBySession.has(sessionId)
}

/**
 * Interprets a channel message as an approval verdict.
 *
 * Returns null when the text is not a verdict — the caller must then treat the
 * message as an ordinary request and start a normal run, so an unrelated message
 * arriving during a pending approval is never swallowed.
 */
export function parseShellApprovalVerdict(content: string): boolean | null {
  const text = content.trim().toLowerCase()
  if (!text) return null
  if (APPROVE_WORDS.has(text)) return true
  if (REJECT_WORDS.has(text)) return false
  return null
}

/**
 * Consumes a channel message as an approval reply.
 *
 * Returns true when it resolved a pending approval (the caller must then NOT
 * start a new run); false when nothing was pending or the text is not a verdict.
 */
export function resolvePendingChannelShellApproval(sessionId: string, content: string): boolean {
  const entry = pendingBySession.get(sessionId)
  if (entry === undefined) return false
  const verdict = parseShellApprovalVerdict(content)
  if (verdict === null) return false
  clearTimeout(entry.timeout)
  pendingBySession.delete(sessionId)
  entry.resolve(verdict)
  return true
}

/** The prompt shown in the channel, including how to answer and the deadline. */
export function buildShellApprovalPrompt(
  toolName: string,
  summary: string,
  options?: { prompt?: string }
): string {
  // S-207: 非命令类的审批（如申请临时关闭沙箱）自带整段文案 —— 「请求执行命令」那套
  // 措辞套上去只会误导用户。传了 prompt 就原样用它，不传维持原行为（既有调用方不变）。
  if (options?.prompt) {
    return options.prompt
  }
  const detail = summary ? `\n\n${summary}` : ''
  return (
    `Agent 请求执行命令（${toolName}），需要你确认：${detail}\n\n` +
    `回复「同意」执行，回复「拒绝」取消。${TIMEOUT_MINUTES} 分钟内未回复将自动拒绝。`
  )
}

export interface ChannelShellApprovalRequest {
  sessionId: string
  toolCallId: string
  toolName: string
  summary: string
  /** Sends text back to the channel. Injected so this module stays store-free. */
  send: (message: string) => Promise<void>
  /**
   * Optional override for the whole prompt shown in the channel. Used by callers whose
   * request is not a shell command (S-207 sandbox elevation). Omitted ⇒ the default
   * command-approval wording.
   */
  prompt?: string
}

/**
 * Registers a pending approval and resolves with the user's verdict.
 *
 * Times out to `false`: a silent channel must never leave the run hanging on an
 * approval the user never saw (the defect this exists to fix).
 */
export function requestChannelShellApproval(
  request: ChannelShellApprovalRequest
): Promise<boolean> {
  const { sessionId, toolCallId, toolName, summary, send, prompt } = request

  // At most one pending approval per session. The Worker already serializes
  // gated calls, so this only guards against a stale entry surviving a restart.
  const previous = pendingBySession.get(sessionId)
  if (previous !== undefined) {
    clearTimeout(previous.timeout)
    pendingBySession.delete(sessionId)
    previous.resolve(false)
  }

  return new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      const entry = pendingBySession.get(sessionId)
      if (entry === undefined || entry.toolCallId !== toolCallId) return
      pendingBySession.delete(sessionId)
      void send(`审批已超时（${TIMEOUT_MINUTES} 分钟未回复），本次命令按拒绝处理。`)
      resolve(false)
    }, SHELL_APPROVAL_TIMEOUT_MS)

    pendingBySession.set(sessionId, {
      toolCallId,
      resolve: (approved) => {
        resolve(approved)
        void send(approved ? '已同意执行。' : '已拒绝执行，本次命令不会运行。')
      },
      timeout
    })

    void send(buildShellApprovalPrompt(toolName, summary, prompt ? { prompt } : undefined))
  })
}

/** Drops every pending approval, rejecting each. Used on renderer teardown. */
export function cancelAllPendingChannelShellApprovals(): void {
  for (const entry of pendingBySession.values()) {
    clearTimeout(entry.timeout)
    entry.resolve(false)
  }
  pendingBySession.clear()
}
