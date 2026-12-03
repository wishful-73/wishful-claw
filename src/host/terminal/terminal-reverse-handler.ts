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
  listTerminalSessionRecords,
  readTerminalOutput,
  submitTerminalCommand,
  type TerminalOutputView
} from './terminal-handlers'

const DEFAULT_TITLE_MAX_CHARS = 40

interface TerminalStartParams {
  command?: string
  cwd?: string
  shell?: string
  title?: string
  env?: unknown
  sessionId?: string
  projectId?: string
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
    // 不再往下传：字段永远缺省，对模型而言和不存在没区别，留着只会让人以为「本该有」。
    ...(view.commandRunning !== undefined ? { commandRunning: view.commandRunning } : {}),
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

  // Re-running the same command is the common case — the model checks on a server it already
  // started. Attach to the live terminal instead of spending a second pty on the same job.
  const sameCommand = listTerminalSessionRecords().filter(
    (record) =>
      record.exitCode === undefined && record.sessionId === sessionId && record.command === command
  )

  // T-304：判据必须认 `commandRunning`。原来只判 `!interrupted`，而正常跑完的命令
  // `interrupted` 也是 false，于是它在哨兵带回退出码之后**仍然**先命中这里，
  // 下面 `idle` 分支永远不可达 —— 复用只会 attach 到空回。
  const running = sameCommand.find((record) => record.commandRunning === true)
  if (running) {
    const view = await readTerminalOutput(running.id)
    return {
      success: true,
      ...(view
        ? describe(running.id, view, 'tail')
        : { terminalId: running.id, status: 'running', tail: '' }),
      reused: true,
      note: 'Attached to the terminal already running this command in this session. The tail is everything since your last read.'
    }
  }

  // The tab is alive but the user pressed Ctrl+C in it, so the command is not running any more.
  // Attaching would hand back a bare prompt as if it were the answer; type the command into the same
  // shell instead — same tab, new run. `read` returning only what is new is what makes this honest:
  // the model sees the echoed command and the new output, not the previous run's log.
  // T-304：`interrupted` 只覆盖 Ctrl+C，跑完的命令从前不在这个集合里 ——
  // 于是它既不算 running、也不算 idle，一路掉到下面"开新 pty"，
  // 一个 session 攒出一堆 shell。哨兵现在把"跑完了"也变成可判定的事实，一并收进来。
  //
  // 判据：`exitCode === undefined`（shell 还活着）且命令已不在跑 ——
  // 要么被 Ctrl+C，要么哨兵已带回退出码。
  const idle = sameCommand.find((record) => record.interrupted || record.commandRunning === false)
  if (idle) {
    const submitted = await submitTerminalCommand(idle.id, command)
    if (submitted.error || !submitted.view) {
      return { success: false, error: submitted.error ?? 'Failed to start terminal' }
    }
    return {
      success: true,
      ...describe(idle.id, submitted.view, 'tail'),
      reused: true,
      note: idle.interrupted
        ? 'The command was no longer running in this terminal (it had been interrupted), so it was typed into the existing shell again. The tail starts where your last read stopped, so it may begin with output from the earlier run.'
        : 'The command had finished in this terminal, so it was typed into the existing shell again. The tail starts where your last read stopped, so it may begin with output from the earlier run.'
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
