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
  /** 判据是**解释器在位**，不是记录在 —— 与壳侧 `status` 同一口径。 */
  installed: boolean
  version: string
  exe: string | null
  root: string
  job: RuntimeNodeJob | null
}

let snapshot: RuntimeNodeStatus | null = null
let loading = false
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
    if (snapshot === null) return
    const next = asStatus({ ...snapshot, job: payload })
    if (next !== null) emit(next)
  })
  ipcClient.on('runtime-node:state', () => {
    // 终止态（done / error / cancelled）：重问一次 status，`installed` 与目录都可能是新的。
    void refreshRuntimeNode()
  })
}

/** 读一次壳侧的真相。并发调用合并成一次往返。 */
export async function refreshRuntimeNode(): Promise<RuntimeNodeStatus | null> {
  if (loading) return snapshot
  loading = true
  try {
    const raw = await ipcClient.invoke('runtime-node:status', {})
    const next = asStatus(raw)
    if (next !== null) emit(next)
    return next
  } catch {
    // 读不到就当「还没有」：门会显示准备卡，而不是把孩子挂出来硬跑。
    return snapshot
  } finally {
    loading = false
  }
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
  if (snapshot === null) void refreshRuntimeNode()
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): RuntimeNodeStatus | null {
  return snapshot
}

/** 订阅运行时状态。首次订阅会自动拉一次 status。 */
export function useRuntimeNode(): RuntimeNodeStatus | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
