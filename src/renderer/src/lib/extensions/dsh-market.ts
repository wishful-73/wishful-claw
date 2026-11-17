/**
 * DSH 插件市场（dsh-market.com）的目录数据层 —— 纯前端拉取，不经壳与 worker。
 *
 * 为什么放渲染端：上游给了 `Access-Control-Allow-Origin: *`（2026-11-17 实测 200 / 152921 B），
 * 而本仓 MCP 市场（`lib/mcp/mcp-registry.ts:80`）就是渲染端直接 `fetch` 外部 HTTPS 的先例。
 * 走壳转发要多改 Rust `forwarders.rs` 与 C# 注册表各一处，换不来任何东西。
 *
 * 上游没有搜索接口，过滤/分类/排序全在本地做（T-370 §二 已记）。
 */

const MARKET_URL = 'https://dsh-market.com/manifest/plugins.json'
const DOWNLOADS_URL = 'https://dsh-market.com/api/npm-downloads'

/** 与上游 `Cache-Control: max-age=300` 对齐：5 分钟内重开面板不重复下载 150 KB。 */
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_KEY = 'wishfulclaw-dsh-market-v1'

export interface DshMarketItem {
  id: string
  name: string
  nameEn?: string
  author?: string
  description?: string
  descriptionEn?: string
  repo?: string
  /** 包名。缺失的条目只能去 GitHub，装不了（139 条里有一部分是这样）。 */
  npm?: string
  category: string
  subcategory?: string
  /** 上游给的排名，1 最前。它就是目录的默认顺序。 */
  rank?: number
}

export interface DshMarketCatalog {
  generated: string
  items: DshMarketItem[]
  /** 包名 → 月下载量。上游只覆盖少数包，缺的不补 0，靠 `undefined` 区分「没数据」。 */
  downloads: Record<string, number>
  fetchedAt: number
  /** 这次是「重拉失败、回退到缓存」得来。面板据此告诉用户看到的不是最新的，不能假装刷新成功。 */
  stale?: boolean
}

interface CachedCatalog extends DshMarketCatalog {}

function readCache(): CachedCatalog | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedCatalog
    if (!Array.isArray(parsed?.items)) return null
    return parsed
  } catch {
    return null
  }
}

function writeCache(catalog: CachedCatalog): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(catalog))
  } catch {
    // 配额满/被禁用都不该让面板挂掉：缓存只是省流量的手段
  }
}

function normalizeItem(raw: Record<string, unknown>): DshMarketItem | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const str = (key: string): string | undefined => {
    const value = raw[key]
    return typeof value === 'string' && value.trim() ? value : undefined
  }
  return {
    id,
    name: str('name') ?? str('nameEn') ?? id,
    nameEn: str('nameEn'),
    author: str('author'),
    description: str('description'),
    descriptionEn: str('descriptionEn'),
    repo: str('repo'),
    npm: str('npm'),
    category: str('category') ?? 'other',
    subcategory: str('subcategory'),
    rank: typeof raw.rank === 'number' ? raw.rank : undefined
  }
}

async function fetchJson(url: string, timeoutMs = 20000): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`${url} 返回 ${response.status}`)
    return (await response.json()) as unknown
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拉目录。规则：缓存未过期直接用；过期则重拉，**重拉失败但有缓存时退回缓存**（面板不该因为
 * 一次断网就变空白），完全没缓存才抛。
 */
export async function fetchDshMarket(options?: { force?: boolean }): Promise<DshMarketCatalog> {
  const cached = readCache()
  const fresh = cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS
  if (cached && fresh && !options?.force) return cached

  try {
    const [manifest, downloads] = await Promise.all([
      fetchJson(MARKET_URL) as Promise<{ generated?: string; items?: unknown[] }>,
      // 下载量是附加信息，拉不到就当没有，不能因为它整页失败
      fetchJson(DOWNLOADS_URL).catch(() => null) as Promise<{ downloads?: Record<string, number> } | null>
    ])
    const items = (manifest.items ?? [])
      .map((entry) => (entry && typeof entry === 'object' ? normalizeItem(entry as Record<string, unknown>) : null))
      .filter((item): item is DshMarketItem => item !== null)
      .sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER))

    const catalog: DshMarketCatalog = {
      generated: typeof manifest.generated === 'string' ? manifest.generated : '',
      items,
      downloads: downloads?.downloads ?? {},
      fetchedAt: Date.now()
    }
    writeCache(catalog)
    return catalog
  } catch (error) {
    // 重拉失败但有缓存时退回缓存，并打上 stale 标记——静默回退会让「刷新」按钮看起来生效了。
    if (cached) return { ...cached, stale: true }
    throw error
  }
}

/** 分类中文名。上游实际取值见 `docs/plans/t3-iter-8/requirements/T-371.md` §二。 */
export const MARKET_CATEGORY_LABELS: Record<string, string> = {
  tools: '工具',
  utility: '实用',
  integration: '集成',
  knowledge: '知识',
  security: '安全',
  agent: '智能体',
  ui: '界面'
}

export function marketCategoryLabel(category: string): string {
  return MARKET_CATEGORY_LABELS[category] ?? category
}

/**
 * 本壳能不能跑。
 *
 * T-370 裁定点 4 的落地：`ui` 类一律不能跑（它们往 dsh 的界面里插槽位，我们外壳没有那些槽位）。
 * 这是按分类的保守判据，不是逐包分析 —— 宁可把一个能跑的标成不能，也不要让人装完发现不动。
 */
export function marketRunnable(item: DshMarketItem): boolean {
  return item.category !== 'ui'
}

export interface MarketFilter {
  query: string
  category: string | null
}

export function filterMarket(items: DshMarketItem[], filter: MarketFilter): DshMarketItem[] {
  const query = filter.query.trim().toLowerCase()
  return items.filter((item) => {
    if (filter.category && item.category !== filter.category) return false
    if (!query) return true
    const haystack = [item.name, item.nameEn, item.id, item.author, item.description, item.descriptionEn]
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
      .toLowerCase()
    return haystack.includes(query)
  })
}

/** 目录里出现过的分类，按条目数降序 —— 决定胶囊顺序，不硬编码一份猜的列表。 */
export function marketCategories(items: DshMarketItem[]): string[] {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name)
}

/** 给 UI 的一次性形态：标题/作者/一句简介（有中文用中文，没有退回英文）。 */
export function marketRowText(item: DshMarketItem): { title: string; line: string } {
  const title = item.name || item.nameEn || item.id
  const line = [item.author, item.description || item.descriptionEn].filter(Boolean).join(' · ')
  return { title, line }
}
