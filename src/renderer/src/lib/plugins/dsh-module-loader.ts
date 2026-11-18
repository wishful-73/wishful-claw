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

const EMPTY_KEYS: string[] = []

/** `require` 未命中时要说人话：插件作者看到 `undefined is not a function` 只会以为是自己的锅。 */
export function missingModuleMessage(specifier: string, available: readonly string[]): string {
  const list = available.length > 0 ? available.join(' / ') : '（空）'
  return `插件 require("${specifier}") 拿不到模块。壳提供的平台模块：${list}`
}

export function createModuleLoaderHost(): ModuleLoaderHost {
  const queue: ClientBundleRegistration[] = []
  /** id → 工厂。入队与激活后都记在这儿，「注册过了吗」和卸载都靠它。 */
  const factories = new Map<string, ClientBundleRegistration>()
  let system: DshModuleSystem | null = null
  /** id → `factory(require)` 的返回值。装载与卸载都只动这一张表。 */
  const exportedById = new Map<string, unknown>()

  /** 当前生效的回调。`activate` 重复调用时这里会被换掉 —— 否则第二个插件的错误会报给第一个。 */
  let live: CreateOptions | null = null

  const deliver = (registration: ClientBundleRegistration): void => {
    if (system === null || live === null) return
    try {
      const exported = registration.factory(makeRequire(live))
      exportedById.set(registration.id, exported)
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
    mode: 'queue',
    pendingQueue: queue,
    load(registration) {
      if (!registration || typeof registration.factory !== 'function' || !registration.id) {
        live?.onError?.({ id: String(registration?.id ?? ''), reason: '注册项缺 id 或 factory' })
        return
      }
      const previous = factories.get(registration.id)
      if (previous !== undefined) {
        // 后到者胜：dev 热更与「先装旧版再装新版」都会走到这里。
        // 这**不是错**（StrictMode 下 sync 本来就会跑两遍），所以不走 onError ——
        // 否则日志里每条正常插件都会带一句「装上但没激活」，真错就淹没在里面了。
        console.debug(`[dsh-module-loader] 同一 id 重复注册，后者覆盖：${registration.id}`)
        exportedById.delete(registration.id)
      }
      factories.set(registration.id, registration)
      if (system === null) {
        queue.push(registration)
        return
      }
      deliver(registration)
    },
    create(createOptions) {
      if (system !== null) {
        throw new Error('模块系统已经创建过了：同一进程只能有一份 require 表（双实例会让插件拿到第二个 react）')
      }
      live = createOptions
      system = {
        require: makeRequire(createOptions),
        exportsOf: (id) => exportedById.get(id),
        loadedIds: () => [...exportedById.keys()],
        dispose: (id) => {
          const hadExports = exportedById.delete(id)
          const hadFactory = factories.delete(id)
          const index = queue.findIndex((item) => item.id === id)
          if (index >= 0) queue.splice(index, 1)
          return hadExports || hadFactory || index >= 0
        }
      }
      target.mode = 'live'
      const pending = [...queue]
      queue.length = 0
      for (const registration of pending) deliver(registration)
      return system
    }
  }

  return {
    target,
    activate(createOptions) {
      if (system !== null) {
        // 已创建时不能重建（双 require 表），但**回必须要换**：
        // 每个插件带的是自己的 onError，留着第一份等于把后面插件的错报给了第一个。
        live = createOptions
        return system
      }
      return target.create(createOptions)
    },
    system: () => system,
    pendingIds: () => queue.map((item) => item.id),
    registeredIds: () => [...factories.keys()],
    dispose(id) {
      if (system !== null) return system.dispose(id)
      const index = queue.findIndex((item) => item.id === id)
      if (index < 0) return false
      queue.splice(index, 1)
      factories.delete(id)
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
export function installGlobalModuleLoader(host: ModuleLoaderHost, scope: object = globalThis): void {
  const target = scope as { __ModuleLoader__?: ModuleLoaderTarget }
  if (target.__ModuleLoader__ !== undefined) return
  target.__ModuleLoader__ = host.target
}
