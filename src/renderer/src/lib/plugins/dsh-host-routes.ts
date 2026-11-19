/**
 * T-391 刀 3：dsh 宿主的 HTTP 路由垫片。
 *
 * ## 为什么插件会去 `fetch('/api/agent-plugins/…')`
 *
 * 市场插件的 `useExtensionWindow` 不看 `ctx`，它直接 fetch 宿主的
 * `/api/agent-plugins/extension-presets?sessionId=…`。在 dsh 里那条路由是宿主 web server 提供的；
 * 在我们这儿前端是 Tauri 的 IPC 世界，没有 HTTP 服务端，相对路径会落到 Vite / tauri 的静态兜底 ——
 * **回一段 HTML 而且状态码 200**。插件 `response.json()` 解析失败拿到 `{}`，
 * 紧接着读 `data.state.selection` 就是 `Cannot read properties of undefined`，
 * 整棵座位被错误边界接走。这个错从栈上看像插件写错了，其实是我们少了一层路由。
 *
 * ## 为什么先回 404，而不是造一份「空预设」
 *
 * 插件对 `404 + code: 'extension-session-not-found'` 有明确分支：`notReady` → 显示
 * 「这个会话还没有扩展作用域」。这是**如实的降级** —— 我们确实没有会话级扩展作用域这个概念。
 * 造一份假 `{ state: { selection: [] }, library: { presets: [] } }` 能让它画出来，
 * 但用户点任何一个开关都会打向不存在的写入路由：先假装成功、再静默失败，比不显示更糟。
 *
 * ## 为什么注入成 `new Function` 的参数，而不是改 `window.fetch`
 *
 * 全局 patch 会波及渲染层自己的请求（会话、日志、市场目录都在用 fetch），而且是永久的；
 * 参数只覆盖插件脚本那一层闭包，插件卸载即失效，别的插件也各拿各的。
 */

/** 归宿主管的路径前缀 —— 只有同源的 `/api/…` 才不该透传到静态资源。 */
export const DSH_HOST_ROUTE_PREFIX = '/api/'

/** 一条宿主路由处理器：认领就返回 Response，不认领返回 `undefined` 交给下一个。 */
export type DshHostRouteHandler = (request: {
  url: URL
  init?: RequestInit
}) => Promise<Response | undefined> | Response | undefined

/**
 * 插件路由处理器（T-407）：与 `DshHostRouteHandler` 同形，但**不受 `/api/` 前缀限制**。
 *
 * 分开两种类型不是为了好看：`/api/*` 是**宿主自己的**地盘（市场契约），
 * 而 `/<包名>/*` 属于插件，语义只有插件自己知道。混在一个数组里，
 * 哪天宿主 404 先返回就把插件路由一起埋了。
 */
export type DshPluginRouteHandler = DshHostRouteHandler

export interface DshHostFetchOptions {
  /** 不归宿主管的请求交给谁（默认 `globalThis.fetch`）。单测传假的。 */
  fallthrough?: typeof fetch
  /** 额外路由处理器，排在默认的之前。 */
  handlers?: DshHostRouteHandler[]
  /** 解析相对路径用的基准（默认当前页 origin）。单测可传固定值。 */
  base?: string
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

/**
 * 默认路由：如实说「这一刀还没实现」。
 *
 * 单列 `extension-presets` 是因为它的 404 带 `code` 会被插件识别成「会话没有扩展作用域」，
 * 与「路由不存在」是两种不同的话术 —— 前者是正常等待，后者是缺陷。
 */
const DEFAULT_HANDLERS: DshHostRouteHandler[] = [
  ({ url }) => {
    if (url.pathname === '/api/agent-plugins/extension-presets') {
      return jsonResponse(404, {
        code: 'extension-session-not-found',
        error: '壳还没有实现会话级扩展作用域'
      })
    }
    return undefined
  }
]

/** 带协议（`https:`、`data:`、`tauri:`）的一律不是宿主路由。 */
function isRelativeRequest(raw: string): boolean {
  if (raw.startsWith('//')) return false
  return !/^[a-z][a-z0-9+.-]*:/i.test(raw)
}

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href
  return (input as Request).url
}

/**
 * T-392：宿主能力（真实数据）由启动方注入。
 *
 * 不在这里直接 import 数据层（市场目录 / 已装清单）的原因：那一层要拉 Tauri IPC 与 store，
 * 拖进这个纯函数文件就等于把单测变成集成测试。启动方 `client-plugin-boot` 装一次。
 */
let installedHandlers: DshHostRouteHandler[] = []
/**
 * 插件私有路由（T-407）：`/<包名>/…`。没装插件时恒空 —— 空时一律透传。
 */
let installedPluginHandlers: DshPluginRouteHandler[] = []

export function installDshHostHandlers(handlers: DshHostRouteHandler[]): void {
  installedHandlers = handlers
}

export function installDshPluginRouteHandlers(handlers: DshPluginRouteHandler[]): void {
  installedPluginHandlers = handlers
}

/**
 * 造一个给插件用的 `fetch`。
 *
 * 只有「相对路径且落在 `/api/` 下」的请求被宿主接管，其余逐字透传 —— 插件要访问外网、
 * 或者我们哪天真的起了服务端，都不用改这一层。
 */
export function createDshHostFetch(options: DshHostFetchOptions = {}): typeof fetch {
  const fallthrough =
    options.fallthrough ??
    ((input: RequestInfo | URL, init?: RequestInit) => (globalThis.fetch as typeof fetch)(input, init))
  // 每请求现算：插件可能在宿主能力装之前就被求值（启动时序），后注入也要生效。
  const candidates = (): DshHostRouteHandler[] => [
    ...(options.handlers ?? []),
    ...installedHandlers,
    ...DEFAULT_HANDLERS
  ]
  const base =
    options.base ??
    (typeof location !== 'undefined' && location.origin ? location.origin : 'http://localhost')

  const shim = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = requestUrlOf(input)
    if (!isRelativeRequest(raw)) return fallthrough(input, init)

    const url = new URL(raw, base)
    if (!url.pathname.startsWith(DSH_HOST_ROUTE_PREFIX)) {
      // T-407：`/api/` 以外也可能是真路由 —— 插件自己的 `/<包名>/…`。
      // 但没有插件认领时必须**透传**，不能凭空 404：静态资源、页面导航都走这条路。
      for (const handler of installedPluginHandlers) {
        const response = await handler({ url, init })
        if (response) return response
      }
      return fallthrough(input, init)
    }

    for (const handler of candidates()) {
      const response = await handler({ url, init })
      if (response) return response
    }
    // 认领了却没人实现：也如实回 JSON 404 —— 静态兜底那段 HTML 才是真正误导人的东西。
    return jsonResponse(404, { error: `壳还没有实现宿主路由 ${url.pathname}` })
  }

  return shim as typeof fetch
}
