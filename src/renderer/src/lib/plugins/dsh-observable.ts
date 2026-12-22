/**
 * T-626-101..107：dsh 服务面共用的两件小东西。
 *
 * - `createDshStore`：`ObservableSnapshot<T>` 的最小实现（上游用 `@deepseek-ai/dsh-client-store`
 *   的 `createSnapshotStore`，语义相同：`getSnapshot` / `subscribe` / `set`，值不变不通知）。
 * - `createSnapshotSelectorHook`：上游 `SnapshotSelectorHook<T>` 的写法 ——
 *   `<S>(selector, equality?) => S`，引用稳定、可按 `equality` 记忆。
 *
 * 单独成文件是为了让每个服务模块（resources / contextMenus / layout / uiSession …）
 * 都能引它，而不用把 `dsh-client-runtime` 那整张图拖进来（单测只 bundle 需要的模块）。
 */

import { useRef, useSyncExternalStore } from 'react'

/** 只读 observable 快照（上游 `ObservableSnapshot<T>` / `HostObservable<T>`）。 */
export interface DshObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface DshStore<T> extends DshObservableSnapshot<T> {
  set(value: T): void
}

/** 值没变（`Object.is`）就不通知 —— dsh 的 UI 依赖这一点免得每帧重渲染。 */
export function createDshStore<T>(initial: T): DshStore<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(value: T) {
      if (Object.is(value, snapshot)) return
      snapshot = value
      for (const listener of [...listeners]) listener()
    }
  }
}

/** 上游 `SnapshotSelectorHook<T>`：选择器本身是 hook，组件里当 `useXxx(s => …)` 用。 */
export type DshSnapshotSelectorHook<S> = <T>(
  selector: (state: S) => T,
  equality?: (a: T, b: T) => boolean
) => T

/**
 * 造一个 `<S>(selector, equality?) => S` 选择器钩子。
 *
 * 缓存键是「快照对象身份 + 选择器函数身份」：同一帧里 `useSyncExternalStore` 会反复
 * 调 `getSnapshot`，不缓存就是每次新对象 → React 报「getSnapshot should be cached」。
 * 快照换了而选择结果按 `equality` 相等时，沿用旧引用（上游语义）。
 */
export function createSnapshotSelectorHook<S>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => S
): DshSnapshotSelectorHook<S> {
  return function useDshSnapshotSelector<T>(
    selector: (state: S) => T,
    equality?: (a: T, b: T) => boolean
  ): T {
    const cache = useRef<{ state: S; selector: (state: S) => T; slice: T } | null>(null)
    const read = (): T => {
      const state = getSnapshot()
      const prev = cache.current
      if (prev !== null && prev.state === state && prev.selector === selector) return prev.slice
      const slice = selector(state)
      if (prev !== null && equality !== undefined && equality(prev.slice, slice)) {
        cache.current = { state, selector, slice: prev.slice }
        return prev.slice
      }
      cache.current = { state, selector, slice }
      return slice
    }
    return useSyncExternalStore(subscribe, read, read)
  }
}
