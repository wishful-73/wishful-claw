/**
 * 插件中心的「市场」页 —— 谁能画就让谁画（T-391 收尾）。
 *
 * dsh 的市场插件（`dsh-agent-plugins-market`）装进来之后，会往 `settings.section` 座位里
 * 注册它自己的市场界面。它在场时，市场就该由**它**画：那是上游的目录、上游的安装参数、
 * 上游的卡片，我们跟着它升级即可 —— 自建一个目录站是拿自己的时间追别人的数据。
 *
 * 我们自己那张 `PluginCenterMarket` 退成兜底，只在两种情况下出现：
 *
 * 1. 座位里没有任何**插件**条目（还没装市场插件，或它被停用了）；
 * 2. 它画的时候崩了 —— 外部插件缺一个门面字段就可能整块炸。
 *
 * 为什么崩了也要给兜底、而不是留白：市场是这个弹窗存在的唯一理由，崩了给白板
 * 等于告诉用户「插件全没了」。为什么不静默回退：那样「插件其实没生效」会被藏起来，
 * 下次排查又得从零摸 —— 所以兜底顶上要留一句实话。
 */

import { useTranslation } from 'react-i18next'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { PluginCenterMarket } from './plugin-center-market'
import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'
import type { InstallSpec } from '@renderer/lib/extensions/install-spec'

interface PluginCenterMarketHostProps {
  onInstall: (item: DshMarketItem) => void
  onInstallSpec: (spec: InstallSpec) => void
}

export function PluginCenterMarketHost({
  onInstall,
  onInstallSpec
}: PluginCenterMarketHostProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const entries = useSlotEntries('settings.section')
  // 内置条目不算「有人画市场」：将来我们自己的设置段落也注册进这个座位时，
  // 不能因为它在就认定市场插件在场。
  const pluginEntries = entries.filter((entry) => entry.pluginId !== 'builtin')

  const fallbackMarket = (error: Error | null): React.JSX.Element => (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mx-4 mt-3 shrink-0 rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        {t('pluginCenter.marketSurfaceCrashed', {
          defaultValue: '插件画的市场界面崩了（{{reason}}），下面是内置兜底市场。',
          reason: error?.message ?? t('pluginCenter.marketSurfaceCrashedUnknown', { defaultValue: '未知错误' })
        })}
      </div>
      <div className="min-h-0 flex-1">
        <PluginCenterMarket onInstall={onInstall} onInstallSpec={onInstallSpec} />
      </div>
    </div>
  )

  if (pluginEntries.length === 0) {
    return <PluginCenterMarket onInstall={onInstall} onInstallSpec={onInstallSpec} />
  }

  return (
    <ErrorBoundary
      // 插件重装/重新启用后给一次干净的机会（与 SlotOutlet 内部那条同一口径）。
      resetKey={pluginEntries.map((entry) => `${entry.pluginId}:${entry.id}`).join('|')}
      fallback={(error) => fallbackMarket(error)}
    >
      <div className="h-full min-h-0 overflow-y-auto">
        <SlotOutlet name="settings.section" />
      </div>
    </ErrorBoundary>
  )
}
