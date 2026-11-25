/**
 * T-463：dsh 的 `configForms` 客户端服务 —— 只做插件真会用的那一面。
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
 * ## 形状照官方，数据面接我们自己的 locale
 *
 * 官方那颗 `ConfigForms`（`@deepseek-ai/dsh-client-ui-settings`）的 `get(entryId)` **从不返回
 * undefined**，而是按命名空间现造一个 controller；controller 的 `value` 来自 `remote.settings.describe()`。
 * 我们不做那套 settings RPC（见 T-463 §六），只把插件实测用到的四个成员给足：
 *
 * ```js
 * form.subscribe(fn) / form.getSnapshot()      // 快照 = { value: { preference } }
 * await form.set('preference', id)             // → boolean
 * await form.unset('preference')               // → boolean
 * ```
 *
 * `locale` 的 `preference` 只有 `system` / `zh` / `en` 三种取值（dsh 内置语言就是这两个，
 * 我们的 `sharedDshLocale()` 也只认这两个）。选具体语言就真的切过去，插件自己的字典跟着变；
 * 选「跟随系统」不动当前语言 —— 我们的 locale 服务启动时本来就是按 `navigator.language` 判的。
 *
 * **其它命名空间给惰性空表单**：`value` 是 undefined、`set`/`unset` 一律 `false`、`subscribe` 是空订阅。
 * 不抛、不编造配置项 —— 降级但不炸，这是「缺什么如实缺」的下限。
 */

/** 快照形状与官方 controller 同形：`{ value?: { preference } }`。 */
export interface DshConfigFormSnapshot {
  value?: Record<string, unknown>
}

export interface DshConfigForm {
  namespace: string
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DshConfigFormSnapshot
  set: (key: string, value: unknown) => Promise<boolean>
  unset: (key: string) => Promise<boolean>
}

export interface DshConfigFormsService {
  get: (namespace: string) => DshConfigForm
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

/**
 * 一个命名空间的表单。
 *
 * `locale` 单独一条路（`localeForm`），其余全走 `inertForm` —— 分开写是为了让「这里真的能写」
 * 和「这里只是不炸」在代码上就是两件事，将来补第二个命名空间时不会误判。
 */
export function createDshConfigForms(locale: DshConfigFormsLocale): DshConfigFormsService {
  const forms = new Map<string, DshConfigForm>()

  const localeForm = (): DshConfigForm => {
    /** 用户选过的偏好；没选过 / 选过「跟随系统」都是 `system`。 */
    let preference: string = SYSTEM
    const listeners = new Set<() => void>()
    const snapshot = (): DshConfigFormSnapshot => ({ value: { [PREFERENCE_KEY]: preference } })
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
      getSnapshot: snapshot,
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

  const inertForm = (namespace: string): DshConfigForm => ({
    namespace,
    subscribe: () => () => undefined,
    getSnapshot: () => ({}),
    set: async () => false,
    unset: async () => false
  })

  return {
    get: (namespace) => {
      const existing = forms.get(namespace)
      if (existing !== undefined) return existing
      const form = namespace === 'locale' ? localeForm() : inertForm(namespace)
      forms.set(namespace, form)
      return form
    }
  }
}
