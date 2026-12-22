/**
 * Theme synchronizer for popup windows (clipboard, launcher, file-search).
 *
 * T-383 刀 3：应用路径改走 `theme/runtime` + `theme/presenter`，与主窗同一套解析逻辑。
 * 差别在于**覆盖层的来源**：弹窗是独立 webview，拿不到主窗内存里的插件覆盖，
 * 所以启动时从共享存储 hydrate 一次，并在 `storage` 事件上继续跟随
 * （见 `theme/override-bridge.ts`；单写者在主窗）。
 *
 * 保留 `settings:get`：预设与明暗只能从设置里来，这是唯一来源；
 * 本刀不引入「从主窗拿整份快照」的新通道 —— 那是另一刀的事。
 */

import {
  composePresetVars,
  DEFAULT_APP_THEME_ACCENT,
  DEFAULT_APP_THEME_PRESET,
  isAppThemeAccent,
  isAppThemePreset,
  type AppThemeAccent,
  type AppThemeMode,
  type AppThemePreset
} from './theme-presets'
import { createThemePresenter, type ThemePresenter } from './theme/presenter'
import { resolveThemeVars } from './theme/runtime'
import { hydrateOverrides, watchOverrides } from './theme/override-bridge'

interface PersistedSettings {
  theme?: string
  themePreset?: string
  themeAccent?: string
  backgroundColor?: string
  fontFamily?: string
  fontSize?: number
}

/**
 * Read theme-related fields from the main process settings store.
 *
 * The IPC returns a Zustand persist object: { state: { ... }, version: N }
 * We need to extract fields from .state.
 */
async function readThemeSettings(): Promise<PersistedSettings> {
  try {
    const raw = await window.api.invoke<unknown>('settings:get', 'wishfulclaw-settings')
    if (!raw) return {}

    // Zustand persist format: { state: { ... }, version: N }
    let state: Record<string, unknown> | null = null
    if (typeof raw === 'object' && raw !== null) {
      const obj = raw as Record<string, unknown>
      if (obj.state && typeof obj.state === 'object') {
        state = obj.state as Record<string, unknown>
      } else {
        // Maybe the caller returned state directly
        state = obj
      }
    }

    if (!state) return {}

    return {
      theme: typeof state.theme === 'string' ? state.theme : undefined,
      themePreset: typeof state.themePreset === 'string' ? state.themePreset : undefined,
      themeAccent: typeof state.themeAccent === 'string' ? state.themeAccent : undefined,
      backgroundColor: typeof state.backgroundColor === 'string' ? state.backgroundColor : undefined,
      fontFamily: typeof state.fontFamily === 'string' ? state.fontFamily : undefined,
      fontSize: typeof state.fontSize === 'number' ? state.fontSize : undefined
    }
  } catch {
    // ignore — fall through to defaults
  }
  return {}
}

/** Resolve 'light' | 'dark' | 'system' to a concrete AppThemeMode. */
function resolveMode(theme: string | undefined): AppThemeMode {
  const raw = theme ?? 'system'
  if (raw === 'light') return 'light'
  if (raw === 'dark') return 'dark'
  // system
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

// presenter 在模块作用域单例：多次 apply 必须共用同一份记账，
// 否则每次新建都会忘掉上一轮写过哪些 key，旧变量就撤不掉。
let presenter: ThemePresenter | null = null
let lastPreset: AppThemePreset = DEFAULT_APP_THEME_PRESET
let lastAccent: AppThemeAccent = DEFAULT_APP_THEME_ACCENT
let lastMode: AppThemeMode = 'dark'
let watching = false

function applyResolvedTheme(): void {
  const root = document.documentElement
  const base = composePresetVars(lastPreset, lastAccent, lastMode)

  if (!presenter) {
    presenter = createThemePresenter(root, { ownerDocument: document })
  }
  presenter.apply(resolveThemeVars(base, lastMode), lastMode)
  root.dataset.themePreset = lastPreset
  root.dataset.themeAccent = lastAccent
}

/**
 * Fetch theme settings from the main process and apply them to the document root.
 * Call this before rendering the popup React app to avoid a flash of wrong theme.
 */
export async function syncThemeFromSettings(): Promise<void> {
  const settings = await readThemeSettings()

  lastMode = resolveMode(settings.theme)
  lastPreset = isAppThemePreset(settings.themePreset)
    ? settings.themePreset
    : DEFAULT_APP_THEME_PRESET
  lastAccent = isAppThemeAccent(settings.themeAccent)
    ? settings.themeAccent
    : DEFAULT_APP_THEME_ACCENT

  // Apply dark/light class (same as next-themes attribute="class")
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(lastMode)

  // 先并入主窗镜像过来的覆盖层，再统一写 DOM
  hydrateOverrides()
  applyResolvedTheme()

  if (!watching) {
    watching = true
    watchOverrides(() => applyResolvedTheme())
  }

  // Apply appearance overrides
  if (settings.backgroundColor && settings.backgroundColor.trim()) {
    root.style.setProperty('--app-background', settings.backgroundColor.trim())
  }
  if (settings.fontFamily && settings.fontFamily.trim()) {
    root.style.setProperty('--app-font-family', settings.fontFamily.trim())
  }
  if (typeof settings.fontSize === 'number' && Number.isFinite(settings.fontSize)) {
    root.style.setProperty('--app-font-size', `${settings.fontSize}px`)
  }
}
