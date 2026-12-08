/**
 * T-611 — 盒内贴底的 hook（`ResizeObserver` 盯内容层）。
 *
 * 与旧实现的差别只有一条，但是全部差别：
 *
 * | | 旧（`execution-process-block.tsx` / `content-renderer.tsx` 两处） | 新 |
 * |---|---|---|
 * | 触发 | `useEffect(..., [children])` —— 引用没变就不跑 | `ResizeObserver` 盯**内容层**，几何一变就跑 |
 * | 判用户走了 | `距离 < 24`（长高时必假） | `decideStickAfterScroll`（长高 ≠ 用户上滚） |
 *
 * 为什么盯**内容层**而不是滚动容器：滚动容器的 `clientHeight` 被 `maxHeight` 钉死，
 * 内容长高时它一个像素都不动 —— 盯它等于没盯。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import {
  decideStickAfterScroll,
  resolveStickTarget,
  type StickGeometry
} from './stick-to-bottom-decision'

export interface UseStickToBottomOptions {
  /** 关闭时（比如盒子没封顶 / 已定格）彻底不参与，不留监听。 */
  enabled: boolean
  /**
   * 回归「跟随」的边沿。值从 false 变 true（新一轮执行开始）时复位成跟随 ——
   * 老口径「每轮自动跟」（单据 §六 待拍板 1 的现行行为），保持不变。
   */
  restart?: unknown
}

function readGeometry(element: HTMLElement): StickGeometry {
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight
  }
}

export function useStickToBottom<T extends HTMLElement = HTMLDivElement>({
  enabled,
  restart
}: UseStickToBottomOptions): {
  ref: RefObject<T | null>
  onScroll: () => void
} {
  const ref = useRef<T>(null)
  const stickingRef = useRef(true)
  const previousRef = useRef<StickGeometry | null>(null)
  const scrollToBottomRef = useRef<() => void>(() => {})

  // 新一轮执行：复位成跟随，并清掉上一轮留下的几何。
  useLayoutEffect(() => {
    stickingRef.current = true
    previousRef.current = null
  }, [restart])

  const scrollToBottom = useCallback(() => {
    const el = ref.current
    if (!el) return
    const target = resolveStickTarget(readGeometry(el))
    // 已经是物理底就别写 —— 写了会派发 scroll，白跑一轮。
    if (Math.abs(el.scrollTop - target) < 1) return
    el.scrollTop = target
  }, [])
  scrollToBottomRef.current = scrollToBottom

  // 几何一变就贴 —— 这是本单的全部要点。
  //
  // **为什么盯子元素而不是滚动容器**：容器的 `maxHeight` 一挂上，`clientHeight` 就被钉死了，
  // 内容再长容器一个像素都不动 —— 盯容器等于没盯。
  //
  // **为什么是「所有」子元素**：内容盒里是 `processItems.map(...)` 产出的一排平级兄弟节点，
  // 不是单一包装层。只盯 `firstElementChild` 的话，后面那几条长高就收不到通知（又一个“跟一段就掉”）。
  // 子节点是流式过程中才挂上的，所以再配一个 `MutationObserver` 在子节点增删时重新挂观察。
  useEffect(() => {
    if (!enabled) return
    const el = ref.current
    if (!el) return

    let resizeObserver: ResizeObserver | null = null
    let mutationObserver: MutationObserver | null = null

    const handleResize = (): void => {
      if (stickingRef.current) scrollToBottomRef.current()
      previousRef.current = readGeometry(el)
    }

    const observeChildren = (): void => {
      resizeObserver?.disconnect()
      resizeObserver = new ResizeObserver(handleResize)
      // 容器本身也要盯：内容从「不足一屏」长到「超过一屏」时，变的是容器高度。
      resizeObserver.observe(el)
      for (const child of Array.from(el.children)) resizeObserver.observe(child)
    }

    observeChildren()
    mutationObserver = new MutationObserver(observeChildren)
    mutationObserver.observe(el, { childList: true, subtree: true })

    // 挂载即贴一次 —— 盒子刚展开时内容已经长好了，不补这一次会停在开头。
    scrollToBottomRef.current()
    previousRef.current = readGeometry(el)

    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [enabled])

  const onScroll = useCallback(() => {
    const el = ref.current
    if (!el) return
    const current = readGeometry(el)
    stickingRef.current = decideStickAfterScroll({
      sticking: stickingRef.current,
      previous: previousRef.current,
      current
    })
    previousRef.current = current
  }, [])

  return { ref, onScroll }
}
