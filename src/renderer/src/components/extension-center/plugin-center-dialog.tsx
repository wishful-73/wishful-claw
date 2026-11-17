import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ListChecks, Puzzle, Store } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { cn } from '@renderer/lib/utils'
import { useChatStore } from '@renderer/stores/chat-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { getSessionInputDraftKey, setInputDraft } from '@renderer/lib/input-drafts'
import { PluginCenterInstalled } from './plugin-center-installed'
import { PluginCenterMarket } from './plugin-center-market'
import { buildInstallPrompt } from './market-install-prompt'
import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'

type PluginCenterTab = 'installed' | 'market'

/** 安装会话的标题。挑不重样的一串，避免和用户自己的会话撞名。 */
const INSTALL_SESSION_TITLE = '插件安装'

let installSessionId: string | null = null

interface PluginCenterDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * 插件中心弹窗 —— 左侧栏「插件」点开的那个东西。
 *
 * 形态照 dsh 的 `ui/plugins/plugins_screen.dart:94-128`：标题 + 分段 pill（已安装 / 市场）+ 内容区。
 * 入口与形态的理由见 `docs/plans/t3-iter-8/requirements/T-371.md`。
 *
 * 安装为什么不是自己跑 `npm i`：见同文件 §四 —— 点「安装」把一条写准的指令填进安装会话的输入框，
 * 用户看过、改过再自己发（不替用户按发送键）。装完 `extension/list` 现读，已安装页立刻能看到。
 */
export function PluginCenterDialog({ open, onOpenChange }: PluginCenterDialogProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [tab, setTab] = useState<PluginCenterTab>('installed')

  const startInstall = useCallback(
    (item: DshMarketItem) => {
      const chat = useChatStore.getState()
      if (!installSessionId || !chat.sessions.some((session) => session.id === installSessionId)) {
        installSessionId = chat.createSession('chat', null, { preserveProjectless: true })
        chat.updateSessionTitle(installSessionId, INSTALL_SESSION_TITLE)
      }
      const sessionId = installSessionId
      // 只填不发：写进这个会话的草稿（不用 pendingInsertText —— 切会话时草稿恢复会把它冲掉），
      // 用户回到输入框就能看到、能改、能删，按发送才算真的开始装。
      void setInputDraft({
        draftKey: getSessionInputDraftKey(sessionId),
        draft: { text: buildInstallPrompt(item), images: [], skill: null, selectedFiles: [] }
      })
      useUIStore.getState().navigateToSession(sessionId)
      onOpenChange(false)
      toast.success(
        t('pluginCenter.installHandedOff', {
          name: item.name,
          defaultValue: '「{{name}}」的安装指令已填好，看过再发'
        })
      )
    },
    [onOpenChange, t]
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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-[640px] max-h-[calc(100vh-4rem)] w-[880px] max-w-[calc(100vw-4rem)] flex-col gap-0 overflow-hidden p-0"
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
            <PluginCenterInstalled />
          </div>
          <div className={cn('h-full', tab !== 'market' && 'hidden')}>
            <PluginCenterMarket onInstall={startInstall} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
