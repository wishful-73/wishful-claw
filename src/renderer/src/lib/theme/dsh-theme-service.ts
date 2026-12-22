/**
 * T-430 —— dsh 的 `theme` 客户端**服务**（我们以前只做了它的座位）。
 *
 * 两件事要分清：
 *
 * - **座位**（T-383，`lib/theme/runtime.ts`）：插件用 `ctx.theme.overrideTokens(source, tokens)`
 *   往基线配色上盖一层 token。这个我们早就有。
 * - **服务**（本文件）：插件用 `ctx.theme.getTheme()` 读**当前生效主题**、`setTheme(id)` 写偏好，
 *   并 `ctx.on('theme/change')` 跟变化。这个我们一直没有 —— `dshmarket` 的 client 半恰好只用这个面
 *   （`client.js:22864`），所以市场界面一打开就是 `ctx.theme.getTheme is not a function`。
 *
 * 形状照官方 `packages/client/ui-theme/src/client/index.ts` 抄，不发明：
 * `ThemeSnapshot { preference, fontSize, active, themes, revision }`、
 * `ThemeDefinition { id, colorScheme, tokens }`、内置 `light` / `dark` 两个空 token 的主题。
 *
 * 与本仓口径怎么对齐：
 * - `preference` ⇄ `settings.theme`（`light | dark | system`，同一套三值）；
 * - `active` ⇄ `settings.themePreset` + `resolveThemeVars()` 的产物（覆盖层已折叠进 tokens）；
 * - `revision` 我们自己单调自增，三处变化都算：偏好/预设变化、覆盖层变化、系统配色翻转（`system` 时）。
 *
 * 读设置走注入的 {@link DshThemePort} 而不是直接 import store：
 * 服务本体要能进单测，而 store 会拖进整张渲染层依赖图。
 *
 * 只在第一次被要时挂监听 —— 没人用主题服务就不该有人按帧重算快照。
 */

import {
  APP_THEME_PRESETS,
  composePresetVars,
  DEFAULT_APP_THEME_ACCENT,
  DEFAULT_APP_THEME_PRESET,
  isAppThemeAccent,
  isAppThemePreset,
  type AppThemeAccent,
  type AppThemeMode,
  type AppThemePreset
} from '@renderer/lib/theme-presets'
import { emitDshClientEvent } from '@renderer/lib/extensions/client-events'
import { overrideTokens as runtimeOverrideTokens, resolveThemeVars, subscribe as subscribeOverrides } from './runtime'

/** dsh 的三值偏好；`system` 是偏好，不是可注册的主题 id。 */
export type DshThemePreference = 'light' | 'dark' | 'system'

/** 一个可选主题：id + 它建在哪个基线配色上 + 别名层 token 覆盖。 */
export interface DshThemeDefinition {
  readonly id: string
  readonly colorScheme: AppThemeMode
  readonly tokens: Readonly<Record<string, string>>
}

/** 每次变化都整份发出去的不可变快照。 */
export interface DshThemeSnapshot {
  readonly preference: DshThemePreference
  /** 正文内容字号（px）。dsh 有独立设置项，我们暂时没有 → 固定默认值，不编造用户偏好。 */
  readonly fontSize: number
  readonly active: DshThemeDefinition
  readonly themes: readonly DshThemeDefinition[]
  readonly revision: number
}

/** 我们递给插件的 `ctx.theme`（服务面 + 座位面在同一对象上，两份状态不能各活一份）。 */
export interface DshThemeService {
  getTheme(): DshThemeSnapshot
  setTheme(id: string): void
  overrideTokens(source: string, tokens: Record<string, unknown>): unknown
  /** dsh 用它给设置页列出可覆盖的 token；市场不调，先如实返回空表。 */
  exportInspectTokens(): readonly unknown[]
}

/**
 * 主题服务的应用层端口：偏好怎么读、怎么写、系统配色怎么听。
 *
 * 生产实现见 `dsh-theme-settings-port.ts`（接 settings-store）；测试里给假端口。
 */
export interface DshThemePort {
  readPreference(): unknown
  readPreset(): unknown
  readAccent(): unknown
  write(patch: { theme?: DshThemePreference; themePreset?: AppThemePreset }): void
  /** 订阅偏好/预设变化，返回取消订阅函数。 */
  subscribe(listener: () => void): () => void
  /** 系统当前是不是深色。 */
  prefersDark(): boolean
  /** 订阅系统配色翻转，返回取消订阅函数。 */
  onSystemSchemeChange(listener: () => void): () => void
}

/** dsh `DEFAULT_FONT_SIZE` 的口径是 14px；我们没有字号设置项，先对齐这个默认值。 */
export const DEFAULT_CONTENT_FONT_SIZE = 14

const BUILTIN_THEMES: readonly DshThemeDefinition[] = Object.freeze([
  Object.freeze({ id: 'light', colorScheme: 'light' as const, tokens: Object.freeze({}) }),
  Object.freeze({ id: 'dark', colorScheme: 'dark' as const, tokens: Object.freeze({}) })
])

const THEME_PREFERENCES: readonly DshThemePreference[] = ['light', 'dark', 'system']

export function isThemePreference(value: unknown): value is DshThemePreference {
  return typeof value === 'string' && (THEME_PREFERENCES as readonly string[]).includes(value)
}

/** 预设中性层 + accent 层在某配色下的完整 token 表（含覆盖层折叠）。 */
function tokensOf(
  preset: AppThemePreset,
  accent: AppThemeAccent,
  mode: AppThemeMode
): Record<string, string> {
  return resolveThemeVars(composePresetVars(preset, accent, mode), mode)
}

export function createDshThemeService(port: DshThemePort): DshThemeService {
  let revision = 0
  let started = false
  /** 覆盖层每变一次也涨一格 —— `themes` 缓存靠它失效。 */
  let overrideEpoch = 0
  let themesCache: { key: string; themes: readonly DshThemeDefinition[] } | null = null
  /**
   * 整份快照的缓存。
   *
   * 不是为了省算力 —— 是为了引用稳定：dsh 插件普遍这么用
   * `useSyncExternalStore(cb => ctx.on('theme/change', cb), () => ctx.theme.getTheme())`，
   * 而 useSyncExternalStore 判“变没变”靠的是快照引用是否相等。每次调用都新建对象，
   * React 就认定每帧都在变 → 无限重渲染 → `Maximum update depth exceeded`（T-435 真机踩过）。
   * 只要 revision / mode / preset / 覆盖层这一组输入没动，就必须返回同一个对象。
   */
  let snapshotCache: { key: string; value: DshThemeSnapshot } | null = null

  const readPreference = (): DshThemePreference => {
    const value = port.readPreference()
    return isThemePreference(value) ? value : 'system'
  }

  const readPreset = (): AppThemePreset => {
    const value = port.readPreset()
    return isAppThemePreset(value) ? value : DEFAULT_APP_THEME_PRESET
  }

  const readAccent = (): AppThemeAccent => {
    const value = port.readAccent()
    return isAppThemeAccent(value) ? value : DEFAULT_APP_THEME_ACCENT
  }

  /** `system` 走系统配色；其余原样。 */
  const resolveMode = (preference: DshThemePreference): AppThemeMode =>
    preference === 'system' ? (port.prefersDark() ? 'dark' : 'light') : preference

  const snapshot = (): DshThemeSnapshot => {
    const preference = readPreference()
    const mode = resolveMode(preference)
    const preset = readPreset()
    const accent = readAccent()
    const cacheKey = `${revision}|${mode}|${preset}|${accent}|${overrideEpoch}`
    if (snapshotCache !== null && snapshotCache.key === cacheKey) return snapshotCache.value
    if (themesCache === null || themesCache.key !== cacheKey) {
      themesCache = {
        key: cacheKey,
        themes: [
          ...BUILTIN_THEMES,
          ...APP_THEME_PRESETS.map((definition) => ({
            id: definition.id,
            colorScheme: mode,
            tokens: tokensOf(definition.id, accent, mode)
          }))
        ]
      }
    }
    const value: DshThemeSnapshot = {
      preference,
      fontSize: DEFAULT_CONTENT_FONT_SIZE,
      active: { id: preset, colorScheme: mode, tokens: tokensOf(preset, accent, mode) },
      themes: themesCache.themes,
      revision
    }
    snapshotCache = { key: cacheKey, value }
    return value
  }

  /** 任何一处变化：涨 revision、让缓存失效、把新快照发出去。 */
  const bump = (): void => {
    revision += 1
    themesCache = null
    snapshotCache = null
    emitDshClientEvent('theme/change', snapshot())
  }

  const ensureStarted = (): void => {
    if (started) return
    started = true
    port.subscribe(bump)
    subscribeOverrides(() => {
      overrideEpoch += 1
      bump()
    })
    port.onSystemSchemeChange(() => {
      // 只有 `system` 偏好才受这次翻转影响；固定 light/dark 时快照不变，不该白涨 revision。
      if (readPreference() === 'system') bump()
    })
  }

  return {
    getTheme: (): DshThemeSnapshot => {
      ensureStarted()
      return snapshot()
    },
    setTheme: (id: string): void => {
      if (isThemePreference(id)) {
        port.write({ theme: id })
        return
      }
      if (isAppThemePreset(id)) {
        port.write({ themePreset: id })
        return
      }
      throw new Error(
        `theme.setTheme 不认识的主题 id：「${id}」。` +
          `内置偏好是 light / dark / system，配色预设有 ${APP_THEME_PRESETS.map((item) => item.id).join(' / ')}。`
      )
    },
    overrideTokens: (source: string, tokens: Record<string, unknown>): unknown => {
      ensureStarted()
      // guard 已经把 source 换成插件 id，token 名也已校验 `--` 前缀；这里只收窄类型。
      return runtimeOverrideTokens(source, tokens as Parameters<typeof runtimeOverrideTokens>[1])
    },
    exportInspectTokens: (): readonly unknown[] => []
  }
}
