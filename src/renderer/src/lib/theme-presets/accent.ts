import type { AppThemeAccent, AppThemeMode, ThemeCssVars } from './types'

/**
 * T-673 阶段二：强调色 seed（借鉴 Octopus 的 8 档，色值用我们自己的）。
 *
 * 只产出「和强调色有关」的 token：`--primary` / `--primary-foreground` / `--ring` /
 * `--accent` / `--accent-foreground` / `--chart-1..5` / `--sidebar-primary*` / `--sidebar-ring`。
 * 背景 / 边框 / 文字仍由六套预设的中性层决定 —— 换 accent 不动中性层。
 *
 * `--primary-foreground` 按对比度 ≥ 4.5 选白或深色：明暗两档的 primary 明度跨度大
 * （浅色主题的 primary 偏深、深色主题的 primary 偏浅），硬编码白字会在深色档糊掉。
 */
export type ThemeAccentPalette = {
  primary: string
  primaryForeground: string
  ring: string
  accent: string
  accentForeground: string
  charts: [string, string, string, string, string]
}

export type ThemeAccentDefinition = {
  id: AppThemeAccent
  labelKey: string
  palettes: Record<AppThemeMode, ThemeAccentPalette>
}

function varsOf(palette: ThemeAccentPalette): ThemeCssVars {
  return {
    '--primary': palette.primary,
    '--primary-foreground': palette.primaryForeground,
    '--ring': palette.ring,
    '--accent': palette.accent,
    '--accent-foreground': palette.accentForeground,
    '--chart-1': palette.charts[0],
    '--chart-2': palette.charts[1],
    '--chart-3': palette.charts[2],
    '--chart-4': palette.charts[3],
    '--chart-5': palette.charts[4],
    '--sidebar-primary': palette.primary,
    '--sidebar-primary-foreground': palette.primaryForeground,
    '--sidebar-ring': palette.ring
  }
}

function accentDefinition(
  id: AppThemeAccent,
  light: ThemeAccentPalette,
  dark: ThemeAccentPalette
): ThemeAccentDefinition {
  return {
    id,
    labelKey: `general.accent.seeds.${id}`,
    palettes: { light, dark }
  }
}

const DEFINITIONS: Record<AppThemeAccent, ThemeAccentDefinition> = {
  neutral: accentDefinition(
    'neutral',
    {
      primary: '#18181b',
      primaryForeground: '#fafafa',
      ring: '#a1a1aa',
      accent: '#ececef',
      accentForeground: '#18181b',
      charts: ['#18181b', '#52525b', '#71717a', '#a1a1aa', '#d4d4d8']
    },
    {
      primary: '#fafafa',
      primaryForeground: '#18181b',
      ring: '#71717a',
      accent: '#303030',
      accentForeground: '#fafafa',
      charts: ['#fafafa', '#d4d4d8', '#a1a1aa', '#71717a', '#52525b']
    }
  ),
  violet: accentDefinition(
    'violet',
    {
      primary: '#6d3fd1',
      primaryForeground: '#f8f5ff',
      ring: '#a78bfa',
      accent: '#ede8ff',
      accentForeground: '#2a1b55',
      charts: ['#6d3fd1', '#916bff', '#4f7cff', '#c084fc', '#f0a35e']
    },
    {
      primary: '#b79cff',
      primaryForeground: '#140a2b',
      ring: '#c4adff',
      accent: '#2b2350',
      accentForeground: '#f4efff',
      charts: ['#b79cff', '#d0bcff', '#7fa4ff', '#e2a8ff', '#f7c58c']
    }
  ),
  blue: accentDefinition(
    'blue',
    {
      primary: '#3558e8',
      primaryForeground: '#f8fbff',
      ring: '#6f84ff',
      accent: '#e4ebff',
      accentForeground: '#22315a',
      charts: ['#3558e8', '#00a3bf', '#f08f61', '#56ae74', '#d7a53f']
    },
    {
      primary: '#79a6ff',
      primaryForeground: '#0b1220',
      ring: '#7aa7ff',
      accent: '#293650',
      accentForeground: '#f5f7ff',
      charts: ['#79a6ff', '#67d6f3', '#f2a272', '#69cf8e', '#ebc15e']
    }
  ),
  green: accentDefinition(
    'green',
    {
      primary: '#237a4d',
      primaryForeground: '#f4fff8',
      ring: '#4fae77',
      accent: '#e1f1e6',
      accentForeground: '#1d3a28',
      charts: ['#2f8b57', '#64b287', '#96c36b', '#dfb35c', '#c77e5c']
    },
    {
      primary: '#6fd39a',
      primaryForeground: '#0b1d13',
      ring: '#88e2af',
      accent: '#1d3025',
      accentForeground: '#effbf3',
      charts: ['#6fd39a', '#98e0a0', '#b9d665', '#f0c275', '#ff9d78']
    }
  ),
  amber: accentDefinition(
    'amber',
    {
      primary: '#9a5f0a',
      primaryForeground: '#fffaf0',
      ring: '#d19a3a',
      accent: '#f7ead0',
      accentForeground: '#4a2f06',
      charts: ['#9a5f0a', '#d99a3a', '#e0b45c', '#b07a4a', '#8f8a6a']
    },
    {
      primary: '#e8b95a',
      primaryForeground: '#1c1405',
      ring: '#f0cd80',
      accent: '#3a2f1c',
      accentForeground: '#fdf3dd',
      charts: ['#e8b95a', '#f5d68f', '#f0a272', '#9fd0a0', '#9ab6f0']
    }
  ),
  orange: accentDefinition(
    'orange',
    {
      primary: '#bd531c',
      primaryForeground: '#fffaf7',
      ring: '#e99568',
      accent: '#f9e5da',
      accentForeground: '#5f3824',
      charts: ['#ca6a33', '#ff9a63', '#d79c52', '#b49068', '#8f6464']
    },
    {
      primary: '#ffb27d',
      primaryForeground: '#341a0e',
      ring: '#ffbf90',
      accent: '#3f291c',
      accentForeground: '#fff4eb',
      charts: ['#ffb27d', '#ffd8a8', '#f3c66b', '#d6a07e', '#ff9b8b']
    }
  ),
  coral: accentDefinition(
    'coral',
    {
      primary: '#c5443c',
      primaryForeground: '#fff7f6',
      ring: '#ef8179',
      accent: '#fbe3e0',
      accentForeground: '#5c211d',
      charts: ['#c5443c', '#ef8179', '#e8a25c', '#d68bb0', '#8f9fd6']
    },
    {
      primary: '#ff938b',
      primaryForeground: '#2a1210',
      ring: '#ffb0a8',
      accent: '#3b211f',
      accentForeground: '#fff0ee',
      charts: ['#ff938b', '#ffb5ad', '#f3c66b', '#e3a5cf', '#9fb6f0']
    }
  ),
  rose: accentDefinition(
    'rose',
    {
      primary: '#be2f63',
      primaryForeground: '#fff5f8',
      ring: '#e27ea2',
      accent: '#fbe4ed',
      accentForeground: '#5c1f36',
      charts: ['#be2f63', '#e27ea2', '#c88bd6', '#e69a5c', '#7f9fd0']
    },
    {
      primary: '#ff9dba',
      primaryForeground: '#2a0f1a',
      ring: '#ffb7cc',
      accent: '#3c1f2a',
      accentForeground: '#fff0f5',
      charts: ['#ff9dba', '#ffc0d2', '#d8a8e0', '#f0b47b', '#9fb8f0']
    }
  )
}

export const APP_THEME_ACCENT_IDS: AppThemeAccent[] = [
  'neutral',
  'violet',
  'blue',
  'green',
  'amber',
  'orange',
  'coral',
  'rose'
]

export const APP_THEME_ACCENTS: ThemeAccentDefinition[] = APP_THEME_ACCENT_IDS.map(
  (id) => DEFINITIONS[id]
)

/** 默认强调色：对应「远航蓝」预设原本的蓝色 primary。 */
export const DEFAULT_APP_THEME_ACCENT: AppThemeAccent = 'blue'

export function isAppThemeAccent(value: unknown): value is AppThemeAccent {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(DEFINITIONS, value)
  )
}

export function getThemeAccentDefinition(accent: AppThemeAccent): ThemeAccentDefinition {
  return DEFINITIONS[accent] ?? DEFINITIONS[DEFAULT_APP_THEME_ACCENT]
}

export function getAccentPalette(accent: AppThemeAccent, mode: AppThemeMode): ThemeAccentPalette {
  return getThemeAccentDefinition(accent).palettes[mode]
}

export function resolveAccentVars(accent: AppThemeAccent, mode: AppThemeMode): ThemeCssVars {
  return varsOf(getAccentPalette(accent, mode))
}

/** `#rrggbb` 转 `rgba(r, g, b, alpha)`；不认识的写法原样返回，交给 CSS 兜底。 */
export function withAlpha(color: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (!match) return color
  const hex = match[1]
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
