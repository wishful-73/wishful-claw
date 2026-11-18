import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Download, ExternalLink, Github, Loader2, RefreshCw, Search, Store } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { cn } from '@renderer/lib/utils'
import {
  fetchDshMarket,
  filterMarket,
  marketCategoryLabel,
  marketCategories,
  marketRowText,
  type DshMarketCatalog,
  type DshMarketItem
} from '@renderer/lib/extensions/dsh-market'
import {
  parseRuntimeStates,
  resolveMarketAvailability,
  type MarketAvailability,
  type RuntimeStateRow
} from '@renderer/lib/extensions/market-availability'
import {
  capabilitySnapshot,
  describeCapability,
  subscribeCapabilities,
  type PluginCapability
} from '@renderer/lib/extensions/plugin-capability'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { installCommand, parseInstallSpec, type InstallSpec } from '@renderer/lib/extensions/install-spec'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

interface PluginCenterMarketProps {
  /** 点市场条目的「安装」：由外层把它翻成一条给 agent 的指令。 */
  onInstall: (item: DshMarketItem) => void
  /** 从输入框来的任意 spec（包名 / GitHub / tarball）。 */
  onInstallSpec: (spec: InstallSpec) => void
}

/**
 * 插件中心的「市场」页 —— 布局照 dsh 的 `ui/plugins/market_tab.dart`：
 * 搜索框 → 分类胶囊横排 → 计数 → 卡片列表（图标 · 名称 / 作者 · 一句话 · 徽章 / 右侧动作）。
 *
 * 我们比 dsh 少两段（官方 / 适配）：上游 `dsh-market.com` 只有一个目录，没有第二个索引可分段。
 *
 * 搜索框下面那条是「安装来源」（T-375）：dsh 的安装入口本来就是 `pnpm add <spec>`，市场只是
 * 一堆 spec 的索引 —— 所以市场上没有的包、或只有 repo 的条目，都能从这一行按 spec 装。
 */
export function PluginCenterMarket({ onInstall, onInstallSpec }: PluginCenterMarketProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [state, setState] = useState<LoadState>('idle')
  const [catalog, setCatalog] = useState<DshMarketCatalog | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)
  const [specInput, setSpecInput] = useState('')
  const extensions = useExtensionStore((state) => state.extensions)
  const loadExtensions = useExtensionStore((state) => state.loadExtensions)
  // T-393 刀 1：已装插件的分类结论（loader 写的账本，这里只读）。
  const capabilities = useSyncExternalStore(subscribeCapabilities, capabilitySnapshot, capabilitySnapshot)

  /**
   * 实测状态（T-387）：`ready` / `waiting` / `failed` 只有跑起来才知道。
   *
   * 拿不到就当没有（空数组）——卡片保持 `unknown`，宁可不说，也不拿分类顶上去。
   * 依赖 `extensions.length`：装完/卸载后重拉一次，卡片跟着改口。
   */
  const [runtimeStates, setRuntimeStates] = useState<RuntimeStateRow[]>([])
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const raw = await ipcClient.invoke('extension-js:list-tools', {})
        if (!cancelled) setRuntimeStates(parseRuntimeStates(raw))
      } catch {
        if (!cancelled) setRuntimeStates([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [extensions.length])

  useEffect(() => {
    void loadExtensions()
  }, [loadExtensions])

  const load = useCallback(async (force?: boolean): Promise<void> => {
    setState('loading')
    setError('')
    try {
      const next = await fetchDshMarket({ force })
      setCatalog(next)
      setState('ready')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setState('error')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const categories = useMemo(() => (catalog ? marketCategories(catalog.items) : []), [catalog])
  const results = useMemo(
    () => (catalog ? filterMarket(catalog.items, { query, category }) : []),
    [catalog, query, category]
  )
  const parsedSpec = useMemo(() => parseInstallSpec(specInput), [specInput])

  const submitSpec = useCallback((): void => {
    if (parsedSpec.kind === 'invalid') return
    onInstallSpec(parsedSpec)
    setSpecInput('')
  }, [onInstallSpec, parsedSpec])

  if (state === 'loading' && !catalog) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        <Loader2 className="mr-2 size-3.5 animate-spin" />
        {t('pluginCenter.marketLoading', { defaultValue: '正在拉取 dsh 插件市场目录…' })}
      </div>
    )
  }

  if (state === 'error' && !catalog) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
        <Store className="size-9 text-muted-foreground/40" />
        <p className="text-sm font-medium">{t('pluginCenter.marketFailed', { defaultValue: '市场目录没拉下来' })}</p>
        <p className="max-w-[420px] break-words text-xs text-muted-foreground">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load(true)}>
          <RefreshCw className="mr-1.5 size-3.5" />
          {t('pluginCenter.retry', { defaultValue: '重试' })}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative shrink-0 px-3 pb-1.5 pt-2">
        <Search className="absolute left-5 top-1/2 mt-0.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('pluginCenter.marketSearch', { defaultValue: '搜索插件…' })}
          className="h-8 pl-8 text-xs"
        />
      </div>

      {/* 安装来源：dsh 的入口是 spec（`pnpm add <spec>`），所以这里也收 spec —— 市场上没有的包、只有 repo 的条目都从这里装。 */}
      <div className="shrink-0 px-3 pb-1">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Github className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={specInput}
              onChange={(event) => setSpecInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submitSpec()
              }}
              placeholder={t('pluginCenter.specPlaceholder', {
                defaultValue: '仓库 owner/repo、包名 @scope/pkg@1.2.3、或 https://…/x.tgz'
              })}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <Button
            size="sm"
            className="h-8 shrink-0"
            disabled={parsedSpec.kind === 'invalid'}
            onClick={submitSpec}
          >
            {t('pluginCenter.specInstall', { defaultValue: '安装来源' })}
          </Button>
        </div>
        {/* 解析结果先摆出来：认得就显示真要跑的那行命令，认不得就说为什么（不静默禁用）。 */}
        {specInput.trim() ? (
          parsedSpec.kind === 'invalid' ? (
            <p className="mt-1 flex items-center gap-1 px-1 text-[11px] text-amber-600 dark:text-amber-400">
              <AlertTriangle className="size-3 shrink-0" />
              <span className="truncate">
                {t(`pluginCenter.specProblem.${parsedSpec.problem ?? 'bad'}`, {
                  defaultValue: '认不出这是什么来源，包名或仓库地址都行'
                })}
              </span>
            </p>
          ) : (
            <p className="mt-1 truncate px-1 font-mono text-[11px] text-muted-foreground">
              {installCommand(parsedSpec)}
            </p>
          )
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 pb-1.5">
        <button
          onClick={() => setCategory(null)}
          className={cn(
            'shrink-0 rounded-full px-2.5 py-0.5 text-[11px] transition-colors',
            category === null
              ? 'bg-primary text-primary-foreground'
              : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
          )}
        >
          {t('pluginCenter.categoryAll', { defaultValue: '全部' })}
        </button>
        {categories.map((name) => (
          <button
            key={name}
            onClick={() => setCategory(category === name ? null : name)}
            className={cn(
              'shrink-0 rounded-full px-2.5 py-0.5 text-[11px] transition-colors',
              category === name
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
            )}
          >
            {marketCategoryLabel(name)}
          </button>
        ))}
      </div>

      <div className="flex shrink-0 items-center justify-between px-4 pb-1 text-[11px] text-muted-foreground">
        <span>
          {t('pluginCenter.marketCount', { count: results.length, defaultValue: '{{count}} 个插件' })}
          {catalog?.generated ? ` · ${catalog.generated}` : ''}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-6"
          title={t('pluginCenter.refresh', { defaultValue: '刷新' })}
          onClick={() => void load(true)}
        >
          <RefreshCw className={cn('size-3', state === 'loading' && 'animate-spin')} />
        </Button>
      </div>

      {/* 重拉失败、列表来自缓存时，不能拿旧数据假装成功：给一条提示，列表照旧可用。 */}
      {catalog?.stale && (
        <div className="flex shrink-0 items-center gap-1.5 px-4 pb-1 text-[11px] text-amber-600 dark:text-amber-400">
          <AlertTriangle className="size-3 shrink-0" />
          <span className="truncate">
            {t('pluginCenter.marketStale', { defaultValue: '刷新失败，下面还是上次的目录' })}
          </span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {results.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-muted-foreground">
            {t('pluginCenter.marketNoResult', { defaultValue: '没有匹配的插件' })}
          </div>
        ) : (
          results.map((item) => (
            <MarketRow
              key={item.id}
              item={item}
              onInstall={onInstall}
              availability={resolveMarketAvailability({ item, installed: extensions, states: runtimeStates })}
              capability={capabilities.get(item.id) ?? capabilities.get(item.npm ?? '')}
            />
          ))
        )}
      </div>
    </div>
  )
}

function MarketRow({
  item,
  onInstall,
  availability,
  capability
}: {
  item: DshMarketItem
  onInstall: (item: DshMarketItem) => void
  availability: MarketAvailability
  /** T-393 刀 1：已装插件的「能不能跑」分类（没判过就是 undefined）。 */
  capability: PluginCapability | undefined
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  const { title, line } = marketRowText(item)
  // 有包名按包名装，只有仓库按 GitHub 装（T-375）；两者都没有的条目没有可装的来源。
  const hasSource = Boolean(item.npm || item.repo)

  return (
    <div className="flex items-start gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-muted/50">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Store className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{title}</span>
          {availability.kind === 'ready' && (
            <span className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
              {t('pluginCenter.marketStateReady', { defaultValue: '可运行' })}
            </span>
          )}
          {availability.kind === 'waiting' && (
            <span
              className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400"
              title={availability.reason ?? undefined}
            >
              {t('pluginCenter.marketStateWaiting', {
                defaultValue: '缺服务：{{names}}',
                names: availability.waitingFor.join('、') || '?'
              })}
            </span>
          )}
          {availability.kind === 'failed' && (
            <span
              className="shrink-0 rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-400"
              title={availability.reason ?? undefined}
            >
              {t('pluginCenter.marketStateFailed', { defaultValue: '加载失败' })}
            </span>
          )}
          {/* T-393 刀 1：分类结论比「加载失败」更具体，能说清缺哪一半 */}
          {capability && capability.kind !== 'client-only' && (
            <span
              className="shrink-0 rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-600 dark:text-sky-400"
              title={describeCapability(capability)}
            >
              {capability.kind === 'needs-host-runtime'
                ? t('pluginCenter.marketNeedsHost', { defaultValue: '需要 dsh 宿主服务' })
                : t('pluginCenter.marketNeedsService', {
                    defaultValue: '缺服务：{{names}}',
                    names: capability.missing.join('、') || '?'
                  })}
            </span>
          )}
        </div>
        <p className="line-clamp-2 text-xs text-muted-foreground">{line || item.id}</p>
      </div>
      <div className="mt-0.5 flex shrink-0 items-center gap-1">
        {item.repo && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7"
            title={t('pluginCenter.openRepo', { defaultValue: '打开仓库' })}
            onClick={() => void ipcClient.invoke('shell:openExternal', item.repo)}
          >
            <ExternalLink className="size-3.5" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7"
          disabled={!hasSource}
          title={
            item.npm
              ? t('pluginCenter.install', { defaultValue: '安装' })
              : t('pluginCenter.installFromRepo', { defaultValue: '从 GitHub 仓库安装' })
          }
          onClick={() => onInstall(item)}
        >
          <Download className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}
