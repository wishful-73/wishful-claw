/**
 * Reverse-request handlers for the `Terminal` tool.
 *
 * The agent's Terminal tool ends up here because a terminal the agent starts has to be the *same kind
 * of thing* the user's own tabs are: a node-pty session owned by `terminal-handlers`, rendered by the
 * dock, killable from either side. So these handlers do not open a pty of their own — they drive the
 * session manager the renderer already drives, and translate its records into the small JSON shape
 * `AgentRuntimeTerminalExecutor` reads back.
 */

import {
  createTerminalSession,
  killTerminalSession,
  readTerminalOutput,
  submitTerminalCommand,
  type TerminalOutputView
} from './terminal-handlers'
import { safeSendMessagePackToAllWindows } from '../window-ipc'

const DEFAULT_TITLE_MAX_CHARS = 40

interface TerminalStartParams {
  command?: string
  cwd?: string
  shell?: string
  title?: string
  env?: unknown
  sessionId?: string
  projectId?: string
  /** 带了就往这个 tab 写（老大 2026-12-03 17:48 定的复用规则）；不带就新建。 */
  terminalId?: string
}

interface TerminalRefParams {
  terminalId?: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** `Agent: npm run dev` — enough to tell two tabs apart without crowding the tab strip. */
function defaultTitle(command: string): string {
  const firstLine = command.split(/\r?\n/, 1)[0].trim()
  const clipped =
    firstLine.length > DEFAULT_TITLE_MAX_CHARS
      ? `${firstLine.slice(0, DEFAULT_TITLE_MAX_CHARS - 1)}…`
      : firstLine
  return `Agent: ${clipped}`
}

/**
 * Environment overrides as a flat string map. Numbers and booleans are stringified because a model
 * writing `{"PORT": 3000}` means the obvious thing; anything else (nested objects, null) is dropped
 * rather than turned into "[object Object]".
 */
function readEnv(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined

  const entries: [string, string][] = []
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') entries.push([key, raw])
    else if (typeof raw === 'number' || typeof raw === 'boolean') entries.push([key, String(raw)])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/**
 * The read-back shape. `textField` is named per action so the two answers stay distinguishable to the
 * model: `start` hands over the startup `tail`, `read` hands over what is new as `text`.
 */
function describe(
  terminalId: string,
  view: TerminalOutputView,
  textField: 'tail' | 'text'
): Record<string, unknown> {
  return {
    terminalId,
    status: view.status,
    ...(view.exitCode !== undefined ? { exitCode: view.exitCode } : {}),
    // T-573 刀 5（2026-12-03 16:12）：`commandExitCode` 已退役。
    // 它靠 `__WC_DONE_<token>__:<code>` 哨兵行算出来，而哨兵不再写进 shell
    // （我们自己的参数不进文本），这个值永远不会产生。
    // T-584（2026-12-04）：`commandRunning` 同样不再传 —— 它是靠沉默窗口猜的，
    // 猜错时会让同一条命令重跑一遍。模型要知道结果就读 `text`。
    [textField]: view.text
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export async function handleTerminalStart(params: Record<string, unknown>): Promise<unknown> {
  const args = params as TerminalStartParams
  const command = readString(args.command)
  if (!command) return { success: false, error: 'command is required' }

  // A terminal belongs to a session because the dock shows tabs per session. Without one it would run
  // with no pane pointing at it, which is worse than refusing.
  const sessionId = readString(args.sessionId)
  if (!sessionId) return { success: false, error: 'sessionId is required' }

  // 老大 2026-12-03 17:48（本仓口径，C# 侧同改）：**是否复用由参数决定，不猜命令在不在跑。**
  //
  // > 「首次写入没带终端标识就建终端并返回标识；二次写入带了旧标识就往旧终端写。
  // >  至于能不能写进去 —— 正在跑的站点只能写 ctrl+c，正常命令写不进去，该报错就报错。」
  //
  // 下面那段「同命令 → running / idle 分支」已整块退役。它不是调参能救的：
  // 实测 `Start-Sleep 15` 在模型往返一次后就被当成已完成、往同一 tab 重敲，**同一条命令真跑了两遍**（2026-12-03 17:45 dev）。
  // 根因不是窗口窄，而是「猜 shell 里在跑什么」这件事本身。shell 自己就是唯一真相。
  const targetId = readString(args.terminalId)
  if (targetId) {
    const submitted = await submitTerminalCommand(targetId, command)
    if (submitted.error || !submitted.view) {
      return { success: false, error: submitted.error ?? `Failed to write into terminal: ${targetId}` }
    }
    return {
      success: true,
      ...describe(targetId, submitted.view, 'tail'),
      reused: true,
      note: 'Typed into the terminal you named. Whether anything was still running there was not checked — the shell decides what happens next. The tail starts where your last read stopped, so it may begin with output from what was already running there.'
    }
  }

  const cwd = readString(args.cwd)
  const shell = readString(args.shell)
  const projectId = readString(args.projectId)
  const env = readEnv(args.env)

  const created = await createTerminalSession({
    command,
    title: readString(args.title) || defaultTitle(command),
    sessionId,
    // T-607：这条入口只有 agent 的 Terminal 工具会打（与 C# 侧 `TerminalOwners.Agent` 同一判据），
    // 带了它才关行内预测。用户自己开的 tab 走 terminal/create，不带这个字段。
    owner: 'agent',
    ...(cwd ? { cwd } : {}),
    ...(shell ? { shell } : {}),
    ...(projectId ? { projectId } : {}),
    ...(env ? { env } : {})
  })

  if (created.error || !created.id) {
    return { success: false, error: created.error ?? 'Failed to start terminal' }
  }

  // createTerminalSession already waited for the prompt and typed the command into it, so this tail
  // is the prompt plus the echoed command rather than an empty string. Reading through the cursor
  // rather than off the buffer keeps the two in step: everything handed back here is exactly what the
  // next `read` will not repeat.
  const view = await readTerminalOutput(created.id)
  return {
    success: true,
    ...(view
      ? describe(created.id, view, 'tail')
      : { terminalId: created.id, status: 'running', tail: '' }),
    reused: false
  }
}

export async function handleTerminalRead(params: Record<string, unknown>): Promise<unknown> {
  const terminalId = readString((params as TerminalRefParams).terminalId)
  if (!terminalId) return { success: false, error: 'terminalId is required' }

  const view = await readTerminalOutput(terminalId)
  if (!view) return { success: false, error: `Terminal not found: ${terminalId}` }

  return {
    success: true,
    ...describe(terminalId, view, 'text'),
    // Nothing new is a normal answer on a quiet terminal, not a failure — say so in words, so the
    // model does not read an empty string as a broken read.
    ...(view.text.length === 0 ? { note: 'No new output since the previous read.' } : {})
  }
}

export async function handleTerminalStop(params: Record<string, unknown>): Promise<unknown> {
  const terminalId = readString((params as TerminalRefParams).terminalId)
  if (!terminalId) return { success: false, error: 'terminalId is required' }

  const result = await killTerminalSession(terminalId)
  if (result.error) return { success: false, error: result.error }

  return { success: true, terminalId, status: 'stopped' }
}

/**
 * T-587：把底部终端面板**显示出来**，并选中指定 tab。故意做成一个单独的动作。
 *
 * ## 为什么不自动开
 *
 * 以前 `terminal:created` 一到，渲染层 `_onCreated` 就调 `setBottomTerminalDockOpen(true)`。
 * 结果是 agent 每跑一条命令就抢一次注意力 —— 长任务（build / test / 打包）尤甚。
 * 「用户能监督」不等于「必须弹窗」：tab 照建、输出照进 buffer，想看时自己开。
 *
 * ## 为什么由 agent 调
 *
 * 改成隐藏之后多了一个新问题：用户说「我想看看」，而他并不知道面板在哪、
 * 甚至不知道有这么个面板。所以把「显示」交成一个显式动作，由 agent 在**用户要求时**调 ——
 * 判断权在用户那句话上，不在一个无条件触发的事件上。
 *
 * 只发事件、只做显示，**不碰进程**：不带 terminalId 时只开面板，不换 tab。
 */
export async function handleTerminalShow(params: Record<string, unknown>): Promise<unknown> {
  const terminalId = readString((params as TerminalRefParams).terminalId)
  const sessionId = readString((params as { sessionId?: string }).sessionId)

  safeSendMessagePackToAllWindows('terminal:show', {
    ...(terminalId ? { terminalId } : {}),
    ...(sessionId ? { sessionId } : {})
  })

  return {
    success: true,
    shown: true,
    ...(terminalId ? { terminalId } : {}),
    note: 'Bottom terminal panel is now open. This only reveals it — no process was started or touched.'
  }
}
