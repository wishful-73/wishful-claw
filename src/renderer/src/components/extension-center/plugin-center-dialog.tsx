import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ListChecks, Puzzle, Store } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { cn } from '@renderer/lib/utils'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { refreshExtensionTools } from '@renderer/lib/extensions/extension-tools'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { PluginCenterInstalled } from './plugin-center-installed'
import { PluginCenterMarketHost } from './plugin-center-market-host'
import { PluginInstallProgress, type InstallResult, type InstallSession } from './plugin-install-progress'
import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'
import type { InstallSpec } from '@renderer/lib/extensions/install-spec'
import { SlotOutlet } from '@renderer/lib/slots/slot-outlet'

type PluginCenterTab = 'installed' | 'market'

interface PluginCenterDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** `crypto.randomUUID` 在渲染层可用；host 侧同一口径，两边都按这个 id 对齐进度。 */
function newRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * 插件中心弹窗 —— 左侧栏「插件」点开的那个东西。
 *
 * 形态照 dsh 的 `ui/plugins/plugins_screen.dart:94-128`：标题 + 分段 pill（已安装 / 市场）+ 内容区。
 * 入口与形态的理由见 `docs/plans/t3-iter-8/requirements/T-371.md`。
 *
 * 安装由**宿主自己跑**（T-389）：点「安装」直接进进度弹窗，不再把指令填进会话等用户按发送。
 * T-371 §四 那条「只填草稿、不替用户发送」被推翻 —— 安装是确定性机械动作，交 LLM 只会多一层不确定。
 *
 * 尺寸：`DialogContent` 基础样式带 `sm:max-w-lg`（512px），无变体的 `max-w-*` 压不住它，
 * 所以这里的宽度上限必须写成同变体（`sm:max-w-[…]`），否则整个市场页被卡在 512px（T-375 §2.1）。
 */
export function PluginCenterDialog({ open, onOpenChange }: PluginCenterDialogProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  // T-432（老大 11-20 10:44 裁定）：左侧面板「插件」这个入口就是为了装/用官方市场，
  // 所以默认停在市场页；「已安装」是查看/停用/卸装的地方，点一下就到。
  const [tab, setTab] = useState<PluginCenterTab>('market')
  const [session, setSession] = useState<InstallSession | null>(null)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)

  /** 受理一次安装：先开弹窗，再把 spec 交给 host。返回值只说「已开始」，成败看广播。 */
  const begin = useCallback((name: string, spec: string) => {
    const requestId = newRequestId()
    setSession({ requestId, name, spec })
    void ipcClient.invoke('extension-js:install-from-spec', { requestId, spec }).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    })
  }, [])

  const startInstall = useCallback(
    (item: DshMarketItem) => {
      const source = item.npm?.trim() || item.repo?.trim() || ''
      if (source === '') {
        toast.error(t('pluginCenter.installNoSource', { defaultValue: '这条既没有包名也没有仓库地址' }))
        return
      }
      begin(item.name, source)
    },
    [begin, t]
  )

  const startSpecInstall = useCallback((spec: InstallSpec) => begin(spec.label, spec.spec), [begin])

  const handleFinished = useCallback(
    (result: InstallResult) => {
      if (result.phase === 'done') {
        toast.success(t('pluginCenter.installDone', { defaultValue: '装好了，可以用了' }))
        // 装完立刻能看见：列表现读，工具清单也要重取，否则 `use_capability` 那边还不知道有它。
        void loadExtensions()
        void refreshExtensionTools()
        return
      }
      if (result.phase === 'failed') {
        toast.error(result.note ?? t('pluginCenter.installFailed', { defaultValue: '安装失败' }))
      }
    },
    [loadExtensions, t]
  )

  const segment = (id: PluginCenterTab, label: string, Icon: typeof Puzzle): React.JSX.Element => (
    <button
      onClick={() => setTab(id)}
      className={cn(
        'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
        tab === id ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
      )}
    >
      <Icon className="size-3.5" />
      {label}
    </button>
  )

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="flex h-[780px] max-h-[calc(100vh-2rem)] w-[1120px] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100vw-2rem)]"
          showCloseButton
        >
          <DialogTitle className="sr-only">{t('pluginCenter.title', { defaultValue: '插件' })}</DialogTitle>

          <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
            {segment('installed', t('pluginCenter.tabInstalled', { defaultValue: '已安装' }), ListChecks)}
            {segment('market', t('pluginCenter.tabMarket', { defaultValue: '市场' }), Store)}
            <div className="flex-1" />
            <span className="pr-6 text-[11px] text-muted-foreground">
              {t('pluginCenter.source', { defaultValue: '已装插件 · dsh-market.com' })}
            </span>
          </div>

          <div className="min-h-0 flex-1">
            <div className={cn('h-full', tab !== 'installed' && 'hidden')}>
              {/* T-434：插件自己的配置区（550C 那几块）挂在「已安装」页里 —— 它跟扩展列表是一件事，
                  放在内容区之外会让市场页也被挤掉大半高度。 */}
              <div className="flex h-full min-h-0 flex-col">
                <div className="min-h-0 flex-1">
                  <PluginCenterInstalled />
                </div>
                <SlotOutlet name="plugins.bundle.config" />
              </div>
            </div>
            <div className={cn('h-full', tab !== 'market' && 'hidden')}>
              {/* T-391 收尾：市场插件在场就让它自己画，我们那张退成兜底。理由见 market-host 文件头。 */}
              <PluginCenterMarketHost onInstall={startInstall} onInstallSpec={startSpecInstall} />
            </div>
          </div>
          {/* T-391 刀 2 的座位还在，只是挂载点搬进了「已安装」页（T-434）。 */}
        </DialogContent>
      </Dialog>

      <PluginInstallProgress
        session={session}
        onFinished={handleFinished}
        onDismiss={() => setSession(null)}
      />
    </>
  )
}
