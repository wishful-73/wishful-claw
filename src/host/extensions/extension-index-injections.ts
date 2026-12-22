/**
 * T-689：index 启动注入表通道（官方 `webserver/index-inject`）。
 *
 * ## 为什么要有这一层
 *
 * dsh 市场的插件（如 `dsh-whale-widget`、`dsh-boot-suite`）把启动脚本 / 全局变量 / 样式
 * 以结构化「注入行」形式推给宿主：插件 `root.on('webserver/index-inject', table => table.push(...))`，
 * 由官方 `webServer.collectIndexInjections(peer)` 一次 emit 收齐。官方 Web 宿主把这些行
 * 渲染进 index.html；桌面宿主随启动 payload 交给页面侧解释器。
 *
 * 我们的页面是壳自己的静态 `index.html`（`http://wishful.localhost`），官方 webServer
 * 从没被要求渲染 index，也就从没人 emit 这个事件 —— 行永远进不了页面。
 *
 * ## 做法（与上游同形，不给任何插件特判）
 *
 * 共享容器立完树（插件的监听器都已挂上）后，在官方 webServer 上注册一条宿主自有路由
 * `/dsh-startup/index-injections`：每次请求现调 `collectIndexInjections(ownerPeer)` 取一张
 * 新表，JSON 返回给渲染层；渲染层启动最早的时机取回并按行序解释。
 *
 * 路由经 `extension-js/http` → `forwardWebServerRoute` 原样转发（记账已由
 * `instrumentWebServer` 收进路由表），不另开通道。请求守卫沿用官方 `connection.requestRejection`
 * —— 宿主代发时带 `x-wishful-host-request` 标记放行（见 `host-request-trust.ts`），
 * 其它来源一律按上游判。
 */

import { logError, logInfo } from '../lib/logger'

/** 渲染层首屏拉注入表的路径（官方 webServer exact 路由）。 */
export const INDEX_INJECTIONS_PATH = '/dsh-startup/index-injections'

/** 与 `extension-vendor-services` 同一份 owner peer：注入表按页面代表的身份收集。 */
const OWNER_PEER = { principal: { kind: 'owner' } } as const

/** 同一个实例只注册一次（重复 register 会抛 duplicate route）。 */
const REGISTERED = Symbol.for('wishful.indexInjectionsRoute.registered')

interface IndexInjectionServer {
  register: (route: unknown) => unknown
  collectIndexInjections: (peer: unknown) => unknown
}

interface NodeRequestLike {
  method?: unknown
  url?: unknown
  headers?: unknown
}

interface NodeResponseLike {
  writeHead?: (status: number, headers: Record<string, string>) => void
  end?: (body?: string) => void
}

interface RejectionConnection {
  requestRejection?: (request: { method: string; url: string; headers: unknown }) => unknown
}

function sendJson(res: NodeResponseLike, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  try {
    res.writeHead?.(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(Buffer.byteLength(body))
    })
    res.end?.(body)
  } catch {
    /* 连接已断就不补刀 */
  }
}

/**
 * 官方信任栅栏：`requestRejection` 返回状态码（401 / 403）即拒；`undefined` 放行。
 * 宿主代发请求带本进程随机标记，会被 `trustHostRequests` 放行。
 */
function rejectionStatus(connection: unknown, req: NodeRequestLike): number | null {
  const candidate = connection as RejectionConnection | null
  if (!candidate || typeof candidate.requestRejection !== 'function') return null
  try {
    const status = candidate.requestRejection({
      method: typeof req.method === 'string' ? req.method : 'GET',
      url: typeof req.url === 'string' ? req.url : INDEX_INJECTIONS_PATH,
      headers: req.headers
    })
    return typeof status === 'number' ? status : null
  } catch {
    return 403
  }
}

/**
 * 在官方 webServer 上注册注入表路由。拿不到实例 / 缺少 `collectIndexInjections` 时返回 `false`
 * （老版本 vendor 或桩实例），不抛、不阻断装载链。
 */
export function registerIndexInjectionsRoute(webServer: unknown, connection: unknown): boolean {
  if (!webServer || typeof webServer !== 'object') return false
  const holder = webServer as Record<string | symbol, unknown>
  if (holder[REGISTERED]) return true
  if (typeof holder.register !== 'function' || typeof holder.collectIndexInjections !== 'function') return false

  const face = webServer as unknown as IndexInjectionServer
  try {
    face.register({
      kind: 'exact',
      path: INDEX_INJECTIONS_PATH,
      handler: (req: NodeRequestLike, res: NodeResponseLike) => {
        const rejected = rejectionStatus(connection, req)
        if (rejected !== null) {
          sendJson(res, rejected, { ok: false, error: 'request rejected' })
          return
        }
        try {
          const rows = face.collectIndexInjections(OWNER_PEER)
          sendJson(res, 200, { ok: true, rows: Array.isArray(rows) ? rows : [] })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logError('main', `[extension] index 注入表收集失败：${message}`)
          sendJson(res, 500, { ok: false, error: message })
        }
      }
    })
    holder[REGISTERED] = true
    logInfo('main', `[extension] index 注入表路由已注册：${INDEX_INJECTIONS_PATH}`)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[extension] index 注入表路由注册失败：${message}\n`)
    return false
  }
}
