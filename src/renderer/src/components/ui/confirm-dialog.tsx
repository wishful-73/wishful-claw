import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@renderer/components/ui/alert-dialog'
import { cn } from '@renderer/lib/utils'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

// ── Types ──

interface ConfirmOptions {
  title?: string
  description?: string
  confirmText?: string
  cancelText?: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'default' | 'destructive' | 'warning'
  /**
   * 正文的呈现方式。`code` 用于命令一类的逐字内容：保留换行、等宽字体、超长行强制折行。
   * 只给需要的调用点开 —— 正文往上是通用容器，不该把所有弹窗都变等宽。
   */
  descriptionVariant?: 'text' | 'code'
  onConfirm?: () => void | Promise<void>
  sessionId?: string
  imageEdit?: unknown
  status?: string
  /** Ordering key for concurrent dialogs (e.g. tool startedAt ms). Lower shows first. */
  sequence?: number
  /**
   * T-595：工具审批弹窗。切 YOLO 时只有这一类会被自动判过并关掉 ——
   * 别的确认（删会话、切换档位自身的确认、沙箱提权）一概不动。
   */
  kind?: 'tool-approval'
  /** T-626-38：工具审批关联的调用 id（`conversation.approval.detail` owner props `callId`）。 */
  callId?: string
  [key: string]: unknown
}

type ResolveCallback = (confirmed: boolean) => void

// ── Internal state (module-level singleton) ──

let _setDialog: React.Dispatch<React.SetStateAction<DialogState | null>> | null = null

// Concurrent confirm() calls queue up: the singleton dialog can only show one
// at a time, and overwriting the state would leave earlier callers' promises
// unresolved forever (e.g. three parallel tool approvals → stuck "running" cards).
interface QueuedDialog {
  options: ConfirmOptions
  resolve: ResolveCallback
}
const _dialogQueue: QueuedDialog[] = []
let _dialogActive = false
/** 正在显示的那一条（T-595 需要从外部关掉指定的那一类）。 */
let _activeOptions: ConfirmOptions | null = null
let _activeResolve: ResolveCallback | null = null

interface DialogState {
  title: string
  description?: string
  descriptionVariant?: 'text' | 'code'
  confirmLabel?: string
  cancelLabel?: string
  variant: 'default' | 'destructive'
  /** T-626-38：透传自 `ConfirmOptions.callId`（审批详情座位用）。 */
  callId?: string
  resolve: ResolveCallback
}

// ── Public imperative API ──

/**
 * Show a confirm dialog and return a promise that resolves to true/false.
 *
 * Usage:
 * ```ts
 * import { confirm } from '@renderer/components/ui/confirm-dialog'
 * if (await confirm({ title: 'Delete?', variant: 'destructive' })) { ... }
 * ```
 */
export async function confirm(options: ConfirmOptions): Promise<boolean> {
  const title = options.title ?? ''
  const description = options.description

  if (!_setDialog) {
    // Provider not mounted — fall back to the native dialog rather than
    // silently approving (the old stub returned true unconditionally).
    console.warn('[confirm] ConfirmDialogProvider is not mounted, falling back to window.confirm')
    const result = window.confirm(description ? `${title}\n${description}` : title)
    if (result) await options.onConfirm?.()
    return result
  }

  const approved = await new Promise<boolean>((resolve) => {
    // Insert by startedAt (ascending): concurrent tool approvals arrive via IPC
    // in nondeterministic order, but dialogs should follow the tool card order.
    const seq = typeof options.sequence === 'number' ? options.sequence : Number.MAX_SAFE_INTEGER
    const insertAt = _dialogQueue.findIndex(
      (entry) =>
        typeof entry.options.sequence === 'number' && entry.options.sequence > seq
    )
    if (insertAt === -1) {
      _dialogQueue.push({ options, resolve })
    } else {
      _dialogQueue.splice(insertAt, 0, { options, resolve })
    }
    pumpDialogQueue()
  })

  if (approved) await options.onConfirm?.()
  return approved
}

function pumpDialogQueue(): void {
  if (_dialogActive || !_setDialog) return
  const next = _dialogQueue.shift()
  if (!next) return
  _dialogActive = true
  const { title, description } = next.options
  _activeOptions = next.options
  _activeResolve = (confirmed: boolean) => {
    _dialogActive = false
    _activeOptions = null
    _activeResolve = null
    _setDialog?.(null)
    next.resolve(confirmed)
    // Defer: the caller (handleConfirm/handleCancel) also calls setDialog(null)
    // after resolve() returns. Pumping synchronously would get wiped by that
    // trailing setDialog(null), leaving the next queued promise unresolved.
    setTimeout(pumpDialogQueue, 0)
  }
  _setDialog({
    title: title ?? '',
    description,
    descriptionVariant: next.options.descriptionVariant,
    confirmLabel: next.options.confirmLabel ?? next.options.confirmText,
    cancelLabel: next.options.cancelLabel ?? next.options.cancelText,
    // warning is rendered like the default variant — it is a caution, not
    // a destructive action.
    variant: next.options.variant === 'destructive' ? 'destructive' : 'default',
    callId: next.options.callId,
    resolve: (confirmed: boolean) => _activeResolve?.(confirmed)
  })
}

/**
 * T-595：把**还挂着的工具审批弹窗**全部按「已批准」关掉，返回关了几条。
 *
 * 为什么要这一手：用户把档位切到 YOLO 时，worker 那边已经按豁免放行了，
 * 界面上的弹窗却还挂在那儿等人点 —— 体感就是「切了 YOLO 还得再点一次」，
 * 不点就等到 300 s 超时（单据 §五.1）。
 *
 * **只认 `kind: 'tool-approval'`**：删会话、切档位自身的确认、沙箱提权都不许被它顺手判过。
 */
export function approvePendingToolApprovals(): number {
  let approved = 0

  if (_activeOptions?.kind === 'tool-approval' && _activeResolve) {
    _activeResolve(true)
    approved++
  }

  for (let i = _dialogQueue.length - 1; i >= 0; i--) {
    const entry = _dialogQueue[i]
    if (entry.options.kind !== 'tool-approval') continue
    _dialogQueue.splice(i, 1)
    entry.resolve(true)
    approved++
  }

  return approved
}

// ── Provider component (mount once at app root) ──

export function ConfirmDialogProvider(): React.JSX.Element {
  const { t } = useTranslation('common')
  const [dialog, setDialog] = React.useState<DialogState | null>(null)
  // T-626-38：审批卡片·工具调用详情（single 座）。空座时界面与改动前一致。
  const approvalDetailEntries = useSlotEntries('conversation.approval.detail')

  React.useEffect(() => {
    _setDialog = setDialog
    return () => {
      _setDialog = null
    }
  }, [])

  const handleOpenChange = React.useCallback(
    (open: boolean) => {
      if (!open && dialog) {
        dialog.resolve(false)
        setDialog(null)
      }
    },
    [dialog]
  )

  const handleCancel = React.useCallback(() => {
    dialog?.resolve(false)
    setDialog(null)
  }, [dialog])

  const handleConfirm = React.useCallback(() => {
    dialog?.resolve(true)
    setDialog(null)
  }, [dialog])

  return (
    <AlertDialog open={!!dialog} onOpenChange={handleOpenChange}>
      <AlertDialogContent size="sm" className="grid-rows-[minmax(0,1fr)_auto]">
        {/* 标题与按钮钉住，只让正文滚动 —— 正文可能是整段命令，长起来会撑出视口 */}
        <AlertDialogHeader className="min-h-0">
          <AlertDialogTitle className="shrink-0">{dialog?.title}</AlertDialogTitle>
          {dialog?.callId && approvalDetailEntries.length > 0 ? (
            <SlotOutlet name="conversation.approval.detail" props={{ callId: dialog.callId }} />
          ) : (
            dialog?.description && (
              <AlertDialogDescription
                className={cn(
                  'min-h-0 overflow-y-auto whitespace-pre-wrap break-words',
                  dialog.descriptionVariant === 'code' && 'font-mono text-xs'
                )}
              >
                {dialog.description}
              </AlertDialogDescription>
            )
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="sm" onClick={handleCancel}>
            {dialog?.cancelLabel ?? t('action.cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            size="sm"
            variant={dialog?.variant === 'destructive' ? 'destructive' : 'default'}
            onClick={handleConfirm}
          >
            {dialog?.confirmLabel ?? t('action.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
