/**
 * 插件 Web 路由的转接层（从 `client-plugin-boot.ts` 拆出）。
 *
 * 拆出来的理由只有一条：这两种 handler 的职责是「把浏览器里的 `fetch` 转给宿主」，与
 * 「启动时把插件装进渲染层」不是一件事 —— 前者读宿主路由表、后者编排装载器。
 * 两块曾经挤在一个文件里，T-452 加完转发辅助就顶破了 500 行硬线。
 *
 * ## 三层顺序（谁先认领谁负责）
 *
 * 1. `/api/*` → `createDshHostHandlers`（市场契约）→ `createConnectionRouteHandler`（插件自己的 connection 路由）；
 * 2. 其余路径 → `createPluginRouteHandler`（插件私有 `/<包名>/…`），没人认领就透传；
 * 3. 谁都认不出 → 静态兜底。这一层绝不能「猜」归属，猜错就是 200 假 JSON。
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { useExtensionStore } from '@renderer/stores/extension-store'
import {
  looksLikePluginPath,
  matchPluginRoute,
  normalizePluginRoutes,
  type DshPluginRouteView
} from '@renderer/lib/plugins/dsh-plugin-route-match'
import type { DshHostRouteHandler, DshPluginRouteHandler } from '@renderer/lib/plugins/dsh-host-routes'

/** 路由表缓存：非空时 3s，空表时 1s（空表通常是「宿主半还没加载完」，等不起那么久）。 */
const ROUTE_CACHE_TTL_MS = 3000
const ROUTE_CACHE_EMPTY_TTL_MS = 1000

/**
 * T-435 刀 D：把 `fetch` 的请求体减成一根字串交给宿主。
 *
 * 只收字串与 `URLSearchParams`。`FormData` / `Blob` / 流一律不带 —— 带一半的二进制
 * 比不带更坏（插件会看见一个「有体但解析不了」的请求，报错完全指不到这里）。
 * 现在要这个的只有市场的 JSON 写入口。
 */
function requestBody(body: BodyInit | null | undefined): { body?: string } {
  if (typeof body === 'string') return { body }
  if (body instanceof URLSearchParams) return { body: body.toString() }
  return {}
}

let routeCache: { at: number; list: DshPluginRouteView[] } | null = null
let routeInflight: Promise<DshPluginRouteView[]> | null = null

/**
 * T-435 刀 E：空表时的叫醒冷却。
 *
 * 宿主路由表是「host 半 apply 完」的副产物，而 host 半是**懒加载**的
 * （`extension-js/http` 只在路径第一段就是扩展 id 时才 ensure）。
 * 市场的路由前缀是 `/dsh-market/*`、扩展 id 是 `dshmarket` —— 第一段对不上，
 * 于是首开市场时表是空的、判不出归属、请求透传给 Vite、目录加载失败，
 * 用户必须手动重载一次插件才能好（实测：刷新后表才从 0 变 52）。
 *
 * 所以空表不是「没有路由」，是「还没人叫醒它」：叫一次 `extension-js/list-tools`
 * （它本来的语义就是「把已启用的扩展都 ensure 一遍」），再读一次表。
 * 加冷却是因为叫醒要跑插件 apply，不能让每次静态资源请求都付一遍。
 */
const WARM_COOLDOWN_MS = 10_000
let warmedAt = 0

async function readRouteTable(): Promise<DshPluginRouteView[]> {
  const answer = (await ipcClient.invoke('extension-js/routes', {})) as { routes?: unknown } | undefined
  return normalizePluginRoutes(answer?.routes)
}

/** 读路由表（带缓存）。插件重载 / 新装后最多晚一秒生效。 */
async function pluginRouteTable(): Promise<DshPluginRouteView[]> {
  const now = Date.now()
  if (routeCache !== null) {
    const ttl = routeCache.list.length === 0 ? ROUTE_CACHE_EMPTY_TTL_MS : ROUTE_CACHE_TTL_MS
    if (now - routeCache.at < ttl) return routeCache.list
  }
  if (routeInflight !== null) return routeInflight
  routeInflight = (async (): Promise<DshPluginRouteView[]> => {
    try {
      let list = await readRouteTable()
      if (list.length === 0 && Date.now() - warmedAt >= WARM_COOLDOWN_MS) {
        warmedAt = Date.now()
        try {
          await ipcClient.invoke('extension-js/list-tools', {})
        } catch {
          // 叫不醒就算了：返回空表，请求照旧透传，不因为叫醒失败而 500。
        }
        list = await readRouteTable()
      }
      routeCache = { at: Date.now(), list }
      return list
    } catch {
      // 拿不到表不等于「没有路由」：当作空表并重新计时，下一次还会再问。
      routeCache = { at: Date.now(), list: [] }
      return []
    } finally {
      routeInflight = null
    }
  })()
  return routeInflight
}

/**
 * 老判据：路径第一段恰好是已装扩展 id。
 *
 * 保留原因：宿主路由表要等 host 半 apply 完才有，而有些插件（`dsh-composer-ease`）
 * 的包名与目录名一致 —— 这条兜底能在表还没热起来时先顶一下，不误伤。
 */
function fallbackRouteOwner(pathname: string): string | undefined {
  const first = pathname.replace(/^\/+/, '').split('/')[0]
  if (!first) return undefined
  const installed = useExtensionStore.getState().extensions
  return installed.some((extension) => extension.id === first) ? first : undefined
}

/**
 * 把一次请求交给宿主的插件路由分发表，把回答封成 `Response`。
 *
 * `extensionId` 省略时宿主会拿**自己的**路由表全局扫一遍（`dispatchPluginHttp` 支持），
 * 这正是 T-452 要的那条路：归属由有表的那一侧判，不由渲染层猜。
 */
async function forwardToHost(
  extensionId: string | undefined,
  url: URL,
  method: string,
  init: RequestInit | undefined
): Promise<Response | undefined> {
  const answer = (await ipcClient.invoke('extension-js/http', {
    ...(extensionId === undefined ? {} : { extensionId }),
    method,
    url: `${url.pathname}${url.search}`,
    ...requestBody(init?.body)
  })) as
    | {
        success?: boolean
        status?: number
        headers?: Record<string, string>
        body?: string
        /** T-472：二进制响应（图片 / 视频）—— 与 `body` 二选一。 */
        bodyBase64?: string
        extensionId?: string | null
      }
    | { notFound?: boolean }
    | { unavailable?: boolean; error?: string }
    | undefined

  if (!answer) return undefined
  // 宿主说「没有插件认领这条路径」：真的不归插件，交给静态资源。
  if ('notFound' in answer && answer.notFound) return undefined
  if ('unavailable' in answer && answer.unavailable) {
    const who =
      extensionId ??
      ('extensionId' in answer && typeof answer.extensionId === 'string' ? answer.extensionId : '插件')
    return new Response(
      JSON.stringify({ ok: false, error: `${who} 的服务端半没有跑起来：${answer.error ?? '未知原因'}` }),
      { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } }
    )
  }

  const status = 'status' in answer && typeof answer.status === 'number' ? answer.status : 200
  const headers =
    'headers' in answer && answer.headers ? answer.headers : { 'content-type': 'application/json; charset=utf-8' }
  // T-472：二进制必须先于文本判定 —— `body` 在二进制响应里是空串，
  // 先去读它会把一张正常图片变成「200 + 空」。
  if ('bodyBase64' in answer && typeof answer.bodyBase64 === 'string') {
    return new Response(base64ToBytes(answer.bodyBase64), { status, headers })
  }
  return new Response(('body' in answer ? answer.body : '') ?? '', { status, headers })
}

export function createPluginRouteHandler(): DshPluginRouteHandler {
  return async ({ url, init }) => {
    // T-435 刀 C：不限方法。市场插件的写操作（安装 / 启停 / 收藏）全是 POST，
    // 原来这里 GET/HEAD 之外的请求一律透传，等于把它所有写入口关掉。
    const method = (init?.method ?? 'GET').toUpperCase()
    const hit = matchPluginRoute(await pluginRouteTable(), url.pathname)
    const extensionId = hit?.extensionId ?? fallbackRouteOwner(url.pathname)
    if (extensionId !== undefined) return await forwardToHost(extensionId, url, method, init)

    // T-452：表里没有 ≠ 没人认领。
    //
    // 这张表是宿主半 apply 完才有的副产物，而读它要跨一次进程：没热、读失败、
    // 空表缓存（1s）与叫醒冷却（10s）都会让它此刻为空。旧实现在这里直接 `return undefined`，
    // 于是请求落到静态兜底 —— `index.html` 冒充 200 JSON，市场拿到 `{}`，
    // 报「the catalog response carried no data」。
    //
    // 归属本来就该由**有表的那一侧**判：宿主侧 `dispatchPluginHttp` 不传 extensionId 时会扫全部
    // 已注册路由，没人认领才回 `notFound`。所以这里交给它，只有它说没有才透传。
    if (!looksLikePluginPath(url.pathname)) return undefined
    return await forwardToHost(undefined, url, method, init)
  }
}

/**
 * T-444：`/api/*` 的最后一段路 —— 交给 connection 的共享分发器。
 *
 * ## 缺口在哪
 *
 * 插件 host 半把路由注册在*dsh 自己的* connection 服务上：
 * `ctx.connection.fetch.register({ path: '/api/image-workbench.status', ... })`。
 * 上一段路（`createDshHostHandlers`）只实现 dsh 市场那几条 `agent-plugins/*`，
 * 插件自己的 `/api/...` 到它面前没有人认领，落到默认处理器，回的就是一句
 * 「壳还没有实现宿主路由」—— 真机上 Bluxe 工作台因此顶着一红条「宿主接口返回 HTTP 404」，
 * 面板永远停在「正在连接工作台」。
 *
 * ## 为什么当作最后一道，而不是挨个登记路径
 *
 * 路由表是插件运行时注册的（可变），我们这边不可能静态列出。`extension-js/fetch`
 * 已经是 connection 的唯一入口，这里只要把 Web 请求原样搬过去、把回答包回 `Response`。
 *
 * 三种回答与 T-442 同口径：
 * - connection 没挂上 → `unavailable` → 503 人话；
 * - 没有路由认领 → dsh 自己回 `"not found"` 404（文本），当作「不归我」返回 `undefined`，
 *   让默认处理器统一回 JSON 404；
 * - 命中 → 原样状态码 + 响应头（二进制由 `bodyBase64` 拼回 data 不可行，大小按头判断）。
 */
export function createConnectionRouteHandler(): DshHostRouteHandler {
  return async ({ url, init }) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const answer = (await ipcClient.invoke('extension-js/fetch', {
      url: `${url.pathname}${url.search}`,
      method,
      ...requestBody(init?.body)
    })) as Record<string, unknown> | undefined

    if (!answer) return undefined
    if (answer.unavailable === true) {
      const reason = typeof answer.error === 'string' ? answer.error : '未知原因'
      return new Response(JSON.stringify({ ok: false, error: `宿主的 connection 服务没跑起来：${reason}` }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      })
    }

    const status = typeof answer.status === 'number' ? answer.status : 200
    const body = typeof answer.body === 'string' ? answer.body : undefined
    const bodyBase64 = typeof answer.bodyBase64 === 'string' ? answer.bodyBase64 : undefined
    const headers =
      typeof answer.headers === 'object' && answer.headers !== null
        ? (answer.headers as Record<string, string>)
        : { 'content-type': 'application/json; charset=utf-8' }

    // 「没有路由认领」不是这条路的结论：交给后面的默认处理器回统一 404。
    if (status === 404 && body === 'not found') return undefined

    return new Response(bodyBase64 !== undefined ? base64ToBytes(bodyBase64) : (body ?? ''), { status, headers })
  }
}

/** 二进制回应（图片 / 附件）走这条路：connection 那边给的是 base64。 */
function base64ToBytes(value: string): ArrayBuffer {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes.buffer as ArrayBuffer
}
