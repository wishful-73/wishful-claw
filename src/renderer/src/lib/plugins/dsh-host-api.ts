/**
 * T-392 期 1：宿主对 dsh 插件承诺的三条只读路由。
 *
 * ## 为什么宿主得管这件事
 *
 * 市场插件的客户端半拉的是 `/api/agent-plugins/*`，这些路由在 dsh 里由**宿主**提供
 * （插件自己的 host 半只是一层薄聚合）。我们跑得起来的只有客户端半，所以这些数据得宿主给。
 * 明细与分期见 `docs/plans/t3-iter-8/requirements/T-392.md`。
 *
 * ## 这一期只做三条，且都如实
 *
 * - `overview`：套件清单来自我们自己的市场目录（`dsh-market`），装没装看已装清单；
 *   **`surfaces` 计数一律 0** —— 我们没扫过套件里的 skills/mcp，填个假数比空着更坏
 *   （面板会显示「这个套件带 3 个技能」，点进去一个都没有）。装完以后从 `extension/list` 才知道有什么。
 * - `tabLayout`：页签收起/排序是我们自己的一份配置，默认「什么都不收起」。
 * - `progress`：没有源在拉取时如实 idle。
 *
 * 写入路由（`tab-layout/set`、`install`…）不在这里 —— 那是期 2，写一个必然失败的接口
 * 只会让面板在点了之后卡住。
 */

import type { DshHostRouteHandler } from './dsh-host-routes'

/** 市场套件卡的形状（`market-contracts` 的 `SuiteOverviewCard`，只取我们真给的字段）。 */
interface SuiteCard {
  sourceId: string
  suiteId: string
  name: string
  description?: string
  keywords: string[]
  surfaces: { skills: number; mcp: number; hooks: number; commands: number; agents: number; lsp: number }
  enabled: boolean
  installed: boolean
  dimension: string
  layout: string
  errors: string[]
}

export interface DshHostMarketItem {
  id: string
  name: string
  description?: string
  /** npm 包名；没有就装不了，卡上装不了的话由面板按 `npm` 缺失去说。 */
  npm?: string
  repo?: string
}

export interface DshHostInstalledExtension {
  id: string
  name?: string
  enabled: boolean
}

export interface DshHostApiDeps {
  /** 市场目录（我们的 `fetchDshMarket`）。失败要抛，由下面兜成 502。 */
  catalog(): Promise<{ items: DshHostMarketItem[] }>
  /** 已装扩展（我们的 `extension/list`）。 */
  installed(): DshHostInstalledExtension[]
  /** 数据目录，给面板显示「装到哪」。没有就空串，面板自己能接受（它自己的 EMPTY_OVERVIEW 就是空串）。 */
  roots?(): { user: string; data: string }
  /** 页签布局的读写（默认 `localStorage`，单测可传内存版）。 */
  tabLayout?(): TabLayoutWire
  saveTabLayout?(next: TabLayoutWire): TabLayoutWire
}

/** dsh 的页签键（`WORKSPACE_TAB_KEYS`，顺序即默认展示顺序）。 */
export const WORKSPACE_TAB_KEYS = [
  'market',
  'skills',
  'personas',
  'commands',
  'mcp',
  'lsp',
  'instructions',
  'outputStyles',
  'hooks'
] as const

export interface TabLayoutWire {
  hidden: string[]
  order: string[]
}

const LAYOUT_KEY = 'wishfulclaw-market-tab-layout-v1'

/** 永不收起的页签（dsh 的 `PINNED_TAB_KEY`）：工作区就开在它上，收起它行就空了。 */
const PINNED_TAB_KEY = 'market'

/** 虚拟源 id：我们的套件全来自 dsh-market 一个目录，没有「多源」这个概念。 */
const DEFAULT_SOURCE_ID = 'dsh-market'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function isKnownTab(value: unknown): value is string {
  return typeof value === 'string' && (WORKSPACE_TAB_KEYS as readonly string[]).includes(value)
}

/** 一次读完，坏的（未知键/重复/非字符串）丢掉 —— 与 dsh 的 `resolveTabOrder` 同口径。 */
export function resolveTabLayout(raw: unknown): TabLayoutWire {
  const doc = (raw && typeof raw === 'object' ? raw : {}) as { hidden?: unknown; order?: unknown }
  const hidden = Array.isArray(doc.hidden)
    ? doc.hidden.filter(
        (key, index, all) =>
          isKnownTab(key) && key !== PINNED_TAB_KEY && all.indexOf(key) === index
      )
    : []
  const authored = Array.isArray(doc.order) ? doc.order.filter(isKnownTab) : []
  const order = [...authored.filter((key, index, all) => all.indexOf(key) === index)]
  for (const key of WORKSPACE_TAB_KEYS) if (!order.includes(key)) order.push(key)
  return { hidden: [...hidden].sort((a, b) => order.indexOf(a) - order.indexOf(b)), order }
}

/** 默认实现：`localStorage` 里一份。读坏了就当没有（重开面板仍能画）。 */
export function readTabLayout(): TabLayoutWire {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    return resolveTabLayout(raw ? JSON.parse(raw) : null)
  } catch {
    return resolveTabLayout(null)
  }
}

export function writeTabLayout(next: TabLayoutWire): TabLayoutWire {
  const resolved = resolveTabLayout(next)
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(resolved))
  } catch {
    // 配额满/被禁用：布局是偏好，不该让面板崩
  }
  return resolved
}

function suiteCardOf(
  item: DshHostMarketItem,
  sourceId: string,
  installed: Map<string, boolean>
): SuiteCard {
  const packageName = item.npm ?? item.id
  const enabled = installed.get(packageName.toLowerCase()) ?? installed.get(item.id.toLowerCase())
  return {
    sourceId,
    suiteId: item.id,
    name: item.name,
    ...(item.description ? { description: item.description } : {}),
    keywords: [],
    // 如实：我们没扫过套件内容，装完才知道里面有什么
    surfaces: { skills: 0, mcp: 0, hooks: 0, commands: 0, agents: 0, lsp: 0 },
    enabled: enabled === true,
    installed: enabled !== undefined,
    dimension: 'plugin',
    layout: item.npm ? 'npm' : 'github',
    errors: []
  }
}

/**
 * 造三条只读路由的处理器。
 *
 * 顺序上它们会排在 `createDshHostFetch` 的默认处理器之前（后者只兜 404）。
 */
export function createDshHostHandlers(deps: DshHostApiDeps): DshHostRouteHandler[] {
  const readLayout = deps.tabLayout ?? readTabLayout

  return [
    async ({ url }) => {
      if (url.pathname !== '/api/agent-plugins/overview') return undefined
      try {
        const catalog = await deps.catalog()
        const installedMap = new Map<string, boolean>()
        for (const extension of deps.installed()) {
          // 同一个包名可能同时以 id 与 name 出现，enabled 以任一条为真算真
          const key = extension.id.toLowerCase()
          installedMap.set(key, (installedMap.get(key) ?? false) || extension.enabled)
        }
        const suites = catalog.items.map((item) => suiteCardOf(item, DEFAULT_SOURCE_ID, installedMap))
        return jsonResponse(200, {
          sources: [
            {
              id: DEFAULT_SOURCE_ID,
              displayName: 'DSH 市场',
              url: 'https://dsh-market.com',
              kind: 'archive',
              cloned: false,
              suiteIds: suites.map((suite) => suite.suiteId)
            }
          ],
          suites,
          totals: {
            all: suites.length,
            installed: suites.filter((suite) => suite.installed).length,
            enabled: suites.filter((suite) => suite.enabled).length
          },
          roots: deps.roots?.() ?? { user: '', data: '' },
          unmanaged: []
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return jsonResponse(502, { error: `市场目录拉不到：${reason}` })
      }
    },
    ({ url }) => {
      if (url.pathname !== '/api/agent-plugins/tab-layout') return undefined
      return jsonResponse(200, readLayout())
    },
    ({ url }) => {
      if (url.pathname !== '/api/agent-plugins/progress') return undefined
      // 期 1：我们的装配线进度还没投影到这条路由上（期 2 接 install 时一起）
      return jsonResponse(200, { active: false, sourceId: '', step: '' })
    }
  ]
}
