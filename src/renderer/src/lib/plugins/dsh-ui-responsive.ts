/**
 * T-626-106：`uiResponsive` 服务 —— `useMediaQuery(query)` 与 `useMobile()` 两个标准钩子。
 *
 * 上游 `packages/client/ui-responsive/src/client/index.ts`（`super(ctx,'uiResponsive')`）把这两个
 * 钩子挂进 `provideRoot` 的 props；`isMobileDevice()` 在上游 `ui-primitives/src/client/focus.ts`：
 * UA 认 `Android` / `iPhone` / `iPad` / `iPod`，外加 `MacIntel` + 多点触控（iPadOS 的桌面 UA）；
 * **Windows 触屏电脑一律 false，与窗口宽度无关**；首结果整页缓存。
 *
 * 我们的实现照抄这条判据（不依赖宽度，不改口径）。`matchMedia` 在 headless / 没装它时：
 * 不崩，`useMediaQuery` 老实报 `false`（写一句 warn 说明没有 matchMedia）。
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react'

export interface DshUiResponsiveInput {
  /** 默认 `globalThis.matchMedia`（没有就是 undefined）。 */
  matchMedia?: (query: string) => MediaQueryList
  /** 默认按上游 `isMobileDevice` 的 UA 判据。 */
  isMobileDevice?: () => boolean
}

export interface DshUiResponsiveService {
  useMediaQuery(query: string): boolean
  useMobile(): boolean
}

interface MediaQuerySource {
  matches(): boolean
  subscribe(listener: () => void): () => void
}

const MOBILE_UA = /Android|iPhone|iPad|iPod/i

/** 上游 `isMobileDevice()` 的同一判据（首结果缓存）。 */
export function detectDshMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  if (MOBILE_UA.test(navigator.userAgent)) return true
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1
}

let cachedDefaultMobile: boolean | null = null
function defaultIsMobile(): boolean {
  if (cachedDefaultMobile === null) cachedDefaultMobile = detectDshMobileDevice()
  return cachedDefaultMobile
}

export function createDshUiResponsive(input: DshUiResponsiveInput = {}): DshUiResponsiveService {
  const matchMedia =
    input.matchMedia ??
    (typeof globalThis.matchMedia === 'function' ? (query: string) => globalThis.matchMedia(query) : undefined)
  const isMobileDevice = input.isMobileDevice ?? defaultIsMobile
  const sources = new Map<string, MediaQuerySource>()
  let warned = false

  const sourceOf = (query: string): MediaQuerySource => {
    const existing = sources.get(query)
    if (existing !== undefined) return existing
    if (matchMedia === undefined) {
      if (!warned) {
        warned = true
        console.warn('[uiResponsive] 当前环境没有 matchMedia：useMediaQuery 一律报 false')
      }
      const none: MediaQuerySource = { matches: () => false, subscribe: () => () => undefined }
      sources.set(query, none)
      return none
    }
    const mql = matchMedia(query)
    const source: MediaQuerySource = {
      matches: () => mql.matches,
      subscribe(listener) {
        mql.addEventListener('change', listener)
        return () => mql.removeEventListener('change', listener)
      }
    }
    sources.set(query, source)
    return source
  }

  return {
    useMediaQuery(query: string): boolean {
      const source = useMemo(() => sourceOf(query), [query])
      const subscribe = useCallback(
        (listener: () => void) => source.subscribe(listener),
        [source]
      )
      return useSyncExternalStore(subscribe, source.matches, source.matches)
    },

    useMobile(): boolean {
      // 与上游一致：看设备，不看窗口宽度；同一次渲染里结果是稳定布尔。
      return useMemo(() => isMobileDevice(), [isMobileDevice])
    }
  }
}
