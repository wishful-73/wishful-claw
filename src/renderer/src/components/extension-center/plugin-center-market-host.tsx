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
 *
 * T-432（老大 11-20 10:44 裁定）：这个弹窗的入口就是官方市场。所以顺序变成三层 ——
 *
 * 1. 官方市场没装 → 先给一张「一键安装」，不自作主张拿自制市场充数；
 * 2. 装了、它自己画 → 交给它；
 * 3. 装了但崩了 → 自制市场兜底 + 顶上留一句实话。
 *
 * 第 1 层跟第 2 层的判据不一样：前者读**扩展清单**（磁盘事实），后者读**运行时事实**
 * （T-435 起是 `market` 服务，以前是座位条目）。为什么不用座位判「装没装」：弹窗开得比 boot 早时会误判成
 * 「没装」，用户去点一键安装，于是装第二遍。
 */

import { Store } from 'lucide-react'
import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { findOfficialMarket, isOfficialMarketId, OFFICIAL_MARKET_SPEC } from '@renderer/lib/extensions/official-market'
import { parseInstallSpec } from '@renderer/lib/extensions/install-spec'
import {
  dshProvidedRevision,
  resolveProvidedDshService,
  subscribeDshProvided
} from '@renderer/lib/plugins/dsh-service-provide'
import { PluginCenterMarket } from './plugin-center-market'
import type { DshMarketItem } from '@renderer/lib/extensions/dsh-market'
import type { InstallSpec } from '@renderer/lib/extensions/install-spec'

interface PluginCenterMarketHostProps {
  onInstall: (item: DshMarketItem) => void
  onInstallSpec: (spec: InstallSpec) => void
}

/**
 * 读插件 `provide` 出来的服务（T-435）。
 *
 * 用 `useSyncExternalStore` 而不是 `useState` + 监听：服务可能在弹窗已打开之后才注册
 * （boot 比弹窗晚），也要在它被卸下时立刻回到兜底。快照是版本号标量 —— 引用天然稳定，
 * 不会把 React 拖进无限重渲（那正是 T-435 里市场插件踩的死循环）。
 */
function useProvidedService(name: string): Record<string, unknown> | undefined {
  useSyncExternalStore(subscribeDshProvided, dshProvidedRevision, dshProvidedRevision)
  const value = resolveProvidedDshService(name)
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

export function PluginCenterMarketHost({
  onInstall,
  onInstallSpec
}: PluginCenterMarketHostProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const entries = useSlotEntries('settings.section')
  // 官方市场装没装：读扩展清单（磁盘事实），与 boot 时序无关。
  const extensions = useExtensionStore((state) => state.extensions)
  const official = findOfficialMarket(
    extensions.map((extension) => ({
      id: extension.manifest.id,
      name: extension.manifest.name
    }))
  )
  // 内置条目不算「有人画市场」：将来我们自己的设置段落也注册进这个座位时，
  // 不能因为它在就认定市场插件在场。
  const pluginEntries = entries.filter((entry) => entry.pluginId !== 'builtin')
  /**
   * T-434：这个座位里混着**所有**插件的设置段落（550C 也注册了），市场页只该画
   * 市场插件那一组 —— 否则已装插件的配置块会把市场本体挤掉大半高度（老大 11-20 报的那块）。
   * 判定口径与「装没装」同一份（`isOfficialMarketId`），不另起一套。
   */
  const marketPluginId =
    pluginEntries.find(
      (entry) => isOfficialMarketId(entry.pluginId) || isOfficialMarketId(entry.pluginName)
    )?.pluginId ?? null

  const installOfficial = (): void => {
    const spec = parseInstallSpec(OFFICIAL_MARKET_SPEC)
    if (spec.kind === 'invalid') {
      // 不可能发生（常量是裸包名），但别让一个拼错的常量静默失效。
      console.error('[plugin-center] 官方市场 spec 解析失败', spec)
      return
    }
    onInstallSpec(spec)
  }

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

  if (official === null) {
    return <OfficialMarketMissing onInstall={installOfficial} />
  }

  return (
    <ErrorBoundary
      // 插件重装/重新启用后给一次干净的机会（与 SlotOutlet 内部那条同一口径）。
      resetKey={marketPluginId ?? 'market-control'}
      fallback={(error) => fallbackMarket(error)}
    >
      <MarketSurface marketPluginId={marketPluginId} onInstall={onInstall} onInstallSpec={onInstallSpec} />
    </ErrorBoundary>
  )
}

/**
 * 市场本体：**优先让插件自己画**（T-435）。
 *
 * 官方市场插件在 `apply` 里 `ctx.provide('market', marketControl)`，其中 `render()` 返回它整张
 * 市场页的 React 元素（它的 bundle 通过宿主的模块表解析 react，所以元素能直接挂在我们树里）。
 * 这条路比「去 `settings.section` 座位里翻它注册的设置段落」正得多：我们拿到的是它**自称的**
 * 市场界面，而不是碰巧长得像市场的一堆设置卡片（T-434 就是这么把 550C 描进来的）。
 *
 * 座位那条路留着当兼容：老版本插件没有 `market` 服务，只能靠座位。
 */
function MarketSurface({
  marketPluginId,
  onInstall,
  onInstallSpec
}: {
  marketPluginId: string | null
  onInstall: (item: DshMarketItem) => void
  onInstallSpec: (spec: InstallSpec) => void
}): React.JSX.Element {
  const control = useProvidedService('market')
  const element = useMemo<ReactNode>(() => {
    const render = control?.render
    if (typeof render !== 'function') return null
    try {
      return (render as (props?: Record<string, unknown>) => ReactNode)({})
    } catch (error) {
      console.error('[plugin-center] market.render() 抛错', error)
      return null
    }
  }, [control])

  // T-458：插件画的那层自己兜底底色。它的 CSS 依赖 `--dsw-alias-*`，
  // 变量一旦缺失，声明整条失效 —— 叠一层面就不会直接透到聊天区。
  if (element !== null) return <div className="h-full min-h-0 overflow-hidden bg-background">{element}</div>

  // 老路：插件没 provide 服务，但在座位里画了界面。
  if (marketPluginId !== null) {
    return (
      <div className="h-full min-h-0 overflow-y-auto bg-background">
        <SlotOutlet name="settings.section" onlyPlugin={marketPluginId} />
      </div>
    )
  }

  return <PluginCenterMarket onInstall={onInstall} onInstallSpec={onInstallSpec} />
}

/**
 * 官方市场没装时的那一屏。
 *
 * 只干一件事：把它装上。所以这里**不给目录、不给搜索框** —— 目录由市场插件自己带，
 * 我们再拄一份只会追着上游改版跑（T-391 的教训）。底下留一行真命令行，用户能核对装的是什么。
 */
function OfficialMarketMissing({ onInstall }: { onInstall: () => void }): React.JSX.Element {
  const { t } = useTranslation('settings')
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-8 text-center">
      <Store className="size-8 text-muted-foreground" />
      <div className="text-sm font-medium">
        {t('pluginCenter.officialMissingTitle', { defaultValue: '官方插件市场还没装' })}
      </div>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
        {t('pluginCenter.officialMissingBody', {
          defaultValue:
            '市场界面由官方插件自己画：搜索、安装、GitHub 源都在里面，我们跟着它升级。装上之后这个页面就归它接管。'
        })}
      </p>
      <button
        onClick={onInstall}
        className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        {t('pluginCenter.officialMissingInstall', { defaultValue: '安装官方市场' })}
      </button>
      <code className="text-[11px] text-muted-foreground">npm i {OFFICIAL_MARKET_SPEC}</code>
    </div>
  )
}
