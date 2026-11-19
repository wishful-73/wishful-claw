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
  /**
   * 期 2：装一个套件。**走 T-389 同一条流水线**，不新开第二条安装路径。
   * 不提供 = 501，不假装成功。
   */
  install?(input: DshHostSuiteRef): Promise<DshHostWriteResult>
  uninstall?(input: DshHostSuiteRef): Promise<DshHostWriteResult>
  setEnabled?(input: DshHostSuiteRef & { enabled: boolean }): Promise<DshHostWriteResult>
}

/** 一次套件引用（dsh 的 install / uninstall / set-enabled 都是它）。 */
export interface DshHostSuiteRef {
  sourceId: string
  suiteId: string
}

/** 写路由的结果：成功就回 `{ ok: true }`，失败必须带人话原因。 */
export type DshHostWriteResult = { ok: true; extensionId?: string } | { ok: false; error: string }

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
 * 读 POST 体。插件的写入全走 JSON，且体很小，直接解析；拿不到就回空对象（缺字段由调用方报）。
 */
async function readJsonBody(init?: RequestInit): Promise<Record<string, unknown>> {
  const raw = init?.body
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function notImplemented(pathname: string): Response {
  return jsonResponse(501, {
    ok: false,
    code: 'unsupported',
    error: `壳还没有实现宿主路由 ${pathname}`
  })
}

/** 一次写入的统一外壳：认路由 → 读 body → 缺能力就 501 → 失败就 400 带原因。 */
function writeRoute(
  pathname: string,
  run: (body: Record<string, unknown>) => Promise<DshHostWriteResult> | undefined
): DshHostRouteHandler {
  return async ({ url, init }) => {
    if (url.pathname !== pathname) return undefined
    const body = await readJsonBody(init)
    let result: Promise<DshHostWriteResult> | undefined
    try {
      result = run(body)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return jsonResponse(400, { ok: false, error: reason })
    }
    if (!result) return notImplemented(pathname)
    const settled = await result
    if (!settled.ok) return jsonResponse(400, { ok: false, error: settled.error })
    return jsonResponse(200, {
      ok: true,
      ...(settled.extensionId ? { extensionId: settled.extensionId } : {})
    })
  }
}

function suiteRefOf(body: Record<string, unknown>): DshHostSuiteRef | null {
  const suiteId = typeof body.suiteId === 'string' ? body.suiteId.trim() : ''
  if (!suiteId) return null
  const sourceId = typeof body.sourceId === 'string' ? body.sourceId : DEFAULT_SOURCE_ID
  return { sourceId, suiteId }
}

/** 已装扩展折成小写 id → enabled 的映射（overview 与 suite 同口径）。 */
function installedMapOf(deps: DshHostApiDeps): Map<string, boolean> {
  const installedMap = new Map<string, boolean>()
  for (const extension of deps.installed()) {
    // 同一个包名可能同时以 id 与 name 出现，enabled 以任一条为真算真
    const key = extension.id.toLowerCase()
    installedMap.set(key, (installedMap.get(key) ?? false) || extension.enabled)
  }
  return installedMap
}

/**
 * 套件详情：能打开、能看状态，**内容块一律空**。
 *
 * 我们没扫过套件里的 skills/commands/mcp，硬造条目比空着更坏（面板会显示一个并不存在的能力）。
 * 空列表 + count 0 会让面板把这些块整段省掉，这是诚实的「还没扫」而不是「这个套件是空的」。
 */
function suiteDetailOf(card: SuiteCard): Record<string, unknown> {
  return {
    sourceId: card.sourceId,
    suiteId: card.suiteId,
    name: card.name,
    description: card.description ?? null,
    translatedDescription: null,
    layout: card.layout,
    author: null,
    updatedAt: null,
    // 面板的判据是 `=== null` 才不渲染版本标签；缺字段（undefined）会当场画出「vundefined」（真机抓到的）
    version: null,
    // 装到哪：我们不知道自己「装到哪」之外的语义，不装就是空。缺字段会让 hero 行画出 "undefined"
    root: '',
    installed: card.installed,
    enabled: card.enabled,
    mcpServers: [],
    mcpOverrides: {},
    mcpErrors: [],
    skills: [],
    commands: [],
    agents: [],
    hooks: { count: 0, entries: [] },
    lsp: { servers: [], raw: [] },
    errors: [],
    translationPending: 0
  }
}

/**
 * 造宿主路由的处理器（期 1 三条只读 + 期 2 五条写入）。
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
        const installedMap = installedMapOf(deps)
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
    async ({ url }) => {
      if (url.pathname !== '/api/agent-plugins/suite') return undefined
      const suiteId = (url.searchParams.get('suiteId') ?? '').trim()
      if (!suiteId) return jsonResponse(400, { error: 'suite 缺 suiteId' })
      try {
        const catalog = await deps.catalog()
        const item = catalog.items.find((entry) => entry.id === suiteId)
        if (!item) return jsonResponse(404, { error: `市场目录里没有「${suiteId}」` })
        const sourceId = (url.searchParams.get('sourceId') ?? '').trim() || DEFAULT_SOURCE_ID
        return jsonResponse(200, suiteDetailOf(suiteCardOf(item, sourceId, installedMapOf(deps))))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return jsonResponse(502, { error: `市场目录拉不到：${reason}` })
      }
    },
    ({ url }) => {
      if (url.pathname !== '/api/agent-plugins/progress') return undefined
      // 期 2：安装进度仍由我们的进度弹窗自己订阅广播；这条只报「源拉取」
      return jsonResponse(200, { active: false, sourceId: '', step: '' })
    },
    // ---- 期 2：页签写入（纯本地配置，没有外部依赖） ----
    async ({ url, init }) => {
      if (url.pathname !== '/api/agent-plugins/tab-layout/set') return undefined
      const body = await readJsonBody(init)
      const writer = deps.saveTabLayout ?? writeTabLayout
      const current = readLayout()
      const hidden = Array.isArray(body.hidden) ? (body.hidden as string[]) : current.hidden
      return jsonResponse(200, { ok: true, ...writer({ hidden, order: current.order }) })    },
    async ({ url, init }) => {
      if (url.pathname !== '/api/agent-plugins/tab-layout/order') return undefined
      const body = await readJsonBody(init)
      const writer = deps.saveTabLayout ?? writeTabLayout
      const current = readLayout()
      const order = Array.isArray(body.order) ? (body.order as string[]) : current.order
      return jsonResponse(200, { ok: true, ...writer({ hidden: current.hidden, order }) })
    },
    // ---- 期 2：装 / 卸 / 启停（全走 T-389 那条流水线） ----
    writeRoute('/api/agent-plugins/install', (body) => {
      const ref = suiteRefOf(body)
      if (!ref) return Promise.resolve({ ok: false, error: 'install 缺 suiteId' })
      if (!deps.install) return undefined
      return deps.install(ref)
    }),
    writeRoute('/api/agent-plugins/uninstall', (body) => {
      const ref = suiteRefOf(body)
      if (!ref) return Promise.resolve({ ok: false, error: 'uninstall 缺 suiteId' })
      if (!deps.uninstall) return undefined
      return deps.uninstall(ref)
    }),
    writeRoute('/api/agent-plugins/set-enabled', (body) => {
      const ref = suiteRefOf(body)
      if (!ref) return Promise.resolve({ ok: false, error: 'set-enabled 缺 suiteId' })
      if (!deps.setEnabled) return undefined
      return deps.setEnabled({ ...ref, enabled: body.enabled === true })
    })
  ]
}
