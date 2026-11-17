import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Download, ExternalLink, Loader2, RefreshCw, Search, Store } from 'lucide-react'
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
  marketRunnable,
  type DshMarketCatalog,
  type DshMarketItem
} from '@renderer/lib/extensions/dsh-market'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

interface PluginCenterMarketProps {
  /** 点「安装」：由外层把它翻成一条给 agent 的指令。 */
  onInstall: (item: DshMarketItem) => void
}

/**
 * 插件中心的「市场」页 —— 布局照 dsh 的 `ui/plugins/market_tab.dart`：
 * 搜索框 → 分类胶囊横排 → 计数 → 卡片列表（图标 · 名称 / 作者 · 一句话 · 徽章 / 右侧动作）。
 *
 * 我们比 dsh 少两段（官方 / 适配）：上游 `dsh-market.com` 只有一个目录，没有第二个索引可分段。
 */
export function PluginCenterMarket({ onInstall }: PluginCenterMarketProps): React.JSX.Element {
  const { t } = useTranslation('settings')
  const [state, setState] = useState<LoadState>('idle')
  const [catalog, setCatalog] = useState<DshMarketCatalog | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)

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
          results.map((item) => <MarketRow key={item.id} item={item} onInstall={onInstall} />)
        )}
      </div>
    </div>
  )
}

function MarketRow({
  item,
  onInstall
}: {
  item: DshMarketItem
  onInstall: (item: DshMarketItem) => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  const { title, line } = marketRowText(item)
  const runnable = marketRunnable(item)

  return (
    <div className="flex items-start gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-muted/50">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Store className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{title}</span>
          {!runnable && (
            <span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">
              {t('pluginCenter.dshOnly', { defaultValue: '仅 dsh 可运行' })}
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
          title={
            runnable
              ? t('pluginCenter.install', { defaultValue: '安装' })
              : t('pluginCenter.dshOnlyHint', { defaultValue: '这类插件往 dsh 界面里插槽位，本壳跑不了' })
          }
          onClick={() => onInstall(item)}
        >
          <Download className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}
