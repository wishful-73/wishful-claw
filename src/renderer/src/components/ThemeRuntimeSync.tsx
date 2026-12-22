import { useEffect, useState } from 'react'
import { useTheme } from 'next-themes'
import {
  composePresetVars,
  DEFAULT_APP_THEME_ACCENT,
  isAppThemeAccent,
  resolveAppThemeMode
} from '@renderer/lib/theme-presets'
import { createThemePresenter } from '@renderer/lib/theme/presenter'
import { resolveThemeVars, subscribe } from '@renderer/lib/theme/runtime'
import { publishOverrides } from '@renderer/lib/theme/override-bridge'
import { useSettingsStore } from '@renderer/stores/settings-store'

/**
 * T-383 刀 2 — 主窗主题同步改走 `theme/runtime` + `theme/presenter`。
 *
 * 与改前的差别只有「值从哪来」：
 * - 改前：`applyThemePresetCssVars(root, preset, mode)` 直接用预设值写 DOM；
 * - 改后：预设值当基线，过一遍 `resolveThemeVars`（并入 override 层），再交给 presenter 写。
 *
 * 没有 override 时两者逐值相同，所以本刀**不该改变任何视觉**。
 * 外观三项（`--app-background` / 字体 / 字号）仍由本组件自己管，不进 presenter ——
 * 它们不是主题 token，混进去会在切预设时被误当 token 撤掉。
 */
export function ThemeRuntimeSync(): null {
  const theme = useSettingsStore((s) => s.theme)
  const themePreset = useSettingsStore((s) => s.themePreset)
  const storedAccent = useSettingsStore((s) => s.themeAccent)
  const themeAccent = isAppThemeAccent(storedAccent) ? storedAccent : DEFAULT_APP_THEME_ACCENT
  const backgroundColor = useSettingsStore((s) => s.backgroundColor)
  const fontFamily = useSettingsStore((s) => s.fontFamily)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const { theme: activeTheme, resolvedTheme, setTheme } = useTheme()

  // presenter 只创建一次；卸载时连同它写过的变量与 meta 一起撤
  const [presenter] = useState(() =>
    createThemePresenter(document.documentElement, { ownerDocument: document })
  )
  useEffect(() => () => presenter.dispose(), [presenter])

  // override 层变了就重放一遍（插件改皮肤走这条路，不重启壳）；
  // 同时把最新覆盖推给共享存储，弹出窗靠它跟上（主窗是唯一写者）。
  const [overrideVersion, setOverrideVersion] = useState(0)
  useEffect(
    () =>
      subscribe(() => {
        publishOverrides()
        setOverrideVersion((v) => v + 1)
      }),
    []
  )

  // Sync theme mode to next-themes
  useEffect(() => {
    if (theme !== activeTheme) {
      setTheme(theme)
    }
  }, [activeTheme, setTheme, theme])

  // Apply theme preset CSS vars + appearance settings
  useEffect(() => {
    const root = document.documentElement
    const mode = resolveAppThemeMode(resolvedTheme)
    const base = composePresetVars(themePreset, themeAccent, mode)

    presenter.apply(resolveThemeVars(base, mode), mode)
    root.dataset.themePreset = themePreset
    root.dataset.themeAccent = themeAccent

    if (backgroundColor && backgroundColor.trim()) {
      root.style.setProperty('--app-background', backgroundColor.trim())
    } else {
      root.style.removeProperty('--app-background')
    }

    if (fontFamily && fontFamily.trim()) {
      root.style.setProperty('--app-font-family', fontFamily.trim())
    } else {
      root.style.removeProperty('--app-font-family')
    }

    if (typeof fontSize === 'number' && Number.isFinite(fontSize)) {
      root.style.setProperty('--app-font-size', `${fontSize}px`)
    } else {
      root.style.removeProperty('--app-font-size')
    }
  }, [backgroundColor, fontFamily, fontSize, overrideVersion, presenter, resolvedTheme, themeAccent, themePreset])

  return null
}
