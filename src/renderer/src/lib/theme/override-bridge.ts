/**
 * T-383 刀 3 — 覆盖层的跨窗口镜像。
 *
 * 问题：剪贴板 / 快速搜索 / launcher 三个弹出窗是**独立 webview**，
 * 各自一份 JS 实例，主窗里插件改的 token 传不过去。于是「装了皮肤，弹出窗还是旧颜色」。
 *
 * 做法（不新增任何 Rust 侧通道）：主窗把覆盖层写进 `localStorage`，弹窗启动时读一次，
 * 并在 `storage` 事件上继续跟随。同一 Tauri 应用的所有窗口共用同一 origin，
 * 所以不需要 IPC —— 但 `storage` 事件是否跨 webview 传播取决于 WebView2 行为，
 * 因此**读一次是保底**，实时跟随是加分：即使事件不来，重开弹窗也一定拿到最新。
 *
 * 单写者原则：只有主窗写（`publishOverrides`），弹窗只读（`hydrateOverrides` + `watchOverrides`）。
 * 两边都写会互相触发、来回抖动，而弹窗本来也没有权力改主题。
 */

import { getAllOverrides, replaceAllOverrides, type ThemeSource, type ThemeTokenSet } from './runtime'

export const OVERRIDE_STORAGE_KEY = 'wishful-claw:theme-overrides'

interface StoredOverrides {
  version: 1
  layers: Array<{ source: ThemeSource; tokens: ThemeTokenSet }>
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function serialize(): string {
  const payload: StoredOverrides = { version: 1, layers: getAllOverrides() }
  return JSON.stringify(payload)
}

/** 主窗：把当前覆盖层写进共享存储。内容没变就不写（避免无意义的 storage 事件）。 */
export function publishOverrides(): void {
  const storage = getStorage()
  if (!storage) return
  const next = serialize()
  if (storage.getItem(OVERRIDE_STORAGE_KEY) === next) return
  try {
    storage.setItem(OVERRIDE_STORAGE_KEY, next)
  } catch {
    // 配额满 / 隐私模式：镜像失败不该影响主窗自身的主题
  }
}

/** 弹窗：把共享存储里的覆盖层整组搬到本地运行时。读不到就保持空（等价于无覆盖）。 */
export function hydrateOverrides(): void {
  const storage = getStorage()
  if (!storage) return
  const raw = storage.getItem(OVERRIDE_STORAGE_KEY)
  if (!raw) {
    replaceAllOverrides([])
    return
  }
  try {
    const parsed = JSON.parse(raw) as StoredOverrides
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.layers)) {
      replaceAllOverrides([])
      return
    }
    replaceAllOverrides(parsed.layers)
  } catch {
    replaceAllOverrides([])
  }
}

/**
 * 弹窗：监听其它窗口对本 key 的改写。
 * 返回取消监听的函数（弹窗一般常驻，可以不调，但约定要有）。
 */
export function watchOverrides(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const handler = (event: StorageEvent): void => {
    // `key === null` 是别的窗口调了 clear()
    if (event.key !== null && event.key !== OVERRIDE_STORAGE_KEY) return
    hydrateOverrides()
    onChange()
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}
