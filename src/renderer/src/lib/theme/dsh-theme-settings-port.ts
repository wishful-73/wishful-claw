/**
 * T-430 —— `theme` 服务的应用层端口：把 settings-store 与系统配色包成
 * {@link DshThemePort}，让服务本体（`dsh-theme-service.ts`）保持无 store 依赖。
 *
 * 为什么不把 store 直接写进服务里：服务要进单测，而 store 会拖进 ipcClient、
 * messagepack、整张渲染层别名图 —— 一个纯逻辑文件不该为此被绑住。
 */

import { useSettingsStore } from '@renderer/stores/settings-store'
import { createDshThemeService, type DshThemePort, type DshThemeService } from './dsh-theme-service'

/** `prefers-color-scheme` 探测；非浏览器环境按深色算（与 `resolveAppThemeMode` 默认一致）。 */
function prefersDarkNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function createSettingsThemePort(): DshThemePort {
  return {
    readPreference: () => useSettingsStore.getState().theme,
    readPreset: () => useSettingsStore.getState().themePreset,
    readAccent: () => useSettingsStore.getState().themeAccent,
    write: (patch) => useSettingsStore.getState().updateSettings(patch),
    subscribe: (listener) =>
      useSettingsStore.subscribe((state, previous) => {
        if (
          state.theme === previous.theme &&
          state.themePreset === previous.themePreset &&
          state.themeAccent === previous.themeAccent
        ) {
          return
        }
        listener()
      }),
    prefersDark: prefersDarkNow,
    onSystemSchemeChange: (listener) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return (): void => undefined
      }
      const media = window.matchMedia('(prefers-color-scheme: dark)')
      media.addEventListener?.('change', listener)
      return (): void => media.removeEventListener?.('change', listener)
    }
  }
}

/** 渲染层唯一的 theme 服务：所有插件共享同一份 revision 与同一组监听。 */
let shared: DshThemeService | null = null

export function sharedDshTheme(): DshThemeService {
  if (shared === null) shared = createDshThemeService(createSettingsThemePort())
  return shared
}

/** 仅供测试：丢掉单例，下一条判据从干净状态起。 */
export function resetDshThemeServiceForTests(): void {
  shared = null
}
