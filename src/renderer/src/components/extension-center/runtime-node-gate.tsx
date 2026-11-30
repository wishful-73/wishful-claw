/*
 * 「运行时未就绪」门 —— T-526 刀 4。
 *
 * 拦住的是**真的要用 node 的入口**（插件市场 / 沟通渠道），不是主界面：
 * 本产品的主场景是 agent，这两处是少数场景；为了它们让所有人背 87 MiB 不划算，
 * 所以改成「第一次要用的时候问一句」。
 *
 * 三态各自说真话：
 *   1. 还没读到 status（首帧）→ 「正在检查」，**不**把 children 挂出来硬跑；
 *   2. 装了 → 直接放行，一行提示都不留；
 *   3. 没装 → 准备卡：干什么、多大、能取消、失败能重试。**不代装、不静默下载**。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Download, Loader2, TriangleAlert } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { cancelRuntimeNode, ensureRuntimeNode, useRuntimeNode } from '@renderer/lib/runtime/node-runtime'

const MB = 1024 * 1024

const STAGE_LABEL: Record<string, string> = {
  resolving: '正在确认要装哪个版本…',
  downloading: '正在下载运行时…',
  verifying: '正在校验文件…',
  extracting: '正在解压…',
  done: '准备好了',
  cancelled: '已取消',
  error: '准备失败'
}

interface RuntimeNodeGateProps {
  /** 运行时已就绪时渲染的内容。弹窗用法（只要准备 UI）可以不传。 */
  children?: ReactNode
  /** 说清「为什么这里需要它」，一句人话。 */
  reason?: string
  /** 就绪那一刻回调一次（用于「准备完自动续做原动作」）。 */
  onReady?: () => void
}

export function RuntimeNodeGate({ children, reason, onReady }: RuntimeNodeGateProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const status = useRuntimeNode()
  const [busy, setBusy] = useState(false)
  const job = status?.job ?? null
  /** 只回调一次：状态每变一下都回调的话，调用方会把「启动渠道」重复触发。 */
  const readyFired = useRef(false)

  useEffect(() => {
    if (status?.installed !== true || onReady === undefined || readyFired.current) return
    readyFired.current = true
    onReady()
  }, [status?.installed, onReady])

  const prepare = useCallback((): void => {
    setBusy(true)
    void ensureRuntimeNode().finally(() => setBusy(false))
  }, [])

  const cancel = useCallback((): void => {
    void cancelRuntimeNode()
  }, [])

  if (status === null) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t('runtimeNode.checking', { defaultValue: '正在检查 Node 运行时…' })}
      </div>
    )
  }

  if (status.installed) return <>{children}</>

  const running = (job?.running ?? false) || busy
  const failed = job?.stage === 'error'
  const percent =
    job !== null && job.total > 0 ? Math.min(100, Math.round((job.received / job.total) * 100)) : null

  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-[520px] rounded-lg border bg-card p-5 text-sm">
        <div className="flex items-start gap-2">
          <Download className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="font-medium">
              {t('runtimeNode.title', { defaultValue: '需要先准备 Node 运行时' })}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {reason ??
                t('runtimeNode.reason', {
                  defaultValue:
                    '安装包不再自带 Node（省 87 MB），插件市场与沟通渠道要用它时才取。只装在数据目录里，不动系统环境。'
                })}
            </p>
          </div>
        </div>

        {running ? (
          <div className="mt-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {STAGE_LABEL[job?.stage ?? ''] ?? t('runtimeNode.working', { defaultValue: '准备中…' })}
                {job !== null && job.total > 0
                  ? ` ${(job.received / MB).toFixed(1)} / ${(job.total / MB).toFixed(1)} MB`
                  : ''}
              </span>
              {percent !== null ? <span>{percent}%</span> : null}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-200"
                style={{ width: percent === null ? '30%' : `${percent}%` }}
              />
            </div>
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" onClick={cancel}>
                {t('runtimeNode.cancel', { defaultValue: '取消' })}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-2">
            {failed ? (
              <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-all">{job?.message || t('runtimeNode.failed', { defaultValue: '准备失败' })}</span>
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={prepare} disabled={busy}>
                {failed
                  ? t('runtimeNode.retry', { defaultValue: '重试' })
                  : t('runtimeNode.prepare', { defaultValue: '一键准备（约 30 MB）' })}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
