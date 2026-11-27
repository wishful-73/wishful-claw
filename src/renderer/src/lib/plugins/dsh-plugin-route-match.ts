/**
 * T-435 刀 C：**谁的路径** —— 由宿主路由表判，而不是猜第一段。
 *
 * ## 为什么要单独一层
 *
 * 渲染侧原来用一个很省事的判据：`fetch('/<第一段>/…')` 的第一段**等于扩展 id** 就转给 host 半。
 * 对 `dsh-composer-ease` 恰好成立（包名 == 目录名），于是这条判据看起来是对的。
 * 官方市场插件把它打穿了：它的 id 是 `dshmarket`，而它注册的路由是 `/dsh-market/registry`、
 * `/dsh-market/install`……**包名带连字符、目录名不带**。判据为假 ⇒ 请求透传给 Vite
 * ⇒ `index.html` 冒充 200 JSON ⇒ 插件拿到 `{}` ⇒ 「the catalog response carried no data」。
 *
 * 真正的答案 host 半本来就有：`ctx.webServer.register()` 把 `{kind, path}` 记进了路由表，
 * `extension-js/routes` 又能把它整份吐出来。那就以那张表为准 —— 谁的路径谁认领，
 * 不靠命名巧合。
 *
 * ## 匹配语义与宿主侧一致
 *
 * `exact` 要全等；`prefix` 要「等于前缀或以 `前缀/` 开头」（光 `startsWith` 会让
 * `/pkg/wordsx` 命中 `/pkg/words`）。这一份是 `extension-http.ts:matches` 的镜像，
 * 两边必须同一口径，否则渲染层选中 A、宿主按 B 再挑一次，就会挑到别人的 handler。
 */

/** 一条已注册路由的只读视图（`extension-js/routes` 的返回形状）。 */
export interface DshPluginRouteView {
  extensionId: string
  kind: 'exact' | 'prefix'
  path: string
}

/**
 * 把 IPC 来的任意形状收成路由视图。
 *
 * 不可信的输入一律丢掉而不是抛：这张表来自容器，一条坏记录不该让整个市场打不开。
 */
export function normalizePluginRoutes(value: unknown): DshPluginRouteView[] {
  if (!Array.isArray(value)) return []
  const out: DshPluginRouteView[] = []
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const extensionId = typeof record.extensionId === 'string' ? record.extensionId.trim() : ''
    const path = typeof record.path === 'string' ? record.path.trim() : ''
    if (extensionId === '' || path === '') continue
    const kind = record.kind === 'prefix' ? 'prefix' : 'exact'
    out.push({ extensionId, kind, path })
  }
  return out
}

/**
 * T-452：这条路径像不像插件自己的路由（而不是静态资源）。
 *
 * 判据是「第一段含 `-`」—— dsh 系插件的路由前缀全是连字符形态
 * （`dsh-market` / `dsh-composer-ease` / `dsh-media-desk`），而静态资源目录是
 * `assets` / `src` / `static`，一个都不含。宁可漏判也不能误伤：漏判只会退化成旧行为，
 * 误判会把每个静态请求都拖进一次跨进程调用。
 */
export function looksLikePluginPath(pathname: string): boolean {
  const first = pathname.replace(/^\/+/, '').split('/')[0] ?? ''
  return first !== '' && first.includes('-')
}

/** 一条路径算不算某条路由。与宿主侧 `matches()` 同口径。 */
export function pluginRouteMatches(route: DshPluginRouteView, pathname: string): boolean {
  if (route.kind === 'exact') return pathname === route.path
  const prefix = route.path.replace(/\/$/, '')
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

/**
 * 挑路由：`exact` 优先于 `prefix`，同类取最长。
 *
 * 「最长优先」不是洁癖：市场同时注册 `/dsh-market/status` 与 `/dsh-market/` 这类前缀时，
 * 按顺序取第一个就把精确路由埋进前缀里了。
 */
export function matchPluginRoute(
  routes: readonly DshPluginRouteView[],
  pathname: string
): DshPluginRouteView | undefined {
  let best: DshPluginRouteView | undefined
  for (const route of routes) {
    if (!pluginRouteMatches(route, pathname)) continue
    if (best === undefined) {
      best = route
      continue
    }
    const bestExact = best.kind === 'exact' ? 0 : 1
    const routeExact = route.kind === 'exact' ? 0 : 1
    if (routeExact < bestExact || (routeExact === bestExact && route.path.length > best.path.length)) {
      best = route
    }
  }
  return best
}
