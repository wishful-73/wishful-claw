/**
 * T-383 刀 1 — 主题 presenter：唯一往 DOM 写主题变量的地方。
 *
 * 为什么单独一层：现在写变量的地方有两处（主窗 `ThemeRuntimeSync`、弹窗 `theme-sync`），
 * 各自算出结果各自写，于是同一个主题在两个窗口里可能不一致，也没法统一撤。
 * presenter 负责三件事，多一件都不做：
 *
 * 1. **写变量**：把解析好的 token 逐个写到 root 上；
 * 2. **记账**：记住自己写过哪些 key，下一轮把「这轮不再出现」的 key 撤掉
 *    （不盲删全部已知 key —— 那样会误伤别人写的 `--app-background` 之类）；
 * 3. **元数据**：维护 `color-scheme` 与一个自建的 `<meta name="theme-color">`，`dispose` 时一并撤。
 */

import type { AppThemeMode } from '../theme-presets/types'

/** presenter 只需要 root 的这两个能力，便于测试注入假对象。 */
export interface ThemeStyleTarget {
  style: {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
}

export interface ThemePresenterOptions {
  /** 用来创建 `<meta name="theme-color">`；不传则不管理 meta。 */
  ownerDocument?: Document
  /** 取哪个 token 当浏览器主题色，默认 `--background`。 */
  themeColorToken?: string
}

export interface ThemePresenter {
  apply(vars: Record<string, string>, mode: AppThemeMode): void
  /** 撤掉自己写过的全部变量与元数据节点。 */
  dispose(): void
  /** 当前写着的 key（诊断/测试用）。 */
  getAppliedKeys(): string[]
}

const META_MARKER = 'data-wc-theme-meta'

/** meta theme-color 只接受浏览器能直接解析的颜色写法，其余跳过。 */
function isPlainColor(value: string): boolean {
  const v = value.trim().toLowerCase()
  if (!v) return false
  if (v.startsWith('#')) return true
  if (v.startsWith('rgb')) return true
  if (v.startsWith('hsl')) return true
  return false
}

export function createThemePresenter(
  root: ThemeStyleTarget,
  options: ThemePresenterOptions = {}
): ThemePresenter {
  const themeColorToken = options.themeColorToken ?? '--background'
  let applied = new Set<string>()
  let meta: HTMLMetaElement | null = null

  function ensureMeta(): HTMLMetaElement | null {
    const doc = options.ownerDocument
    if (!doc) return null
    if (meta && meta.isConnected) return meta
    const existing = doc.querySelector<HTMLMetaElement>(`meta[${META_MARKER}]`)
    if (existing) {
      meta = existing
      return meta
    }
    const created = doc.createElement('meta')
    created.setAttribute('name', 'theme-color')
    created.setAttribute(META_MARKER, '')
    doc.head.appendChild(created)
    meta = created
    return meta
  }

  function apply(vars: Record<string, string>, mode: AppThemeMode): void {
    const next = new Set(Object.keys(vars))

    // 先撤「这轮不再出现」的，再写新的 —— 顺序反过来会出现「刚写就被删」
    for (const key of applied) {
      if (!next.has(key)) root.style.removeProperty(key)
    }
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, value)
    }
    applied = next

    root.style.setProperty('color-scheme', mode)

    const metaEl = ensureMeta()
    if (metaEl) {
      const color = vars[themeColorToken]
      if (color && isPlainColor(color)) {
        metaEl.setAttribute('content', color.trim())
      }
    }
  }

  function dispose(): void {
    for (const key of applied) root.style.removeProperty(key)
    applied = new Set()
    root.style.removeProperty('color-scheme')
    if (meta && meta.isConnected) meta.remove()
    meta = null
  }

  return {
    apply,
    dispose,
    getAppliedKeys: () => Array.from(applied)
  }
}
