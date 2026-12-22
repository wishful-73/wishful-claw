/**
 * T-478：右侧栏两个服务 —— `sidebarRightTabs`（注册 tab 类型）与 `sidebarRight`（控制器）。
 *
 * ## 契约从哪来（读的是插件源码，不是猜的）
 *
 * `dsh-plugin-wallpaper-engine` 的 `lib/client.js:4904-4966` 写死了它要什么：
 *
 * ```js
 * tabs.register({ id, kind, keepMounted: true, title: () => …, guide: [{ id, order, title, description, icon }] })
 * ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id }, () => <QuickPanel dock="official" />)
 * ctrl.openTab(kind) / ctrl.isExpanded() / ctrl.active() / ctrl.toggleExpanded()
 * ```
 *
 * 也就是**两段注册**：tab 类型（服务）+ tab 身体（座位）。两边必须同一次落地，
 * 否则注册了没人画 —— 那样插件会以为自己进了「官方态」，然后把抽屉态收起来，用户眼前什么都没有。
 *
 * ## 为什么服务持有状态、而不是直接写进 `useUIStore`
 *
 * 1. 这一层要能脱离 React 单测（注册 / 撤销 / 激活全在纯函数里）；
 * 2. 右侧栏的 tab 体系和会话作用域绑在一起（`right-panel-scope`），插件 tab 不该挤进那本账；
 * 3. UI 就位与否由 `bindAdapter` 决定 —— 插件在 `apply` 时就调 `register`，那时组件可能还没挂。
 *
 * `openTab` 在 UI 未就位时**不假装成功**：记成 `pendingKind`，UI 绑上来那一刻再落地。
 * 这跟 T-430 的口径一致 —— 能真做的真做，做不到的留一句可查的话，而不是静默吞掉。
 */

import { createDshSidebarRightSession } from './dsh-sidebar-right-session-api'
import type { DshSidebarRightSessionApi } from './dsh-sidebar-right-session-api'

export type {
  DshSidebarRightCloseHandler,
  DshSidebarRightObservable,
  DshSidebarRightSessionApi,
  DshSidebarRightTarget
} from './dsh-sidebar-right-session-api'

/** 插件注册的 tab 类型（字段照抄插件实际用法，不额外发明）。 */
export interface DshSidebarRightTabSpec {
  /** 全局唯一（插件用 `<包名>/<名字>`）。 */
  id: string
  /** 分类标识：`openTab` 与「当前显示的是不是本 tab」都按它判。 */
  kind: string
  /** 面板收起时是否保挂（插件侧语义；我们暂不销毁组件，字段只存不用）。 */
  keepMounted?: boolean
  /** 标题：字符串，或按资源地址求值的函数（上游 `title: string | ((address) => string)`）。 */
  title?: string | ((address: string) => string)
  /** 引导块（图标 + 说明）。原样存，渲染端按需取。 */
  guide?: unknown[]
  /** T-626-72：资源地址匹配模式（含 `:` 匹配完整地址，否则按 URI path）。 */
  patterns?: readonly string[]
  /** T-626-85：上游 rc4 是优先级带（字符串），旧插件仍是数字 —— 两种都收。 */
  priority?: number | 'extension' | 'builtin' | 'fallback'
  canOpen?: (address: string) => boolean
  multiple?: boolean
}

/** `openResource` 收到的参数（对齐上游 `SidebarRightOpenResourceOptions`）。 */
export interface DshSidebarRightOpenOptions {
  kind?: string
  params?: Record<string, unknown>
  [key: string]: unknown
}

/** `openResource` 落到 tab 上的导航记录。 */
export interface DshSidebarRightResource {
  address: string
  kind: string
  title: string
  params?: Record<string, unknown>
  revision: number
}

/** `useTabInfo` 返回的 tab 视图：字段按上游 `SidebarRightTabInfo` 的消费面取（T-626-72）。 */
export interface DshSidebarRightTabInfo {
  sidebar: { expanded: boolean; fullscreen: boolean }
  panel: { id: string; isFloating: boolean }
  tab: {
    id: string
    kind: string
    title: string
    visible: boolean
    navigation: {
      address: string
      params?: Record<string, unknown>
      revision: number
    }
  }
}

/** 按字符串 / 地址函数两种形态求标题；空串或函数抛错时退回 id。 */
export function resolveDshSidebarRightTitle(
  spec: Pick<DshSidebarRightTabSpec, 'id' | 'title'>,
  address: string
): string {
  const title = spec.title
  if (typeof title === 'function') {
    try {
      const value = title(address)
      if (typeof value === 'string' && value.trim()) return value
    } catch {
      // 插件标题函数自己出错时退回 tab id，不让一次导航整条链崩掉。
    }
  } else if (typeof title === 'string' && title.trim()) {
    return title
  }
  return spec.id
}

/** 宿主侧生成 `useTabInfo` 的快照数据（T-626-72）。没注册对应 tab 时返回 `null`。 */
export function dshSidebarRightTabInfo(
  service: DshSidebarRightService,
  tabId: string
): DshSidebarRightTabInfo | null {
  const tabs = service.listTabs()
  const spec = tabs.find((tab) => tab.id === tabId) ?? tabs.find((tab) => tab.kind === tabId)
  if (!spec) return null
  const resource = service.resourceForKind(spec.kind)
  const address = resource?.address ?? ''
  return {
    sidebar: { expanded: service.isExpanded(), fullscreen: false },
    panel: { id: `sidebar-right:${spec.kind}`, isFloating: false },
    tab: {
      id: spec.id,
      kind: spec.kind,
      title: resource?.title ?? resolveDshSidebarRightTitle(spec, address),
      visible: service.isExpanded() && service.active()?.id === spec.id,
      navigation: resource
        ? {
            address: resource.address,
            revision: resource.revision,
            ...(resource.params === undefined ? {} : { params: resource.params })
          }
        : { address: '', revision: 0 }
    }
  }
}

/** UI 侧要提供的能力（`RightPanel` 挂载时注入；单测注入假实现）。 */
export interface DshSidebarRightAdapter {
  isExpanded(): boolean
  /** 当前显示的插件 tab 的 kind；没显示插件 tab 时 `null`。 */
  activeKind(): string | null
  /** 展开右侧栏并聚焦该 kind。 */
  openTab(kind: string): void
  toggleExpanded(): void
  /** UI 自己的变化（用户点了别的 tab / 收起面板）也要通知插件。 */
  subscribe(listener: () => void): () => void
  /** T-626-86：当前屏幕上的会话 id（`RightPanel` 从 `useUIStore.activeScopedSessionId` 取）。 */
  currentSessionId?(): string | null
}

export interface DshSidebarRightService extends DshSidebarRightSessionApi {
  /** 插件侧：注册一个 tab 类型，返回撤销函数。 */
  register(spec: DshSidebarRightTabSpec): () => void
  /** T-626-85：按 kind 取在用的那条注册（上游 `SidebarRightTabRegistry.get`）。 */
  get(kind: string): DshSidebarRightTabSpec | undefined
  /** T-626-85：认领该地址的类型，按优先级带 → 最长命中模式 → 注册顺序排；`canOpen` 否决的不出现。 */
  candidates(address: string): DshSidebarRightTabSpec[]
  isExpanded(): boolean
  active(): DshSidebarRightTabSpec | null
  openTab(kind: string, options?: DshSidebarRightOpenOptions): boolean
  /** T-626-72：按资源地址打开（含 `dsh-resource://` 校验与 patterns 认领）。 */
  openResource(address: string, options?: DshSidebarRightOpenOptions): boolean
  closeTab(kind: string): void
  toggleExpanded(): void
  subscribe(listener: () => void): () => void
  /** 宿主内部：已注册的 tab（渲染端列 tab 条用）。 */
  listTabs(): DshSidebarRightTabSpec[]
  /** 宿主内部：某个 kind 最近一次导航到的资源。 */
  resourceForKind(kind: string): DshSidebarRightResource | null
  /** 宿主内部：当前激活 tab 对应的资源（未打开资源时 `null`）。 */
  activeResource(): DshSidebarRightResource | null
  /** 宿主内部：单调递增的版本号 —— `useSyncExternalStore` 的快照只能是个稳定标量。 */
  version(): number
  /** 宿主内部：UI 就位 / 离开。返回解绑函数。 */
  bindAdapter(adapter: DshSidebarRightAdapter): () => void
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globToRegExp(pattern: string): RegExp {
  let source = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*'
        i += 1
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += escapeRegex(ch ?? '')
    }
  }
  return new RegExp(`^${source}$`, 'i')
}

function resourcePathOf(address: string): string {
  try {
    return new URL(address).pathname
  } catch {
    const scheme = 'dsh-resource://'
    if (!address.startsWith(scheme)) return address
    const rest = address.slice(scheme.length)
    const slash = rest.indexOf('/')
    return slash < 0 ? '/' : rest.slice(slash)
  }
}

/**
 * T-626-85：对齐上游 `matcherFor` —— 含 `:` 的模式匹配整条地址；不含的匹配 URI path，
 * 且无斜杠的模式（如 `*.md`）按 basename 在任意深度命中。
 */
function matchesPattern(pattern: string, address: string): boolean {
  const path = resourcePathOf(address)
  if (globToRegExp(pattern).test(pattern.includes(':') ? address : path)) return true
  if (pattern.includes(':') || pattern.includes('/')) return false
  return globToRegExp(pattern).test(path.slice(path.lastIndexOf('/') + 1))
}

/** 命中模式里最长的那条的长度；一条都不命中给 -1（上游按它排specificity）。 */
function matchedPatternLength(spec: DshSidebarRightTabSpec, address: string): number {
  let best = -1
  for (const pattern of spec.patterns ?? []) {
    if (matchesPattern(pattern, address) && pattern.length > best) best = pattern.length
  }
  return best
}

/** 优先级带折算成可比的数字；缺省是 `extension`（上游 `DEFAULT_BAND`）。 */
function tabBandRank(priority: DshSidebarRightTabSpec['priority']): number {
  if (typeof priority === 'number' && Number.isFinite(priority)) return priority
  if (priority === 'builtin') return 2
  if (priority === 'fallback') return 1
  return 3
}

export function createDshSidebarRight(): DshSidebarRightService {
  const tabs: DshSidebarRightTabSpec[] = []
  const listeners = new Set<() => void>()
  const resourcesByKind = new Map<string, DshSidebarRightResource>()
  let adapter: DshSidebarRightAdapter | null = null
  let unbindAdapter: (() => void) | null = null
  /** UI 未就位时收到的 `openTab` —— 绑上来那一刻补做，不丢。 */
  let pendingKind: string | null = null
  let revision = 0
  let navigationRevision = 0

  const notify = (): void => {
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  const findByKind = (kind: string): DshSidebarRightTabSpec | undefined =>
    tabs.find((tab) => tab.kind === kind)

  /** T-626-85：候选排序（优先级带 → 最长命中模式 → 注册顺序），`candidates` 与认领共用。 */
  const rankCandidates = (address: string): DshSidebarRightTabSpec[] => {
    const ranked: Array<{
      spec: DshSidebarRightTabSpec
      rank: number
      length: number
      order: number
    }> = []
    tabs.forEach((spec, order) => {
      const length = matchedPatternLength(spec, address)
      if (length < 0) return
      if (spec.canOpen !== undefined && !spec.canOpen(address)) return
      ranked.push({ spec, rank: tabBandRank(spec.priority), length, order })
    })
    ranked.sort(
      (left, right) => right.rank - left.rank || right.length - left.length || left.order - right.order
    )
    return ranked.map((entry) => entry.spec)
  }

  /** T-626-86：认领资源地址（校验 / patterns / canOpen / rank）；不认领就抛（原 `openResource` 的错）。 */
  const claim = (
    address: string,
    options: DshSidebarRightOpenOptions
  ): { kind: string; title: string; resource: DshSidebarRightResource } => {
    if (typeof address !== 'string' || !address.startsWith('dsh-resource://')) {
      throw new Error(`sidebarRight.openResource 的地址必须是 dsh-resource:// 开头：${String(address)}`)
    }
    const explicitKind = typeof options.kind === 'string' && options.kind.length > 0 ? options.kind : null
    const spec = explicitKind !== null ? findByKind(explicitKind) : rankCandidates(address)[0]
    if (!spec) {
      throw new Error(
        explicitKind !== null
          ? `sidebarRight: no registered tab type for kind "${explicitKind}"`
          : `sidebarRight: no registered tab type claims "${address}"`
      )
    }
    const title = resolveDshSidebarRightTitle(spec, address)
    navigationRevision += 1
    return {
      kind: spec.kind,
      title,
      resource: {
        address,
        kind: spec.kind,
        title,
        revision: navigationRevision,
        ...(options.params === undefined ? {} : { params: options.params })
      }
    }
  }

  /** T-626-86：会话作用域的成员（`mounted` / `openTabs` / `tabsIn` / `closeIn` / …）。 */
  const session = createDshSidebarRightSession({
    mountedSessionId: () => adapter?.currentSessionId?.() ?? undefined,
    subscribe: (listener) => {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },
    notify,
    activeKind: () => adapter?.activeKind() ?? null,
    expanded: () => adapter?.isExpanded() ?? false,
    titleOf: (kind, address) => {
      const spec = findByKind(kind)
      return spec === undefined ? kind : resolveDshSidebarRightTitle(spec, address)
    },
    multipleOf: (kind) => findByKind(kind)?.multiple === true,
    claim,
    remember: (kind, resource) => {
      resourcesByKind.set(kind, resource)
    },
    show: (kind) => {
      if (adapter === null) {
        // UI 还没挂上（插件在 apply 阶段就调）：记下来，不撒谎说自己展开了。
        pendingKind = kind
        return false
      }
      adapter.openTab(kind)
      return true
    },
    showResource: (kind) => {
      if (adapter === null) {
        pendingKind = kind
        notify()
        return false
      }
      notify()
      adapter.openTab(kind)
      return true
    }
  })

  return {
    ...session.api,

    register(spec) {
      if (typeof spec !== 'object' || spec === null) {
        throw new Error('sidebarRightTabs.register(spec) 的 spec 必须是对象')
      }
      if (typeof spec.id !== 'string' || spec.id.length === 0) {
        throw new Error('sidebarRightTabs.register 的 spec.id 必须是非空字符串')
      }
      if (typeof spec.kind !== 'string' || spec.kind.length === 0) {
        throw new Error('sidebarRightTabs.register 的 spec.kind 必须是非空字符串')
      }
      if (tabs.some((tab) => tab.id === spec.id)) {
        throw new Error(`右侧栏 tab「${spec.id}」已经注册过了`)
      }
      const stored: DshSidebarRightTabSpec = {
        id: spec.id,
        kind: spec.kind,
        ...(spec.keepMounted === undefined ? {} : { keepMounted: spec.keepMounted }),
        ...(typeof spec.title === 'function' || typeof spec.title === 'string'
          ? { title: spec.title }
          : {}),
        ...(Array.isArray(spec.guide) ? { guide: spec.guide } : {}),
        ...(Array.isArray(spec.patterns)
          ? { patterns: spec.patterns.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(typeof spec.priority === 'number' && Number.isFinite(spec.priority)
          ? { priority: spec.priority }
          : spec.priority === 'extension' || spec.priority === 'builtin' || spec.priority === 'fallback'
            ? { priority: spec.priority }
            : {}),
        ...(typeof spec.canOpen === 'function' ? { canOpen: spec.canOpen } : {}),
        ...(spec.multiple === undefined ? {} : { multiple: spec.multiple })
      }
      tabs.push(stored)
      notify()

      let disposed = false
      return (): void => {
        if (disposed) return
        disposed = true
        const index = tabs.findIndex((tab) => tab.id === stored.id)
        if (index < 0) return
        tabs.splice(index, 1)
        resourcesByKind.delete(stored.kind)
        session.forgetKind(stored.kind)
        // 当前正显示它 ⇒ 收起面板：不收起的话用户会看到一块空白 tab。
        if (adapter?.activeKind() === stored.kind) adapter.toggleExpanded()
        notify()
      }
    },

    get(kind) {
      return findByKind(kind)
    },

    candidates(address) {
      return rankCandidates(address)
    },

    isExpanded() {
      return adapter?.isExpanded() ?? false
    },

    active() {
      const kind = adapter?.activeKind() ?? null
      if (kind === null) return null
      return findByKind(kind) ?? null
    },

    openTab(kind, options) {
      return session.openTab(undefined, kind, options)
    },

    openResource(address, options = {}) {
      return session.openResource(undefined, address, options)
    },

    resourceForKind(kind) {
      return resourcesByKind.get(kind) ?? null
    },

    activeResource() {
      const kind = adapter?.activeKind() ?? null
      if (kind === null) return null
      return resourcesByKind.get(kind) ?? null
    },

    closeTab(kind) {
      if (adapter?.activeKind() !== kind) return
      adapter.toggleExpanded()
    },

    toggleExpanded() {
      adapter?.toggleExpanded()
    },

    subscribe(listener) {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },

    listTabs() {
      return [...tabs]
    },

    version() {
      return revision
    },

    bindAdapter(next) {
      unbindAdapter?.()
      adapter = next
      const offUi = next.subscribe(notify)
      unbindAdapter = (): void => {
        offUi()
        if (adapter === next) adapter = null
      }
      // 补做 UI 未就位时攒下的那一次请求。
      if (pendingKind !== null) {
        const kind = pendingKind
        pendingKind = null
        next.openTab(kind)
      }
      notify()
      return unbindAdapter
    }
  }
}

/** 渲染层唯一一份（与 `sharedDshServices` 同生命周期）。 */
let shared: DshSidebarRightService | null = null

export function sharedDshSidebarRight(): DshSidebarRightService {
  if (shared === null) shared = createDshSidebarRight()
  return shared
}

/** 仅测试用：清空单例。 */
export function resetDshSidebarRightForTests(): void {
  shared = null
}
