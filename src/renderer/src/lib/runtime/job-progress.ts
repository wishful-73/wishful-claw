/*
 * 运行时任务的「进度事件」合并 —— T-550。
 *
 * 病灶（老大 2026-12-02 报的「点了安装、闪一下、又变回安装」）：
 *
 * 壳侧 `runtime_job.rs` 的 progress 事件只带 `stage / version / received / total / message`，
 * **不带 `running`** —— 这是对的，`running` 属于生命周期（`begin` 置 true、`finish` 置 false），
 * 不是「进度」。但渲染层以前把整个 payload 当成一份完整 job 交给 `asStatus`：
 *
 *     asStatus({ ...snapshot, job: payload })
 *
 * 而 `asStatus` 里写的是 `running: (job as ...).running === true` —— payload 没有这个字段，
 * `undefined === true` 就是 `false`。于是 `begin()` 刚置好的 `running: true`，
 * 被**紧接着发出的第一条 progress**（`set_stage("resolving")`）覆盖成 false，
 * 按钮从「准备中…」退回「一键准备」。
 *
 * 时间线上只有几十毫秒，用户看到的就是「短暂显示进度，然后又变回安装」。
 *
 * 所以这里只允许 payload 覆盖**进度字段**；`running` 必须沿用上一份快照的说法。
 * Node 与 PowerShell 7 两个槽是同一段代码的两个副本，共用这一处判定 —— 别各修各的。
 */

/** 两个槽 job 的公共形状（`node-runtime.ts` / `pwsh-runtime.ts` 各自在此基础上加字段）。 */
export interface RuntimeJobLike {
  running: boolean
  stage: string
  version: string
  received: number
  total: number
  message: string
}

/**
 * 把一条 progress 事件并进上一份 job 快照。
 *
 * - `previous` 为空时（快照还没落地、或此前没有任务）：**收到进度就说明有任务在跑**，
 *   所以 `running` 默认 true，而不是 false —— 退回按钮态正是这个默认值造成的。
 * - payload 若将来带上 `running`，以它为准（壳侧改口径时不必再改这里）。
 */
export function mergeProgressJob<T extends RuntimeJobLike>(
  previous: T | null | undefined,
  payload: unknown
): T {
  const patch: Record<string, unknown> =
    typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  const base: RuntimeJobLike = previous ?? {
    running: true,
    stage: '',
    version: '',
    received: 0,
    total: 0,
    message: ''
  }
  return {
    ...base,
    stage: typeof patch.stage === 'string' ? patch.stage : base.stage,
    version: typeof patch.version === 'string' ? patch.version : base.version,
    received: typeof patch.received === 'number' ? patch.received : base.received,
    total: typeof patch.total === 'number' ? patch.total : base.total,
    message: typeof patch.message === 'string' ? patch.message : base.message,
    running: typeof patch.running === 'boolean' ? patch.running : base.running
  } as T
}
