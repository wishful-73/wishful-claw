/**
 * T-463 / T-507：dsh 的 `configForms` 客户端服务 —— 插件真会用的那一面。
 *
 * ## 为什么要有这个文件
 *
 * dsh 官方的 `@deepseek-ai/dsh-client-locale` 自己写着 `inject = ['slots', 'remote', 'configForms']`
 * 并且 `new LocaleRuntime(ctx, ctx.configForms.get(LOCALE_SETTINGS_NAMESPACE), bootstrap)` ——
 * 也就是说 **`locale` 这一条就是 dsh 的语言设置表单**。第三方插件（`dsh-composer-plus`）借它是正经用法：
 *
 * ```js
 * inject: ['slots', 'sessions', 'locale', 'remote', 'remote.commands', 'configForms'],
 * languageForm: ctx.configForms.get('locale'),
 * ```
 *
 * 我们一直没提供这个服务，服务门面（`client-host.ts` 的 guard）又是「表里没有就拒」，
 * 于是插件一碰 `ctx.configForms` 就被拒 —— 市场把它读成「composer-plus 的设置面板读不到配置」。
 *
 * ## 两条面：按命名空间的表单（`get`）+ 跨命名空间的目录（`describe`）
 *
 * 官方 `ConfigForms`（`@deepseek-ai/dsh-client-ui-settings`）有两张脸：
 *
 * - `get(entryId)` 从不返回 undefined，按命名空间现造 controller；
 * - `describe()` 是**共享镜像的读面**，给跨命名空间的东西用（`settings.section` 卡片、
 *   目录页）。`dsh-connect-trae` 就是靠它 `provider` 那条 `serveRange` 把自己找出来的：
 *
 * ```js
 * served = (forms?.describe().getSnapshot().view?.namespaces ?? [])
 *   .find((entry) => entry.ns === 'trae' || /trae/i.test(entry.ns))
 * const next = served === void 0 ? void 0 : forms.get(served.ns)
 * ```
 *
 * T-507 之前我们只做了 `get`，`describe` 是 undefined —— 而它那句 `forms?.describe()` 的
 * `?.` 只挡 null/undefined，**拿到对象后 `.getSnapshot()` 照样炸**，整张卡片当场中断，
 * 连 `slots.inject('settings.section', …)` 都没跑到。这不是插件写错，是我们少给了一面。
 *
 * ## 数据从哪来：真读宿主
 *
 * `describe()` 的每一条都是宿主官方 `settings.describe({ redactSecrets: true })` 原样搬来的
 * （见宿主 `extension-js/settings-describe`）。**不编条目、不改形状** —— 插件的卡片会拿
 * `entry.schema` 去 `new Schema(json)` 重建 schema，我们顺手加工一遍，它就炸在插件里，
 * 账还算在我们头上。
 *
 * 写走 `mutate()`（路径打补丁），不是 `update()`（merge 一整段）：插件手里是脱敏值，
 * 密钥字段根本不在车上，merge 等于把密钥抹掉。
 *
 * 拿不到宿主通道（单测、宿主没挂 settings）时如实降级：`describe()` 停在 `idle`、
 * `get()` 给 `unavailable` 的表单、写入一律 `false`。**不假装有配置，也不假装没有。**
 */

/** 宿主 `settings.describe` 里一条命名空间的视图（形状照官方 `SettingsNamespaceView`）。 */
export interface DshSettingsNamespaceView {
  ns: string
  autoGenerate?: boolean
  schema?: unknown
  value?: unknown
  base?: unknown
  user?: unknown
  revision?: number
  secrets?: unknown[]
}

/** 宿主 `settings.describe` 的整份答案（形状照官方 `SettingsDescribeView`）。 */
export interface DshSettingsDescribeView {
  namespaces: readonly DshSettingsNamespaceView[]
  writable: boolean
  hasDocument: boolean
}

/** 镜像状态（形状照官方 `SettingsMirrorSnapshot`）。 */
export interface DshConfigFormsMirrorSnapshot {
  /** `ready` 会跨过后续失败重读保持（旧视图继续供着）；`idle` = 没有任何答案。 */
  status: 'idle' | 'loading' | 'ready'
  view: DshSettingsDescribeView | undefined
  error: string | null
}

/** 一次路径改写（形状照官方 `SettingsPathOpView`）。 */
export type DshSettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

/** 宿主侧的 settings 通道。渲染层只有这一个入口，测试里可以替成假的。 */
export interface DshConfigFormsBridge {
  describe: () => Promise<{
    success: boolean
    writable?: boolean
    hasDocument?: boolean
    namespaces?: DshSettingsNamespaceView[]
    error?: string
  }>
  mutate: (input: {
    ns: string
    ops: readonly DshSettingsPathOp[]
    revision?: number
  }) => Promise<{ success: boolean; code?: string | null; error?: string }>
}

/** 跨命名空间的读面（形状照官方 `SettingsDescribeFace` + mirror 的 `load`/`namespace`）。 */
export interface DshSettingsDescribeFace {
  getSnapshot: () => DshConfigFormsMirrorSnapshot
  subscribe: (listener: () => void) => () => void
  ensure: () => Promise<void>
  load: () => Promise<void>
  /** 写入成功后把宿主回的条目折进镜像，省一次线上重读。 */
  acceptView: (view: DshSettingsNamespaceView) => void
  namespace: (ns: string) => DshSettingsNamespaceView | undefined
}

/** 一份表单的快照（形状照官方 `ConfigFormSnapshot`）。 */
export interface DshConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value?: Record<string, unknown>
  base?: unknown
  user?: unknown
  revision?: number
  writable: boolean
}

export interface DshConfigForm {
  namespace: string
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DshConfigFormSnapshot
  set: (key: string, value: unknown) => Promise<boolean>
  unset: (key: string) => Promise<boolean>
  mutate: (ops: readonly DshSettingsPathOp[], expectedRevision?: number) => Promise<boolean>
}

export interface DshConfigFormsService {
  get: (namespace: string) => DshConfigForm
  describe: () => DshSettingsDescribeFace
}

/** 语言表单背后要的那三件事，正好是 `sharedDshLocale()` 的子集。 */
export interface DshConfigFormsLocale {
  getSnapshot: () => { active: 'zh' | 'en' }
  subscribe: (listener: () => void) => () => void
  setLocale: (id: 'zh' | 'en') => void
}

/** `locale` 这一条背后的偏好键。dsh 里语言表单就只有一个字段。 */
const PREFERENCE_KEY = 'preference'

/** 我们认的偏好值：跟随系统 + dsh 内置的两个语言。 */
const SYSTEM = 'system'
const LOCALE_IDS = ['zh', 'en'] as const

const isLocaleId = (value: string): value is (typeof LOCALE_IDS)[number] =>
  (LOCALE_IDS as readonly string[]).includes(value)

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 共享的 describe 镜像：一次一份答案，并发 `load` 折成「在飞的一次 + 一次重跑」。
 *
 * 没有 bridge（单测 / 宿主没挂 settings）时永远停在 `idle` —— `ensure()` 立即结算，
 * 因为**没得读就是没得读**，不能挂成一个永不结束的 await 把插件吊死。
 */
function createDescribeMirror(bridge: DshConfigFormsBridge | undefined): DshSettingsDescribeFace {
  let snapshot: DshConfigFormsMirrorSnapshot = { status: 'idle', view: undefined, error: null }
  const listeners = new Set<() => void>()
  let inFlight: Promise<void> | null = null
  let rerun = false
  /** 诊断只喊一次：插件反复读时别把渲染日志刷满（清屏后第一次失败仍会出现在日志里）。 */
  let reported = false
  const report = (text: string): void => {
    if (reported) return
    reported = true
    console.warn(`[dsh-configForms] ${text}`)
  }

  const publish = (next: DshConfigFormsMirrorSnapshot): void => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  const run = async (): Promise<void> => {
    if (!bridge) return
    if (inFlight) {
      rerun = true
      return inFlight
    }
    if (snapshot.status === 'idle') publish({ status: 'loading', view: snapshot.view, error: snapshot.error })
    inFlight = (async () => {
      try {
        const answer = await bridge.describe()
        if (!answer.success) {
          report(`宿主没给 settings.describe 答案：${answer.error ?? '未知原因'}`)
          publish({
            // 有旧视图就继续供着（`ready` 跨失败保持），没有就退回 `idle` 等下次。
            status: snapshot.view ? 'ready' : 'idle',
            view: snapshot.view,
            error: answer.error ?? '宿主没有回 settings.describe'
          })
        } else {
          publish({
            status: 'ready',
            view: {
              namespaces: answer.namespaces ?? [],
              writable: answer.writable === true,
              hasDocument: answer.hasDocument === true
            },
            error: null
          })
        }
      } catch (error) {
        publish({ status: snapshot.view ? 'ready' : 'idle', view: snapshot.view, error: messageOf(error) })
      } finally {
        inFlight = null
      }
      if (rerun) {
        rerun = false
        await run()
      }
    })()
    return inFlight
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ensure: async () => {
      if (!bridge) return
      if (snapshot.status !== 'idle') return
      await run()
    },
    load: async () => {
      await run()
    },
    acceptView: (view) => {
      const held = snapshot.view
      if (!held) return
      const namespaces = held.namespaces.some((entry) => entry.ns === view.ns)
        ? held.namespaces.map((entry) => (entry.ns === view.ns ? view : entry))
        : [...held.namespaces, view]
      publish({ status: 'ready', view: { ...held, namespaces }, error: null })
    },
    namespace: (ns) => snapshot.view?.namespaces.find((entry) => entry.ns === ns)
  }
}

/**
 * 一个命名空间的表单。
 *
 * `locale` 单独一条路（`localeForm`）：它的真身是我们自己的语言服务，不需要绕宿主。
 * 其余全走 `hostedForm` —— 值从 describe 镜像派生，写走真通道。
 */
export function createDshConfigForms(
  locale: DshConfigFormsLocale,
  bridge?: DshConfigFormsBridge
): DshConfigFormsService {
  const forms = new Map<string, DshConfigForm>()
  const mirror = createDescribeMirror(bridge)
  /** 镜像一变就重算所有已建表单的缓存快照（`getSnapshot` 的引用必须稳定）。 */
  const derived = new Set<() => void>()
  mirror.subscribe(() => {
    for (const refresh of [...derived]) refresh()
  })

  const localeForm = (): DshConfigForm => {
    /** 用户选过的偏好；没选过 / 选过「跟随系统」都是 `system`。 */
    let preference: string = SYSTEM
    const listeners = new Set<() => void>()
    let cached: DshConfigFormSnapshot = {
      status: 'ready',
      value: { [PREFERENCE_KEY]: preference },
      revision: undefined,
      writable: true
    }
    const compute = (): DshConfigFormSnapshot => ({
      status: 'ready',
      value: { [PREFERENCE_KEY]: preference },
      revision: undefined,
      writable: true
    })
    /**
     * 喊一声，但**同一份状态只喊一次**。
     *
     * `set('preference', 'en')` 会同时触发两条路：`locale.setLocale` 自己广播，以及 set 末尾那一下。
     * 不去重的话 React 的 `useSyncExternalStore` 会多跑一轮渲染（还会让「只喊一次」的断言失真）。
     * 而""不做末尾那一下又不行 —— 语言本来就是目标值（`setLocale` 直接 return）时没人广播。
     */
    let lastKey = ''
    const emit = (): void => {
      const key = `${preference}|${locale.getSnapshot().active}`
      if (key === lastKey) return
      lastKey = key
      cached = compute()
      for (const listener of [...listeners]) listener()
    }
    lastKey = `${preference}|${locale.getSnapshot().active}`
    return {
      namespace: 'locale',
      subscribe: (listener) => {
        listeners.add(listener)
        // 语言从别处变了（设置页 / 另一个插件），这里也要喊一声，否则面板显示的是旧值。
        const offLocale = locale.subscribe(emit)
        return () => {
          listeners.delete(listener)
          offLocale()
        }
      },
      getSnapshot: () => cached,
      mutate: async () => false,
      set: async (key, value) => {
        if (key !== PREFERENCE_KEY) return false
        if (typeof value !== 'string') return false
        if (value === SYSTEM) {
          preference = SYSTEM
          emit()
          return true
        }
        if (!isLocaleId(value)) return false
        preference = value
        locale.setLocale(value)
        emit()
        return true
      },
      unset: async (key) => {
        if (key !== PREFERENCE_KEY) return false
        preference = SYSTEM
        emit()
        return true
      }
    }
  }

  const hostedForm = (namespace: string): DshConfigForm => {
    const listeners = new Set<() => void>()
    const compute = (): DshConfigFormSnapshot => {
      const view = mirror.namespace(namespace)
      const held = mirror.getSnapshot()
      if (!view) {
        return {
          // 宿主还在读 → `loading`；读完了还没有这一条 → `unavailable`（如实说没有）。
          status: held.status === 'loading' ? 'loading' : 'unavailable',
          value: undefined,
          base: undefined,
          user: undefined,
          revision: undefined,
          writable: false
        }
      }
      return {
        status: 'ready',
        value: asRecord(view.value),
        base: view.base,
        user: view.user,
        revision: typeof view.revision === 'number' ? view.revision : undefined,
        writable: held.view?.writable === true
      }
    }
    let cached = compute()
    const refresh = (): void => {
      const next = compute()
      // 引用稳定：值没变就交回同一份对象，否则 `useSyncExternalStore` 会无限重渲。
      if (JSON.stringify(next) === JSON.stringify(cached)) return
      cached = next
      for (const listener of [...listeners]) listener()
    }
    derived.add(refresh)
    // 第一次被要时先要一份答案（插件通常在建表单之前就读 describe，所以这里多半是空转）。
    void mirror.ensure()

    const write = async (ops: readonly DshSettingsPathOp[], expectedRevision?: number): Promise<boolean> => {
      if (!bridge) return false
      if (mirror.getSnapshot().view?.writable !== true) return false
      const view = mirror.namespace(namespace)
      // 宿主没服务这个命名空间：不编一个「写成功」。
      if (!view) return false
      const revision = expectedRevision ?? (typeof view.revision === 'number' ? view.revision : undefined)
      try {
        const answer = await bridge.mutate({ ns: namespace, ops, revision })
        // 成功 / 冲突都重读一次：冲突时镜像里是旧 revision，不重读下一次写还会撞。
        await mirror.load()
        return answer.success
      } catch {
        return false
      }
    }

    return {
      namespace,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      getSnapshot: () => cached,
      mutate: write,
      set: async (key, value) => write([{ op: 'set', path: [key], value }]),
      unset: async (key) => write([{ op: 'unset', path: [key] }])
    }
  }

  return {
    get: (namespace) => {
      const existing = forms.get(namespace)
      if (existing !== undefined) return existing
      const form = namespace === 'locale' ? localeForm() : hostedForm(namespace)
      forms.set(namespace, form)
      return form
    },
    describe: () => mirror
  }
}
