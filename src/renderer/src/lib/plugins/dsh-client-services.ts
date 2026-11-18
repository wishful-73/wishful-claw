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
  /** `ctx.inject(names, cb)`：服务齐了才回调；返回可撤的 dispose（cordis 语义）。 */
  inject: (names: readonly string[], callback: (scope: Record<string, unknown>) => unknown) => () => void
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
      const scope: Record<string, unknown> = {}
      for (const name of names) {
        const value = options.resolve(name)
        // 缺一个就整段不回调 —— 这是 cordis 的语义：插件自己会判断「装了没有」。
        if (value === undefined) return (): void => undefined
        scope[name] = value
      }
      const dispose = asDispose(callback(scope))
      if (dispose !== null) options.trackDisposable(dispose)
      return dispose ?? ((): void => undefined)
    }
  }
}

/* ── remote：只给形状，不给假数据 ───────────────────────────────────────── */

export interface DshRemoteFailure {
  ok: false
  code: string
  message: string
}

/**
 * `ctx.remote` 的最小面。
 *
 * 市场插件只用 `remote.credentials` 的 `describe / set / unset`（凭据面板），
 * 以及 `remote.skills` 是否存在（存在才把 skills 那一栏画出来）。我们没有 dsh 那套
 * 类型化 RPC，所以**每个调用都如实回 `unsupported`** —— 面板会说「查不到」，
 * 而不是显示一片空凭据装作查过了。
 */
export function createDshRemoteStub(): Record<string, unknown> {
  const unsupported = (what: string): Promise<DshRemoteFailure> =>
    Promise.resolve({
      ok: false,
      code: 'unsupported',
      message: `这个壳还没接 dsh 的 remote 通道，${what} 暂时不可用`
    })

  return {
    credentials: {
      describe: () => unsupported('读取凭据'),
      set: () => unsupported('保存凭据'),
      unset: () => unsupported('删除凭据')
    },

    /**
     * dsh 的 `ctx.remote.$mount(contribution)` —— 把 host 半注册的 Remote 方法
     * 挂成 `ctx.remote.<namespace>.<method>`。
     *
     * 我们**抛错，而不是返回一个空 disposer**（T-393 刀 2）。
     * 静默成功会让插件以为挂上了，真正的炸点跑到第一次调用里，用户看到的是
     * 「装完了什么都没发生」—— `client-resume-button` 就是这么消失的。
     * 抛出去以后 `client-host` 会把这条收进扩展的 error，面板上看得见。
     */
    $mount: (contribution: unknown): Promise<() => Promise<void>> => {
      const packageName = readStringish(contribution, 'package')
      const namespace = firstDescriptorNamespace(contribution)
      const who = namespace || packageName || '这个插件'
      return Promise.reject(
        new Error(
          `需要 dsh 宿主服务「${who}」，当前壳没有：它要的 host 半依赖 dsh 运行时` +
            '（typert-protocol / agents / llm），我们不接。插件已装上，但这一半用不了。'
        )
      )
    }
  }
}

/** 从 `{ package }` 这类声明里取一个非空字符串。 */
function readStringish(value: unknown, key: string): string {
  if (!value || typeof value !== 'object') return ''
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === 'string' && raw.trim() ? raw.trim() : ''
}

/** `{ descriptors: [{ namespace }] }` 里的第一个命名空间。 */
function firstDescriptorNamespace(contribution: unknown): string {
  if (!contribution || typeof contribution !== 'object') return ''
  const descriptors = (contribution as Record<string, unknown>).descriptors
  if (!Array.isArray(descriptors) || descriptors.length === 0) return ''
  const first = descriptors[0]
  if (!first || typeof first !== 'object') return ''
  const namespace = (first as Record<string, unknown>).namespace
  return typeof namespace === 'string' ? namespace.trim() : ''
}
