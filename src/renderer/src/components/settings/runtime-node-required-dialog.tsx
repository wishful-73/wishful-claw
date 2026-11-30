/*
 * 「启动渠道前先备运行时」弹窗 —— T-526 刀 4b。
 *
 * 渠道是插件，跑在 sidecar（node）里。干净机器上第一次点「启动」时 node 还没取回来，
 * 直接下发的 `plugin:start` 只会换来一句「找不到 sidecar 入口」—— 用户读不懂，
 * 也不知道该去哪补。这里把同一个门（`RuntimeNodeGate`）包成弹窗：
 * 准备完 → 自动续做原来那次启动，不需要关掉再点一次。
 */
import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { RuntimeNodeGate } from '@renderer/components/extension-center/runtime-node-gate'

interface RuntimeNodeRequiredDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 运行时就绪后要做的那件事（原本被拦下的动作）。 */
  onReady: () => void
}

export function RuntimeNodeRequiredDialog({
  open,
  onOpenChange,
  onReady
}: RuntimeNodeRequiredDialogProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px] p-0 sm:max-w-[560px]">
        <DialogTitle className="sr-only">
          {t('runtimeNode.title', { defaultValue: '需要先准备 Node 运行时' })}
        </DialogTitle>
        <div className="min-h-[260px]">
          <RuntimeNodeGate
            reason={t('runtimeNode.channelReason', {
              defaultValue: '沟通渠道本身是插件，跑在 Node 运行时里。装好运行时就能接着把渠道启动起来。'
            })}
            onReady={() => {
              onOpenChange(false)
              onReady()
            }}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}
