import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { Button } from '@renderer/components/ui/button'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { cn } from '@renderer/lib/utils'

/** 一次安装会话：`requestId` 由渲染端生成，host 的进度/日志都按它回投。 */
export interface InstallSession {
  requestId: string
  name: string
  spec: string
}

export interface InstallResult {
  requestId: string
  phase: 'installing' | 'applying' | 'done' | 'failed' | 'cancelling' | 'cancelled'
  extensionId?: string
  addedPackages?: number
  error?: string
  note?: string
}

interface InstallProgressPayload {
  requestId: string
  phase: InstallResult['phase']
  extensionId?: string
  current?: number
  total?: number
  addedPackages?: number
  error?: string
  note?: string
}

interface InstallLogPayload {
  requestId: string
  stream: 'stdout' | 'stderr'
  text: string
}

const TERMINAL_PHASES: Array<InstallProgressPayload['phase']> = ['done', 'failed', 'cancelled']

/** 日志只留尾部：一整份 npm 输出几十 KB，全塞进 state 每来一行就重渲染整段。 */
const LOG_TAIL_LINES = 200

interface PluginInstallProgressProps {
  session: InstallSession | null
  onFinished: (result: InstallResult) => void
  onDismiss: () => void
}

/**
 * 安装进度弹窗（T-389 刀 3）。
 *
 * 为什么要有它：在这之前点「安装」只是把一条指令填进输入框，用户得自己按发送、自己看 agent 跑 ——
 * 安装是确定性机械动作，交出去只会多一层不确定。现在由宿主自己跑 npm，进度必须可见、可取消。
 *
 * 取消语义照 dsh 三态：`cancelled`（已停）、`too-late`（已经装完，拦不住）、`not-running`（没有在跑）。
 * 前两种都在这里就地显示，不弹 toast —— 弹出层会盖住进度弹窗，用户反而看不清到底停没停。
 */
export function PluginInstallProgress({
  session,
  onFinished,
  onDismiss
}: PluginInstallProgressProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [progress, setProgress] = useState<InstallProgressPayload | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [cancelling, setCancelling] = useState(false)
  const finishedRef = useRef<string | null>(null)

  const requestId = session?.requestId ?? null

  // 换一次安装就清一次显示，否则上一次的 error 会赖在新弹窗上。
  useEffect(() => {
    setProgress(null)
    setLogs([])
    setCancelling(false)
    finishedRef.current = null
  }, [requestId])

  useEffect(() => {
    if (!requestId) return
    const offProgress = ipcClient.on('extension:install-progress', (payload: unknown) => {
      const data = payload as InstallProgressPayload
      if (data?.requestId !== requestId) return
      setProgress(data)
      if (TERMINAL_PHASES.includes(data.phase) && finishedRef.current !== requestId) {
        finishedRef.current = requestId
        onFinished({
          requestId,
          phase: data.phase,
          extensionId: data.extensionId,
          addedPackages: data.addedPackages,
          error: data.error,
          note: data.note
        })
      }
    })
    const offLog = ipcClient.on('extension:install-log', (payload: unknown) => {
      const data = payload as InstallLogPayload
      if (data?.requestId !== requestId || !data.text) return
      const lines = data.text.split(/\r?\n/).filter((line) => line.trim().length > 0)
      if (lines.length === 0) return
      setLogs((previous) => {
        const next = [...previous, ...lines]
        return next.length > LOG_TAIL_LINES ? next.slice(-LOG_TAIL_LINES) : next
      })
    })
    return () => {
      offProgress()
      offLog()
    }
  }, [requestId, onFinished])

  const cancel = useCallback(async (): Promise<void> => {
    if (!requestId) return
    setCancelling(true)
    try {
      const outcome = (await ipcClient.invoke('extension-js:install-cancel', { requestId })) as {
        status?: 'cancelled' | 'too-late' | 'not-running'
      }
      if (outcome?.status === 'too-late' || outcome?.status === 'not-running') {
        setCancelling(false)
        setProgress((previous) =>
          previous
            ? { ...previous, note: outcome.status === 'too-late' ? '已经装完，停不下来了' : '没有正在进行的安装' }
            : previous
        )
      }
    } catch (error) {
      setCancelling(false)
      setProgress((previous) =>
        previous ? { ...previous, note: error instanceof Error ? error.message : String(error) } : previous
      )
    }
  }, [requestId])

  const phase = progress?.phase ?? 'installing'
  const running = phase === 'installing' || phase === 'applying' || phase === 'cancelling'
  // 不编百分比：npm 只给「added N packages」，进度条就老老实实是未知态。
  const percent = useMemo(() => {
    if (!progress?.total || !progress.current) return null
    return Math.min(100, Math.round((progress.current / progress.total) * 100))
  }, [progress])

  const phaseLabel = ((): string => {
    switch (phase) {
      case 'installing':
        return t('pluginCenter.phaseInstalling', { defaultValue: '正在下载并安装' })
      case 'cancelling':
        return t('pluginCenter.phaseCancelling', { defaultValue: '正在停止' })
      case 'applying':
        return t('pluginCenter.phaseApplying', { defaultValue: '正在写入插件清单' })
      case 'done':
        return t('pluginCenter.phaseDone', { defaultValue: '安装完成' })
      case 'cancelled':
        return t('pluginCenter.phaseCancelled', { defaultValue: '已取消' })
      default:
        return t('pluginCenter.phaseFailed', { defaultValue: '安装失败' })
    }
  })()

  return (
    <Dialog
      open={session !== null}
      onOpenChange={(next) => {
        // 安装中不许点遮罩/按 Esc 关掉：关了不代表停了，用户会以为取消成功。
        if (!next && !running) onDismiss()
      }}
    >
      <DialogContent
        className="flex w-[560px] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100vw-2rem)]"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">
          {t('pluginCenter.installTitle', { defaultValue: '安装插件' })}
        </DialogTitle>

        <div className="flex items-start gap-3 border-b px-4 py-3">
          <div className="mt-0.5 shrink-0">
            {running ? (
              <Loader2 className="size-4 animate-spin text-primary" />
            ) : phase === 'done' ? (
              <CheckCircle2 className="size-4 text-emerald-500" />
            ) : (
              <AlertCircle className="size-4 text-destructive" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">
              {session?.name ?? ''}
              <span className="ml-2 text-xs font-normal text-muted-foreground">{phaseLabel}</span>
            </p>
            <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{session?.spec ?? ''}</p>
          </div>
          {!running && (
            <Button variant="ghost" size="icon-sm" className="size-7 shrink-0" onClick={onDismiss}>
              <X className="size-3.5" />
            </Button>
          )}
        </div>

        <div className="h-1 w-full overflow-hidden bg-muted">
          <div
            className={cn(
              'h-full bg-primary transition-all',
              percent === null && running && 'w-1/3 animate-pulse',
              percent !== null && 'transition-[width] duration-300'
            )}
            style={percent !== null ? { width: `${percent}%` } : undefined}
          />
        </div>

        {progress?.note ? (
          <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">{progress.note}</p>
        ) : null}

        {progress?.error ? (
          <p className="max-h-32 overflow-y-auto border-b bg-destructive/10 px-4 py-2 font-mono text-[11px] text-destructive">
            {progress.error}
          </p>
        ) : null}

        <div className="h-[220px] overflow-y-auto bg-muted/20 px-4 py-2 font-mono text-[11px] leading-5 text-muted-foreground">
          {logs.length === 0 ? (
            <span className="text-muted-foreground/60">
              {t('pluginCenter.installWaitingLog', { defaultValue: '等待 npm 输出…' })}
            </span>
          ) : (
            logs.map((line, index) => <div key={`${index}-${line.slice(0, 16)}`}>{line}</div>)
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t px-4 py-2">
          <span className="text-[11px] text-muted-foreground">
            {progress?.addedPackages
              ? t('pluginCenter.addedPackages', {
                  count: progress.addedPackages,
                  defaultValue: '新增 {{count}} 个包'
                })
              : null}
          </span>
          <div className="flex items-center gap-2">
            {running && (
              <Button variant="outline" size="sm" disabled={cancelling} onClick={() => void cancel()}>
                {t('pluginCenter.installCancel', { defaultValue: '停止' })}
              </Button>
            )}
            {!running && (
              <Button size="sm" onClick={onDismiss}>
                {t('pluginCenter.installClose', { defaultValue: '关闭' })}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
