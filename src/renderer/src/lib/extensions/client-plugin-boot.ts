/**
 * T-390 刀 5 的接线：应用启动时把「已启用插件」装进渲染层，之后跟着列表自动增删。
 *
 * ## 为什么挂在 App 而不是插件中心里
 *
 * 插件要在**打开插件中心之前**就生效 —— 皮肤、座位上的按钮都属于「应用的一部分」，
 * 不是「插件中心的界面」。放在面板里，就等于用户不点那个按钮皮肤就不生效。
 *
 * ## 为什么订阅 store 而不是每次渲染算一遍
 *
 * 列表变化只发生在装/卸/启用/禁用四个动作上。订阅一次，变化才同步一次；
 * 放在 React 渲染里就是每个无关状态变化都算一遍差集，还容易和 StrictMode 的双调用打架
 * （`client-plugin-loader` 的不变式扛得住，但它本来不该被叫那么多次）。
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import * as React from 'react'
import { getPluginStyleRegistry } from '@renderer/lib/plugins/style-registry'
import { sharedDshServices } from '@renderer/lib/plugins/dsh-client-runtime'
import { createDshHostHandlers } from '@renderer/lib/plugins/dsh-host-api'
import {
  installDshHostHandlers,
  installDshPluginRouteHandlers,
  type DshHostRouteHandler,
  type DshPluginRouteHandler
} from '@renderer/lib/plugins/dsh-host-routes'
import { overrideTokens } from '@renderer/lib/theme/runtime'
import { initExtensionStore, useExtensionStore } from '@renderer/stores/extension-store'
import { fetchDshMarket } from './dsh-market'
import {
  createClientPluginLoader,
  type ClientBundleFetch,
  type ClientPluginLoader
} from './client-plugin-loader'
import type { DshHostSuiteRef, DshHostWriteResult } from '@renderer/lib/plugins/dsh-host-api'
import {
  looksLikePluginPath,
  matchPluginRoute,
  normalizePluginRoutes,
  type DshPluginRouteView
} from '@renderer/lib/plugins/dsh-plugin-route-match'
import { capabilitySnapshot } from './plugin-capability'

/** 安装终态 —— 与 `plugin-install-progress` 的 `InstallResult['phase']` 同一口径。 */
const TERMINAL_INSTALL_PHASES = ['done', 'failed', 'cancelled']

/**
 * T-407 刀 1：把 `/<包名>/…` 的 `fetch` 转给插件的 host 半。
 *
 * ## 归属由宿主路由表判（T-435 刀 C）
 *
 * 原来的判据是「路径第一段等于扩展 id」，对 `dsh-composer-ease` 巧合成立，
 * 但官方市场 id 是 `dshmarket`、路由是 `/dsh-market/…`，于是它的请求全被透传给 Vite：
 * `index.html` 冒充 200 JSON → 插件拿到 `{}` → 「the catalog response carried no data」。
 * 现在以 `extension-js/routes`（宿主半真实注册的那张表）为准，判据摆到
 * `dsh-plugin-route-match.ts`；老的第一段兜底留着，只作兜底。
 *
 * ## 三种回答怎么处理
 *
 * - 命中 → 原样封成 `Response`（插件自己拼的 JSON，我们不解析）；
 * - `notFound` → 返回 `undefined` 让**原请求透传** —— 插件没注册这条路由，
 *   可能就是它自己的静态文件；
 * - `unavailable` → 503 + 人话。这里必须开口，不能回空数组：
 *   空数据会让插件「安安静静地什么也没有」，跟「装了但坏了」看起来一模一样。
 */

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
    | { success?: boolean; status?: number; headers?: Record<string, string>; body?: string; extensionId?: string | null }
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
  return new Response(('body' in answer ? answer.body : '') ?? '', {
    status,
    headers:
      'headers' in answer && answer.headers
        ? answer.headers
        : { 'content-type': 'application/json; charset=utf-8' }
  })
}

function createPluginRouteHandler(): DshPluginRouteHandler {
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
function createConnectionRouteHandler(): DshHostRouteHandler {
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

function newRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * 交给 T-389 的装配线，**等它真的结束**再回 HTTP。
 *
 * 插件那边的写请求是 `{ ok, error }` 语义，超时给的是 10 分钟，所以这里可以等；
 * 不能像插件中心那样「返回即开始」—— 插件拿到 `ok: true` 就会去重读概览，
 * 早返回会让它刷新到「还没装上」。
 */
async function runInstallAndWait(spec: string): Promise<DshHostWriteResult> {
  const requestId = newRequestId()
  return await new Promise<DshHostWriteResult>((resolve) => {
    let settled = false
    const finish = (result: DshHostWriteResult): void => {
      if (settled) return
      settled = true
      off()
      resolve(result)
    }
    const off = ipcClient.on('extension:install-progress', (payload: unknown) => {
      const data = payload as {
        requestId?: string
        extensionId?: string
        phase?: string
        note?: string
        error?: string
      }
      if (data?.requestId !== requestId) return
      if (data.phase === 'done') {
        // 1) 已装清单重拉一遍再回 ok：插件拿到 ok 立即重读 overview，晚一步就刷到「还没装上」。
        // 2) 新装的默认是停用，这里直接启用——「装完就能用」才是 dsh 那边的手感，
        //    否则市场卡片会显示「已安装」而面板里什么都没有。
        void (async () => {
          const store = useExtensionStore.getState()
          await store.loadExtensions()
          const extensionId = data.extensionId ?? ''
          const installed = useExtensionStore
            .getState()
            .extensions.find((entry) => entry.id === extensionId)
          if (installed && !installed.enabled) {
            await useExtensionStore.getState().updateExtension(extensionId, { enabled: true })
          }
          finish({ ok: true })
        })()
        return
      }
      if (data.phase !== undefined && TERMINAL_INSTALL_PHASES.includes(data.phase)) {
        finish({ ok: false, error: data.note ?? data.error ?? '安装没成功' })
      }
    })
    void ipcClient.invoke('extension-js:install-from-spec', { requestId, spec }).catch((error: unknown) => {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    })
  })
}

/** 市场里的套件 id → 真的安装 spec（包名优先，没包名就走仓库）。 */
async function specOfSuite(suiteId: string): Promise<string> {
  const catalog = await fetchDshMarket()
  const item = catalog.items.find((entry) => entry.id === suiteId)
  return item?.npm?.trim() || item?.repo?.trim() || ''
}

/** 已装清单里按包名找 —— suiteId 是市场条目 id，装上的 id 是包名。 */
async function extensionIdOf(suiteId: string): Promise<string | null> {
  const wanted = new Set([suiteId])
  try {
    const spec = await specOfSuite(suiteId)
    if (spec) wanted.add(spec)
  } catch {
    // 目录拉不到就只按 suiteId 找
  }
  const match = useExtensionStore.getState().extensions.find((extension) => wanted.has(extension.id))
  return match?.id ?? null
}

export interface ClientPluginBootOptions {
  /** 取浏览器半源码。默认走宿主 `extension-js/client-bundle`。 */
  fetchBundle?: (extensionId: string) => Promise<ClientBundleFetch>
  onFailure?: (failure: { extensionId: string; reason: string }) => void
}

let loader: ClientPluginLoader | null = null
/**
 * 正在跑的那一轮启动装载。
 *
 * T-399：门帘要等「这一轮真的结束」，所以调用方拿到必须是**同一个 promise** ——
 * StrictMode 下 effect 跑两遍，以前第二遍走到 `loader !== null` 就立即 resolve，
 * 看着像「装完了」，实际第一遍还在取 1.8MB 的市场包。
 */
let bootPromise: Promise<void> | null = null

/** 当前装载器（面板可以读它拿「哪些真的在跑」）。 */
export function clientPluginLoader(): ClientPluginLoader | null {
  return loader
}

/**
 * 启动装载：拉一次清单，装一遍，然后订阅变化。
 *
 * 幂等 —— StrictMode 下 effect 会跑两遍，第二遍直接返回。
 */
export function startClientPluginLoading(options: ClientPluginBootOptions = {}): Promise<void> {
  if (bootPromise !== null) return bootPromise
  bootPromise = runClientPluginBoot(options)
  return bootPromise
}

async function runClientPluginBoot(options: ClientPluginBootOptions = {}): Promise<void> {
  if (loader !== null) return

  // T-392 期 1：先把宿主能力挂上（`overview` / `tab-layout` / `progress`），
  // 否则市场插件拉 `/api/agent-plugins/*` 只能拿到 404，界面停在「读不到状态」。
  installDshHostHandlers([
    ...createDshHostHandlers({
      catalog: async () => ({ items: (await fetchDshMarket()).items }),
      installed: () =>
        useExtensionStore.getState().extensions.map((extension) => ({
          id: extension.id,
          name: extension.manifest?.name,
          enabled: extension.enabled
        })),
      // 期 2：装 / 卸 / 启停。全部落到我们已经在用的那套 IPC，没有第二条路。
      install: async ({ suiteId }: DshHostSuiteRef): Promise<DshHostWriteResult> => {
        // 目录里没有这条与「这条没有可装的来源」是两回事，分开说
        const item = (await fetchDshMarket()).items.find((entry) => entry.id === suiteId)
        if (!item) return { ok: false, error: `市场目录里没有「${suiteId}」` }
        const spec = item.npm?.trim() || item.repo?.trim() || ''
        if (!spec) return { ok: false, error: `「${item.name}」既没有包名也没有仓库地址` }
        return await runInstallAndWait(spec)
      },
      uninstall: async ({ suiteId }: DshHostSuiteRef): Promise<DshHostWriteResult> => {
        const extensionId = await extensionIdOf(suiteId)
        if (!extensionId) return { ok: false, error: `没装「${suiteId}」，无从卸载` }
        const result = await useExtensionStore.getState().removeExtension(extensionId)
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '移除失败' }
      },
      setEnabled: async ({
        suiteId,
        enabled
      }: DshHostSuiteRef & { enabled: boolean }): Promise<DshHostWriteResult> => {
        const extensionId = await extensionIdOf(suiteId)
        if (!extensionId) return { ok: false, error: `没装「${suiteId}」，谈不上启停` }
        const result = await useExtensionStore.getState().updateExtension(extensionId, { enabled })
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '改启用状态失败' }
      }
    }),
    // T-444：没被上面那几条认领的 `/api/*`（插件自己 `ctx.connection.fetch.register` 的）
    // 在这里落到 connection 分发器。放在最后：市场那几条优先，插件路由只接剩下的。
    createConnectionRouteHandler()
  ])

  // T-407 刀 1：插件私有路由（`/<包名>/…`）的转接。
  // 与上面那层并存：`/api/*` 归宿主管，其余只有插件认领时才拦。
  installDshPluginRouteHandlers([createPluginRouteHandler()])

  const fetchBundle =
    options.fetchBundle ??
    (async (extensionId: string): Promise<ClientBundleFetch> => {
      const result = (await ipcClient.invoke('extension-js/client-bundle', { extensionId })) as
        | ClientBundleFetch
        | null
        | undefined
      if (!result) return { ok: false, code: 'no-manifest', reason: '宿主没有返回浏览器半' }
      return result
    })

  const created = createClientPluginLoader({
    styles: getPluginStyleRegistry(),
    // 老式（非 dsh 产物）插件的 `factory({ React, host, styles })` 座位。
    // 之前一直没传 —— 这类插件拿到 `undefined` 就当「宿主没给 React」什么都不画。
    React,
    // 主题座位就是 T-383 的 runtime：它的 overrideTokens 按 source 记账，卸载时由我们自己撤。
    theme: {
      // guard 已经保证 token 名带 `--` 前缀，这里只是把 unknown 收窄成 runtime 认的形状。
      overrideTokens: (source, tokens) =>
        overrideTokens(source, tokens as Parameters<typeof overrideTokens>[1])
    },
    host: {
      // 插件通过 `ctx.host.call(method, args)` 回到宿主 —— 走同一套 runtime 方法表。
      call: (method, args) => ipcClient.invoke(method, args)
    },
    // `ctx.locale` / `ctx.remote`（T-391 刀 2）。函数而不是对象：装载时取一次，
    // 这样插件注册的字典都落在同一个 locale 实例上。
    services: () => sharedDshServices(),
    fetchBundle,
    // T-393 刀 2：装上但没激活的要把原因说出来。不传这一项时以前是静默，
    // 用户只能看到「装完了什么都没发生」；现在至少日志里能查到是缺什么。
    onFailure:
      options.onFailure ??
      ((failure) => {
        console.warn(`[dsh-client] ${failure.extensionId} 装上但没激活：${failure.reason}`)
      })
  })
  loader = created

  // 调试口：HMR 之后 CDP 里 `import()` 拿到的是另一份模块实例，
  // `clientPluginLoader()` 会回 null，看不见插件到底装成什么样。
  // 挂到 globalThis 的是**正在跑的那一份**，真机取证一律读这里。
  ;(
    globalThis as unknown as {
      __wcDshClient?: { loader: ClientPluginLoader; capabilities: typeof capabilitySnapshot }
    }
  ).__wcDshClient = { loader: created, capabilities: capabilitySnapshot }

  const sync = async (): Promise<void> => {
    const state = useExtensionStore.getState()
    if (!state.loaded) return
    await created.sync(state.extensions.map((extension) => ({ id: extension.id, enabled: extension.enabled })))
  }

  useExtensionStore.subscribe((state, previous) => {
    if (state.extensions !== previous.extensions) void sync()
  })

  await initExtensionStore()
  await sync()
}
