// 500 行豁免（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 5 条）：沿用主仓同一份豁免（主仓 `src/main/ipc/terminal-handlers.ts`，2026-10-28）：整个文件就是终端会话的存储，没有别的 —— 会话 Map、输出/退出记账、按发起方的路由，共用同一个生命周期；
// （T-539 刀 1 起，具体后端从 node-pty 换成了 `terminal-backend.ts` 的契约 —— 本文件的职责没变。）
// Map 是刻意保持模块私有的：一旦把 handler 拆出去就必须导出 Map，等于给「谁能持有会话」新开一个跨文件口子，拆出来的两侧仍要反向 import 回来。
// 本仓版本（T-182）只改了 Electron 触点，逻辑一行没动，豁免理由原样成立。
/*
 * 本文件从主仓 `src/main/ipc/terminal-handlers.ts` 原样拷入（T-182），
 * **唯一改动是 Electron 触点**，逻辑一行没动。
 *
 * | 原依赖 | 本仓做法 |
 * |---|---|
 * | `electron` 的 `BrowserWindow` / `WebContents` | 删。sidecar 里没有窗口 |
 * | `getMainWindow()` | 删。事件不再「推给某个窗口」 |
 * | `registerMessagePackHandler` | 改成返回一张表，由 `terminal-runtime.ts` 聚合 |
 * | `renderTerminalBuffer` | 同目录拷入，零改动 |
 *
 * 事件出口仍然是 `safeSendMessagePackToWindow` —— 打包时 esbuild 的
 * `window-ipc-alias` 会把它换成 `src/sidecar/window-ipc-shim.mjs`，
 * 那个 shim 把事件变成 `kind:"event"` 帧推给壳。所以这里连 import 路径都不用改。
 */

import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { statSync, accessSync, constants } from 'fs'
// T-539 刀 1：后端抽象。node-pty 的 import 只在 `terminal-backend.ts` 里，
// 这个文件只认契约，以后并发 MiniPty 才不用碰会话存储。
import { resolveTerminalBackend, type TerminalBackendSession } from './terminal-backend'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { renderTerminalBuffer } from './terminal-output-text'
// T-574：同会话里标题撞名时，后来的加 ` (2)`（老大 2026-12-04 定的方案）。
import { resolveUniqueTerminalTitle } from './terminal-title'
// T-544：pwsh 意图 → 绝对路径。以前只有 Agent 侧（`WISHFUL_SHELL`）走这条，
// 终端拿到裸名直接 spawn，pwsh 不在 PATH 上就静默落到 5.1。
import { isPwshCommand, resolvePwshShell } from '../lib/pwsh-runtime'
// T-544 刀 2：Windows 候选落成绝对路径（裸名拼 PATH + PATHEXT）。放在 lib 里是为了能单测。
import { resolveWindowsExecutable } from '../lib/windows-executable'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CreateTerminalSessionArgs {
  cwd?: string
  shell?: string
  cols?: number
  rows?: number
  title?: string
  command?: string
  env?: Record<string, string>
  /** Session this terminal belongs to — set by agent-started terminals, absent for user tabs. */
  sessionId?: string
  /** Project the session belongs to — carried so the dock can match tabs to the right pane. */
  projectId?: string
}

interface CreateTerminalSessionResult {
  id?: string
  shell?: string
  cwd?: string
  cols?: number
  rows?: number
  createdAt?: number
  title?: string
  command?: string
  error?: string
}

interface TerminalOutputChunk {
  seq: number
  data: string
}

interface TerminalOutputEvent {
  id: string
  data: string
  seq: number
}

interface TerminalExitEvent {
  id: string
  exitCode: number
  signal?: number
}

export interface TerminalSessionListEntry {
  id: string
  shell: string
  cwd: string
  cols: number
  rows: number
  createdAt: number
  title: string
  command?: string
  exitCode?: number
  exitSignal?: number
  sessionId?: string
  projectId?: string
  /**
   * The tab is alive but no command is running in it — the user pressed Ctrl+C. Present so callers
   * can tell "still running" from "done or interrupted".
   * T-573 刀 6：`start` 不再拿它选分支（复用由参数决定），只剩回执与列表展示用途。
   */
  interrupted?: boolean
  /**
   * T-304：这条记录对应的命令是否还在跑。
   *
   * T-573 刀 5 之后不再由哨兵行判定，改看沉默窗口（见 `commandLooksIdle`）；
   * 刀 6 之后 `start` 也不再拿它选分支 —— 是否复用同一个 tab 由调用方给的 `terminalId` 决定。
   */
  commandRunning?: boolean
  buffer?: TerminalOutputChunk[]
}

/**
 * What the agent gets back from a terminal: a plain-text slice, plus the shell's own liveness.
 *
 * T-304 改写了这里的一段旧判断。原注释说"刻意不提供『命令是否在跑』字段，让文本自己说话"——
 * 文本确实说得出命令停没停，但它**说不清它是跑完了还是被 Ctrl+C 掐了**，更要命的是
 * 调用方需要这个答案来选"attach / 重打 / 新开 pty"，而这件事不能靠模型读文本去猜。
 * 现在口径见 T-573 刀 5：完成判定是**启发式**（沉默窗口 + shell 存活），不再靠哨兵。
 */
export interface TerminalOutputView {
  text: string
  status: 'running' | 'exited'
  exitCode?: number
  /**
   * T-304 / T-573 刀 5・6：最近提交的那条命令**看着**还在跑吗（沉默窗口未到且 shell 活着）。
   * 启发式，只用于告知 —— 不参与复用决策（复用看调用方给的 `terminalId`）。
   */
  commandRunning?: boolean
}

interface TerminalShellLaunch {
  shell: string
  args: string[]
}

interface TerminalSession {
  id: string
  pty: TerminalBackendSession
  shell: string
  cwd: string
  cols: number
  rows: number
  createdAt: number
  title: string
  command?: string
  exitCode?: number
  exitSignal?: number
  exitedAt?: number
  buffer: TerminalOutputChunk[]
  bufferBytes: number
  nextSeq: number
  ownerWindowId: number | null
  signalFirstOutput: () => void
  /** Set for agent-started terminals so the dock can filter tabs per session. */
  sessionId?: string
  projectId?: string
  /**
   * Highest chunk seq already handed to the agent. `read` returns only what came after it, so a
   * second read is the new output rather than the whole buffer over again.
   */
  lastReadSeq: number
  /** See `TerminalSessionListEntry.interrupted`. */
  interrupted?: boolean
  /**
   * agent 提交的命令是否**可能**还在跑。
   *
   * T-573 刀 5：不再由哨兵行判定 —— 哨兵是我们自己的参数，不再写进 shell。
   * 现在是启发式：最后一条输出距今不足 `COMMAND_IDLE_QUIET_MS` 且 shell 还活着就当作在跑。
   * 真实判据见 `commandLooksIdle`。
   */
  commandRunning?: boolean
  /** T-573 刀 5：最后一次吐输出的时刻（毫秒），沉默窗口的起点。 */
  lastOutputAt: number
  /** 旧哨兵字段：T-573 刀 5 后恒为 `undefined`，保留只为兼容旧数据形状。 */
  sentinelToken?: string
  /** 旧哨兵退出码：同上，不再产生。 */
  sentinelExitCode?: number
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const MIN_COLS = 20
const MIN_ROWS = 5
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024
const MAX_ACTIVE_SESSIONS = 32
const EXITED_SESSION_RETENTION_MS = 120_000
const INITIAL_OUTPUT_WAIT_MS = 120
/**
 * A command from the agent is typed into the shell rather than passed to it, and these are the waits
 * that make that safe.
 *
 * `SHELL_READY_TIMEOUT_MS` is what a cold shell gets to paint its prompt when the create call's own
 * budget (`INITIAL_OUTPUT_WAIT_MS`) was not enough. `COMMAND_SUBMIT_DELAY_MS` is the grace period
 * after that, because PSReadLine drops keystrokes that arrive before it is listening — a dropped
 * first character turns `npm run dev` into `pm run dev`. `COMMAND_ECHO_WAIT_MS` then lets the echo
 * land in the buffer, so the tail the caller hands back shows the command line instead of a blank.
 */
const SHELL_READY_TIMEOUT_MS = 2000
const COMMAND_SUBMIT_DELAY_MS = 250
const COMMAND_ECHO_WAIT_MS = 150
/** Ctrl+C — the only keystroke with a settled session-level meaning. See `writeTerminalSession`. */
const INTERRUPT_CHAR = '\u0003'
/**
 * 沉默多久算「这条命令跑完了」（T-573 刀 5），与 C# 侧 `CommandIdleQuietMs` 同值。
 * 不参与任何文本处理，只决定走「attach 还在跑的」还是「重敲」。
 */
const COMMAND_IDLE_QUIET_MS = 1_500

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const terminalSessions = new Map<string, TerminalSession>()
const terminalOutputListeners = new Set<(event: TerminalOutputEvent) => void>()
const terminalExitListeners = new Set<(event: TerminalExitEvent) => void>()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 把事件推给渲染层。
 *
 * 主仓这里是「按 `ownerWindowId` 找到那个 `BrowserWindow`，找不到退回主窗口，
 * 还没有就 return」。sidecar 里没有窗口 —— 而且**「找不到窗口就 return」在本仓
 * 会变成静默丢事件**：`getMainWindow()` 不存在，永远 return，终端一敲就没输出。
 *
 * 所以这里不再找窗口，直接交给 `safeSendMessagePackToWindow`。打包时 esbuild 的
 * `window-ipc-alias` 会把它换成 `window-ipc-shim.mjs`，那个 shim 忽略窗口参数、
 * 把事件变成 `kind:"event"` 帧推给壳；壳再按 `MESSAGEPACK_EVENTS` 加 `:msgpack`
 * 后缀并编码。**后缀只在壳那一层加**，这里加就是 `xxx:msgpack:msgpack`。
 *
 * 参数 `windowId` 保留是为了少改调用点：本仓恒为 `null`，没有语义。
 */
function createWindowEvent(windowId: number | null, channel: string, payload: unknown): void {
  void windowId
  safeSendMessagePackToAllWindows(channel, payload)
}

function emitTerminalOutput(event: TerminalOutputEvent): void {
  terminalOutputListeners.forEach((listener) => listener(event))
}

function emitTerminalExit(event: TerminalExitEvent): void {
  terminalExitListeners.forEach((listener) => listener(event))
}

function isExecutableFile(filePath?: string): filePath is string {
  if (!filePath?.trim()) return false
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function sanitizeEnvironmentOverrides(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const env: Record<string, string> = {}
  for (const [key, rawValue] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    if (typeof rawValue !== 'string') continue
    env[key] = rawValue
  }
  return env
}

function isUsableDirectory(dirPath?: string): dirPath is string {
  if (!dirPath?.trim()) return false
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function resolveCwd(cwd?: string): string {
  if (isUsableDirectory(cwd)) return cwd
  const home = homedir()
  if (isUsableDirectory(home)) return home
  return process.cwd()
}

function isPowerShell(shell: string): boolean {
  const name = shell.split(/[\\/]/).pop()?.toLowerCase()
  return (
    name === 'powershell.exe' || name === 'powershell' || name === 'pwsh.exe' || name === 'pwsh'
  )
}

/**
 * T-573 刀 5（老大 2026-12-03 16:12）：**写进 shell 的就是命令原文**。
 *
 * 原来这里会包一层 `(<cmd>) ; echo "__WC_DONE_<token>__:$?"`，用哨兵行精确回答
 * 「跑完了没、退出码多少」。但那是**我们程序的参数**，写进 shell 就必然出现在回显与输出里，
 * 而 PSReadLine 一旦把它折行重绘，事后再剔除就不可靠。
 *
 * 老大定的口径是：命令与反馈都原样；我们自己的参数属于结构化数据，不进文本。
 * 那就别写进去 —— 不往 stdout 塞东西，就不需要事后拿掉任何东西。
 *
 * 代价（照实记）：完成判据失去确定性信号，降级为启发式（沉默窗口 + shell 存活，
 * 见 `commandLooksIdle`），长静默命令会被误判。`commandRunning` / `sentinelExitCode`
 * 因此不再产生，回执里就不会带这两个字段。
 */
function wrapWithSentinel(session: TerminalSession, command: string): string {
  session.sentinelToken = undefined
  session.sentinelExitCode = undefined
  return command
}

/**
 * 这条会话的最近一条命令看着跑完了没 —— 只看输出流之外的事实（T-573 刀 5）。
 *
 * 判据三样：提交过（`commandRunning === true`）、shell 还活着、且最后一次输出距今
 * 达到 `COMMAND_IDLE_QUIET_MS`。沉默够久就当它跑完了。
 *
 * 它是启发式，**不是事实**：`Start-Sleep 120` 中途就会被算成已完成。
 * 老大 2026-12-03 17:45 在 dev 实测到的「同一条命令跑了两遍」就是拿它当决策依据的结果 ——
 * 所以复用已改由调用方显式给 `terminalId` 决定（刀 6），这里**只用于回执告知**。
 */
function commandLooksIdle(session: TerminalSession): boolean {
  if (session.exitCode !== undefined) return true
  if (session.commandRunning !== true) return false
  return Date.now() - session.lastOutputAt >= COMMAND_IDLE_QUIET_MS
}

function getShellLaunchCandidates(
  preferredShell: string | undefined,
  env: Record<string, string>
): TerminalShellLaunch[] {
  const preferred = preferredShell?.trim()
  // T-544：渲染端传下来的可能是裸名 `pwsh` / `pwsh.exe`，也可能是某个已经不存在的绝对路径。
  // 裸名先翻译一次 —— 数据目录里托管的那份、系统安装的那份，哪个在就用哪个；
  // 都没有就原样交给 spawn 走 PATH（用户自己配在 PATH 里的那种）。
  // 不翻译的表现：只有 Agent 用上 7，终端还停在 5.1（老大 2026-12-01 真机）。
  const resolvedPreferred =
    preferred && isPwshCommand(preferred) ? resolvePwshShell(preferred) : preferred

  if (process.platform === 'win32') {
    // PowerShell 优先：ConPTY 下 cmd.exe 的历史回溯与行内编辑体验都差很多，
    // 而 PSReadLine 带完整的历史、补全与行编辑。cmd 退到候选链末位兜底。
    const shells = [
      resolvedPreferred,
      'powershell.exe',
      'pwsh.exe',
      env.ComSpec || env.COMSPEC || 'cmd.exe'
    ]
      .filter(
        (candidate, index, list): candidate is string =>
          Boolean(candidate) && list.indexOf(candidate) === index
      )
      // T-544 刀 2：每个候选先落到绝对路径。解析不了的**不剔除**，原因有三：
      //   · 剔除后可能一个都不剩，那就只能造一个兜底 —— 比让 spawn 报真错更糟；
      //   · WindowsApps 下的 `pwsh.exe` 是重解析点，`accessSync` 也可能失败，而 spawn 能成；
      //   · 那是用户明确选的，轮不到我们替他否定。
      // 但解析失败必须留痕 —— 以前完全静默，才让「终端还是 5.1」无从下手。
      .map((shell) => {
        const resolved = resolveWindowsExecutable(shell, env)
        if (resolved === null) {
          console.warn(`[terminal] shell 候选解析失败，交给 spawn 试：${shell}`)
          return { shell, args: [] }
        }
        return { shell: resolved, args: [] }
      })
    return shells
  }

  const shells = [resolvedPreferred, env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].filter(
    (candidate, index, list): candidate is string =>
      Boolean(candidate) && list.indexOf(candidate) === index
  )

  const launches = shells
    .filter((candidate) => isExecutableFile(candidate))
    .map((shell) => ({ shell, args: shell === '/bin/sh' ? [] : ['-i'] }))

  return launches.length > 0 ? launches : [{ shell: '/bin/sh', args: [] }]
}

/**
 * Flags for an INTERACTIVE shell. A command from the agent is never one of them.
 *
 * `-Command <cmd>` looks like the obvious way to run something, and it is what this used to do:
 * PowerShell then runs non-interactively, which costs everything a terminal is for. No prompt, no
 * echo of the command, `-NoProfile` so the session does not match the user's own tab, and Ctrl+C
 * kills the whole shell instead of cancelling the line. Typing the command into an interactive shell
 * instead (see `createTerminalSession`) gives back all four, and makes an agent-started tab the same
 * object as one the user opened.
 */
function getLaunchArgs(launch: TerminalShellLaunch): string[] {
  if (process.platform === 'win32') {
    return isPowerShell(launch.shell) ? ['-NoLogo'] : []
  }
  return launch.args
}

function appendSessionOutput(session: TerminalSession, data: string): TerminalOutputChunk {
  // T-573 刀 5：这里原本有一道「哨兵行到了 ⇒ 命令结束」。锚点已不再写进 shell
  // （我们自己的参数不进文本），判据改在输出流之外：沉默窗口 + shell 存活，
  // 见 `commandLooksIdle`。这里只需刷新沉默窗口的起点。
  session.lastOutputAt = Date.now()

  session.nextSeq += 1
  const chunk: TerminalOutputChunk = { seq: session.nextSeq, data }
  session.buffer.push(chunk)
  session.bufferBytes += Buffer.byteLength(data, 'utf8')
  while (session.bufferBytes > MAX_OUTPUT_BUFFER_BYTES && session.buffer.length > 1) {
    const dropped = session.buffer.shift()
    if (!dropped) break
    session.bufferBytes -= Buffer.byteLength(dropped.data, 'utf8')
  }
  return chunk
}

function toSessionRecord(
  session: TerminalSession,
  includeBuffer: boolean
): TerminalSessionListEntry {
  return {
    id: session.id,
    shell: session.shell,
    cwd: session.cwd,
    cols: session.cols,
    rows: session.rows,
    createdAt: session.createdAt,
    title: session.title,
    ...(session.command ? { command: session.command } : {}),
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    ...(session.exitSignal !== undefined ? { exitSignal: session.exitSignal } : {}),
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    ...(session.projectId ? { projectId: session.projectId } : {}),
    ...(session.interrupted ? { interrupted: true } : {}),
    // T-304：`commandRunning` 必须在这里也投影出去。`start` 的复用判据
    // （`terminal-reverse-handler.ts:115/138`）读的是这份记录，不是 `read` 的 view ——
    // 这里漏一个字段，两条判据就恒不成立，每次 `start` 都掉到最后新建 pty，
    // 一个会话攒出一堆 shell（判据 4 失败的真因，不是 sessionId 不匹配）。
    //
    // T-573 刀 5：值改由 `commandLooksIdle`（沉默窗口）给 —— 原先是哨兵行落地的结果，
    // 而那条路径已经退役。直接投影运行位会恒为 true（写下去就置了，没人改回来）。
    ...(session.commandRunning !== undefined
      ? { commandRunning: !commandLooksIdle(session) }
      : {}),
    ...(includeBuffer ? { buffer: session.buffer.slice() } : {})
  }
}

/**
 * T-574：同会话（同一个 dock）里标题撞名时，后来的加 ` (2)`。
 *
 * 作用域按 `sessionId` 而不是全库：dock 只显示本会话的 tab（渲染层按 `sessionId` 过滤），
 * 别的会话里那个同名 tab 用户根本看不见，给它让号反而会让序号莫名其妙地跳。
 * 已退出但还没回收的会话也算在内 —— 120 秒内它还有可能留在 dock 上。
 *
 * 没有 `sessionId` 的会话不参与去重：它不属于任何 dock，也就没有「撞名」这回事。
 */
function uniqueTitleFor(baseTitle: string, sessionId: string | undefined): string {
  const scope = sessionId?.trim()
  if (!scope) return baseTitle

  const taken: string[] = []
  for (const session of terminalSessions.values()) {
    if (session.sessionId === scope) taken.push(session.title)
  }

  return resolveUniqueTerminalTitle(baseTitle, taken)
}

function pruneExpiredExitedSessions(): void {
  const now = Date.now()
  for (const [id, session] of terminalSessions) {
    if (session.exitedAt !== undefined && now - session.exitedAt > EXITED_SESSION_RETENTION_MS) {
      terminalSessions.delete(id)
    }
  }
}

function waitForInitialOutput(session: TerminalSession, timeoutMs: number): Promise<void> {
  if (session.buffer.length > 0 || session.exitCode !== undefined) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      session.signalFirstOutput = () => {}
      resolve()
    }, timeoutMs)
    session.signalFirstOutput = () => {
      clearTimeout(timer)
      session.signalFirstOutput = () => {}
      resolve()
    }
  })
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Snapshot of every live session, oldest first.
 *
 * The buffer is opt-in because it is the whole 64 KB the pty wrote; only the two callers that turn it
 * into text for a reader (the terminal:list handler, and the agent's read action) need it.
 */
export function listTerminalSessionRecords(includeBuffer = false): TerminalSessionListEntry[] {
  pruneExpiredExitedSessions()
  return Array.from(terminalSessions.values())
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((session) => toSessionRecord(session, includeBuffer))
}

/**
 * T-380：还活着的终端会话数（pty 未退出）。
 *
 * 口径与 `createTerminalSession` 的配额判据**完全一致**（`exitCode === undefined`）——
 * 两者回答的是同一个问题：「有几个 pty 还在跑」。
 *
 * 已退出但仍留在 Map 里等回收的那些**不算**：它们不持有 pty，不值得给 sidecar 续命。
 * 这一点很要紧 —— 若把「选项卡还开着」当活跃，一个忘了关的死终端能让 sidecar 永不回收，
 * 正好是 T-191 要治的病。
 */
export function countActiveTerminalSessions(): number {
  pruneExpiredExitedSessions()
  let active = 0
  for (const session of terminalSessions.values()) {
    if (session.exitCode === undefined) active += 1
  }
  return active
}

export async function createTerminalSession(
  args: CreateTerminalSessionArgs
): Promise<CreateTerminalSessionResult> {
  pruneExpiredExitedSessions()

  const activeCount = Array.from(terminalSessions.values()).filter(
    (s) => s.exitCode === undefined
  ).length
  if (activeCount >= MAX_ACTIVE_SESSIONS) {
    return {
      error: `Terminal session quota exceeded (${MAX_ACTIVE_SESSIONS} active sessions).`
    }
  }

  // 主仓按发起窗口路由事件；sidecar 只有一个对端（壳），所以恒为 null。
  // 字段留着是为了 `toSessionRecord` / `createWindowEvent` 的签名与主仓一致，
  // 减少同步时的冲突面。
  const ownerWindowId = null
  const env = { ...process.env, ...sanitizeEnvironmentOverrides(args.env) } as Record<string, string>
  const requestedCwd = args.cwd?.trim()
  const cwd = resolveCwd(requestedCwd)
  const cols = Math.max(MIN_COLS, Math.floor(args.cols ?? DEFAULT_COLS))
  const rows = Math.max(MIN_ROWS, Math.floor(args.rows ?? DEFAULT_ROWS))
  const command = args.command?.trim() || undefined
  let lastError = 'Unknown error'

  for (const launch of getShellLaunchCandidates(args.shell, env)) {
    try {
      const pty = await resolveTerminalBackend().spawn({
        file: launch.shell,
        args: getLaunchArgs(launch),
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env: {
          ...env,
          TERM: env.TERM?.trim() || 'xterm-256color'
        }
      })

      const id = `term-${randomUUID()}`
      const session: TerminalSession = {
        id,
        pty,
        shell: launch.shell,
        cwd,
        cols,
        rows,
        createdAt: Date.now(),
        title: uniqueTitleFor(
          args.title?.trim() || launch.shell.split(/[\\/]/).pop() || launch.shell,
          args.sessionId?.trim()
        ),
        ...(command ? { command } : {}),
        ...(args.sessionId?.trim() ? { sessionId: args.sessionId.trim() } : {}),
        ...(args.projectId?.trim() ? { projectId: args.projectId.trim() } : {}),
        buffer: [],
        bufferBytes: 0,
        nextSeq: 0,
        lastReadSeq: 0,
        ownerWindowId,
        lastOutputAt: Date.now(),
        signalFirstOutput: () => {}
      }
      terminalSessions.set(id, session)

      pty.onData((data) => {
        const chunk = appendSessionOutput(session, data)
        session.signalFirstOutput()
        const event: TerminalOutputEvent = { id, data, seq: chunk.seq }
        createWindowEvent(session.ownerWindowId, 'terminal:output', event)
        emitTerminalOutput(event)
      })

      pty.onExit(({ exitCode, signal }) => {
        session.exitCode = exitCode
        session.exitSignal = signal
        session.exitedAt = Date.now()
        session.signalFirstOutput()
        const event: TerminalExitEvent = {
          id,
          exitCode,
          ...(signal !== undefined ? { signal } : {})
        }
        createWindowEvent(session.ownerWindowId, 'terminal:exit', event)
        emitTerminalExit(event)
      })

      await waitForInitialOutput(session, INITIAL_OUTPUT_WAIT_MS)

      // The command goes IN, not on the launch line — this is the half that makes an agent-started
      // tab behave like one the user opened, with the command typed at the prompt. See getLaunchArgs.
      // The read cursor stays at 0, so whoever asked for the terminal gets the prompt plus the echoed
      // command as its opening `tail` and the first `read` starts from there.
      if (command && session.exitCode === undefined) {
        // A cold shell can take well over the 120 ms the create call budgets for its first output. If
        // nothing has arrived yet, wait for the prompt properly before typing — a keystroke sent
        // before the shell is listening is simply dropped, and a dropped first character turns
        // `npm run dev` into `pm run dev`.
        if (session.buffer.length === 0) {
          await waitForInitialOutput(session, SHELL_READY_TIMEOUT_MS)
        }
        await delay(COMMAND_SUBMIT_DELAY_MS)
        try {
          // T-573 刀 5：写下去的就是命令原文，不再包哨兵、不再登记。
          const wrapped = wrapWithSentinel(session, command)
          session.pty.write(`${wrapped}\r`)
          session.commandRunning = true
          session.lastOutputAt = Date.now()
        } catch {
          // The shell exited while we waited for its prompt. onExit already recorded that, and the
          // caller reads `status` to tell an exited terminal from a running one.
        }
        await delay(COMMAND_ECHO_WAIT_MS)
      }

      createWindowEvent(ownerWindowId, 'terminal:created', toSessionRecord(session, false))

      return {
        id,
        shell: session.shell,
        cwd,
        cols,
        rows,
        createdAt: session.createdAt,
        title: session.title,
        ...(command ? { command } : {})
      }
    } catch (error) {
      lastError = `${launch.shell}: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  const cwdHint =
    requestedCwd && requestedCwd !== cwd
      ? ` Requested cwd: ${requestedCwd}. Fallback cwd: ${cwd}.`
      : ` Cwd: ${cwd}.`
  return { error: `Failed to start terminal shell.${cwdHint} Last error: ${lastError}` }
}

export function onTerminalSessionOutput(
  listener: (event: TerminalOutputEvent) => void
): () => void {
  terminalOutputListeners.add(listener)
  return () => terminalOutputListeners.delete(listener)
}

export function onTerminalSessionExit(listener: (event: TerminalExitEvent) => void): () => void {
  terminalExitListeners.add(listener)
  return () => terminalExitListeners.delete(listener)
}

export async function getTerminalSessionSnapshot(
  id: string
): Promise<TerminalSessionListEntry | undefined> {
  pruneExpiredExitedSessions()
  const session = terminalSessions.get(id)
  return session ? toSessionRecord(session, true) : undefined
}

/**
 * The terminal's output since its last read, as plain text, plus the shell's liveness.
 *
 * `read` follows the tail instead of re-taking a snapshot. A snapshot answers "what ever happened",
 * which buries the new lines inside text the model has already paid for — and on the second read that
 * is most of the answer. The cursor also makes the text self-describing: after the user presses
 * Ctrl+C, the new output is `^C` followed by a fresh prompt, so the model can see the command stopped
 * without anyone having to model "is a command running" (which node-pty cannot answer on Windows).
 *
 * Returns undefined when there is no such terminal.
 */
export async function readTerminalOutput(id: string): Promise<TerminalOutputView | undefined> {
  pruneExpiredExitedSessions()
  const session = terminalSessions.get(id)
  if (!session) return undefined

  const fresh = session.buffer.filter((chunk) => chunk.seq > session.lastReadSeq)
  session.lastReadSeq = session.nextSeq

  return {
    // Empty is a real answer — "nothing new since you last looked" — and the caller says so in words
    // rather than handing the model a blank it cannot tell from a broken read.
    //
    // T-573 刀 5（老大 2026-12-03 16:12）：**出口不做任何文本处理**。
    //
    // 命令与反馈都原样交给模型。我们自己的参数（sessionId / 状态 / 退出码）走结构化字段，
    // 不进文本 —— 所以也就没有「把锚点剔除」这个动作。原来这里的
    // `stripSentinel(transcript.agentView(...))` 已随 `TerminalTranscript` 一并退役：
    // 锚点不再写进 shell（见 `submitTerminalCommand`），没有东西需要剥。
    //
    // `renderTerminalBuffer` **保留**：它把 pty 的原始字节投影成文本（去 ESC、
    // 把 `\r` 折叠成屏幕上的样子），这是「读屏」而不是「改我们的数据」——
    // 没有它，模型看到的是终端控制序列而不是终端显示的东西。
    text: fresh.length > 0 ? renderTerminalBuffer(fresh) : '',
    status: session.exitCode === undefined ? 'running' : 'exited',
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    // T-573 刀 5：这里原来直读 `session.commandRunning` —— 那个字段写下去时就置 true，
    // 之后没有任何东西会把它改回来（锚点退役了），直接报它等于永远说「在跑」。
    // 唯一有意义的答案是 `commandLooksIdle` 的反面：沉默窗口没到且 shell 还活着。
    ...(session.commandRunning === true ? { commandRunning: !commandLooksIdle(session) } : {})
  }
}

/**
 * Types a command into an already-running shell, exactly as the user would at its prompt, and returns
 * what that produced.
 *
 * T-573 刀 6（老大 2026-12-03 17:48）：这是 `start` 带了 `terminalId` 时唯一走的路。
 * 不再先问「它是否还在跑」—— 那个问题只能靠猜（静默窗口），而猜错就是同一命令跑两遍。
 * 写进去之后能不能成，由 shell 自己回答：正在跑的命令会让它排队，用户在某站点里只能敲 ctrl+c。
 */
export async function submitTerminalCommand(
  id: string,
  command: string
): Promise<{ success?: true; view?: TerminalOutputView; error?: string }> {
  pruneExpiredExitedSessions()
  const session = terminalSessions.get(id)
  if (!session) return { error: 'Terminal not found' }
  if (session.exitCode !== undefined) return { error: 'Terminal already exited' }

  try {
    // T-573 刀 5：同样不包哨兵、不登记 —— 写进 shell 的就是命令原文。
    const wrapped = wrapWithSentinel(session, command)
    session.pty.write(`${wrapped}\r`)
    session.commandRunning = true
    session.lastOutputAt = Date.now()
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  // 游标原地不动：`readTerminalOutput` 会把回显与新输出一并交出去，
  // 所以 tail 从「上次读到的地方」开始，而不是上一轮的日志。
  session.interrupted = false
  await delay(COMMAND_ECHO_WAIT_MS)

  const view = await readTerminalOutput(id)
  return view ? { success: true, view } : { error: 'Terminal not found' }
}

export async function writeTerminalSession(
  id: string,
  data: string
): Promise<{ success?: true; error?: string }> {
  pruneExpiredExitedSessions()
  const session = terminalSessions.get(id)
  if (!session) return { error: 'Terminal not found' }
  if (session.exitCode !== undefined) return { error: 'Terminal already exited' }
  try {
    session.pty.write(data)
    // Ctrl+C is the one input whose meaning is settled at the session level: whether it cancelled a
    // running command or an empty prompt line, no command is running afterwards. Nothing else says
    // so — the shell stays alive and no exit code ever arrives — which is why the mark is kept here,
    // off the wire, instead of being derived from output the model would have to guess at. Any other
    // keystroke means the user has taken the tab back, so the mark comes off.
    session.interrupted = data.includes(INTERRUPT_CHAR)
    return { success: true }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

export async function killTerminalSession(id: string): Promise<{ success?: true; error?: string }> {
  pruneExpiredExitedSessions()
  const session = terminalSessions.get(id)
  if (!session) return { error: 'Terminal not found' }
  if (session.exitCode !== undefined) return { success: true }
  try {
    session.pty.kill()
    return { success: true }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

export function killAllTerminalSessions(): void {
  terminalSessions.forEach((session) => {
    if (session.exitCode !== undefined) return
    try {
      session.pty.kill()
    } catch {
      // ignore
    }
  })
  terminalSessions.clear()
}

// ---------------------------------------------------------------------------
// IPC Handler Registration
// ---------------------------------------------------------------------------

/**
 * 正向前缀 `terminal:` 的处理函数表（T-182）。
 *
 * 与主仓的差别只有两处，都是为了本仓的表驱动式注册：
 *
 * 1. 主仓调 `registerMessagePackHandler(name, fn)` 全局登记；本仓收集成一张表，
 *    由 `terminal-runtime.ts` 统一交给 `sidecar/runtime.mjs`。
 * 2. 主仓的 handler 拿得到 `event.sender`（发起窗口），用来给终端算
 *    `ownerWindowId`；本仓没有窗口，`createTerminalSession` 也只收一个参数。
 *
 * 六个处理函数的**函数体一行没改** —— 它们只碰 `terminalSessions` 这张 Map，
 * 从来不碰 Electron。
 */
export function registerTerminalHandlers(): Record<
  string,
  (params: unknown) => Promise<unknown>
> {
  const handlers: Record<string, (params: unknown) => Promise<unknown>> = {}

  const registerMessagePackHandler = <TIn>(
    name: string,
    handler: (args: TIn) => Promise<unknown>
  ): void => {
    handlers[name] = (params: unknown) => handler(params as TIn)
  }

  registerMessagePackHandler<CreateTerminalSessionArgs>('terminal:create', async (args) => {
    return await createTerminalSession(args)
  })

  registerMessagePackHandler<{ id: string; data: string }>('terminal:input', async (args) => {
    return await writeTerminalSession(args.id, args.data)
  })

  registerMessagePackHandler<{ id: string; cols: number; rows: number }>(
    'terminal:resize',
    async (args) => {
      pruneExpiredExitedSessions()
      const session = terminalSessions.get(args.id)
      if (!session) return { error: 'Terminal not found' }
      if (session.exitCode !== undefined) return { success: true }
      try {
        const cols = Math.max(MIN_COLS, Math.floor(args.cols))
        const rows = Math.max(MIN_ROWS, Math.floor(args.rows))
        // T-274 §5.5：尺寸没变就不碰 pty。
        //
        // 这是最后一道闸 —— 渲染层的 `fit()` 有 7 个触发源，每次都会问一次尺寸；
        // 即便渲染层已经按尺寸去重，也挡不住「另一个窗口 / 另一条路径」发一条同尺寸的。
        //
        // 为什么必须在 sidecar 侧也挡：Windows 上 PSReadLine 收到 resize 会把当前
        // 输入行**整个重画一遍**，而重画是纯增量写进 PTY 流的。于是每一次多余的同尺寸
        // resize 都往缓冲里追加一份「prompt + 已输入命令」，agent `read` 回来就是
        // 「同一行吐 N 遍」。实测见 `scripts/probes/terminal-resize-echo.mjs`：
        // 不 resize 时标记 2 次（回显 + 输出），连发 5 条 resize 后 12 次。
        if (cols === session.cols && rows === session.rows) {
          return { success: true, unchanged: true }
        }
        session.pty.resize(cols, rows)
        session.cols = cols
        session.rows = rows
        return { success: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  registerMessagePackHandler<{ id: string }>('terminal:kill', async (args) => {
    return await killTerminalSession(args.id)
  })

  registerMessagePackHandler<{ id: string }>('terminal:get', async (args) => {
    const session = await getTerminalSessionSnapshot(args.id)
    return session ? { success: true, session } : { success: false, error: 'Terminal not found' }
  })

  registerMessagePackHandler<undefined>('terminal:list', async () => {
    return listTerminalSessionRecords(true)
  })

  return handlers
}
