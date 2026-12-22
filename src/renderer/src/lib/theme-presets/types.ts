// ITheme type stub for xterm
export interface ITheme { [key: string]: unknown }

export type AppThemeMode = 'light' | 'dark'
export type AppThemePreset = 'mulberry' | 'studio' | 'graphite' | 'ocean' | 'forest' | 'dawn'
export type AppThemeAccent =
  | 'neutral'
  | 'violet'
  | 'blue'
  | 'green'
  | 'amber'
  | 'orange'
  | 'coral'
  | 'rose'
export type SshTerminalThemePreset = AppThemePreset

export type ThemeCssVars = Record<`--${string}`, string>

export type ThemePreviewPalette = {
  rail: string
  canvas: string
  card: string
  accent: string
  accentSoft: string
  text: string
}

/** 预设自身负责的中性层预览；accent / accentSoft 由强调色 seed 合成。 */
export type ThemePresetPreview = Omit<ThemePreviewPalette, 'accent' | 'accentSoft'>

export type SshChromePalette = {
  libraryFrameStart: string
  libraryFrameEnd: string
  libraryBorder: string
  libraryText: string
  connectFrame: string
  connectBorder: string
  connectText: string
  terminalFrame: string
  terminalBorder: string
  terminalText: string
  canvas: string
  canvasSubtle: string
  terminalCanvas: string
  panel: string
  panelStrong: string
  panelBorder: string
  surface: string
  surfaceStrong: string
  text: string
  muted: string
  accent: string
  accentSoft: string
  accentContrast: string
  success: string
  successSoft: string
  warning: string
  warningSoft: string
  danger: string
  dangerSoft: string
  badge: string
  libraryPill: string
  libraryPillActive: string
  libraryPillText: string
  libraryPillActiveText: string
  connectPill: string
  connectPillActive: string
  connectPillText: string
  connectPillActiveText: string
  terminalPill: string
  terminalPillActive: string
  terminalPillText: string
  terminalPillActiveText: string
}

/** 预设 ssh 调色板里不再写死强调色三项，改由 accent 合成。 */
export type ThemePresetSshPalette = Omit<SshChromePalette, 'accent' | 'accentSoft' | 'accentContrast'>

export type ThemePresetDefinition = {
  id: AppThemePreset
  labelKey: string
  descriptionKey: string
  preview: Record<AppThemeMode, ThemePresetPreview>
  cssVars: Record<AppThemeMode, ThemeCssVars>
  terminal: Record<AppThemeMode, ITheme>
  ssh: Record<AppThemeMode, ThemePresetSshPalette>
}
