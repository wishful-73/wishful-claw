/*
 * 宿主侧 Node 运行时的渲染层投影 —— T-526 刀 4。
 *
 * 为什么要有这一层
 * ----------------
 * 安装包不再随包发 `node.exe`（87 MiB），运行时改成「用到才取」。于是
 * 「插件市场」和「沟通渠道」这类**真的要用运行时**的入口，在干净机器上第一次点开时
 * 必然还没有 node —— 它们需要先问一句「装了吗」，没有就让用户点一下准备。
 *
 * 事实源只有一个：壳的 `runtime-node:status`（`src/tauri/src/runtime_node.rs`）。
 * 这里**不缓存推断结果**（比如「上次装过所以这次应该也在」）：运行时目录可能被
 * 用户手工删掉、被清理软件吞掉，猜错的表现就是「点了安装，报了句看不懂的错」。
 *
 * 进度靠事件推（`runtime-node:progress` / `runtime-node:state`），不轮询 ——
 * 下载 87 MiB 期间轮询要么太密（每秒几十个 IPC）要么太疏（进度条卡住）。
 */
import { useSyncExternalStore } from 'react'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { mergeProgressJob } from '@renderer/lib/runtime/job-progress'

/** 壳侧 `Snapshot` 的形状（字段一一对应，别改名）。 */
export interface RuntimeNodeJob {
  running: boolean
  /** resolving / downloading / verifying / extracting / done / cancelled / error */
  stage: string
  version: string
  received: number
  total: number
  message: string
}

export interface RuntimeNodeStatus {
  /** 判据是**能不能用**（与 sidecar 同一顺位链，T-625），不是「我们装没装」。 */
  installed: boolean
  version: string
  exe: string | null
  /** 实际用的是哪一份：`explicit` / `local` / `data` / `bundled`。 */
  source: RuntimeNodeSource
  /** 数据目录里也有我们自己那份（只有它为真时「卸载 / 重新安装」才有意义）。 */
  managed: boolean
  root: string
  job: RuntimeNodeJob | null
}

export type RuntimeNodeSource = 'explicit' | 'local' | 'data' | 'bundled' | null

function asSource(raw: unknown): RuntimeNodeSource {
  return raw === 'explicit' || raw === 'local' || raw === 'data' || raw === 'bundled' ? raw : null
}

let snapshot: RuntimeNodeStatus | null = null
/**
 * 正在跑的那一问。
 *
 * T-532 之前是个 `loading` 布尔 + `if (loading) return snapshot`：并发时**直接丢弃**
 * 后到者、返回旧值，调用方以为「问过了」。装完那一刻恰好容易撞上（安装流程自己问一次、
 * `state` 事件又触发一次），丢掉的那一次很可能就是能看见新事实的那一次。
 * 现在改成复用同一个 promise：并发调用拿到的是同一问的结果，不排队也不丢弃。
 */
let inFlight: Promise<RuntimeNodeStatus | null> | null = null
const listeners = new Set<() => void>()
let eventsBound = false

function emit(next: RuntimeNodeStatus | null): void {
  snapshot = next
  for (const listener of listeners) listener()
}

function asStatus(raw: unknown): RuntimeNodeStatus | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.installed !== 'boolean') return null
  const job = value.job
  return {
    installed: value.installed,
    version: typeof value.version === 'string' ? value.version : '',
    exe: typeof value.exe === 'string' ? value.exe : null,
    source: asSource(value.source),
    managed: value.managed === true,
    root: typeof value.root === 'string' ? value.root : '',
    job:
      typeof job === 'object' && job !== null
        ? {
            running: (job as Record<string, unknown>).running === true,
            stage: String((job as Record<string, unknown>).stage ?? ''),
            version: String((job as Record<string, unknown>).version ?? ''),
            received: Number((job as Record<string, unknown>).received ?? 0),
            total: Number((job as Record<string, unknown>).total ?? 0),
            message: String((job as Record<string, unknown>).message ?? '')
          }
        : null
  }
}

/** 进度事件只带「job」，装没装仍然要问一次 status —— 装完那一刻事实变了。 */
function bindEvents(): void {
  if (eventsBound) return
  eventsBound = true
  ipcClient.on('runtime-node:progress', (payload: unknown) => {
    // 快照还没落地时不能一直丢事件：先问一次 status，再让后续事件按新快照跟进。
    if (snapshot === null) {
      void refreshRuntimeNode()
      return
    }
    // T-550：progress 只描述进度，**不带 running**。以前拿它整体替换 job，会把
    // `begin()` 刚置好的 running:true 冲成 false，按钮于是退回「一键准备」。
    const next = asStatus({ ...snapshot, job: mergeProgressJob(snapshot.job, payload) })
    if (next !== null) emit(next)
  })
  ipcClient.on('runtime-node:state', () => {
    // 终止态（done / error / cancelled）：重问一次 status，`installed` 与目录都可能是新的。
    void refreshRuntimeNode()
  })
}

/** 读一次壳侧的真相。并发调用合并成同一次往返。 */
export function refreshRuntimeNode(): Promise<RuntimeNodeStatus | null> {
  if (inFlight !== null) return inFlight
  inFlight = (async () => {
    try {
      const raw = await ipcClient.invoke('runtime-node:status', {})
      const next = asStatus(raw)
      if (next !== null) emit(next)
      return next
    } catch {
      // 读不到就当「还没有」：门会显示准备卡，而不是把孩子挂出来硬跑。
      return snapshot
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

/** 一键准备 / 重装。返回 `started=false` 表示已有任务在跑（不是错误）。 */
export async function ensureRuntimeNode(
  version?: string,
  options?: { force?: boolean }
): Promise<{ started: boolean; reason?: string }> {
  try {
    const payload: Record<string, unknown> = {}
    if (version) payload.version = version
    // `force` 只在真要重装时带：壳侧拿它跳过「同版本直接交差」的早退。
    if (options?.force === true) payload.force = true
    const raw = await ipcClient.invoke('runtime-node:ensure', payload)
    await refreshRuntimeNode()
    if (typeof raw === 'object' && raw !== null) {
      const value = raw as Record<string, unknown>
      return { started: value.started === true, reason: typeof value.reason === 'string' ? value.reason : undefined }
    }
    return { started: false }
  } catch (error) {
    return { started: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export async function cancelRuntimeNode(): Promise<void> {
  try {
    await ipcClient.invoke('runtime-node:cancel', {})
  } finally {
    await refreshRuntimeNode()
  }
}

function subscribe(listener: () => void): () => void {
  bindEvents()
  listeners.add(listener)
  // T-532：**每次挂载都问一次**，不再「只在 snapshot 为 null 时问」。
  // status 是一次本地读文件（壳侧 `status()`），便宜到无所谓；而「只在第一次问」
  // 的代价是：在这个窗口里装完之后，没事件重拉就永远停在旧值。
  void refreshRuntimeNode()
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): RuntimeNodeStatus | null {
  return snapshot
}

/** 订阅运行时状态。挂载时拉一次 status，之后靠 progress / state 事件跟进。 */
export function useRuntimeNode(): RuntimeNodeStatus | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
