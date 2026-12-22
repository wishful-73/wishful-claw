import type { ITheme } from './theme-presets/types'
import type {
  AppThemeAccent,
  AppThemeMode,
  AppThemePreset,
  SshTerminalThemePreset,
  SshChromePalette,
  ThemeCssVars,
  ThemePreviewPalette,
  ThemePresetDefinition,
  ThemePresetPreview
} from './theme-presets/types'
import { mulberryPreset } from './theme-presets/mulberry'
import { studioPreset } from './theme-presets/studio'
import { graphitePreset } from './theme-presets/graphite'
import { oceanPreset } from './theme-presets/ocean'
import { forestPreset } from './theme-presets/forest'
import { dawnPreset } from './theme-presets/dawn'
import {
  APP_THEME_ACCENTS,
  APP_THEME_ACCENT_IDS,
  DEFAULT_APP_THEME_ACCENT,
  getAccentPalette,
  getThemeAccentDefinition,
  isAppThemeAccent,
  resolveAccentVars,
  withAlpha,
  type ThemeAccentDefinition,
  type ThemeAccentPalette
} from './theme-presets/accent'

export type {
  AppThemeAccent,
  AppThemeMode,
  AppThemePreset,
  SshTerminalThemePreset,
  SshChromePalette,
  ThemeCssVars,
  ThemePresetDefinition,
  ThemePreviewPalette,
  ThemePresetPreview,
  ThemeAccentDefinition,
  ThemeAccentPalette
}

export const DEFAULT_APP_THEME_PRESET: AppThemePreset = 'studio'
export const DEFAULT_SSH_TERMINAL_THEME_PRESET: SshTerminalThemePreset = DEFAULT_APP_THEME_PRESET

export {
  APP_THEME_ACCENTS,
  APP_THEME_ACCENT_IDS,
  DEFAULT_APP_THEME_ACCENT,
  getAccentPalette,
  getThemeAccentDefinition,
  isAppThemeAccent
}

const PRESET_DEFINITIONS: Record<AppThemePreset, ThemePresetDefinition> = {
  mulberry: mulberryPreset,
  studio: studioPreset,
  graphite: graphitePreset,
  ocean: oceanPreset,
  forest: forestPreset,
  dawn: dawnPreset,
}

const APP_THEME_PRESET_IDS: AppThemePreset[] = [
  'mulberry',
  'studio',
  'graphite',
  'ocean',
  'forest',
  'dawn'
]

export const APP_THEME_PRESETS = APP_THEME_PRESET_IDS.map((id) => PRESET_DEFINITIONS[id])
const ALL_THEME_CSS_VAR_KEYS = Array.from(
  new Set([
    ...APP_THEME_PRESETS.flatMap((preset) =>
      Object.values(preset.cssVars).flatMap((vars) => Object.keys(vars))
    ),
    ...APP_THEME_ACCENT_IDS.flatMap((accent) =>
      (['light', 'dark'] as const).flatMap((mode) => Object.keys(resolveAccentVars(accent, mode)))
    )
  ])
)

export function isAppThemePreset(value: unknown): value is AppThemePreset {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(PRESET_DEFINITIONS, value)
  )
}

export function resolveAppThemeMode(value?: string | null): AppThemeMode {
  return value === 'light' ? 'light' : 'dark'
}

export function getThemePresetDefinition(preset: AppThemePreset): ThemePresetDefinition {
  return PRESET_DEFINITIONS[preset] ?? PRESET_DEFINITIONS[DEFAULT_APP_THEME_PRESET]
}

function normalizeAccent(accent: AppThemeAccent | null | undefined): AppThemeAccent {
  return isAppThemeAccent(accent) ? accent : DEFAULT_APP_THEME_ACCENT
}

/** 预设中性层 + accent 层 = 完整 CSS 变量表。插件覆盖层还会在这之上再叠。 */
export function composePresetVars(
  preset: AppThemePreset,
  accent: AppThemeAccent,
  mode: AppThemeMode
): ThemeCssVars {
  const resolvedAccent = normalizeAccent(accent)
  const definition = getThemePresetDefinition(preset)
  return {
    ...(definition.cssVars[mode] ?? {}),
    ...resolveAccentVars(resolvedAccent, mode)
  }
}

/** 设置页预设卡用：中性层来自预设，accent / accentSoft 来自当前强调色。 */
export function getPresetPreview(
  preset: AppThemePreset,
  accent: AppThemeAccent,
  mode: AppThemeMode
): ThemePreviewPalette {
  const base = getThemePresetDefinition(preset).preview[mode]
  const palette = getAccentPalette(normalizeAccent(accent), mode)
  return {
    ...base,
    accent: palette.primary,
    accentSoft: palette.accent
  }
}

/** 预设卡的三色点：明暗两档 primary + accent 的第三个图表色。 */
export function getAccentSwatches(accent: AppThemeAccent): [string, string, string] {
  const resolved = normalizeAccent(accent)
  const light = getAccentPalette(resolved, 'light')
  const dark = getAccentPalette(resolved, 'dark')
  return [light.primary, dark.primary, light.charts[2]]
}

const terminalThemeCache = new Map<string, ITheme>()

/**
 * 终端 16 色不跟 accent（ANSI 语义色是独立调色板），只 cursor / selection 跟。
 * 结果按 key 缓存：调用方把它塞进 effect 依赖，每次新建对象会反复触发重建。
 */
export function getTerminalTheme(
  preset: AppThemePreset,
  mode: AppThemeMode,
  accent: AppThemeAccent = DEFAULT_APP_THEME_ACCENT
): ITheme {
  const resolvedAccent = normalizeAccent(accent)
  const key = `${preset}|${mode}|${resolvedAccent}`
  const cached = terminalThemeCache.get(key)
  if (cached) return cached
  const base = getThemePresetDefinition(preset).terminal[mode]
  const palette = getAccentPalette(resolvedAccent, mode)
  const composed: ITheme = {
    ...base,
    cursor: palette.primary,
    cursorAccent: base.background,
    selectionBackground: withAlpha(palette.primary, mode === 'light' ? 0.18 : 0.22)
  }
  terminalThemeCache.set(key, composed)
  return composed
}

export function applyThemePresetCssVars(
  root: HTMLElement,
  preset: AppThemePreset,
  mode: AppThemeMode,
  accent: AppThemeAccent = DEFAULT_APP_THEME_ACCENT
): void {
  const cssVars = composePresetVars(preset, accent, mode)
  for (const key of ALL_THEME_CSS_VAR_KEYS) {
    root.style.removeProperty(key)
  }
  for (const [key, value] of Object.entries(cssVars)) {
    root.style.setProperty(key, value)
  }
}
