/**
 * worker-client.ts —— sidecar 用的 worker 客户端（T-150 步骤 1）。
 *
 * 为什么不用 Electron 版 `src/host/lib/native-worker.ts`：
 * 那个文件把「协议层」和「Electron 主进程集成」揉在一起 —— 它 import
 * `electron`、`window-ipc`、`settings-store`、`data-dir`。sidecar 是独立进程，
 * 这些都是包袱。
 *
 * 本文件只实现协议层，刻意不碰任何 Electron 模块：
 *   - 帧格式：4 字节大端无符号长度头 + MessagePack body
 *   - 请求：`{ id, method, params }`，id 从 1 递增
 *   - 回包：`{ id, ... }` 按 id 匹配 pending
 *   - 事件：`{ event, ... }` 广播给订阅者（不带 id）
 *
 * 参数与常量照抄 `native-worker.ts`，避免行为分叉：
 *   DEFAULT_TIMEOUT_MS = 60_000 / FRAME_HEADER_BYTES = 4 / MAX_FRAME_BYTES = 256 MiB
 */

import * as net from 'node:net'
import { decode, encode } from '@msgpack/msgpack'

const DEFAULT_TIMEOUT_MS = 60_000
const FRAME_HEADER_BYTES = 4
const MAX_FRAME_BYTES = 256 * 1024 * 1024

type PendingEntry = {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  cancelKey?: string
}

type EventListener = (params: unknown) => void

/** 从回包里取业务错误。worker 约定：`{ error: "..." }` 表示业务失败。 */
function extractError(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const error = (value as { error?: unknown }).error
  return typeof error === 'string' && error.length > 0 ? error : null
}

export class WorkerClient {
  private socket: net.Socket | null = null
  private pending = new Map<number, PendingEntry>()
  private cancelKeys = new Map<string, number>()
  private listeners = new Map<string, Set<EventListener>>()
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private expectedLength = -1
  private closed = false

  private readonly endpoint: string

  constructor(endpoint: string) {
    this.endpoint = endpoint
  }

  /** 连接 worker 命名管道。重复调用是幂等的。 */
  async connect(): Promise<void> {
    if (this.socket) return

    const socket = net.createConnection({ path: this.endpoint })
    this.socket = socket
    this.closed = false

    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', (error) => this.failAll(error as Error))
    socket.on('close', () => {
      this.closed = true
      this.failAll(new Error('worker 连接已关闭'))
    })

    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.off('error', onError)
        resolve()
      }
      const onError = (error: Error) => {
        socket.off('connect', onConnect)
        reject(error)
      }
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })
  }

  /** 发一次请求并等回包。 */
  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    cancelKey?: string
  ): Promise<T> {
    const socket = this.socket
    if (!socket || this.closed) {
      throw new Error('Worker 未连接')
    }

    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS

    const id = this.nextId++
    if (cancelKey) this.cancelKeys.set(cancelKey, id)

    const body = encode({ id, method, params: params ?? {} })
    socket.write(this.frame(body))

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (cancelKey) this.cancelKeys.delete(cancelKey)
        reject(new Error(`Worker request timed out: ${method} (${effectiveTimeoutMs}ms)`))
      }, effectiveTimeoutMs)

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cancelKey
      })
    })
  }

  /** 订阅 worker 主动推的事件（`{ event, params }` 帧）。返回退订函数。 */
  on(event: string, listener: EventListener): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(event)
    }
  }

  /** 取消一个在途请求（按 cancelKey）。 */
  cancel(cancelKey: string): boolean {
    const id = this.cancelKeys.get(cancelKey)
    if (id === undefined) return false
    const entry = this.pending.get(id)
    if (!entry) {
      this.cancelKeys.delete(cancelKey)
      return false
    }
    clearTimeout(entry.timer)
    this.pending.delete(id)
    this.cancelKeys.delete(cancelKey)
    entry.reject(new Error(`Worker request cancelled: ${entry.method}`))
    return true
  }

  close(): void {
    this.closed = true
    this.socket?.destroy()
    this.socket = null
    this.failAll(new Error('worker 客户端已关闭'))
  }

  // ── 帧处理 ────────────────────────────────────────────────────

  private frame(body: Uint8Array): Buffer {
    const header = Buffer.alloc(FRAME_HEADER_BYTES)
    header.writeUInt32BE(body.length, 0)
    return Buffer.concat([header, Buffer.from(body)])
  }

  /** 累积数据并按「长度头 + body」切帧。半包必须缓冲，不能直接 decode。 */
  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    for (;;) {
      if (this.expectedLength < 0) {
        if (this.buffer.length < FRAME_HEADER_BYTES) return
        const length = this.buffer.readUInt32BE(0)
        if (length <= 0 || length > MAX_FRAME_BYTES) {
          this.failAll(new Error(`非法帧长度: ${length}`))
          this.close()
          return
        }
        this.expectedLength = length
        this.buffer = this.buffer.subarray(FRAME_HEADER_BYTES)
      }

      if (this.buffer.length < this.expectedLength) return

      const body = this.buffer.subarray(0, this.expectedLength)
      this.buffer = this.buffer.subarray(this.expectedLength)
      this.expectedLength = -1

      let decoded: unknown
      try {
        decoded = decode(body)
      } catch {
        // 单帧解码失败不该拖垮整条连接，跳过继续
        continue
      }
      this.dispatch(decoded)
    }
  }

  private dispatch(decoded: unknown): void {
    if (!decoded || typeof decoded !== 'object') return

    // 事件帧：不带 id，带 event
    const eventName = (decoded as { event?: unknown }).event
    if (typeof eventName === 'string' && eventName.length > 0) {
      const params =
        (decoded as { params?: unknown }).params ?? decoded
      for (const listener of this.listeners.get(eventName) ?? []) {
        try {
          listener(params)
        } catch {
          // 订阅者自己的异常不影响其它订阅者
        }
      }
      return
    }

    // 回包帧：按 id 匹配
    const id = (decoded as { id?: unknown }).id
    if (typeof id !== 'number') return
    const entry = this.pending.get(id)
    if (!entry) return

    clearTimeout(entry.timer)
    this.pending.delete(id)
    if (entry.cancelKey) this.cancelKeys.delete(entry.cancelKey)

    const error = extractError(decoded)
    if (error) {
      entry.reject(new Error(error))
      return
    }
    entry.resolve(decoded)
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    this.cancelKeys.clear()
  }
}
