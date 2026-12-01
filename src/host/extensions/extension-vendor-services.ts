/*
 * T-439：宿主把 dsh 自己的 vendor 服务接上（credentials / connection / subprocess）。
 *
 * ## 为什么要有这一刀
 *
 * 市场装上来的 dsh 插件，`inject` 里普遍写着 `connection`（`dsh-media-desk`、
 * `dsh-plugin-image-workbench`、`dsh-composer-plus` 全是），我们只提供 11 个服务，
 * 于是它们全部停在 `waiting: 依赖未提供的服务：connection` —— 装了等于没装。
 *
 * ## 为什么不去自己实现
 *
 * 这两样都是 dsh 的正经 Service，带认证、RPC 注册表、cookie 生命周期、文件存储与热重载。
 * 照抄一份既慢又会漂。我们已经把 dsh 的整棵包族 vendor 在 `dsh-host/node_modules` 了
 * （T-412 起就这么干），那就直接 `ctx.plugin()` 官方实现：
 *
 *   - `@deepseek-ai/dsh-credentials-local` → provide `credentials`（文件后端 + env 兜底）
 *   - `@deepseek-ai/dsh-client-connection` → provide `connection`（RPC 传输 + `/api` 路由）
 *   - `@deepseek-ai/dsh-subprocess-local` → provide `subprocess`（终端 / 命令的本地运行时）
 *
 * 探针实测（2026-11-20，`.wishful-claw/notes/probe-connection.mjs`）：这些包在我们的
 * `new Context()` 里 `plugin()` 都返回成功，`get(...)` 都拿得到。
 *
 * ## T-442：从「每扩展一份」改成「进程一份」
 *
 * 超标待拆分（2026-11-26，行数以实际为准）：本文件只剩「写共享容器」这一件事；「只读它」的那一面
 * （`sharedConnectionFetch` / `sharedVendorState` / `sharedWebServerOrigin` / `sharedSettingsService` /
 * `resetSharedVendorServices` 与 `SettingsServiceFace` / `SettingsPathOpFace` 类型）连同 `shared` 单例
 * 拆成 `extension-vendor-queries.ts`，由本文件在 `ensureShared` 结算处注入。边界就是「写 vs 读」，
 * 不按调用方拆 —— 调用方十几处，按调用方拆会把共享状态撕成几份。本轮未拆：T-507 正在验
 * `settings` 面，先保住一个能回归的基线。
 *
 * 原来的做法是每个扩展容器里各 `plugin()` 一次，于是：
 *
 * 1. `connection` 的 Fetch 路由表按扩展分裂 —— 插件 A 注册的 `/api/xxx` 在 B 的表里看不见，
 *    而真正要分发请求的地方只有一张表；
 * 2. 每扩展一份 `subprocess` 引出 `MaxListenersExceededWarning`（11 个 process exit listener）；
 * 3. 每个扩展的 `credentials` 各自打开同一个 `.credentials.yaml`。
 *
 * 现在：**一个进程级容器**（调用方传进来的 `sharedContext`）挂一次，各扩展只
 * `ctx.provide(name, 实例)` 引用同一份。路由注册仍发生在插件自己的 ctx 上
 * （`owner.effect(...)` 绑的是注册者），所以插件被卸掉时它的路由照样自动撤 —— 共享实例不等于共享生命周期。
 *
 * 注意：共享实例挂在独立容器上，**没有** `webServer` 服务，因此 connection 自己那条
 * `/api` prefix 路由不会挂到我们的 webServer 上。客户端 fetch 由 `extension-js/fetch`
 * 直接调 `createSharedFetchHandler('/api')` 分发 —— 绕开 BrowserAuth（它要 cookie / Origin，
 * 而我们的渲染层既不登录也没有同源 HTTP 服务器）。
 * T-491：从这一刀起，`webServer` 也走这条路。老大的话是判据：「dsh 已经实现的，一律挂它的官方包」，
 * 手写桩缺 `tapIndex` 把 `dsh-boot-suite` 的服务端半整个判死（`lib/host-startup.js:2130`）。
 *
 * 为什么 `webServer` 必须挂在**进程级共享容器**上：路由表只有一张才算数（T-442 的教训）。
 * 按扩展各挂一份 ⇒ 插件 A 注册的路由在 B 的表里看不见，而分发只发生在一处。
 *
 * 为什么各扩展拿到的是**记账代理**而不是裸实例：`resolveRuntimeStatus` 用路由数判「host 半起没起」
 * （T-444）。路由改挂真 server 后，我们的合成表恒为 0，所有插件会被判成「加载成功但没注册东西」。
 * 代理只做记录，行为与官方逐字一致（`register` 返回的就是官方的 disposer）。
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ContextLike } from './extension-cordis-loader'
import { dshHostDir, ensureProfileManifest, loadVendorModule, resolveVendorModule } from './dsh-platform'
import { resolveDataPath } from '../lib/data-dir'
import { syncProfileBundles } from './install-projection'
import type { CoreServiceState } from './extension-core-services'
import { ensureWishfulHostBundle } from './wishful-host-bundle'
import { createProfileContext } from './extension-profile-context'
import { mountLoaderIncludes, mountVendorLoader } from './extension-loader-tree'
import { provideGlobalHostServices, provideSkillsService } from './extension-service-stubs'
import { provideHostLlm } from './host-llm-mount'
import { trustHostRequests } from './host-request-trust'

const CREDENTIALS_PACKAGE = '@deepseek-ai/dsh-credentials-local'
const CONNECTION_PACKAGE = '@deepseek-ai/dsh-client-connection'
const SUBPROCESS_PACKAGE = '@deepseek-ai/dsh-subprocess-local'
/** T-509 刀一：webServer 从「树上的 insert 条目」改回直接挂在共享容器上。 */
const WEBSERVER_PACKAGE = '@deepseek-ai/dsh-host-webserver'

/**
 * T-491：官方 webServer 的绑定参数。
 *
 * - `host` 固定环回：官方 schema 主动拒绝通配地址（`index.js:255` 原话「binding every interface would
 *   expose remote code execution to the network」），这正好等于我们要的信任边界。
 * - `port: 0` 是官方支持的语义（`get port()` 注释：「the OS-assigned value when config.port is 0」），
 *   探针实测分配到 16328 / 16345，不需要固定端口，也就没有占用这回事。
 */
const WEBSERVER_CONFIG = { host: '127.0.0.1', port: 0 } as const

/** vendor 插件容器只用到这三个面。`get` 缺了就退回「每扩展一份」的老路（见下）。 */
interface PluginHost {
  plugin: (mod: unknown, config?: unknown) => Promise<unknown>
  provide?: (name: string, value: unknown) => void
  get?: (name: string) => unknown
}

/** connection 的共享 Fetch 分发器（dsh 的 `/api` 通道）。 */
export type SharedFetchHandler = (request: Request) => Promise<Response>

/** vendor 那边的原签名：第二个参数是 peer，exact 路由分支必读 `peer.principal.kind`。 */
type RawSharedFetchHandler = (request: Request, peer: unknown) => Promise<Response>

/**
 * exact 路由分支只读 `peer.principal.kind`，owner 才放行（见 dsh 的 `createSharedFetchHandler`）。
 * 我们的调用方是本机渲染层，不是远端 peer。
 */
const OWNER_PEER = { principal: { kind: 'owner' } }

/** 进程级唯一的一份 vendor 服务。拿不到的项为 `undefined`（包没装 / 版本不匹配）。 */
interface SharedServices {
  credentials?: unknown
  connection?: unknown
  subprocess?: unknown
  /** T-491：官方 `@deepseek-ai/dsh-host-webserver` 实例（真 HTTP 服务器，端口由 OS 分配）。 */
  webServer?: unknown
  /** T-499 刀 3a：官方核心服务组（systemPrompt / fs / tools / configEditor / settings）。 */
  core?: CoreServiceState
  /** T-507：官方 `settings` 服务实例（`SettingsForms`）—— 渲染层 `configForms.describe()` 的真数据源。 */
  settings?: unknown
  /** T-499 刀 3b：官方 Loader 实例 —— 扩展条目从它身上建/删（`include` 子树）。 */
  loader?: unknown
  /** T-499 刀 3a：官方 `tools` 服务实例 —— 工具归属的真数据源（`definitions()`）。 */
  tools?: unknown
  fetchHandler: SharedFetchHandler | null
}

/**
 * T-507：官方 `SettingsForms` 我们真会用到的那一面。
 *
 * 只写这几个成员，多一个都不猜：渲染层 `configForms.describe()` 要的就是
 * `describe()` 的条目 + `writable` + `documentPath`；单体字段写入走 `mutate()`。
 *
 * 为什么写 `mutate` 而不是 `update`：`update` 是「merge 一整段可编辑字段」，
 * 而渲染层手里只有**脱敏后**的值（`role('secret')` 的字段根本不在车上），
 * 拿它合并等于把插件写下的密钥抹掉。`mutate` 是官方的路径打补丁入口，
 * 开宗明义就为「调用方持有不完整视图」这一种情况准备的。
 */
export interface SettingsServiceFace {
  describe: (options?: { redactSecrets?: boolean }) => unknown[]
  mutate: (ns: string, ops: readonly SettingsPathOpFace[], expectedRevision?: number) => Promise<void>
  readonly writable: boolean
  readonly documentPath: string
}

/** 官方 `SettingsPathOp` 的同形（`set` 写路径、`unset` 删路径）。 */
export type SettingsPathOpFace =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

let shared: SharedServices | null = null
let mounting: Promise<SharedServices> | null = null

/**
 * T-499 刀 3b：共享容器的**唯一**创建入口。
 *
 * 以前它是在「第一个扩展加载时」由 `provideVendorHostServices` 顺手造的。扩展搬进
 * Loader 树之后，这件事必须发生在建条目前 —— 否则条目无处可挂（`官方 Loader 未就绪`）。
 */
let sharedContext: PluginHost | null = null

/** 每个扩展在 connection 上注册的 Fetch 路由（`ctx.connection.fetch.register({path})`）。 */
const connectionRoutes = new Map<string, string[]>()

/** 一条已注册的插件路由（`kind` 决定精确匹配还是前缀匹配）。 */
interface WebServerRoute {
  kind: string
  path: string
}

/**
 * T-491：官方 webServer 上**当前活着**的路由（全局一张表）。
 *
 * 为什么不是按扩展分桶：真机实测（2026-11-25 14:00）证明插件取 webServer 走
 * `ctx.get('webServer')`，拿到的是官方 Service 实例本身，**不是**我们 provide 的代理——
 * 所以代理裹在那条路上永远看不到 register（boot-suite 一条路由也没记到，而路由真在）。
 * 真正的公共入口是实例自己的 `register`，只能在实例上装表。
 */
const webServerRoutes: WebServerRoute[] = []

/** 实例包装过的标记（同一个实例不要包两次，否则重载一次多记一遍）。 */
const INSTRUMENTED = Symbol.for('wishful.webServer.instrumented')

/** 从一个 `register` 实参里取出路径（`path` 单值或数组，兼容 `paths`）。 */
function routePathsFrom(route: unknown): string[] {
  const record = route as { path?: unknown; paths?: unknown } | null
  const out: string[] = []
  for (const candidate of [record?.path, record?.paths]) {
    for (const value of Array.isArray(candidate) ? candidate : [candidate]) {
      if (typeof value === 'string' && value.trim()) out.push(value)
    }
  }
  return out
}

/** `register` 实参里的匹配方式（`exact` / `prefix`，缺省当精确）。 */
function routeKindFrom(route: unknown): string {
  const kind = (route as { kind?: unknown } | null)?.kind
  return typeof kind === 'string' && kind.trim() ? kind.trim() : 'exact'
}

/**
 * 在官方实例上把 `register` 包一层账本：先记账，再原样转发，`dispose` 时消账。
 *
 * 只多记一笔，不分发、不改语义（返回的仍是官方的 disposer）。
 */
function instrumentWebServer(instance: unknown): unknown {
  if (!instance || typeof instance !== 'object') return instance
  const target = instance as Record<string | symbol, unknown>
  if (target[INSTRUMENTED]) return instance
  const original = target.register
  if (typeof original !== 'function') return instance

  const register = (route: unknown): unknown => {
    const paths = routePathsFrom(route)
    const kind = routeKindFrom(route)
    for (const path of paths) {
      if (!webServerRoutes.some((item) => item.path === path && item.kind === kind)) {
        webServerRoutes.push({ kind, path })
      }
    }
    const disposer = (original as (r: unknown) => unknown).call(instance, route)
    if (typeof disposer !== 'function' || paths.length === 0) return disposer
    return () => {
      for (const path of paths) {
        const at = webServerRoutes.findIndex((item) => item.path === path && item.kind === kind)
        if (at >= 0) webServerRoutes.splice(at, 1)
      }
      return (disposer as () => unknown)()
    }
  }

  target.register = register
  target[INSTRUMENTED] = true
  return instance
}

/** 诊断 / 判定：官方 webServer 上现在一共几条活路由。 */
export function webServerRouteCount(): number {
  // T-511 刀三：插件本体现在是 Loader 树上的条目，它拿到的 `webServer` 是官方实例本身
  // （不是我们 provide 的那个信封），所以 `webServerRoutes` 账本一条也记不到 ——
  // 只读账本会把「注册了 63 条」误判成「装了什么也没干」。以官方实例的三张表为准。
  const live = countLiveRoutes((shared as { webServer?: unknown } | null)?.webServer)
  return Math.max(live, webServerRoutes.length)
}

/**
 * 官方 `webServer` 实例里真正在用的路由数：`exact` / `prefixes` / `upgrades` 三张表。
 *
 * 这是读真账，不是伪造：官方包自己把路由存成这三个 Map（`register()` 直接往表里 set），
 * 字段名对不上（官方改名了）就退回 0，不会抛错把装载链搞断。
 */
function countLiveRoutes(instance: unknown): number {
  if (!instance || typeof instance !== 'object') return 0
  const target = instance as Record<string, unknown>
  const size = (table: unknown): number => (table instanceof Map ? table.size : 0)
  return size(target.exact) + size(target.prefixes) + size(target.upgrades)
}

/** 诊断：具体路径列表（探针核对到底注册了什么）。 */
export function webServerRoutePaths(): string[] {
  return webServerRoutes.map((item) => `${item.kind} ${item.path}`)
}

/**
 * T-491 刀 2：这个路径是不是由某个插件声明过。
 *
 * 刀 2 要把未命中的请求转投官方 server，但**不能**把静态资源也转过去：
 * 只有插件真声明过的路径才转，剩下的一律维持「没路由」的旧语义（透传）。
 */
export function webServerHasRoute(pathname: string): boolean {
  if (!pathname) return false
  return webServerRoutes.some((item) =>
    item.kind === 'prefix' ? pathname.startsWith(item.path) : pathname === item.path
  )
}

/** 诊断 / 判定用：这个扩展在 connection 上注册了几条路由。 */
export function connectionRouteCount(extensionId: string): number {
  return connectionRoutes.get(extensionId)?.length ?? 0
}

/** 诊断 / 判定用：路径列表（探针核对到底注册了什么）。 */
export function connectionRoutePaths(extensionId: string): string[] {
  return [...(connectionRoutes.get(extensionId) ?? [])]
}

/** T-444：把 `register` 的实参记下来。`path` 可能是数组，也可能换成 `paths`。 */
function recordConnectionRoutes(extensionId: string, route: unknown): void {
  const list = connectionRoutes.get(extensionId) ?? []
  const record = route as { path?: unknown; paths?: unknown } | null
  const candidates = [record?.path, record?.paths]
  for (const candidate of candidates) {
    const values = Array.isArray(candidate) ? candidate : [candidate]
    for (const value of values) {
      if (typeof value !== 'string' || !value.trim()) continue
      if (!list.includes(value)) list.push(value)
    }
  }
  connectionRoutes.set(extensionId, list)
}

/**
 * T-444：给 connection 套一层只读账本。
 *
 * ## 为什么要在宿主侧记账
 *
 * 插件 host 半哪怕只注册一条 `/api/...` 路由、一个工具也不出，也是**有东西的**。
 * 而 `resolveRuntimeStatus` 只能看见两类证据（工具数、我们自己的 http 路由数），
 * 于是 `dsh-plugin-image-workbench` 这种「只注册 connection 路由」的插件会被判成
 * 「加载成功但没注册任何工具」—— 真机日志里就是这一行，面板跟着标红。
 *
 * ## 为什么用 Proxy 而不是复制一份
 *
 * `connection` 是 dsh 的 Service 实例，属性里有 getter / 依赖追踪。复制会脱层，
 * 直接改实例又会影响别的扩展（T-442 之后它进程就一份）。Proxy 只是转发，
 * 只在 `fetch.register` 这一个口子上记账，其余逐字透传。
 */
function trackConnectionRoutes(service: unknown, extensionId: string): unknown {
  if (typeof service !== 'object' || service === null) return service
  const face = (service as { fetch?: unknown }).fetch
  if (typeof face !== 'object' || face === null) return service
  const register = (face as { register?: unknown }).register
  if (typeof register !== 'function') return service

  const wrappedFace = new Proxy(face as object, {
    get(target, property, receiver) {
      if (property === 'register') {
        return (...args: unknown[]): unknown => {
          recordConnectionRoutes(extensionId, args[0])
          return (register as (...inner: unknown[]) => unknown).apply(target, args)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    }
  })

  return new Proxy(service as object, {
    get(target, property, receiver) {
      if (property === 'fetch') return wrappedFace
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    }
  })
}

/**
 * 把 vendor 的 credentials / connection / subprocess 挂到宿主容器上，并把实例借给调用方。
 *
 * @param ctx 当前扩展的容器（只用来 `provide` 引用，不乱挂插件）。
 * @param options.sharedContext 进程级容器；不给就用 `ctx`（单扩展 / 单测场景）。
 * @returns 这个扩展现在**真的拿得到**的服务名。
 */
export async function provideVendorHostServices(
  ctx: ContextLike,
  options: { sharedContext?: ContextLike; extensionId?: string } = {}
): Promise<string[]> {
  const self = ctx as unknown as PluginHost
  const owner = (options.sharedContext ?? ctx) as unknown as PluginHost

  // `get` 是 cordis 的容器查询面；没有它就没法确认「挂上了没有」，退回老路最安全。
  if (typeof owner.get !== 'function') return mountPerExtension(owner)

  const services = await ensureShared(owner)
  const connection =
    options.extensionId === undefined
      ? services.connection
      : trackConnectionRoutes(services.connection, options.extensionId)
  const pairs: [string, unknown][] = [
    ['credentials', services.credentials],
    ['connection', connection],
    ['subprocess', services.subprocess],
    // T-491：直接给共享实例 —— 记账已装在实例的 `register` 上（`instrumentWebServer`），
    // 不用再包代理（实测 `ctx.get('webServer')` 根本不走我们 provide 的那个代理）。
    ['webServer', services.webServer],
    // T-499 刀 3a：官方核心服务组里、我们**从来没有过**的两个名字（走甲）。
    // qoder 的 host 半就是死在这上面：`settings` 一问三没有，路由一条不注册，面板全是 404。
    // `tools` / `systemPrompt` 暂不在这里换 —— 它们的桩还担着工具收割（C# 侧读的是那份账），
    // 换成官方实例要连着改收割侧，属于刀 4 的活，混进这一刀只会让两边都不好验。
    ['settings', owner.get?.('settings')],
    ['configEditor', owner.get?.('configEditor')]
  ]

  const provided: string[] = []
  for (const [name, value] of pairs) {
    if (value === undefined) continue
    if (owner !== self && typeof self.provide === 'function') self.provide(name, value)
    provided.push(name)
  }
  return provided
}

/**
 * 共享的 Fetch 分发器：`/api/xxx` 命中某个插件注册的 exact 路由就交给它。
 *
 * 拿不到（connection 没挂上）返回 `null` —— 调用方据此回 503 人话，而不是假装 404。
 */
export function sharedConnectionFetch(): SharedFetchHandler | null {
  return shared?.fetchHandler ?? null
}

/** 诊断：共享容器起了没有（面板 / 探针读它判断「connection 到底活没活」）。 */
export function sharedVendorState(): { mounted: boolean; services: string[] } {
  if (!shared) return { mounted: false, services: [] }
  const services: string[] = []
  if (shared.credentials !== undefined) services.push('credentials')
  if (shared.connection !== undefined) services.push('connection')
  if (shared.subprocess !== undefined) services.push('subprocess')
  if (shared.webServer !== undefined) services.push('webServer')
  if (shared.settings !== undefined) services.push('settings')
  return { mounted: true, services }
}

/**
 * T-507：官方 `settings` 服务实例（`SettingsForms`）。
 *
 * 渲染层 `configForms.describe()` 要的就是它：`describe()` 给出每个条目的 schema / value /
 * revision，`update()` 是真写。拿不到返回 `null` —— 调用方据此如实报「宿主没有 settings」，
 * 不拿空列表冒充「这台机器没有可配置的插件」（trae 会因此永远停在只读）。
 */
export function sharedSettingsService(): SettingsServiceFace | null {
  const candidate = shared?.settings as Partial<SettingsServiceFace> | undefined
  if (!candidate || typeof candidate.describe !== 'function' || typeof candidate.mutate !== 'function') return null
  return candidate as SettingsServiceFace
}

/**
 * T-499 刀 3a：官方 `tools` 服务我们真会用到的那一面。
 *
 * 服务全局一份（D-011），运行期反推不出「谁注册的这条工具」；所以归属不靠反推，靠**读这份
 * 全局注册表**——按扩展清单声明的工具名认领对应的 definition。`definitions()` 返回的每一项
 * 带 `name` / `description` / `parameters` / `execute`（`@deepseek-ai/dsh-tools` 实测形状）。
 */
export interface ToolsServiceFace {
  definitions: (scope?: unknown, toolSet?: unknown) => unknown[]
}

/**
 * T-499 刀 3a：取官方 `tools` 实例（拿不到返回 `null` —— 树没立 / 核心服务缺失）。
 *
 * 插件本体条目在**立树那一刻**就 apply 了（`cordis.yml` 里的行随 `mountRootInclude` 一起进树），
 * `tools.register` 也是那时跑的，所以「装载前后按扩展差分」恒为 0（T-511 刀三已证）。
 * 认领只能回到声明侧（D-003：我们维护自己的账，不反推市场的账）。
 */
export function sharedToolsService(): ToolsServiceFace | null {
  const candidate = shared?.tools as Partial<ToolsServiceFace> | undefined
  if (!candidate || typeof candidate.definitions !== 'function') return null
  return candidate as ToolsServiceFace
}

/**
 * T-491：官方 webServer 实际监听的地址（`null` = 没挂上）。
 *
 * 刀 2 要把渲染层的插件路由从 IPC 切到真 HTTP，端口是必需品；
 * `port` 由官方实例给出（`port: 0` 时就是 OS 分配的那个值）。
 */
export function sharedWebServerOrigin(): string | null {
  const instance = shared?.webServer as { port?: unknown; host?: unknown } | undefined
  const port = instance?.port
  if (typeof port !== 'number' || port <= 0) return null
  const host = typeof instance?.host === 'string' ? instance.host : '127.0.0.1'
  return `http://${host}:${port}`
}

/**
 * T-499 刀 3b：官方 Loader 实例（`null` = 树没立起来）。
 *
 * 扩展条目从它身上建/删 —— 不另建一棵树，否则 `configEditor` 与插件看到的不是同一份账。
 */
export function sharedVendorLoader(): unknown {
  return shared?.loader ?? null
}

/** 测试与「重置数据目录」用：把共享实例丢掉，下次重新挂。 */
export function resetSharedVendorServices(): void {
  shared = null
  mounting = null
  sharedContext = null
  webServerRoutes.length = 0
}

async function ensureSharedContext(): Promise<PluginHost> {
  if (sharedContext) return sharedContext
  // 共享容器固定用 vendor 那份 cordis（与插件 `import '@deepseek-ai/cordis'` 同一模块实例，
  // 否则服务注册的 `Service` 符号对不上 —— T-413 §二的坑）。
  const entry = resolveVendorModule('@deepseek-ai/cordis')
  if (!entry) throw new Error('vendor 缺 @deepseek-ai/cordis，共享容器立不起来')
  const mod: unknown = await import(pathToFileURL(entry).href)
  const Context = (mod as { Context?: unknown }).Context
  if (typeof Context !== 'function') throw new Error('@deepseek-ai/cordis 没有导出 Context')
  sharedContext = new (Context as new () => unknown)() as unknown as PluginHost
  return sharedContext
}

/**
 * T-499 刀 3b：确保共享容器（Loader 树 + 官方服务组）已立起。
 *
 * 建扩展条目前必须调一次。已经立好时是幂等的（直接返回缓存的那份）。
 */
export async function mountSharedVendorServices(): Promise<void> {
  await ensureShared(await ensureSharedContext())
}

async function ensureShared(owner: PluginHost): Promise<SharedServices> {
  if (shared) return shared
  if (mounting) return mounting
  mounting = (async (): Promise<SharedServices> => {
    // T-499 刀 1：先把 profile 清单补齐（`dsh.profile.bundles`）。老数据目录不会重装运行时，
    // 不在这里补就永远补不上；官方 `loadProfileDirectory` 只认那一段，缺了 `layers` 恒为 0。
    ensureProfileManifest()
    // T-509 实测补：profile（`extensions/`）的 `dsh.profile.bundles` 要是空的，市场把每个
    // 声明了 bundle 的插件都判「已停用(市场开关或补丁层)」。老数据目录不会重装，必须每次冷启动同步。
    await syncProfileBundles(resolveDataPath('extensions'))

    // T-509 刀一：先立 Loader 本体（它只是服务，此时条目一条都还没 apply）。
    const loaderReady = await mountVendorLoader(owner)
    if (!loaderReady.mounted) {
      process.stderr.write(`[extension] Loader 未立起：${loaderReady.error ?? '未知原因'}\n`)
    }

    // T-509 刀一：webServer 直接挂共享容器，不再当树上的 insert 条目 ——
    // 它必须排在 connection 之前，因为 connection 自己也 inject 它。
    const webServer = await mountInstance(owner, WEBSERVER_PACKAGE, 'webServer', WEBSERVER_CONFIG)
    if (webServer) {
      // T-491：先装账本再施人 —— 之后无论谁拿这个实例，`register` 都过账。
      instrumentWebServer(webServer)
      const port = (webServer as { port?: unknown }).port
      process.stderr.write(`[extension] webServer 官方实现已监听 127.0.0.1:${String(port)}\n`)
    } else {
      process.stderr.write('[extension] webServer 官方实现未挂上：插件会停在「依赖未提供的服务：webServer」\n')
    }
    const credentials = await mountInstance(owner, CREDENTIALS_PACKAGE, 'credentials', {
      // 与 dsh 的 `$DSH_HOME/.credentials.yaml` 同一语义，只是放在我们的数据目录里。
      path: join(dshHostDir(), '.credentials.yaml')
    })
    const connection = await mountInstance(owner, CONNECTION_PACKAGE, 'connection', {})
    // T-466：插件照 dsh 的写法把门（`connection.requestRejection`），而上游那道门的
    // 后半截查的是**浏览器登录 cookie** —— 我们的请求是渲染层经 IPC 代发的，永远拿不到。
    // 见 `host-request-trust.ts`：带宿主标记放行，其余照上游判。
    const trusted = trustHostRequests(connection)
    const subprocess = await mountInstance(owner, SUBPROCESS_PACKAGE, 'subprocess', {})

    // T-510 刀一：官方核心服务组改成 `wishful-host` bundle 层的行（`extension-loader-tree.ts`
    // 的 `mountRootInclude` 第三参），不再在树外手工 `ctx.plugin()`。
    //
    // 这里只补 `profileContext` —— `configEditor` / `settings` 的 `inject` 里都有它，
    // 而它守不了「条目」，只能由宿主 provide（T-510 §四 那张表）。
    if (typeof owner.provide === 'function' && owner.get?.('profileContext') === undefined) {
      owner.provide('profileContext', createProfileContext(dshHostDir()))
    }
    // bundle 包必须在树立起之前落盘：官方 `loadProfileDirectory` 读 `dsh.profile.bundles`，
    // 我们喂给 Loader 的那份行与盘上这份同源（`wishful-host-bundle.ts`）。
    const wishfulHostDir = ensureWishfulHostBundle()
    process.stderr.write(`[extension] wishful-host 层：${wishfulHostDir}\n`)

    // T-514：宿主自有服务必须在**立树之前** provide。市场在 apply 里 `ctx.get('desktopProfiles')`
    // 判「是不是跑在第三方壳里」：拿不到就走普通分支（`profile: 'web'`、账本目录
    // `~/.dsh/profiles/web`），它的「已安装」永远读空 —— 而我们装在 `extensions/` 里的
    // `package.json`（市场的真账本）连看都看不到。T-510 刀二把它排在树后，正是这个顺序
    // 让市场认不出自己装过什么。
    const globalHost = provideGlobalHostServices(
      owner as unknown as Parameters<typeof provideGlobalHostServices>[0]
    )
    process.stderr.write(`[extension] 宿主服务全局一份：${globalHost.join(', ')}\n`)

    // T-509 刀一（最终约束）：服务全齐之后才立 include —— 条目在这一刻 apply，
    // `inject` 里的 webServer / connection / skills / llm 全都已经在了。
    //
    // T-510 刀一：`wishful-host` 的 5 行服务（systemPrompt / fs / tools / config-editor /
    // settings）就是这棵树建起来的 —— 树外只剩 webServer / credentials / connection /
    // subprocess 这四个「不参与设置卡对账」的。
    const tree = await mountLoaderIncludes(owner)
    if (tree.mounted) {
      process.stderr.write(`[extension] Loader 树已立起：条目 ${tree.entryIds.join(', ')}（官方 cordis Loader）\n`)
    } else {
      process.stderr.write(`[extension] Loader 树未立起：${tree.error ?? '未知原因'}\n`)
    }

    // T-510 刀二：宿主自有服务（`loader` / `commands` / `desktopProfiles` / `desktopPnpm` /
    // `sessionProjections`）全局一份 —— 之前它们是桥条目 ctx 上的 per-extension 复本，
    // 插件条目一旦不再跑在桥里（T-511 刀三），就一絲都继承不到。
    // T-514：调用已上移到立树之前（顺序敏感，见上）。

    // T-509 刀二：`skills` / `llm` 只在共享容器挂一次。条目靠 cordis 原生继承（`ctx.get()`）
    // 拿到同一份，不再由条目自己 `plugin` / `provide` —— 那正是
    // `service "skills" has been registered` 的来源（探针结论二：条目 provide 会冒到根注册表）。
    //
    // T-510 刀一：必须排在树之后 —— `skills` 的 SkillRegistry 从官方 `fs` 上读文件，
    // 而 `fs` 现在是树上的行。
    const skillsMode = await provideSkillsService(owner as unknown as Parameters<typeof provideSkillsService>[0])
    process.stderr.write(
      `[extension] skills 服务：${skillsMode === 'vendor' ? 'vendor SkillRegistry' : '最小桩（vendor 不可用）'}\n`
    )
    const llmMode = await provideHostLlm(owner as unknown as Parameters<typeof provideHostLlm>[0])
    process.stderr.write(
      `[extension] llm 服务：${llmMode === 'vendor' ? 'vendor LlmRuntime + 宿主 adapter' : '不可用'}\n`
    )

    // T-510 刀一：核心服务组现在由树上的行提供，取现成的那几份 ——
    // 不要再手工建一份，否则 `describe()` 读的条目与 `update()` 写的目标不是同一本账。
    const core: CoreServiceState = {
      provided: ['systemPrompt', 'fs', 'tools', 'configEditor', 'settings'].filter(
        (name) => owner.get?.(name) !== undefined
      ),
      failures: []
    }
    const missingCore = ['systemPrompt', 'fs', 'tools', 'configEditor', 'settings'].filter(
      (name) => owner.get?.(name) === undefined
    )
    if (missingCore.length === 0) {
      process.stderr.write(`[extension] 官方核心服务组已接入：${core.provided.join(', ')}\n`)
    } else {
      process.stderr.write(`[extension] 官方核心服务组未齐：缺 ${missingCore.join(', ')}\n`)
    }
    const settings = owner.get?.('settings')
    if (!settings) {
      process.stderr.write('[extension] settings 官方实现未挂上：渲染层 configForms.describe 只能如实报缺席\n')
    }

    // `createSharedFetchHandler` 是 connection 唯一公开的分发入口（路由表是 private）。
    // 它要求通道名是 `/api`（dsh 的 `API_PATH`），与我们渲染层的转发前缀一致。
    //
    // 它签名的第二个参数是 `peer`（`fetch(request, peer)`），exact 路由分支**必读**
    // `peer.principal.kind` 判是否为 owner —— 不传就是一句 `Cannot read properties of undefined`。
    // 我们不走它的 HTTP 网关（BrowserAuth / cookie / Origin 那道门），请求都是从本机渲染层
    // 经 IPC 来的，所以直接以 owner 身份调用。
    const handler =
      connection && typeof (connection as { createSharedFetchHandler?: unknown }).createSharedFetchHandler === 'function'
        ? (connection as { createSharedFetchHandler: (channel: string) => { fetch: RawSharedFetchHandler } }).createSharedFetchHandler('/api')
        : null

    const services: SharedServices = {
      credentials,
      connection: trusted,
      subprocess,
      webServer,
      core,
      settings,
      tools: owner.get?.('tools'),
      loader: owner.get?.('loader'),
      fetchHandler:
        handler && typeof handler.fetch === 'function'
          ? (request: Request) => handler.fetch(request, OWNER_PEER)
          : null
    }
    shared = services
    return services
  })()

  try {
    return await mounting
  } catch (error) {
    // 挂失败不能把「共享」这件事钉死：下次有扩展加载时重试一遍。
    mounting = null
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[extension] vendor 共享容器挂载失败：${message}\n`)
    return { fetchHandler: null }
  }
}

/** 老路：每个扩展容器各挂一份（`get` 不可用时的兜底，行为与 T-439/T-440 相同）。 */
async function mountPerExtension(owner: PluginHost): Promise<string[]> {
  const provided: string[] = []
  if (await mount(owner, CREDENTIALS_PACKAGE, { path: join(dshHostDir(), '.credentials.yaml') })) {
    provided.push('credentials')
  }
  if (await mount(owner, CONNECTION_PACKAGE, {})) provided.push('connection')
  if (await mount(owner, SUBPROCESS_PACKAGE, {})) provided.push('subprocess')
  return provided
}

/**
 * 加载并 plugin 一个 vendor 包，返回它 provide 出来的服务实例。
 *
 * vendor 模块的 `default` 才是插件（`export default class XxxService extends Service`）；
 * 拿不到包、或包不是插件形状，都只返回 `undefined` —— 让插件停在「缺服务」而不是整条加载失败。
 */
async function mountInstance(
  host: PluginHost,
  specifier: string,
  serviceName: string,
  config: unknown
): Promise<unknown | undefined> {
  if (!(await mount(host, specifier, config))) return undefined
  return host.get?.(serviceName)
}

async function mount(host: PluginHost, specifier: string, config: unknown): Promise<boolean> {
  const mod = await loadVendorModule(specifier)
  if (!mod) {
    process.stderr.write(`[extension] vendor 缺包：${specifier}\n`)
    return false
  }
  const plugin = (mod as { default?: unknown }).default ?? mod
  if (typeof plugin !== 'function' && typeof (plugin as { apply?: unknown }).apply !== 'function') {
    process.stderr.write(`[extension] vendor 包不是插件形状：${specifier}\n`)
    return false
  }
  try {
    await host.plugin(plugin, config)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[extension] vendor 服务挂载失败：${specifier} → ${message}\n`)
    return false
  }
}
