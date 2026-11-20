/**
 * T-391 刀 2：市场插件 `inject` 里那几项服务的最小实现。
 *
 * ## 清单从哪里来（不是猜的）
 *
 * `dsh-agent-plugins-market@0.15.3` 的浏览器半顶部写着：
 *
 * ```js
 * const inject = ['slots', 'locale', 'remote', 'remote.credentials']
 * ```
 *
 * 它 `apply` 里真正碰到的只有三处：
 *
 * ```js
 * ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-agent-plugins: dictionaries')
 * const t = ctx.locale.bind(NS)              // t('epTitle') 这种
 * credentialApi(ctx.remote.credentials)      // describe / set / unset
 * ```
 *
 * 所以这一刀只做 `locale` / `effect` / `remote` 三件 —— 不做 cordis 的服务图，
 * 也不假装支持 `provide`。半瓶子服务比没有服务更难查，缺什么就如实停在缺的状态。
 *
 * ## 为什么 locale 要自己实现而不是接我们的 i18n
 *
 * 我们的 i18n 是**编译期字典**（key 写死在代码里），插件的字典是**运行期注册**的
 * （`register(ns, { zh, en })` 随时可加）。这两种东西没有共同形状，硬接只会让插件
 * 拿不到自己的 key。所以单独一份运行期注册表，语义照 dsh：命名空间 + 回退链 +
 * `{name}` 占位替换。
 */

/** dsh 的语言集合只有这两个内置（`LOCALE_IDS`）。 */
export type DshLocaleId = 'zh' | 'en'

export type DshLocaleDict = Record<string, string>

/** `t('key')` / `t('key', { name: 'x' })` —— 与 dsh 的 `Translate` 同形。 */
export type DshTranslate = (key: string, params?: Record<string, unknown>) => string

export interface DshLocaleSnapshot {
  active: DshLocaleId
  locales: ReadonlyArray<{ id: DshLocaleId; label: string }>
  revision: number
}

export interface DshLocaleService {
  /** `register(ns, { zh, en })` 或 `register(ns, 'zh', dict)`；返回撤消函数。 */
  register: (
    ns: string,
    a: string | DshLocaleDict | Record<string, DshLocaleDict>,
    b?: DshLocaleDict
  ) => () => void
  /** 同一命名空间重复 bind 拿到**同一个**函数（插件常把它塞进 memo 依赖）。 */
  bind: (ns: string) => DshTranslate
  getSnapshot: () => DshLocaleSnapshot
  subscribe: (listener: () => void) => () => void
  setLocale: (id: DshLocaleId) => void
}

/** dsh 里所有包共用这个命名空间做兜底查找。 */
const COMMON_NS = 'common'

function detectLocale(): DshLocaleId {
  if (typeof navigator === 'undefined') return 'zh'
  return /^zh/i.test(navigator.language ?? '') ? 'zh' : 'en'
}

/** 回退链：中文缺键时看英文，英文缺键就到此为止（与 dsh 一致）。 */
function fallbackChain(id: DshLocaleId): DshLocaleId[] {
  return id === 'zh' ? ['zh', 'en'] : ['en']
}

export function createDshLocale(initial?: DshLocaleId): DshLocaleService {
  /** ns → locale → dict */
  const dicts = new Map<string, Map<DshLocaleId, DshLocaleDict>>()
  const bound = new Map<string, DshTranslate>()
  const listeners = new Set<() => void>()
  let snapshot: DshLocaleSnapshot = {
    active: initial ?? detectLocale(),
    locales: [
      { id: 'zh', label: '中文' },
      { id: 'en', label: 'English' }
    ],
    revision: 0
  }

  const publish = (active: DshLocaleId): void => {
    snapshot = { ...snapshot, active, revision: snapshot.revision + 1 }
    for (const listener of [...listeners]) listener()
  }

  const lookup = (ns: string, key: string, chain: DshLocaleId[]): string | undefined => {
    const locales = dicts.get(ns)
    if (locales === undefined) return undefined
    for (const id of chain) {
      const value = locales.get(id)?.[key]
      if (value !== undefined) return value
    }
    return undefined
  }

  const translate = (ns: string, key: string, params?: Record<string, unknown>): string => {
    const chain = fallbackChain(snapshot.active)
    const template =
      lookup(ns, key, chain) ??
      (ns === COMMON_NS ? undefined : lookup(COMMON_NS, key, chain)) ??
      key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match
    )
  }

  return {
    register(ns, a, b) {
      const byLocale = new Map<DshLocaleId, DshLocaleDict>()
      if (typeof a === 'string') {
        byLocale.set(a as DshLocaleId, b ?? {})
      } else if (b !== undefined) {
        // 老签名 `register(ns, locale, dict)` 走到这里时 a 是字典，b 是字典 —— 只可能三参，
        // 上面那个分支已经接住了，这里防御一下把 a 当当前语言。
        byLocale.set(snapshot.active, a as DshLocaleDict)
      } else {
        for (const [id, dict] of Object.entries(a as Record<string, DshLocaleDict>)) {
          byLocale.set(id as DshLocaleId, dict)
        }
      }
      const existing = dicts.get(ns)
      if (existing === undefined) dicts.set(ns, byLocale)
      else for (const [id, dict] of byLocale) existing.set(id, { ...existing.get(id), ...dict })

      return () => {
        const bucket = dicts.get(ns)
        if (bucket === undefined) return
        for (const id of byLocale.keys()) bucket.delete(id)
        if (bucket.size === 0) dicts.delete(ns)
      }
    },

    bind(ns) {
      const cached = bound.get(ns)
      if (cached !== undefined) return cached
      const t: DshTranslate = (key, params) => translate(ns, key, params)
      bound.set(ns, t)
      return t
    },

    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setLocale(id) {
      if (id === snapshot.active) return
      publish(id)
    }
  }
}

/* ── effect / inject 这两个生命周期动词 ─────────────────────────────────── */

export interface DshLifecycleSeat {
  /** `ctx.effect(fn, label?)`：当场执行，返回值（函数或 `{dispose}`）记账。 */
  effect: (fn: () => unknown, label?: string) => () => void
  /** `ctx.inject(names, cb)`：服务齐了才回调；返回 cordis 的 fiber 形状（可调 + `.dispose()`）。 */
  inject: (
    names: readonly string[],
    callback: (scope: Record<string, unknown>) => unknown
  ) => DshInjectFiber
}

/**
 * `ctx.inject(names, cb)` 的返回值。
 *
 * cordis 里它是个 **Fiber**（撤的是 `fiber.dispose()`，而且是异步的），不是 disposer 本身：
 *
 * ```js
 * // dsh-composer-plus/client.js:13393
 * // ctx.inject returns a Cordis fiber, not a disposer.
 * const fiber = ctx.inject(deps, setup)
 * return [() => fiber.dispose()]
 * ```
 *
 * 而我们自己的记账（`trackDisposable`）和旧调用方收的是 `() => void`。所以做成
 * 「**可调用 + 带 `dispose`**」：当函数调 = 当场撤（我们的旧语义），调 `.dispose()` = 同样的事但返回 Promise。
 * 只给函数会让插件 `fiber.dispose is not a function` 整个判失败（T-451）。
 */
export interface DshInjectFiber {
  (): void
  dispose: () => Promise<void>
}

/**
 * 造生命周期座位。
 *
 * `effect` 只是「跑一次 + 记账」：cordis 的 fiber 语义（服务热替换时重跑）我们没有，
 * 插件下载市场列表这类一次性副作用也不需要它。**如实只做这一层**，多做的部分会在
 * 插件以为能热重载时反过来咬人。
 */
export function createDshLifecycleSeat(options: {
  resolve: (name: string) => unknown
  trackDisposable: (dispose: () => void) => void
  /**
   * 回调参数整形。cordis 里 `ctx.inject(names, cb)` 的 cb 收到的是 **ctx 本身**（动词都在，
   * 只是保证 names 就位），不是服务字典。宿主用这个钩子把字典换成一个完整门面；
   * 不给就退化成字典（老行为，只适合用不到 `ctx.effect` 的插件）。
   */
  composeScope?: (
    scope: Record<string, unknown>,
    names: readonly string[]
  ) => Record<string, unknown>
  /**
   * 服务表变化通知（T-435）。给了以后，`ctx.inject(names, cb)` 在缺服务时**不是白等**：
   * 等其它插件 `provide` 上来再回调。cordis 的语义就是活的依赖图（`reflect.notify`），
   * 市场插件那一串 `ctx.inject(['settingsScope'], …)` 靠的就是「晚到的服务也要能把我叫醒」。
   */
  onServiceChange?: (retry: () => void) => () => void
}): DshLifecycleSeat {
  const asDispose = (value: unknown): (() => void) | null => {
    if (typeof value === 'function') return value as () => void
    if (value !== null && typeof value === 'object') {
      const candidate = (value as { dispose?: unknown }).dispose
      if (typeof candidate === 'function') return (): void => void candidate.call(value)
    }
    return null
  }

  return {
    effect(fn) {
      const dispose = asDispose(fn())
      if (dispose === null) return (): void => undefined
      options.trackDisposable(dispose)
      return dispose
    },

    inject(names, callback) {
      /** 已回调过就不再回调：cordis 的 fiber 会在服务热替换时重跑，我们只保证首次就位。 */
      let inner: (() => void) | null = null
      let stopped = false
      const attempt = (): void => {
        if (stopped || inner !== null) return
        const scope: Record<string, unknown> = {}
        for (const name of names) {
          const value = options.resolve(name)
          // 缺一个就整段不回调 —— 这是 cordis 的语义：插件自己会判断「装了没有」。
          if (value === undefined) return
          scope[name] = value
        }
        const dispose = asDispose(callback(options.composeScope?.(scope, names) ?? scope))
        if (dispose !== null) options.trackDisposable(dispose)
        inner = dispose ?? ((): void => undefined)
      }
      attempt()
      // T-435：没齐就挂着，等别人 `provide` 上来（宿主没给订阅钩子时退化成「不唤醒」）。
      const off = inner === null ? options.onServiceChange?.(attempt) : undefined
      const dispose = (): void => {
        stopped = true
        off?.()
        inner?.()
        inner = null
      }
      // 形状见 `DshInjectFiber`：既能当 disposer 调，也能当 cordis fiber `await fiber.dispose()`。
      return Object.assign(dispose, {
        dispose: (): Promise<void> => {
          dispose()
          return Promise.resolve()
        }
      })
    }
  }
}

/* ── remote ─────────────────────────────────────────────────────────────── */

/**
 * `ctx.remote` 搬家了（T-394 刀 A）。
 *
 * 以前这里是「只给形状」的桩：`$mount` 一律 reject。真的挂载与凭据面现在在
 * `./dsh-remote-service.ts`：`$mount` 会按宿主的 handler 表真挂上 `remote.<ns>.<method>`，
 * 表里没有那条就点名报缺（不再用「需要 dsh 运行时」一句搪塞）。
 */
export interface DshRemoteFailure {
  ok: false
  code: string
  message: string
}
