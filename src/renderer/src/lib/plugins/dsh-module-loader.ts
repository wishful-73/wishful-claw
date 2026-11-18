/**
 * T-390 刀 2：dsh 的 `__ModuleLoader__` 协议 —— 让 dsh 的 ui 插件产物能在我们壳里注册。
 *
 * ## 为什么需要它
 *
 * dsh 的 ui 插件产物（`package/lib/client.js`）不是 ESM 模块，是一段**普通脚本**，开头就是：
 *
 * ```js
 * window.__ModuleLoader__.load({ id: 'client-resume-button', factory: (require) => { … } })
 * ```
 *
 * 它把「导出」交给宿主：脚本只负责注册工厂，谁能 `require`、`require` 拿到什么，全由宿主决定。
 * 所以我们要么提供这个门面，要么一条 ui 插件都跑不了。
 *
 * ## 协议的两段式（`packages/client/modules/src/client/{manifest,system}.ts`）
 *
 * 1. **queue**：脚本可能比模块系统先到（同源脚本并行拉取）。这期间 `load` 只入队；
 * 2. **live**：`create()` 之后入队的全部交付，且之后每次 `load` 立即交付。
 *
 * `create` 只能叫一次 —— 上游 `system.ts:148` 有同样的断言。这不是洁癖：两份模块系统意味着
 * 两份 `require` 表，插件拿到的 `react` 可能不是渲染树里的那一个，hooks 必崩。
 *
 * ## 本文件不碰 `window`
 *
 * 挂全局只是 `installGlobalModuleLoader()` 那一行的事，判定全在这个纯工厂里 ——
 * 于是「先到后到 / 重复注册 / require 未命中」这些边界都能脱离浏览器单测。
 */

/** 一份脚本注册的东西：`id` 要和已装插件对得上，`factory` 是它导出的工厂。 */
export interface ClientBundleRegistration {
  id: string
  /** 包内 chunk 名；主产物为空。 */
  chunk?: string
  factory: (require: ModuleRequire) => unknown
}

/** 同步查表。未命中要抛，不能返回 `undefined` —— 后者会变成 `undefined is not a function`。 */
export type ModuleRequire = ((specifier: string) => unknown) & {
  async: (specifier: string) => Promise<unknown>
}

/** 一个已激活的模块系统。`exports` 是插件 `factory(require)` 的返回值。 */
export interface DshModuleSystem {
  require: ModuleRequire
  /** 取某个已注册产物的导出；没注册过返回 `undefined`（不抛，便于「脚本跑完没注册」的判定）。 */
  exportsOf(id: string): unknown
  /** 已注册且已求值的 id。 */
  loadedIds(): string[]
  /** 撤掉某个 id 的产物（插件卸载时用）。 */
  dispose(id: string): boolean
}

export interface ModuleLoaderTarget {
  mode: 'queue' | 'live'
  pendingQueue: ClientBundleRegistration[]
  load(registration: ClientBundleRegistration): void
  create(options: CreateOptions): DshModuleSystem
}

export interface CreateOptions {
  /** 同步查表：命中返回模块实例，未命中返回 `undefined`（由这里统一抛带清单的错）。 */
  resolve: (specifier: string) => unknown
  /** 平台表里**应有多少**键 —— 只用于错误信息，让插件作者知道该 require 什么。 */
  availableKeys?: () => string[]
  /** 包内 chunk 的异步取法；不传则 `require.async` 直接报「壳不支持」。 */
  loadBundle?: (specifier: string) => Promise<unknown>
  /** 重复注册、求值失败这类「一个插件坏掉」的问题走这里，不打断其它插件。 */
  onError?: (failure: { id: string; reason: string }) => void
}

export interface ModuleLoaderHost {
  /** 交给 `window.__ModuleLoader__` 的那份（`mode` / `pendingQueue` / `load` / `create`）。 */
  target: ModuleLoaderTarget
  /** 这一份 host 用的账本。两份 host 共享同一账本时，它们对「已注册」的看法一致。 */
  state: ModuleLoaderState
  /** 激活模块系统；重复调用返回同一个（不抛），`strict` 时才抛。 */
  activate(options: CreateOptions): DshModuleSystem
  /** 当前系统；未激活为 `null`。 */
  system(): DshModuleSystem | null
  /** 入队了但还没激活时的 id —— 面板可以据此说「脚本到了、系统没起」。 */
  pendingIds(): string[]
  /** 已注册的 id（含未激活的入队项）。 */
  registeredIds(): string[]
  /** 撤掉某个插件的产物；未注册返回 `false`。 */
  dispose(id: string): boolean
}

/**
 * 注册账本：工厂表 / 导出表 / 待交付队列 / 当前模块系统。
 *
 * 单独拿出来是因为它必须能**跨一份 host 存活**：dev 的 HMR 会把
 * `dsh-client-runtime.ts` 重新执行一遍，`sharedHost` 变成新对象，而
 * `window.__ModuleLoader__` 上挂的还是旧 target —— 插件注册到了旧账本，
 * 新 host 读自己的空表，于是**每次热更后所有插件都被判成「没注册任何模块」**
 * （2026-11-18 20:38 实测：四个插件一起报）。
 *
 * 把账本挂在 target 自己身上，新 host 就能认领旧账本，判定与导出都还是同一份。
 */
export interface ModuleLoaderState {
  /** 还没激活时入队的注册项（激活后清空）。 */
  queue: ClientBundleRegistration[]
  /** id → 工厂。入队与激活后都记在这儿，「注册过了吗」和卸载都靠它。 */
  factories: Map<string, ClientBundleRegistration>
  /** id → `factory(require)` 的返回值。装载与卸载都只动这一张表。 */
  exportedById: Map<string, unknown>
  /** 已激活的模块系统。一个进程只能有一份。 */
  system: DshModuleSystem | null
  /** 当前生效的回调。`activate` 重复调用时这里会被换掉 —— 否则第二个插件的错误会报给第一个。 */
  live: CreateOptions | null
}

const STATE_KEY = '__wcModuleLoaderState'

/** 从一份已存在的 target 上认领账本；不是我们的门面就返回 `null`。 */
export function adoptModuleLoaderState(target: unknown): ModuleLoaderState | null {
  if (!target || typeof target !== 'object') return null
  const state = (target as Record<string, unknown>)[STATE_KEY]
  if (!state || typeof state !== 'object') return null
  const candidate = state as Partial<ModuleLoaderState>
  if (!(candidate.factories instanceof Map) || !Array.isArray(candidate.queue)) return null
  return candidate as ModuleLoaderState
}

/** 造一份空账本。 */
export function createModuleLoaderState(): ModuleLoaderState {
  return {
    queue: [],
    factories: new Map(),
    exportedById: new Map(),
    system: null,
    live: null
  }
}

const EMPTY_KEYS: string[] = []

/** `require` 未命中时要说人话：插件作者看到 `undefined is not a function` 只会以为是自己的锅。 */
export function missingModuleMessage(specifier: string, available: readonly string[]): string {
  const list = available.length > 0 ? available.join(' / ') : '（空）'
  return `插件 require("${specifier}") 拿不到模块。壳提供的平台模块：${list}`
}

export function createModuleLoaderHost(shared?: ModuleLoaderState): ModuleLoaderHost {
  const state: ModuleLoaderState = shared ?? createModuleLoaderState()

  const deliver = (registration: ClientBundleRegistration): void => {
    if (state.system === null || state.live === null) return
    const live = state.live
    try {
      const exported = registration.factory(makeRequire(live))
      state.exportedById.set(registration.id, exported)
    } catch (error) {
      // 求值失败只坏这一个：别让一个插件的语法/依赖问题掀掉整张表。
      live.onError?.({
        id: registration.id,
        reason: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const makeRequire = (createOptions: CreateOptions): ModuleRequire => {
    const require = ((specifier: string): unknown => {
      const value = createOptions.resolve(specifier)
      if (value === undefined) {
        throw new Error(missingModuleMessage(specifier, (createOptions.availableKeys ?? (() => EMPTY_KEYS))()))
      }
      return value
    }) as ModuleRequire
    require.async = async (specifier: string): Promise<unknown> => {
      if (createOptions.loadBundle === undefined) {
        throw new Error(`插件 require.async("${specifier}")：壳还不支持异步取包内 chunk（T-390 §五）`)
      }
      return createOptions.loadBundle(specifier)
    }
    return require
  }

  const target: ModuleLoaderTarget = {
    mode: state.system === null ? 'queue' : 'live',
    pendingQueue: state.queue,
    load(registration) {
      if (!registration || typeof registration.factory !== 'function' || !registration.id) {
        state.live?.onError?.({ id: String(registration?.id ?? ''), reason: '注册项缺 id 或 factory' })
        return
      }
      const previous = state.factories.get(registration.id)
      if (previous !== undefined) {
        // 后到者胜：dev 热更与「先装旧版再装新版」都会走到这里。
        // 这**不是错**（StrictMode 下 sync 本来就会跑两遍），所以不走 onError ——
        // 否则日志里每条正常插件都会带一句「装上但没激活」，真错就淹没在里面了。
        console.debug(`[dsh-module-loader] 同一 id 重复注册，后者覆盖：${registration.id}`)
        state.exportedById.delete(registration.id)
      }
      state.factories.set(registration.id, registration)
      if (state.system === null) {
        state.queue.push(registration)
        return
      }
      deliver(registration)
    },
    create(createOptions) {
      if (state.system !== null) {
        throw new Error('模块系统已经创建过了：同一进程只能有一份 require 表（双实例会让插件拿到第二个 react）')
      }
      state.live = createOptions
      state.system = {
        require: makeRequire(createOptions),
        exportsOf: (id) => state.exportedById.get(id),
        loadedIds: () => [...state.exportedById.keys()],
        dispose: (id) => {
          const hadExports = state.exportedById.delete(id)
          const hadFactory = state.factories.delete(id)
          const index = state.queue.findIndex((item) => item.id === id)
          if (index >= 0) state.queue.splice(index, 1)
          return hadExports || hadFactory || index >= 0
        }
      }
      target.mode = 'live'
      const pending = [...state.queue]
      state.queue.length = 0
      for (const registration of pending) deliver(registration)
      return state.system
    }
  }
  // 账本跟着 target 走：HMR 换了模块实例后，新 host 能在这儿认回来（见 ModuleLoaderState）。
  ;(target as unknown as Record<string, unknown>)[STATE_KEY] = state

  return {
    target,
    state,
    activate(createOptions) {
      if (state.system !== null) {
        // 已创建时不能重建（双 require 表），但**回必须要换**：
        // 每个插件带的是自己的 onError，留着第一份等于把后面插件的错报给了第一个。
        state.live = createOptions
        return state.system
      }
      return target.create(createOptions)
    },
    system: () => state.system,
    pendingIds: () => state.queue.map((item) => item.id),
    registeredIds: () => [...state.factories.keys()],
    dispose(id) {
      if (state.system !== null) return state.system.dispose(id)
      const index = state.queue.findIndex((item) => item.id === id)
      if (index < 0) return false
      state.queue.splice(index, 1)
      state.factories.delete(id)
      return true
    }
  }
}

/**
 * 把门面挂到 `window.__ModuleLoader__`。
 *
 * 脚本执行前必须先调 —— 晚一行，脚本里的 `window.__ModuleLoader__.load` 就是
 * `Cannot read properties of undefined`，而错误位置指向插件源码，看起来像插件坏了。
 */
/**
 * 把门面挂到 `window.__ModuleLoader__`。
 *
 * 脚本执行前必须先调 —— 晚一行，脚本里的 `window.__ModuleLoader__.load` 就是
 * `Cannot read properties of undefined`，而错误位置指向插件源码，看起来像插件坏了。
 *
 * **自家的旧门面会被接管**：dev 热更会把本模块重新执行一遍，新 host 拿到空账本，
 * 而门面上还挂着旧 target —— 插件注册到旧的那份，新 host 读自己的表，于是每次热更后
 * 所有插件都被判成「脚本跑完了但没有注册任何模块」（2026-11-18 20:38 实测：四个一起报）。
 * 别人的门面（认不出账本）不抢。
 */
export function installGlobalModuleLoader(host: ModuleLoaderHost, scope: object = globalThis): void {
  const holder = scope as { __ModuleLoader__?: unknown }
  if (holder.__ModuleLoader__ !== undefined && adoptModuleLoaderState(holder.__ModuleLoader__) === null) return
  holder.__ModuleLoader__ = host.target
}