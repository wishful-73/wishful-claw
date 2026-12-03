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
import { randomUUID, randomBytes } from 'crypto'
import { statSync, accessSync, constants } from 'fs'
// T-539 刀 1：后端抽象。node-pty 的 import 只在 `terminal-backend.ts` 里，
// 这个文件只认契约，以后并发 MiniPty 才不用碰会话存储。
import { resolveTerminalBackend, type TerminalBackendSession } from './terminal-backend'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { renderTerminalBuffer } from './terminal-output-text'
// T-304：哨兵剥离与解析只有一份实现，host 与渲染层共用，避免两侧正则漂移。
import { extractSentinelCode, stripSentinel, SENTINEL_PREFIX } from '../../shared/terminal-sentinel'
// T-573 刀 4：给模型看的那一份按「我们自己写下去的区间」切，不再只靠形态剥。
// 与 C# 侧 `TerminalTranscript` 同口径 —— 两条后端必须给模型同一个视图。
import { TerminalTranscript } from '../../shared/terminal-transcript'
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
   * The tab is alive but no command is running in it — the user pressed Ctrl+C. Present so `start`
   * can tell "attach to the thing still running" from "type the command again"; see
   * `writeTerminalSession`.
   */
  interrupted?: boolean
  /**
   * T-304：这条记录对应的命令是否还在跑（由哨兵判定）。
   *
   * 和上面的 `interrupted` 是互补的两半：`interrupted` 说"被 Ctrl+C 掐了"，
   * 这个说"哨兵已经带回退出码、它自己跑完了"。两者合起来才等于"可以重打命令"，
   * 在此之前 `start` 只认前者，跑完的命令被当成"还在跑"，只能新开 pty。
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
 * 现在哨兵把它变成确定的事实：`commandRunning` 与 `commandExitCode` 由真正的命令结束
 * 信号填充，不再依赖 node-pty 拿不到的前台进程信息。
 */
export interface TerminalOutputView {
  text: string
  status: 'running' | 'exited'
  exitCode?: number
  /** T-304：最近提交的那条命令是否还在跑。`undefined` 表示这条命令没能套哨兵。 */
  commandRunning?: boolean
  /** T-304：最近提交的那条命令的退出码。 */
  commandExitCode?: number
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
   * T-304：agent 提交的命令是否还在跑。
   *
   * 以前 `start` 拿 `exitCode === undefined` 当"命令还在跑"，可那指的是**交互 shell 进程**
   * 还活着 —— 交互 shell 跑完 `echo` 根本不退出，于是这条判据几乎恒为真，同一条命令
   * 在同一个 session 里永远只会真正执行一次（第二次只 attach，返回空）。
   *
   * 现在改由哨兵行说话：命令提交时包一层 `(...) ; echo "__WC_DONE_<token>__:<code>"`，
   * 输出里出现该 token ⇒ 命令结束、`commandRunning = false`。
   * 长驻命令（`npm run dev`）永远不出 token ⇒ 正确保持 `true`。
   *
   * 缺省 `undefined` 表示"没有哨兵"，按老行为处理（见 `submitTerminalCommand`）。
   */
  commandRunning?: boolean
  /** 本 session 的哨兵 token；`undefined` 表示这条命令没法包（多行等）。 */
  sentinelToken?: string
  /** 哨兵带回来的退出码，供 `start` / `read` 回给 agent。 */
  sentinelExitCode?: number
  /**
   * T-573 刀 4：这条会话【我们写下去的】每一行，用作区间切分依据。
   *
   * 与 C# 侧挂在 `PtySession` 上的 `Transcript` 同地位：为什么挂在会话上而不是全局 ——
   * 同时开着多条终端时，A 会话的锚点不该影响 B 会话。
   */
  transcript: TerminalTranscript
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
 * T-304：给命令套上哨兵，返回真正要打进 shell 的那一行。
 *
 * 返回原命令表示"这条命令没法安全地包"—— 调用方据此把 `commandRunning` 留在 undefined，
 * 退回老行为，而不是误判成"已经跑完"。
 *
 * 不能包的情况：
 *  - 多行命令：`\r` 会把它切成几条，括号跨行在 cmd 下直接语法错误。
 *  - 含 `\r` / `\n`。
 *  - 已经以 `&` / `|` 等控制符收尾的怪东西不管，括号包得住。
 *
 * PowerShell 用 `$LASTEXITCODE`；但它在纯 cmdlet（如 `Write-Host`）之后不会被更新，
 * 会残留上一条外部命令的码。所以取 `$?` 优先：成功记 0，失败优先 `$LASTEXITCODE`。
 * 这比"直接信 `$LASTEXITCODE`"更接近真实语义。
 */
function wrapWithSentinel(session: TerminalSession, command: string): string {
  const trimmed = command.trim()
  if (trimmed === '' || /[\r\n]/.test(trimmed)) {
    session.sentinelToken = undefined
    return command
  }

  const token = randomBytes(8).toString('hex')
  session.sentinelToken = token

  const echo = isPowerShell(session.shell)
    ? // PowerShell 的退出码不能只信一个变量。2026-11-16 在 PowerShell 5.1 上重测（T-332）：
      //
      //   $? 是「上一条语句成不成功」，cmdlet 和外部命令都认；但它**不含**具体码值。
      //   $LASTEXITCODE 只由外部命令更新，跑 cmdlet 时**保留上一条的值**（是残留，不是 0）。
      //
      // 两个坑叠在一起：
      //   · 只看 $LASTEXITCODE → `Get-Item 不存在` 会报上一条外部命令的残留码
      //   · 只看 $? 且不清残留 → cmdlet 成功时仍读到残留码（实测报 3）
      //
      // 所以两条都要：**命令前清空 LASTEXITCODE**（见 `wrapWithSentinel` 的 PS 分支），
      // 命令后先落 `$?`，$LASTEXITCODE 为 null 时用 `$?` 换算。
      // 先落变量再拼字符串 —— 直接内联会让 $? 被表达式自身覆盖，实测失败命令会报 0。
      `$wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; Write-Output ("${SENTINEL_PREFIX}${token}__:$wcres")`
    : `echo "${SENTINEL_PREFIX}${token}__:$?"`

  // T-332：**PowerShell 下不能加 `(...)`**。
  //
  // `(...)` 是分组运算符，分组里的 stdout 要参与后续运算，PowerShell 会先**捕获**
  // 它、转成字符串，用的是 `[Console]::OutputEncoding`（本机实测 gb2312）。而 node /
  // git 这类程序写的是 UTF-8 字节，被按 GBK 解一次就成了「涓枃娴」（U+6D93 U+E15F…）。
  //
  // 实测对照（`.wishful-work/notes/fix-verify-probe.mjs`）：
  //   `(cmd) ; 哨兵`    → 中文 U+6D93 U+E15F（乱码），退出码 0 ✅
  //   `cmd ; 哨兵`      → 中文 U+4E2D U+6587（正确），退出码 0 ✅
  //   `失败cmd ; 哨兵`  → 退出码 3 ✅（去掉括号不影响 $? / $LASTEXITCODE）
  //
  // 顺带修掉 T-304 §9.4 记过的另一个症状：`(...)` 里放 `a; b` 会报「表达式中缺少
  // 右")"」，命令压根不执行。不包括号就没有这个限制。
  //
  // sh 继续用 `( ... )`：POSIX 分组是子 shell，stdout 直通、不经过字符集转换，
  // 还能避免 cd 之类影响父 shell。cmd.exe 不认括号，本来就不包。
  const shellName = session.shell.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (shellName === 'cmd.exe' || shellName === 'cmd') return command

  // 命令前清 `$LASTEXITCODE`：否则 cmdlet 会把上一条外部命令的残留码当自己的结果。
  // `$?` 不受影响（它由紧邻的那条语句决定），所以清残留不会让外部命令的码失真 ——
  // 实测 5/5 通过：外部成功 0 / 外部失败 3 / cmdlet 成功 0 / cmdlet 失败 1 / 含分号 0。
  // 见 `.wishful-work/notes/exitcode-variants-probe.mjs`。
  if (isPowerShell(session.shell)) {
    return `$global:LASTEXITCODE = $null; ${trimmed} ; ${echo}`
  }

  return `(${trimmed}) ; ${echo}`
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
  // T-304：哨兵行到了 ⇒ 命令结束，退出码带回。判定放在入缓冲之前，
  // 因为随后的 `start` / `read` 会立刻读 `commandRunning`。
  if (session.commandRunning) {
    const code = extractSentinelCode(data)
    if (code !== undefined) {
      session.commandRunning = false
      session.sentinelExitCode = code
      session.interrupted = false
    }
  }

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
    ...(session.commandRunning !== undefined ? { commandRunning: session.commandRunning } : {}),
    ...(includeBuffer ? { buffer: session.buffer.slice() } : {})
  }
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
        title: args.title?.trim() || launch.shell.split(/[\\/]/).pop() || launch.shell,
        ...(command ? { command } : {}),
        ...(args.sessionId?.trim() ? { sessionId: args.sessionId.trim() } : {}),
        ...(args.projectId?.trim() ? { projectId: args.projectId.trim() } : {}),
        buffer: [],
        bufferBytes: 0,
        nextSeq: 0,
        lastReadSeq: 0,
        ownerWindowId,
        transcript: new TerminalTranscript(),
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
          // T-304：首跑同样要包哨兵。原来这里写的是裸命令，`commandRunning` 恒为 undefined，
          // 哨兵永远不出现 ⇒ 「命令跑完了」永远不可判定，复用分支只能 attach 到空回。
          const wrapped = wrapWithSentinel(session, command)
          // T-573 刀 4：写下去的**原样文本**当场登记，之后出口按区间切。
          // 只有真套上哨兵才登记 —— 没包的命令（多行 / cmd.exe）没有可切分两端。
          if (wrapped !== command && session.sentinelToken) {
            session.transcript.register(session.sentinelToken, wrapped)
          }
          session.pty.write(`${wrapped}\r`)
          session.commandRunning = wrapped !== command
          session.sentinelExitCode = undefined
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
    // T-573 刀 4：先按**登记过的区间**切（我们自己写下去的回声 + 锚点），再跑 `stripSentinel` 兜底。
    //
    // 两道分工不同：区间切分认的是「这段是不是我写的」（位置/登记），剥不动用户数据；
    // `stripSentinel` 只处理「token 被 PSReadLine 折行重绘整段盖掉、按位置已认不出」的包装残碎
    // （T-365），那种仍是我们自己的字面量。去掉它会让旧场景回退。
    // 渲染层不走这里，它继续只用 `stripSentinel`（T-573 §六：不动渲染层）。
    text:
      fresh.length > 0
        ? stripSentinel(session.transcript.agentView(renderTerminalBuffer(fresh)))
        : '',
    status: session.exitCode === undefined ? 'running' : 'exited',
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    // T-304 裁定 3：最近一条命令的退出码单独回传 —— 它与 pty 的 `exitCode` 是两件事：
    // 这个说的是"你上次让我跑的命令怎样了"，pty 那个说的是"shell 死没死"。
    ...(session.sentinelExitCode !== undefined
      ? { commandExitCode: session.sentinelExitCode }
      : {}),
    ...(session.commandRunning !== undefined ? { commandRunning: session.commandRunning } : {})
  }
}

/**
 * Types a command into an already-running shell, exactly as the user would at its prompt, and returns
 * what that produced.
 *
 * This is what `start` uses when it finds its terminal alive but idle: re-using the tab is right,
 * attaching to it is not — the command the model asked for is no longer running, and an attach would
 * hand back a bare prompt as if it were output.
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
    // T-304：包一层哨兵，让"命令跑完了"变成输出里可检测的事实。
    // 写法是 `<cmd> ; <取码并打印哨兵>`。**PowerShell 下不加括号** —— 加括号会让它
    // 捕获 stdout 并按 GBK 转字符串，把外部程序的中文输出弄乱（T-332）。
    // 取码细节见 `wrapWithSentinel`（PowerShell 的 `$?` 与 `$LASTEXITCODE` 各有坑，已实测）。
    const wrapped = wrapWithSentinel(session, command)
    // T-573 刀 4：同 `createTerminalSession` 的写法 —— 真套上哨兵才登记。
    if (wrapped !== command && session.sentinelToken) {
      session.transcript.register(session.sentinelToken, wrapped)
    }
    session.pty.write(`${wrapped}\r`)
    session.commandRunning = wrapped !== command
    session.sentinelExitCode = undefined
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  // The command is running again, so the tab is no longer idle. The read cursor stays where it was,
  // and readTerminalOutput picks up the echoed command and whatever the new run printed.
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
