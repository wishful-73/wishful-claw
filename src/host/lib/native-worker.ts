// 500 行豁免（2026-10-28，行数以实际为准，AGENTS.md §大文件拆分 第 5 条第 3 类）：
// Worker 子进程的一生都在这一个模块 —— 拉起、命名管道握手、请求路由与取消、
// 崩溃重启退避、退出清理。这些逻辑共享同一个 ChildProcess 与 rpc 在途表，
// 拆开等于把「一个子进程」切成几段，排查挂起/重连要来回跳文件。
// Electron types available via electron-vite/node
import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import * as net from 'net'
import * as path from 'path'
import { decode, encode } from '@msgpack/msgpack'
import { app } from '../host-api'
import { logError, logWarn } from './logger'
import { safeSendMessagePackToAllWindows } from '../window-ipc'
import { readPersistedSettings, SETTINGS_STORAGE_KEY } from './settings-store'
import { resolveDataDir, resolveProjectDirName } from './data-dir'
import { resolvePwshShell } from './pwsh-runtime'
import { WISHFULCLAW_PROJECT_DIR_ENV } from '../../shared/project-dir'

const DEFAULT_TIMEOUT_MS = 60_000
const CONNECT_TIMEOUT_MS = 10_000
// CONNECT_RETRY_MS not needed in simplified version
const FRAME_HEADER_BYTES = 4
const MAX_FRAME_BYTES = 256 * 1024 * 1024

type PendingRequest = {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  /** Caller-supplied cancel key, kept so normal completion can unregister it. */
  cancelKey?: string
  /** Set after cancelPendingRequest() so late responses are ignored. */
  cancelled?: boolean
}

type NativeWorkerResponse = {
  id?: number
  result?: unknown
  error?: string
}

type NativeWorkerEventFrame = {
  event?: string
  params?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

class NativeWorkerManager {
  private child: ChildProcess | null = null
  private socket: net.Socket | null = null
  private _endpoint: string | null = null
  get endpoint(): string | null { return this._endpoint }
  private events = new EventEmitter()
  private pending = new Map<number, PendingRequest>()
  /** Caller-supplied cancel keys → internal request ids (registered at id assignment). */
  private cancelKeys = new Map<string, number>()
  private readChunks: Buffer[] = []
  private readBufferedBytes = 0
  private pendingFrameLength = -1
  private nextId = 1
  private startPromise: Promise<void> | null = null
  // S-191: sidecar:lifecycle 的信号状态。曾经成功连上过 ⇒ 之后的断连才值得通知
  // 渲染端（首启失败不算「断开」）；disconnectedNotified 防重复发（退出/断连多路
  // 汇聚到 closeWorker）；shuttingDown 让主动退出静默，不误报为异常断连。
  private everConnected = false
  private disconnectedNotified = false
  private shuttingDown = false

  get isRunning(): boolean {
    return (
      this.child !== null &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.socket !== null &&
      !this.socket.destroyed
    )
  }

  get processId(): number | null {
    return this.child?.pid ?? null
  }

  async ensureStarted(): Promise<void> {
    if (this.isRunning) return
    if (!this.startPromise) {
      this.startPromise = this.start().finally(() => {
        this.startPromise = null
      })
    }
    await this.startPromise
  }

  onEvent(eventName: string, listener: (params: unknown) => void): () => void {
    this.events.on(eventName, listener)
    return () => this.events.off(eventName, listener)
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    cancelKey?: string
  ): Promise<T> {
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS

    await this.ensureStarted()

    const socket = this.socket
    if (!socket || !this.isRunning) {
      throw new Error('Worker is not running')
    }

    const id = this.nextId++
    // Register the cancel key at the same moment the id is assigned — callers
    // can cancel while the request is in flight (the id is internal otherwise).
    if (cancelKey) {
      this.cancelKeys.set(cancelKey, id)
    }
    const payload = encode({ id, method, params: params ?? {} })
    const frame = createFrame(payload)

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.cancelKeys.delete(cancelKey ?? '')
        reject(new Error(`Worker request timed out: ${method} (${effectiveTimeoutMs}ms)`))
      }, effectiveTimeoutMs)

      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer, cancelKey })
      socket.write(frame)
    })
  }

  /**
   * Best-effort cancellation of an in-flight worker request. Sends
   * `worker/cancel` (fire-and-forget — the worker does not reply to it),
   * clears the timeout and rejects the original promise immediately.
   */
  cancelByKey(cancelKey: string): boolean {
    const requestId = this.cancelKeys.get(cancelKey)
    if (requestId === undefined) {
      console.warn('[Worker] cancel key not registered:', cancelKey)
      return false
    }
    this.cancelKeys.delete(cancelKey)
    this.cancelRequest(requestId)
    return true
  }

  cancelRequest(requestId: number): void {
    const pending = this.pending.get(requestId)
    if (!pending || pending.cancelled) return

    const socket = this.socket
    if (socket && this.isRunning) {
      try {
        const payload = encode({ id: this.nextId++, method: 'worker/cancel', params: { requestId } })
        socket.write(createFrame(payload))
      } catch (error) {
        console.warn('[Worker] failed to send worker/cancel:', error)
      }
    }

    pending.cancelled = true
    clearTimeout(pending.timer)
    this.pending.delete(requestId)
    pending.reject(new Error(`Worker request cancelled: ${pending.method}`))
  }

  private async start(): Promise<void> {
    const workerPath = resolveWorkerPath()
    if (!workerPath) {
      throw new Error('Worker binary not found. Build the .NET project first.')
    }

    const endpoint = createEndpoint()
    console.log('[Worker] spawning', { workerPath, endpoint })

    // Read defaultShell from persisted settings and inject as env var
    const resolvedDataDir = resolveDataDir()
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WISHFULCLAW_DATA_DIR: resolvedDataDir,
      [WISHFULCLAW_PROJECT_DIR_ENV]: resolveProjectDirName(),
      // T-051：显式声明实例身份。worker 侧据此拒绝「非 prod 却解析到生产库」——
      // 该守卫必须由启动方喂身份，否则子进程只能靠猜（它只看得见环境变量，
      // 而环境变量恰恰是从宿主进程原样继承来的，正是污染源）。
      WISHFULCLAW_INSTANCE_KIND: app.isPackaged ? 'prod' : 'dev'
    }
    console.log('[Worker] data directory', resolvedDataDir)
    // Propagate the main process's log level so the Worker matches dev/prod
    // verbosity (main: debug in dev, error when packaged; Worker default: warn).
    if (!workerEnv.WISHFUL_CLAW_LOG_LEVEL) {
      workerEnv.WISHFUL_CLAW_LOG_LEVEL = resolveWorkerLogLevel()
    }
    try {
      const persisted = readPersistedSettings(SETTINGS_STORAGE_KEY) as
        { state?: { defaultShell?: string } } | null
      const defaultShell = persisted?.state?.defaultShell
      if (defaultShell) {
        // T-527 刀 4：用户选的是「pwsh」这个意图，数据目录里那个 pwsh 才是有路径的东西。
        // 在这里翻译成绝对路径（没有运行时则原样传，由 C# 候选链回落到 5.1），
        // 不在 C# 里再加一条数据目录候选 —— 两处各认一套换版本后必有一边失效。
        workerEnv.WISHFUL_SHELL = resolvePwshShell(defaultShell)
      }
    } catch { /* ignore — settings file may not exist yet */ }

    // CodeGraph 不再往 worker 注入任何东西（S-303）：引擎已是独立 AOT exe
    // （MCP stdio server），语法库由它自己按 `{AppContext.BaseDirectory}/grammars`
    // 即 `plugins/codegraph/bin/grammars` 查找。以前这里注入的 CODEGRAPH_HOME 与
    // WISHFULCLAW_CODEGRAPH_GRAMMARS_DIR 在 C# 侧已经没有任何消费者。

    const child = spawn(workerPath, ['--ipc', endpoint], {
      cwd: path.dirname(workerPath),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: workerEnv
    })

    this.child = child
    this._endpoint = endpoint

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        console.warn(`[Worker] ${text}`)
        logWarn('worker', text)
      }
    })

    child.on('exit', (code, signal) => {
      console.log('[Worker] exited', { code, signal })
      logWarn('worker', `Worker exited: code=${code} signal=${signal}`)
      this.closeWorker(new Error(`Worker exited with code ${code}`))
    })

    child.on('error', (error) => {
      console.error('[Worker] spawn error', error)
      logError('worker', `Spawn error: ${error.message}`, { stack: error.stack })
      this.closeWorker(error)
    })

    // Connect to the worker's IPC endpoint
    await this.connect(endpoint)

    // Verify connectivity
    await this.request('worker/ping', {}, 10_000)
    console.log('[Worker] connected', { pid: child.pid })

    // S-191: 曾连上过 ⇒ 本次是重启。补发 reconnected，解除挂起的断连标记，
    // 让渲染端重新同步运行时设置（App.tsx / agent-bridge.ts 的既有订阅此前从无信号）。
    if (this.everConnected) {
      this.disconnectedNotified = false
      safeSendMessagePackToAllWindows('sidecar:lifecycle', { state: 'reconnected' })
    }
    this.everConnected = true
  }

  private async connect(endpoint: string): Promise<void> {
    // Pass the full endpoint path directly to net.createConnection.
    // On Windows this is `\\.\pipe\wishful-claw-...`; Node.js handles it natively.
    // On Unix this is a filesystem socket path.
    const deadline = Date.now() + CONNECT_TIMEOUT_MS
    const retryIntervalMs = 200
    let lastError: Error | null = null

    while (Date.now() < deadline) {
      if (this.child?.exitCode !== null && this.child?.exitCode !== undefined) {
        throw new Error(`Worker exited before IPC connection: code=${this.child.exitCode}`)
      }
      try {
        const socket = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection(endpoint)
          const timer = setTimeout(() => {
            s.destroy()
            reject(new Error('connect attempt timeout'))
          }, 1000)

          s.once('connect', () => {
            clearTimeout(timer)
            resolve(s)
          })
          s.once('error', (error) => {
            clearTimeout(timer)
            s.destroy()
            reject(error)
          })
        })

        // Only attach data/close/error handlers after successful connection.
        // The error listener is mandatory: an unhandled socket error becomes
        // an uncaught exception and crashes the main process.
        this.socket = socket
        socket.on('data', (chunk: Buffer) => {
          this.handleSocketData(chunk)
        })
        socket.on('error', (error) => {
          console.error('[Worker] socket error', error)
          logError('worker', `Worker IPC socket error: ${error.message}`)
          this.closeWorker(error)
        })
        socket.on('close', () => {
          // After closeWorker() this.socket is null — only treat a close we
          // did not initiate as a disconnect failure.
          if (this.socket && !this.socket.destroyed) {
            this.closeWorker(new Error('Worker IPC closed'))
          }
        })
        console.log('[Worker] socket connected')
        return
      } catch (err) {
        lastError = err as Error
        await new Promise((r) => setTimeout(r, retryIntervalMs))
      }
    }

    throw new Error(
      `Worker connect timed out (${CONNECT_TIMEOUT_MS}ms): ${lastError?.message}`
    )
  }

  private handleSocketData(chunk: Buffer): void {
    this.readChunks.push(chunk)
    this.readBufferedBytes += chunk.length

    while (true) {
      if (this.pendingFrameLength < 0) {
        if (this.readBufferedBytes < FRAME_HEADER_BYTES) return
        const header = this.consumeBufferedBytes(FRAME_HEADER_BYTES)
        const length = header.readUInt32BE(0)
        if (length <= 0 || length > MAX_FRAME_BYTES) {
          this.closeWorker(new Error(`Invalid frame length: ${length}`))
          return
        }
        this.pendingFrameLength = length
      }

      if (this.readBufferedBytes < this.pendingFrameLength) return
      const payload = this.consumeBufferedBytes(this.pendingFrameLength)
      this.pendingFrameLength = -1
      this.handleResponseFrame(payload)
    }
  }

  private consumeBufferedBytes(count: number): Buffer {
    const first = this.readChunks[0]
    if (first.length >= count) {
      const out = first.subarray(0, count)
      if (first.length === count) {
        this.readChunks.shift()
      } else {
        this.readChunks[0] = first.subarray(count)
      }
      this.readBufferedBytes -= count
      return out
    }

    const out = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const chunk = this.readChunks[0]
      const take = Math.min(chunk.length, count - offset)
      chunk.copy(out, offset, 0, take)
      if (take === chunk.length) {
        this.readChunks.shift()
      } else {
        this.readChunks[0] = chunk.subarray(take)
      }
      offset += take
    }
    this.readBufferedBytes -= count
    return out
  }

  private handleResponseFrame(payload: Buffer): void {
    let decoded: unknown
    try {
      decoded = decode(payload)
    } catch (error) {
      console.warn('[Worker] invalid MessagePack response:', error)
      logWarn('worker', `Invalid MessagePack response: ${String(error)}`)
      return
    }

    if (!isRecord(decoded)) return

    const eventFrame = decoded as NativeWorkerEventFrame
    if (typeof eventFrame.event === 'string' && eventFrame.event) {
      this.events.emit(eventFrame.event, extractEventParameters(eventFrame.event, decoded))
      return
    }

    const response = decoded as NativeWorkerResponse
    if (typeof response.id !== 'number') return
    const pending = this.pending.get(response.id)
    if (!pending) return
    // Normal completion must also unregister the cancel key, otherwise the
    // map grows with one stale entry per completed request.
    if (pending.cancelKey) {
      this.cancelKeys.delete(pending.cancelKey)
    }
    // A cancelled request already rejected its promise — drop the late reply.
    if (pending.cancelled) {
      clearTimeout(pending.timer)
      this.pending.delete(response.id)
      return
    }

    clearTimeout(pending.timer)
    this.pending.delete(response.id)
    if (typeof response.error === 'string' && response.error) {
      pending.reject(new Error(response.error))
    } else {
      pending.resolve(response.result)
    }
  }

  private closeWorker(error: Error): void {
    // S-191: Worker 断了 ⇒ 它名下的子 Agent 必然全停。在此广播 disconnected，
    // 渲染端据此把仍挂「工作中」的卡片收敛为 aborted（此链此前无任何发出方）。
    if (this.everConnected && !this.disconnectedNotified && !this.shuttingDown) {
      this.disconnectedNotified = true
      safeSendMessagePackToAllWindows('sidecar:lifecycle', { state: 'disconnected' })
    }
    this.socket?.destroy()
    this.socket = null
    // Kill the child before dropping the reference — otherwise a disconnect
    // or invalid-frame path leaves the .NET worker process orphaned.
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      try {
        this.child.kill()
      } catch (err) {
        console.warn('[Worker] kill failed:', err)
      }
    }
    this.child = null
    this._endpoint = null
    this.readChunks = []
    this.readBufferedBytes = 0
    this.pendingFrameLength = -1

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  /**
   * Deliberate teardown (app exit): close the socket and kill the child
   * without rejecting in-flight requests — the process is going away.
   */
  shutdown(): void {
    // S-191: 主动退出静默处理 —— 随后的 child exit 会走进 closeWorker，
    // 这里先置位，避免把正常退出误报成异常断连。
    this.shuttingDown = true
    this.socket?.destroy()
    this.socket = null
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      try {
        this.child.kill()
      } catch (err) {
        console.warn('[Worker] shutdown kill failed:', err)
      }
    }
    this.child = null
    this._endpoint = null
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
    }
    this.pending.clear()
    this.cancelKeys.clear()
  }

}


function createFrame(payload: Uint8Array): Buffer {
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
  header.writeUInt32BE(payload.length, 0)
  return Buffer.concat([header, Buffer.from(payload)])
}

function createEndpoint(): string {
  const id = `${process.pid}-${Date.now().toString(36)}-${randomUUID()}`
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\wishful-claw-${id}`
  }
  return path.join('/tmp', `wishful-claw-${id}.sock`)
}

function resolveWorkerLogLevel(): string {
  const override = process.env['WISHFUL_CLAW_LOG_LEVEL']
  if (override) return override
  // Dev default is info: DEBUG-level per-event traces flood the console
  // during goal/sub-agent runs. Set WISHFUL_CLAW_LOG_LEVEL=debug explicitly
  // when deep diagnosis is needed.
  return app.isPackaged ? 'warn' : 'info'
}

function resolveWorkerPath(): string | null {
  const overridePath = process.env.WISHFUL_CLAW_WORKER_PATH?.trim()
  if (overridePath && require('fs').existsSync(overridePath)) {
    return overridePath
  }

  const executableName =
    process.platform === 'win32' ? 'WishfulClaw.Worker.exe' : 'WishfulClaw.Worker'

  // Production mode: look in app resources (packaged layout)
  try {
    // T-170：`process.resourcesPath` 是 Electron 专有字段，纯 Node 下为 `undefined`，
    // `path.join` 会抛 TypeError —— 由外层 catch 吞掉，退回下面的 dev 路径。
    const resourcesRoot = process.resourcesPath ?? path.dirname(process.execPath)
    const resourcesPath = path.join(resourcesRoot, 'worker', executableName)
    if (require('fs').existsSync(resourcesPath)) return resourcesPath
  } catch {
    // process.resourcesPath may not be available in dev mode
  }

  // Dev mode: look in the .NET build output
  const devPath = path.join(
    process.cwd(),
    'src',
    'runtime',
    'WishfulClaw.Worker',
    'bin',
    'Debug',
    'net11.0',
    executableName
  )

  const fs = require('fs')
  if (fs.existsSync(devPath)) return devPath

  // Also check without .exe extension (dotnet run)
  if (process.platform === 'win32') {
    const dllPath = path.join(
      process.cwd(),
      'src',
      'runtime',
      'WishfulClaw.Worker',
      'bin',
      'Debug',
      'net11.0',
      'WishfulClaw.Worker.dll'
    )
    if (fs.existsSync(dllPath)) return dllPath
  }

  return null
}

let workerManager: NativeWorkerManager | null = null

export function getNativeWorker(): NativeWorkerManager {
  if (!workerManager) {
    workerManager = new NativeWorkerManager()
  }
  return workerManager
}

// Resolves the worker executable path without spawning (asset diagnostics).
export function resolveNativeWorkerPath(): string | null {
  return resolveWorkerPath()
}

export function isNativeWorkerRunning(): boolean {
  return workerManager?.isRunning ?? false
}

export function latchNativeWorkerShutdown(): void {
  // Graceful shutdown hook wired into before-quit: tear down the IPC socket
  // and kill the worker child process so it never survives app exit.
  workerManager?.shutdown()
}

function extractEventParameters(eventName: string, decoded: Record<string, unknown>): unknown {
  if ('params' in decoded) return decoded.params
  if (eventName !== 'agent/stream') return undefined

  // agent/stream events are MessagePack-encoded envelopes where the fields
  // (v, runId, sessionId, seq, events) are at the top level alongside the
  // event name, not wrapped in a params field.
  const envelope = {
    v: decoded.v,
    runId: decoded.runId,
    sessionId: decoded.sessionId,
    seq: decoded.seq,
    events: decoded.events
  }
  return envelope
}
