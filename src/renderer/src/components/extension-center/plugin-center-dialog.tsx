import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogClose, DialogTitle } from '@renderer/components/ui/dialog'
import {
  ResizableDialogContent,
  ResizableDialogFullscreenToggle
} from '@renderer/components/ui/resizable-dialog-content'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { refreshExtensionTools } from '@renderer/lib/extensions/extension-tools'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { isOfficialMarketId } from '@renderer/lib/extensions/official-market'
import { PluginCenterMarketHost } from './plugin-center-market-host'
import { RuntimeNodeGate } from './runtime-node-gate'
import { PluginInstallProgress, type InstallResult, type InstallSession } from './plugin-install-progress'
import type { InstallSpec } from '@renderer/lib/extensions/install-spec'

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
 * 插件市场弹窗 —— 左侧栏「插件市场(DSH)」点开的那个东西。
 *
 * **只有一页**：整篇交给 `dshmarket` 自己画（T-432 → T-443）。原顶部分段
 * 「已安装 / 市场」已撤，理由是它与市场插件肚子里的「已安装 (N)」同名不同源，
 * 用户得先分辨两个「已安装」才敢点（老大 2026-11-20 13:44 裁定）。
 * 已装插件的管理归 **设置 → 插件 → 自定义扩展**（`ExtensionPanel`），
 * 那里本来就有启停 / 卸载 / 打开目录 / 配置 / 资源占用。
 *
 * 保留一条 40px 标题栏而不是把内容顶到边框：`DialogContent` 的关闭按钮是绝对定位，
 * 没有标题栏它会压在插件自己界面的按钮上（市场头上就是「申请收录插件 ↗ / 导出日志」）。
 *
 * 安装由**宿主自己跑**（T-389）：点「安装」直接进进度弹窗，不再把指令填进会话等用户按发送。
 *
 * 尺寸：`DialogContent` 基础样式带 `sm:max-w-lg`（512px），无变体的 `max-w-*` 压不住它，
 * 所以这里的宽度上限必须写成同变体（`sm:max-w-[…]`），否则整个市场页被卡在 512px（T-375 §2.1）。
 */
export function PluginCenterDialog({ open, onOpenChange }: PluginCenterDialogProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [session, setSession] = useState<InstallSession | null>(null)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)
  const updateExtension = useExtensionStore((state) => state.updateExtension)

  /** 受理一次安装：先开弹窗，再把 spec 交给 host。返回值只说「已开始」，成败看广播。 */
  const begin = useCallback((name: string, spec: string) => {
    const requestId = newRequestId()
    setSession({ requestId, name, spec })
    void ipcClient.invoke('extension-js:install-from-spec', { requestId, spec }).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    })
  }, [])

  const startSpecInstall = useCallback((spec: InstallSpec) => begin(spec.label, spec.spec), [begin])

  const handleFinished = useCallback(
    (result: InstallResult) => {
      if (result.phase === 'done') {
        const installedId = result.extensionId?.trim() ?? ''
        toast.success(t('pluginCenter.installDone', { defaultValue: '装好了，可以用了' }))
        // T-559：装完这一刻是用户**马上要打开市场**的时点，提醒得放在这里。
        // 市场自己是插件画的，它那边“加载中”的文案我们改不了 —— 只能提前告诉他
        // 首次拉目录可能要几分钟（本机实测 267 秒），不然他会以为又卡死了。
        if (isOfficialMarketId(installedId)) {
          toast.info(
            t('pluginCenter.officialFirstOpenSlowShort', {
              defaultValue: '第一次打开市场要联网拉插件目录，网络慢时得等几分钟，别当成卡死。'
            })
          )
        }
        // T-459：「用户主动点了安装」就是「他要用它」。T-457 之后缺条目算未启用，
        // 不补这一步，用户会以为「装了没反应」（市场里显示已安装、面板里却是关着的）。
        // 与 `client-plugin-boot` 自动装官方市场那条路同一个口径。
        const reload = (): void => {
          // 装完立刻能看见：列表现读，工具清单也要重取，否则 `use_capability` 那边还不知道有它。
          void loadExtensions()
          void refreshExtensionTools()
        }
        if (installedId === '') {
          reload()
          return
        }
        void updateExtension(installedId, { enabled: true }).then(reload, reload)
        return
      }
      if (result.phase === 'failed') {
        toast.error(result.note ?? t('pluginCenter.installFailed', { defaultValue: '安装失败' }))
      }
    },
    [loadExtensions, updateExtension, t]
  )

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        {/* T-614：默认 1100×800（= 免费对话窗体，2026-12-09 08:54 定），可拖宽高、可全屏。
            尺寸不再写在 class 里 —— `resizable-dialog-content` 用一处 inline style
            统一管「默认 / 拖过 / 全屏」三种形态，这里只管内部布局。 */}
        <ResizableDialogContent
          className="gap-0 p-0"
          showCloseButton={false}
          showFullscreenToggle={false}
        >
          <DialogTitle className="sr-only">{t('pluginCenter.title', { defaultValue: '插件市场(DSH)' })}</DialogTitle>

          <div
            data-dialog-drag-region=""
            className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
          >
            <span className="text-xs font-medium">
              {t('pluginCenter.title', { defaultValue: '插件市场(DSH)' })}
            </span>
            <div className="flex-1" />
            {/* T-614：全屏按钮摆进这条窄工具条，不浮到内容区上（那条只有 ~30px 高，浮着会压住边框）。 */}
            <ResizableDialogFullscreenToggle />
            <DialogClose
              className="rounded-xs bg-transparent p-1 opacity-70 transition-opacity hover:bg-muted hover:opacity-100 focus:outline-hidden"
              aria-label={t('pluginCenter.close', { defaultValue: '关闭' })}
            >
              <X className="size-4" />
            </DialogClose>
          </div>

          {/* T-458：`bg-background` 显式写在这里，不靠 `DialogContent` 的默认值。
              市场页整块是插件自己画的，它的 token 缺一个就可能透出底下的聊天 ——
              内容区自己是兜底的那一层。 */}
          <div className="min-h-0 flex-1 bg-background">
            {/* T-526 刀 4：市场本体是插件画的，插件跑在 sidecar（node）里 —— 没运行时
                它连画都画不出来。所以门必须在它**之前**：没装就先让用户点一下准备，
                而不是把一个永远抱错的“没能启动”扔给他。 */}
            <RuntimeNodeGate
              reason={t('runtimeNode.marketReason', {
                defaultValue: '插件市场本身就是一个插件，跑在 Node 运行时里。装好运行时才能打开市场、装插件。'
              })}
            >
              {/* T-488：市场页只有官方市场一种画法 —— 没装/没启用/画不出来各自给卡，不再有自制兜底。 */}
              <PluginCenterMarketHost onInstallSpec={startSpecInstall} />
            </RuntimeNodeGate>
          </div>
        </ResizableDialogContent>
      </Dialog>

      <PluginInstallProgress
        session={session}
        onFinished={handleFinished}
        onDismiss={() => setSession(null)}
      />
    </>
  )
}
