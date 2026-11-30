/*
 * 运行时安装任务的进度块 —— T-532 刀 2。
 *
 * 为什么单独一个文件：Node 与 PowerShell 7 两段都要它，而两段自己是两个文件
 * （T-526 / T-527 故意没合并），复制一份「阶段文案 + 字节格式 + 进度条」进两处，
 * 以后调一个样式就要改两遍、忘一遍。
 *
 * 为什么必须显示：壳侧 `runtime_job.rs` 一直在按 `PROGRESS_INTERVAL` 发
 * `{ stage, version, received, total, message }`，而两段界面**从来没渲染过**这个 job。
 * 结果就是「点了安装，页面上唯一的变化是按钮变灰」—— 下载最坏能跑 30 分钟
 * （`dist_fetch/mod.rs:33`），用户看不出是在装、装完了、还是压根失败了。
 *
 * 判「还在跑」用 `stage` 而不是 `job.running`：progress 事件的 payload 里没有
 * `running` 字段（`runtime_job.rs:196-210`），渲染层归一化时它恒为 false。
 */
import { useTranslation } from 'react-i18next'

/** 壳侧 `Snapshot::to_json()` 的子集（`runtime_pwsh.rs` / `runtime_node.rs` 同形状）。 */
export interface RuntimeJobView {
  running: boolean
  stage: string
  version: string
  received: number
  total: number
  message: string
}

/** 还在进行中的阶段。终态（done / cancelled / error）不算忙。 */
const ACTIVE_STAGES = new Set(['resolving', 'downloading', 'verifying', 'extracting'])

export function isRuntimeJobActive(job: RuntimeJobView | null | undefined): boolean {
  return job !== null && job !== undefined && ACTIVE_STAGES.has(job.stage)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function RuntimeJobProgress({ job }: { job: RuntimeJobView }): React.JSX.Element | null {
  const { t } = useTranslation('settings')
  if (!job.stage) return null

  const active = ACTIVE_STAGES.has(job.stage)
  const percent = job.total > 0 ? Math.min(100, Math.round((job.received / job.total) * 100)) : null

  // 终态用 message 兜住壳侧的原话（「删不掉，先关终端」这类只有它知道）。
  const stageText = active
    ? t(`runtimePage.job.${job.stage}`, {
        defaultValue: job.stage,
        version: job.version
      })
    : job.message ||
      t(`runtimePage.job.${job.stage}`, { defaultValue: job.stage, version: job.version })

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
        <span className={active ? 'text-muted-foreground' : 'text-muted-foreground/80'}>
          {stageText}
          {job.version ? <span className="ml-1 font-mono text-[11px]">{job.version}</span> : null}
        </span>
        {active && job.total > 0 ? (
          <span className="font-mono text-[11px] text-muted-foreground">
            {percent}% · {formatBytes(job.received)} / {formatBytes(job.total)}
          </span>
        ) : null}
      </div>
      {active ? (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          {percent === null ? (
            <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
          ) : (
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300"
              style={{ width: `${percent}%` }}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}
