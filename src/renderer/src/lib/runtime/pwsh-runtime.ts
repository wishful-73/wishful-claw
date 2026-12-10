/*
 * 宿主侧 PowerShell 7 运行时的渲染层投影 —— T-527 刀 4。
 *
 * 与 `node-runtime.ts` 同一套形状，只是通道与事件前缀换成了 `runtime-pwsh:*`。
 * 事实源只有一个：壳的 `runtime-pwsh:status`（`src/tauri/src/runtime_pwsh.rs`）。
 * 这里**不缓存推断结果**：运行时目录可能被用户手工删掉、被清理软件吞掉，
 * 猜错的表现就是「选了 pwsh，报一句看不懂的错」。
 *
 * 为什么不和 node 那份合并成工厂：那边已经随 2.0.7 上线、被渠道与市场用着；
 * 合并要改它的调用面，收益只是少几十行，风险与收益不成比例。
 */
import { useSyncExternalStore } from 'react'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { mergeProgressJob } from '@renderer/lib/runtime/job-progress'

/** 壳侧 `Snapshot` 的形状（字段一一对应，别改名）。 */
export interface RuntimePwshJob {
  running: boolean
  /** resolving / downloading / extracting / done / cancelled / error */
  stage: string
  version: string
  received: number
  total: number
  message: string
}

export interface RuntimePwshStatus {
  /** 判据是**能不能用**（与 worker 拿到的那条路同一口径，T-625），不是「我们装没装」。 */
  installed: boolean
  version: string
  exe: string | null
  /** 实际用的是哪一份：`data`（我们下的）/ `settings`（设置里选的）/ `system`（系统装的）。 */
  source: 'data' | 'settings' | 'system' | null
  /** 数据目录里也有我们自己那份（只有它为真时「重新安装 / 卸载」才有意义）。 */
  managed: boolean
  root: string
  job: RuntimePwshJob | null
}

let snapshot: RuntimePwshStatus | null = null
/**
 * 正在跑的那一问（与 `node-runtime.ts` 同一口径，T-532）。
 *
 * 以前是 `loading` 布尔 + `if (loading) return snapshot`：并发时后到者被直接丢弃、
 * 拿到的是旧值。装完那一刻恰好容易撞上（安装流程自己问一次、`state` 事件又触发一次），
 * 丢掉的那次很可能就是能看到新事实的那次。
 */
let inFlight: Promise<RuntimePwshStatus | null> | null = null
const listeners = new Set<() => void>()
let eventsBound = false

function emit(next: RuntimePwshStatus | null): void {
  snapshot = next
  for (const listener of listeners) listener()
}

function asStatus(raw: unknown): RuntimePwshStatus | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.installed !== 'boolean') return null
  const job = value.job
  return {
    installed: value.installed,
    version: typeof value.version === 'string' ? value.version : '',
    exe: typeof value.exe === 'string' ? value.exe : null,
    source:
      value.source === 'data' || value.source === 'settings' || value.source === 'system'
        ? value.source
        : null,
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
  ipcClient.on('runtime-pwsh:progress', (payload: unknown) => {
    // 快照还没落地（刚挂载就去装）时不能一直丢事件：这正是一次能拿到真值的时机。
    if (snapshot === null) {
      void refreshRuntimePwsh()
      return
    }
    // T-550：与 `node-runtime.ts` 同一处判定（progress 不带 running）。
    const next = asStatus({ ...snapshot, job: mergeProgressJob(snapshot.job, payload) })
    if (next !== null) emit(next)
  })
  ipcClient.on('runtime-pwsh:state', () => {
    // 终止态（done / error / cancelled）：重问一次 status，`installed` 与目录都可能是新的。
    void refreshRuntimePwsh()
  })
}

/** 读一次壳侧的真相。并发调用合并成同一次往返。 */
export function refreshRuntimePwsh(): Promise<RuntimePwshStatus | null> {
  if (inFlight !== null) return inFlight
  inFlight = (async () => {
    try {
      const raw = await ipcClient.invoke('runtime-pwsh:status', {})
      const next = asStatus(raw)
      if (next !== null) emit(next)
      return next
    } catch {
      return snapshot
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

/**
 * 同步拿「现在有没有可用的 pwsh 运行时」。
 *
 * 给终端新建标签这种**非 React 且不能等**的路径用：没订阅过就返回 null，
 * 调用方继续用用户原本选的 shell 名字（C#/终端各自回落），不在这里假装知道。
 */
export function getRuntimePwshExe(): string | null {
  return snapshot?.installed === true ? snapshot.exe : null
}

/** 一键准备 / 重装。返回 `started=false` 表示已有任务在跑（不是错误）。 */
export async function ensureRuntimePwsh(
  version?: string,
  options?: { force?: boolean }
): Promise<{ started: boolean; reason?: string }> {
  try {
    const payload: Record<string, unknown> = {}
    if (version) payload.version = version
    if (options?.force === true) payload.force = true
    const raw = await ipcClient.invoke('runtime-pwsh:ensure', payload)
    await refreshRuntimePwsh()
    if (typeof raw === 'object' && raw !== null) {
      const value = raw as Record<string, unknown>
      return {
        started: value.started === true,
        reason: typeof value.reason === 'string' ? value.reason : undefined
      }
    }
    return { started: false }
  } catch (error) {
    return { started: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export async function cancelRuntimePwsh(): Promise<void> {
  try {
    await ipcClient.invoke('runtime-pwsh:cancel', {})
  } finally {
    await refreshRuntimePwsh()
  }
}

function subscribe(listener: () => void): () => void {
  bindEvents()
  listeners.add(listener)
  // T-532：每次挂载都问一次壳侧（本地读文件，便宜），不再「只在 null 时问」。
  void refreshRuntimePwsh()
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): RuntimePwshStatus | null {
  return snapshot
}

/** 订阅运行时状态。挂载时拉一次 status，之后靠 progress / state 事件跟进。 */
export function useRuntimePwsh(): RuntimePwshStatus | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
