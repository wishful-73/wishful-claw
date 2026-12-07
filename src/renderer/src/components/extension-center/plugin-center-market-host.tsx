/**
 * 插件中心的「市场」页 —— 这个位置**只归官方 dsh 市场**（T-432 裁定，T-488 补齐三态）。
 *
 * dsh 的市场插件（`dshmarket`）装进来之后，会往 `market` 服务里交出它自己的市场界面
 * （老版本走 `settings.section` 座位）。它在场时，市场就该由**它**画：那是上游的目录、
 * 上游的安装参数、上游的卡片，我们跟着它升级即可。
 *
 * ## 四态，各说各的话（T-488）
 *
 * 1. 没装 → 安装卡（用户自己点；**不代装、不内置**）；
 * 2. 装了但没启用 → 启用卡（用户自己点；这是本次事故缺的那一态）；
 * 3. 已启用、它自己画 → 交给它；
 * 4. 已启用、画不出来 / 画的时候崩了 → **明确报错 + 重试/重新安装**。
 *
 * ## 为什么第 4 态不再拿自制目录兜底
 *
 * 以前崩了会退回我们自己的 `PluginCenterMarket`（现已退役），顶上一句「下面是内置兜底市场」。
 * 老大 2026-11-25 的裁定是**不存在兜底一说**：这个位置就是官方市场。兜底还带来一个更坏的后果 ——
 * 「装了没启用」这种本来该问用户的状态，被静默兜底成了一个看起来正常的社区市场，
 * 用户既不知道官方市场没起来，也找不到启用的地方（现场就是 2.0.5 那个 bug）。
 * 所以现在宁可报错，也不冒充市场。
 *
 * ## 判据只有一份
 *
 * 「装没装 / 开没开」读 `officialMarketState()`（`lib/extensions/official-market.ts`），
 * 读的是**扩展清单**（磁盘事实），与 boot 时序无关 —— 弹窗开得比 boot 早时不会误判成「没装」。
 * 「画没画」读运行时事实（`market` 服务 / 座位条目），两者不是一回事。
 */

import { Puzzle, Store, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { useExtensionStore } from '@renderer/stores/extension-store'
import {
  isOfficialMarketId,
  OFFICIAL_MARKET_SPEC,
  officialMarketState
} from '@renderer/lib/extensions/official-market'
import { parseInstallSpec } from '@renderer/lib/extensions/install-spec'
import { clientPluginLoader } from '@renderer/lib/extensions/client-plugin-boot'
import {
  dshProvidedRevision,
  resolveProvidedDshService,
  subscribeDshProvided
} from '@renderer/lib/plugins/dsh-service-provide'
import type { InstallSpec } from '@renderer/lib/extensions/install-spec'

interface PluginCenterMarketHostProps {
  onInstallSpec: (spec: InstallSpec) => void
}

/**
 * boot 还在装插件时，`market` 服务天然是空的 —— 先给一段宽限再报错。
 *
 * 没有这段宽限，开机后立刻点开市场页会看到「没能启动」，而其实只是还没装完。
 * 3 秒够慢盘上的 1.8MB 市场包装完；真装不上时用户多等 3 秒也不算冤。
 */
const BOOT_GRACE_MS = 3000

/**
 * 读插件 `provide` 出来的服务（T-435）。
 *
 * 用 `useSyncExternalStore` 而不是 `useState` + 监听：服务可能在弹窗已打开之后才注册
 * （boot 比弹窗晚），也要在它被卸下时立刻回到「没画出来」。快照是版本号标量 —— 引用天然稳定，
 * 不会把 React 拖进无限重渲（那正是 T-435 里市场插件踩的死循环）。
 */
function useProvidedService(name: string): Record<string, unknown> | undefined {
  useSyncExternalStore(subscribeDshProvided, dshProvidedRevision, dshProvidedRevision)
  const value = resolveProvidedDshService(name)
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

export function PluginCenterMarketHost({
  onInstallSpec
}: PluginCenterMarketHostProps): React.JSX.Element {
  const entries = useSlotEntries('settings.section')
  // 「装没装 / 开没开」：读扩展清单（磁盘事实），与 boot 时序无关。
  const extensions = useExtensionStore((state) => state.extensions)
  const status = officialMarketState(
    extensions.map((extension) => ({
      // 认插件看三个字段，但**写回用的是实例 id** —— `updateExtension` / loader 都认它，
      // `manifest.id` 是插件自报名（两者在第三方壳里可以不一样）。
      id: extension.id,
      name: extension.manifest.name,
      packageName: extension.manifest.id,
      enabled: extension.enabled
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

  const officialExtensionId = status.phase === 'missing' ? '' : status.hit.extensionId
  /** 重试用：ErrorBoundary 会记住那次崩溃，得换 key 才是真重来。 */
  const [retryNonce, setRetryNonce] = useState(0)

  const installOfficial = useCallback((): void => {
    const spec = parseInstallSpec(OFFICIAL_MARKET_SPEC)
    if (spec.kind === 'invalid') {
      // 不可能发生（常量是裸包名），但别让一个拼错的常量静默失效。
      console.error('[plugin-center] 官方市场 spec 解析失败', spec)
      return
    }
    onInstallSpec(spec)
  }, [onInstallSpec])

  /**
   * 启用官方市场。**由用户点**，不自动 —— 这条路径只服务「硬盘里早就有、记录却是未启用」。
   * 成功后 `updateExtension` 自己会重拉清单，本组件随之走到「已启用」那一态。
   */
  const enableOfficial = useCallback(async (extensionId: string): Promise<string | null> => {
    const result = await useExtensionStore.getState().updateExtension(extensionId, { enabled: true })
    return result.success ? null : (result.error ?? '启用失败')
  }, [])

  /** 重试：清掉装载器的失败记忆再重拉清单，让 boot 再试一次这个插件。 */
  const retryOfficial = useCallback((): void => {
    if (officialExtensionId !== '') clientPluginLoader()?.forget(officialExtensionId)
    void useExtensionStore.getState().loadExtensions()
    setRetryNonce((nonce) => nonce + 1)
  }, [officialExtensionId])

  if (status.phase === 'missing') {
    return <OfficialMarketMissing onInstall={installOfficial} />
  }

  if (status.phase === 'disabled') {
    return (
      <OfficialMarketDisabled
        extensionId={status.hit.extensionId}
        onEnable={enableOfficial}
        onInstall={installOfficial}
      />
    )
  }

  return (
    <ErrorBoundary
      // 插件重装/重新启用后给一次干净的机会（与 SlotOutlet 内部那条同一口径）。
      resetKey={`${marketPluginId ?? 'market-control'}:${retryNonce}`}
      fallback={(error) => (
        <OfficialMarketBroken
          reason={error?.message ?? null}
          onRetry={retryOfficial}
          onReinstall={installOfficial}
        />
      )}
    >
      <MarketSurface marketPluginId={marketPluginId} onRetry={retryOfficial} onReinstall={installOfficial} />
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
  onRetry,
  onReinstall
}: {
  marketPluginId: string | null
  onRetry: () => void
  onReinstall: () => void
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

  const blank = element === null && marketPluginId === null
  const [graceExpired, setGraceExpired] = useState(false)
  useEffect(() => {
    if (!blank) return
    setGraceExpired(false)
    const timer = window.setTimeout(() => setGraceExpired(true), BOOT_GRACE_MS)
    return () => window.clearTimeout(timer)
  }, [blank])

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

  // 已启用却什么都没画：先当作还在启动，宽限过后如实报错（不再静默换成自制目录）。
  return graceExpired ? (
    <OfficialMarketBroken reason={null} onRetry={onRetry} onReinstall={onReinstall} />
  ) : (
    <OfficialMarketPending />
  )
}

/** 官方市场没装时的那一屏：只干一件事 —— 把它装上（用户自己点）。 */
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
      {/* T-559：这句话必须写在**装之前**。市场装好之后它是自己画的，
          它的「加载中」我们插不进去 —— 那时再解释就晚了，用户已经站在转圈前面了。 */}
      <p className="max-w-md text-[11px] leading-relaxed text-muted-foreground/80">
        {t('pluginCenter.officialFirstOpenSlow', {
          defaultValue:
            '装好后第一次打开它要联网拉插件目录，网络慢时得等几分钟（本机实测 4 分半），看着像卡住但会自己好，别反复重开。'
        })}
      </p>
      <code className="text-[11px] text-muted-foreground">npm i {OFFICIAL_MARKET_SPEC}</code>
    </div>
  )
}

/**
 * 装了但没启用（T-488 补的第三态）。
 *
 * 现场：`extensions.json` 里 `"dshmarket": { "enabled": false }`，清单里有、装得上，
 * 但 client 半没装载 ⇒ 没有 `market` 服务 ⇒ 以前静默落到自制目录。现在直说状态并给出启用按钮。
 */
function OfficialMarketDisabled({
  extensionId,
  onEnable,
  onInstall
}: {
  extensionId: string
  onEnable: (extensionId: string) => Promise<string | null>
  onInstall: () => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleEnable = (): void => {
    setBusy(true)
    setError(null)
    void onEnable(extensionId).then(
      (message) => {
        if (message !== null) setError(message)
        setBusy(false)
      },
      (reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason))
        setBusy(false)
      }
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-8 text-center">
      <Puzzle className="size-8 text-muted-foreground" />
      <div className="text-sm font-medium">
        {t('pluginCenter.officialDisabledTitle', { defaultValue: '官方插件市场已安装，未启用' })}
      </div>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
        {t('pluginCenter.officialDisabledBody', {
          defaultValue:
            '它已经在硬盘上了，但状态是「未启用」，所以市场界面还没起来。点一下启用就好，不用重装。'
        })}
      </p>
      <div className="flex items-center gap-2">
        <button
          onClick={handleEnable}
          disabled={busy}
          className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
        >
          {busy
            ? t('pluginCenter.officialEnabling', { defaultValue: '正在启用…' })
            : t('pluginCenter.officialDisabledEnable', { defaultValue: '启用' })}
        </button>
        <button
          onClick={onInstall}
          disabled={busy}
          className="rounded-md border border-border px-4 py-2 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-60"
        >
          {t('pluginCenter.officialDisabledReinstall', { defaultValue: '重新安装' })}
        </button>
      </div>
      {error !== null && <p className="max-w-md text-xs text-destructive">{error}</p>}
      <code className="text-[11px] text-muted-foreground">{extensionId}</code>
    </div>
  )
}

/** 已启用、但没画出市场界面（崩溃，或压根没交出界面）—— 如实报错，不冒充市场。 */
function OfficialMarketBroken({
  reason,
  onRetry,
  onReinstall
}: {
  reason: string | null
  onRetry: () => void
  onReinstall: () => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-8 text-center">
      <TriangleAlert className="size-8 text-destructive" />
      <div className="text-sm font-medium">
        {t('pluginCenter.officialBrokenTitle', { defaultValue: '官方插件市场没能启动' })}
      </div>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
        {reason !== null
          ? t('pluginCenter.officialBrokenCrashed', {
              defaultValue: '它启动时崩了（{{reason}}）。可以重试一次；还不行就重新装一遍。',
              reason
            })
          : t('pluginCenter.officialBrokenSilent', {
              defaultValue: '它装上了、也启用了，但没有交出市场界面。可以重试一次；还不行就重新装一遍。'
            })}
      </p>
      <div className="flex items-center gap-2">
        <button
          onClick={onRetry}
          className="rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          {t('pluginCenter.officialBrokenRetry', { defaultValue: '重试' })}
        </button>
        <button
          onClick={onReinstall}
          className="rounded-md border border-border px-4 py-2 text-xs font-medium transition-colors hover:bg-muted"
        >
          {t('pluginCenter.officialBrokenReinstall', { defaultValue: '重新安装' })}
        </button>
      </div>
    </div>
  )
}

/** 刚打开就还没装完的那一下：别把「还在加载」报成「崩了」。 */
function OfficialMarketPending(): React.JSX.Element {
  const { t } = useTranslation('settings')
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-8 text-center">
      <Store className="size-8 text-muted-foreground" />
      <div className="text-xs text-muted-foreground">
        {t('pluginCenter.officialPending', { defaultValue: '正在加载官方插件市场…' })}
      </div>
      {/* T-559：宽限期只有 3 秒，正常情况根本看不到这句；真慢到看得见时，
          至少在转圈旁边有个「为什么会慢」的说法。 */}
      <div className="max-w-md text-[11px] text-muted-foreground/70">
        {t('pluginCenter.officialPendingSlow', {
          defaultValue: '首次装载要联网拉插件目录，网络慢时可能要几分钟。'
        })}
      </div>
    </div>
  )
}
