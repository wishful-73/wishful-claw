// 500 行豁免（2026-10-28，行数以实际为准）：单一滚动 hook：虚拟列表区间计算、跟随底部、程序化滚动守卫与流式增量补位共享同一份 ref 与阈值表，拆开会把「何时该滚」的判定散到多个文件，排查抖动类问题将无从下手。
// 豁免依据：AGENTS.md 大文件拆分 第 5 条第 2 类（高度内聚的 store / hook）。

import * as React from 'react'
import { flushSync } from 'react-dom'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useChatStore } from '@renderer/stores/chat-store'
import {
  type MessageListRow,
  areStringSetsEqual,
  getDistanceToBottom,
  AUTO_SCROLL_BOTTOM_THRESHOLD,
  INITIAL_TAIL_RENDER_COUNT,
  PROGRAMMATIC_SCROLL_GUARD_MS,
  STREAMING_AUTO_SCROLL_BOTTOM_THRESHOLD,
  USER_LOCATOR_HIGHLIGHT_MS,
  VIRTUAL_ROW_ESTIMATED_HEIGHT,
  VIRTUAL_ROW_OVERSCAN,
} from './utils'
import type { UnifiedMessage } from '@renderer/lib/api/types'
import type { AssistantReplyRailItem as RailItem } from './utils'
import { createJumpToAssistantMessage, applySuggestedPrompt as applySuggestedPromptImpl } from './scroll-utils'
import { AssistantReplyRailItem } from './utils'
// T-566：旧的 scroll-watermark / scroll-collapse-gate 已整份删除（自动回收系统）。
// 现在跟随只有一个纯函数模块，判据与理由见 scroll-follow.ts 文件头。
// 2026-10-29 崩溃修复的 clampScrollTop 也搬过去了（它原本在 scroll-watermark 里）。
import { isLayoutClamp, resolveFollowTarget, shouldStayPinned } from './scroll-follow'
// T-648：底部预留高度改成可设置（默认值在 `scroll-follow.ts`，0 = 贴真底）。
import { useSettingsStore } from '@renderer/stores/settings-store'
import { AUTO_COLLAPSE_SETTLE_MS, subscribeAutoCollapse } from './auto-collapse-signal'
// T-624：吸顶副本的两条判据（到顶时机 / 行身份）抽成纯函数，理由见该文件头。
import { findPinnedRowIndex, shouldShowPinnedTurnOverlay } from './pinned-turn-overlay'

export interface MessageListScrollInput {
  activeSessionId: string | null
  messages: UnifiedMessage[]
  rows: MessageListRow[]
  hasLoadOlderRow: boolean
  loadedRangeStart: number
  streamingMessageId: string | null
  pinnedMessageId: string | null
  isSessionOutputting: boolean
  canSessionTriggerStreamingAutoScroll: boolean
  pendingAskUserQuestion: ReturnType<typeof import('./utils').findPendingAskUserQuestion>
  assistantRailItems: RailItem[]
  assistantRailItemById: Map<string, RailItem>
  measuredMessageHeightsRef: React.RefObject<Map<string, number>>
  setAssistantRailMeasureVersion: React.Dispatch<React.SetStateAction<number>>
}

export interface MessageListScrollOutput {
  listRef: React.RefObject<HTMLDivElement | null>
  containerRef: React.RefObject<HTMLDivElement | null>
  virtualContentRef: React.RefObject<HTMLDivElement | null>
  rowVirtualizer: ReturnType<typeof useVirtualizer>
  isAtBottom: boolean
  isLoadingOlderMessages: boolean
  isPinnedTurnOverlayVisible: boolean
  /** R-10.2: 执行中内容高度水位线——min-height 补齐，widget 收缩时高度只增不减。
   *  直写 DOM，不经 state，故不在这里回传。 */
  activeAssistantRailMessageIds: Set<string>
  /** T-583：流式期间内容区底部的预留高度（px）。0 = 贴真底（执行结束后）。 */
  bottomReserve: number
  highlightedMessageId: string | null
  handleListScroll: () => void
  scrollToBottom: () => void
  handleJumpToPinnedMessage: () => void
  handleJumpToAssistantMessage: (item: AssistantReplyRailItem) => Promise<void>
  loadOlderMessages: (preserveResidentHistory?: boolean) => Promise<number>
  requestAssistantRailSync: () => void
  applySuggestedPrompt: (prompt: string) => void
}

export function useMessageListScroll(input: MessageListScrollInput): MessageListScrollOutput {
  const {
    activeSessionId,
    messages,
    rows,
    hasLoadOlderRow,
    loadedRangeStart,
    streamingMessageId,
    pinnedMessageId,
    isSessionOutputting,
    canSessionTriggerStreamingAutoScroll,
    pendingAskUserQuestion,
    assistantRailItems,
    assistantRailItemById,
    measuredMessageHeightsRef,
    setAssistantRailMeasureVersion,
  } = input

  const virtualRowCount = rows.length + (hasLoadOlderRow ? 1 : 0)

  // ── Refs ────────────────────────────────────────────────────────
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const virtualContentRef = React.useRef<HTMLDivElement | null>(null)
  const renderedSessionIdRef = React.useRef<string | null>(activeSessionId)
  const pendingInitialScrollSessionIdRef = React.useRef<string | null>(activeSessionId)
  if (renderedSessionIdRef.current !== activeSessionId) {
    renderedSessionIdRef.current = activeSessionId
    pendingInitialScrollSessionIdRef.current = activeSessionId
  }
  const autoScrollModeRef = React.useRef<'off' | 'stream' | 'user'>('off')
  const initialTailReleaseFrameRef = React.useRef<number | null>(null)
  const scheduledAssistantRailSyncRef = React.useRef<number | null>(null)
  const highlightedMessageTimerRef = React.useRef<number | null>(null)
  const programmaticScrollUntilRef = React.useRef(0)
  const wasSessionOutputtingRef = React.useRef(isSessionOutputting)
  const previousStreamingMessageIdRef = React.useRef(streamingMessageId)
  const isLoadingOlderMessagesRef = React.useRef(false)

  // T-583：流式期间的底部预留（老大 10:31：「贴的底是有预留高度的底，不是真实的底」）。
  //
  // 它不是滚动数学里的提前量 —— 值直接加在内容区 `height` 上（`VirtualListContent.tsx`），
  // 所以「物理底」本身就比文字底高出一块，跟随仍然只有一个目标、一个动作，不会振荡。
  //
  // 归零时机跟自动折叠同拍（240ms）：老大 10:29「执行结束后可以没有这种空白区域」，
  // 让「折叠」与「留白消失」一次动作到位，而不是流一停就先把内容往下抽 240px。
  const [bottomReserve, setBottomReserve] = React.useState(0)
  // T-648：流式中用多少留白由设置项决定；改完对**正在输出**的那一轮即时生效
  // （设置一变 effect 重跑，`setBottomReserve` 直接换成新值，不用等下一轮）。
  const configuredBottomReservePx = useSettingsStore((s) => s.chatBottomReservePx)
  React.useEffect(() => {
    if (isSessionOutputting) {
      setBottomReserve(configuredBottomReservePx)
      return
    }
    if (bottomReserve === 0) return
    const timer = window.setTimeout(() => setBottomReserve(0), AUTO_COLLAPSE_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [bottomReserve, configuredBottomReservePx, isSessionOutputting])

  // ── State ───────────────────────────────────────────────────────
  const [isAtBottom, setIsAtBottom] = React.useState(true)
  const [activeAssistantRailMessageIds, setActiveAssistantRailMessageIds] = React.useState<
    Set<string>
  >(() => new Set())
  const [highlightedMessageId, setHighlightedMessageId] = React.useState<string | null>(null)
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = React.useState(false)
  const [isPinnedTurnOverlayVisible, setIsPinnedTurnOverlayVisible] = React.useState(false)

  // ── Helpers ─────────────────────────────────────────────────────
  const canAutoScroll = React.useCallback(() => {
    const mode = autoScrollModeRef.current
    return (
      mode === 'user' || (mode === 'stream' && canSessionTriggerStreamingAutoScroll && isAtBottom)
    )
  }, [canSessionTriggerStreamingAutoScroll, isAtBottom])

  const canAutoScrollRef = React.useRef(canAutoScroll)
  canAutoScrollRef.current = canAutoScroll

  // T-566：`isAtBottom` 的 ref 镜像，供订阅回调（自动折叠信号）与 ResizeObserver 读取。
  // 它们的回调要长期存活，不能把 `isAtBottom` 挂进依赖数组 —— 跟着它重建的话，
  // 每次重渲染都可能错过一次通知。
  const pinnedToBottomRef = React.useRef(isAtBottom)
  pinnedToBottomRef.current = isAtBottom

  // T-566：上一次观测到的 scrollTop / scrollHeight / clientHeight。
  //
  // 用途只有一个 —— 识别「布局 clamp」（内容变矮 → 浏览器压低 scrollTop）。
  // DOM 的 scroll 事件不带 ExtentDelta，只能自己存一份几何来算（见 scroll-follow.ts
  // 的 isLayoutClamp）。这三个数每帧都变，**只写 ref，不进 state**。
  const lastGeometryRef = React.useRef({
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0
  })

  const markProgrammaticScroll = React.useCallback(() => {
    programmaticScrollUntilRef.current = window.performance.now() + PROGRAMMATIC_SCROLL_GUARD_MS
  }, [])

  // T-566：旧的 measureContentBottom / 水位线 / 下界 tracker / 冷却锁 / 两个补位定时器
  // 全部删除（合计约 800 行）。删除理由见 requirements/T-566.md §5.3 与 scroll-follow.ts
  // 的文件头：它们的骨架是「按几何每帧判回收」，一秒内几十次跳动就是这条环路的自激。
  // 现在跟随只有一个判据（离底距离）和一个动作（写 scrollTop 到物理底）。

  /**
   * T-566：**唯一**的跟随写入口。
   *
   * 和旧实现的差别是「没有分支」—— 旧版这里要依次判：水位线、单调下界、悬空救援、
   * 冷却锁、回收、提前量补填，六个分支每个都能独立写 `scrollTop`，这就是抖动来源。
   * 现在只做三件事：算目标、已贴底就返回、否则写一次。
   */
  const scrollToBottomImmediate = React.useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const ref = listRef.current
      if (!ref || rows.length === 0) return
      // 2026-10-29（保留）：**先夹再比**。超范围的 bottom 会被浏览器 clamp，
      // 拿未夹取的值去比就永远判不成「已钉底」。
      const bottom = resolveFollowTarget(ref.scrollHeight, ref.clientHeight)
      // Already pinned: re-writing scrollTop would dispatch another scroll
      // event, whose handler sets state and re-runs the auto-scroll layout
      // effects — that cycle is what React reports as "Maximum update depth
      // exceeded". 1px 容差吸收亚像素取整。
      if (Math.abs(ref.scrollTop - bottom) <= 1) return
      markProgrammaticScroll()
      if (behavior === 'auto') {
        ref.scrollTop = bottom
        return
      }
      ref.scrollTo({ top: bottom, behavior })
    },
    [markProgrammaticScroll, rows.length]
  )

  // ── Auto-collapse re-pin ────────────────────────────────────────
  //
  // T-566：自动折叠（流式结束 / 工具 run 封口）动画跑完后，主动贴一次底，消掉 clamp 留下的
  // 留白。老大 2026-12-03 10:53：「自动折叠的时候直接触发一次滚动到底部，手动折叠不用跟随」。
  //
  // 这里用**普通** scrollToBottomImmediate，不强制：如果用户已经滚上去读历史了，
  // `isAtBottom === false` ⇒ 直接返回，不抢视线。
  //
  // 为什么用 `pinnedToBottomRef` 而不是 `canAutoScroll()`：流式一结束，上面那个 effect
  // 会把 `autoScrollModeRef` 切回 `'off'`，于是 `canAutoScroll()` 恒为 false —— 而折叠动画
  // 恰好在流式结束后才跑完。拿它判的话，这个回调永远不会生效。
  // 「自动折叠不丢跟随」靠的是 scroll-follow.ts 的 isLayoutClamp，不是靠强制滚动。
  React.useEffect(() => {
    return subscribeAutoCollapse(() => {
      if (isLoadingOlderMessagesRef.current) return
      if (!pinnedToBottomRef.current) return
      scrollToBottomImmediate()
    })
  }, [scrollToBottomImmediate])

  const syncBottomState = React.useCallback(() => {
    const ref = listRef.current
    if (!ref) return
    const previous = lastGeometryRef.current
    const nextGeometry = {
      scrollTop: ref.scrollTop,
      scrollHeight: ref.scrollHeight,
      clientHeight: ref.clientHeight
    }
    lastGeometryRef.current = nextGeometry
    // T-566：内容变矮（工具卡自动折叠、思考块收起、浏览器窗口缩高）会让浏览器把
    // scrollTop 一起压低。这是**布局**造成的位移，不是用户在滚。若当成「用户往上滚」
    // 就会把 isAtBottom 踢成 false —— 那正是「一折叠就永久失去跟随」的机械成因。
    const layoutClamp = isLayoutClamp({
      scrollTop: nextGeometry.scrollTop,
      lastScrollTop: previous.scrollTop,
      scrollHeight: nextGeometry.scrollHeight,
      lastScrollHeight: previous.scrollHeight
    })
    // 距底距离直接用物理几何算 —— 没有水位线之后，「内容底」就是 scrollHeight
    // （旧实现这里另算 realContentBottomRef，是因为 min-height 把留白也算进了
    // scrollHeight；留白已删除，两者同一）。
    const dist = getDistanceToBottom(ref)
    const threshold = isSessionOutputting
      ? STREAMING_AUTO_SCROLL_BOTTOM_THRESHOLD
      : AUTO_SCROLL_BOTTOM_THRESHOLD
    const isProg = window.performance.now() < programmaticScrollUntilRef.current
    // T-566：用户向上滚才退出跟随；布局 clamp 不算。
    if (!layoutClamp && dist > threshold && !isProg) {
      const movedUp = nextGeometry.scrollTop < previous.scrollTop
      if (movedUp) {
        autoScrollModeRef.current = 'off'
        setIsAtBottom(false)
        return
      }
    }
    const atBottom = shouldStayPinned(dist, threshold)
    if (atBottom && isSessionOutputting && autoScrollModeRef.current === 'off') autoScrollModeRef.current = 'stream'
    const next = atBottom || (isSessionOutputting && autoScrollModeRef.current === 'stream')
    setIsAtBottom((p) => (p === next ? p : next))
  }, [isSessionOutputting])

  const measureVisibleMessageHeights = React.useCallback(() => {
    const ref = listRef.current
    if (!ref) return false
    let changed = false
    for (const element of ref.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const messageId = element.dataset.messageId
      if (!messageId) continue
      const height = element.offsetHeight
      if (height <= 0) continue
      const previous = measuredMessageHeightsRef.current.get(messageId)
      if (previous === undefined || Math.abs(previous - height) > 2) {
        measuredMessageHeightsRef.current.set(messageId, height)
        changed = true
      }
    }
    return changed
  }, [])

  // S-274 续（2026-10-30）：rail 重测节流 —— 掐断「写 scrollTop ⇒ 重测 ⇒ 重渲染 ⇒
  // 再布局 ⇒ 再写 scrollTop」这条自持环。
  //
  // 流式中尾部行每帧都在长，`measureVisibleMessageHeights()` 因此**每帧**返回
  // `changed = true`；它驱动的 `assistantRailMeasureVersion` 进了 `useMessageListData`
  // 的依赖，会让 `buildAssistantRailLayout` 与整条消息列表每帧重算 + 重渲染。
  // 而跟随 / 回收 / 救援三处写 `scrollTop` 都会派发 scroll 事件 → `handleListScroll`
  // → `requestAssistantRailSync` → 再测 → 版本再 +1，**不需要任何新内容就能自持**。
  //
  // 真机表现（2026-10-30 08:27~08:31）：执行中渲染进程 3 分钟从 0.3GB 涨到 1.3GB，
  // 发送键与会话列表的转圈控件持续上下跳动。极简模式治不了它 —— 极简减的是每条
  // 消息的 DOM 量，条数与重渲染**频率**都不变。
  //
  // rail 是视觉辅助，150ms 一次足够；尾调用保证被节流挡掉的最后一次测量不丢。
  const ASSISTANT_RAIL_MEASURE_THROTTLE_MS = 150
  const lastRailMeasureAtRef = React.useRef(0)
  const railMeasureTimerRef = React.useRef<number | null>(null)

  const setActiveAssistantRailIds = React.useCallback((nextIds: Set<string>) => {
    setActiveAssistantRailMessageIds((previousIds) =>
      areStringSetsEqual(previousIds, nextIds) ? previousIds : nextIds
    )
  }, [])

  const syncActiveAssistantRail = React.useCallback(() => {
    const ref = listRef.current
    if (!ref || assistantRailItems.length === 0) {
      setActiveAssistantRailIds(new Set())
      return
    }
    const didMeasure = measureVisibleMessageHeights()
    if (didMeasure) {
      // 见 ASSISTANT_RAIL_MEASURE_THROTTLE_MS 处的注释：不加这道闸就是每帧一次全列表重渲染。
      const now = window.performance.now()
      const sinceLast = now - lastRailMeasureAtRef.current
      if (sinceLast >= ASSISTANT_RAIL_MEASURE_THROTTLE_MS) {
        lastRailMeasureAtRef.current = now
        setAssistantRailMeasureVersion((version) => version + 1)
      } else if (railMeasureTimerRef.current === null) {
        // 尾调用：最后一次测量被挡掉时补一次，衬线不丢（否则 rail 会停在旧 state）。
        railMeasureTimerRef.current = window.setTimeout(() => {
          railMeasureTimerRef.current = null
          lastRailMeasureAtRef.current = window.performance.now()
          setAssistantRailMeasureVersion((version) => version + 1)
        }, ASSISTANT_RAIL_MEASURE_THROTTLE_MS - sinceLast)
      }
    }
    const containerRect = ref.getBoundingClientRect()
    const nextActiveIds = new Set<string>()
    for (const element of ref.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const messageId = element.dataset.messageId
      if (!messageId) continue
      if (!assistantRailItemById.has(messageId)) continue
      const rect = element.getBoundingClientRect()
      if (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom) continue
      nextActiveIds.add(messageId)
    }
    setActiveAssistantRailIds(nextActiveIds)
  }, [assistantRailItemById, assistantRailItems, measureVisibleMessageHeights, setActiveAssistantRailIds])

  const requestAssistantRailSync = React.useCallback(() => {
    if (scheduledAssistantRailSyncRef.current !== null) return
    scheduledAssistantRailSyncRef.current = window.requestAnimationFrame(() => {
      scheduledAssistantRailSyncRef.current = null
      syncActiveAssistantRail()
    })
  }, [syncActiveAssistantRail])


  // ── shouldAdjustScrollPositionOnItemSizeChange ──────────────────
  // S-233（2026-10-27）：**贴底时一律不让虚拟列表插手**。
  //
  // 这个钩子一放行，TanStack 就自己写 scrollTop：virtual-core 的 resizeItem 走
  // `applyScrollAdjustment(delta)` → `_scrollToOffset(scrollOffset + delta)`。
  // 它**绕过本 hook 的全部守卫** —— 不看水位线、不看提前量留白、不看贴底姿态；
  // 而且它只写滚动位置、不改内容高度，于是 `scrollHeight` 与内容底一动不动，
  // 探针和所有基于几何的判定**都看不见这次位移**。
  //
  // 2026-10-27 那份 DEV 探针日志里的「sh 恒 995、rb 恒 994.5、mh 已空、st 却从
  // 172.7 掉到 72.7 并停住」就是它：流式结束后 `autoScrollMode` 切成 `off` ⇒
  // `canAutoScroll()` 变 false（原判据唯一那道闸全开），尾行重测的 delta 被原样
  // 写成位移；随后没有任何调用会把它写回，视口就永久露底 100px。
  // 这也解释「偶发、只在流式刚结束时、一滚就停」：重测时机取决于内容组合，
  // 而用户一滚，锚点行整个移出视口，`item.end < scrollOffset` 不再成立。
  //
  // 判据从「canAutoScroll()」加宽到「视口底边已到达内容底」：跟随姿态下尺寸变化的
  // 位移由本 hook 自己处理，virtualizer 再叠一次 delta 就是双重位移，
  // 方向还可能相反。用户在上方阅读时（视口底边够不到内容底）仍放行原逻辑。
  //
  // T-566：前半段原来看水位线的 `realContentBottomRef`（留白姿态下那才是内容底）。
  // 留白已删除，`scrollHeight - clientHeight` 就是内容底，两条分支合并成一条。
  const shouldAdjustScrollPositionOnItemSizeChange = React.useCallback(
    (item: { end: number }, _delta: number, instance: { scrollOffset: number | null }): boolean => {
      if (canAutoScroll()) return false
      // 加载历史消息期间不让虚拟列表调整 scrollTop，由 loadOlderMessages
      // 的 scrollHeight 差值补偿统一处理。
      if (isLoadingOlderMessagesRef.current) return false
      const ref = listRef.current
      if (ref) {
        const maxOffset = ref.scrollHeight - ref.clientHeight
        if (ref.scrollTop >= maxOffset - 2) return false
      }
      const scrollOffset = instance.scrollOffset ?? 0
      return item.end < scrollOffset
    },
    [canAutoScroll]
  )

  // ── Virtualizer ─────────────────────────────────────────────────
  const rowVirtualizer = useVirtualizer({
    count: virtualRowCount,
    getScrollElement: () => listRef.current,
    estimateSize: () => VIRTUAL_ROW_ESTIMATED_HEIGHT,
    overscan: VIRTUAL_ROW_OVERSCAN,
    rangeExtractor: (range) => {
      if (pendingInitialScrollSessionIdRef.current !== activeSessionId || range.count === 0) {
        return defaultRangeExtractor(range)
      }
      const startIndex = Math.max(0, range.count - INITIAL_TAIL_RENDER_COUNT)
      return Array.from({ length: range.count - startIndex }, (_, offset) => startIndex + offset)
    },
    getItemKey: (index) => {
      if (hasLoadOlderRow && index === 0) return `load-older:${activeSessionId ?? 'none'}`
      const row = rows[index - (hasLoadOlderRow ? 1 : 0)]
      return row?.key ?? `row:${index}`
    }
  })
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange =
    shouldAdjustScrollPositionOnItemSizeChange

  // 探针要从 rAF 里读 totalSize，而每帧 render 都会换掉 rowVirtualizer 的对象引用；
  // 直接写进依赖会让 rAF 每帧被取消重启、采不到样本，所以过一层 ref。
  const virtualizerRef = React.useRef(rowVirtualizer)
  virtualizerRef.current = rowVirtualizer

  // ── Pinned current-turn overlay visibility ──────────────────────
  // 当前轮 user message **刚开始**被容器上沿裁掉时显示顶部吸附卡（T-624：旧判据等它整条消失，太晚）。
  const setPinnedOverlay = React.useCallback((visible: boolean) => {
    setIsPinnedTurnOverlayVisible((prev) => (prev === visible ? prev : visible))
  }, [])

  const syncPinnedTurnOverlay = React.useCallback(() => {
    if (!pinnedMessageId) {
      setPinnedOverlay(false)
      return
    }
    const ref = listRef.current
    if (!ref) return
    // 先按 `data-origin-message-id` 找：压缩切出来的片段，`data-message-id` 是片段 id，
    // 只有 origin 那个属性才是原消息 id（`MessageRow.tsx:42-43`）。
    const element =
      ref.querySelector<HTMLElement>(
        `[data-origin-message-id="${CSS.escape(pinnedMessageId)}"]`
      ) ??
      ref.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(pinnedMessageId)}"]`)
    if (element) {
      setPinnedOverlay(
        shouldShowPinnedTurnOverlay({
          rowTop: element.getBoundingClientRect().top,
          containerTop: ref.getBoundingClientRect().top
        })
      )
      return
    }
    // 未渲染（超出 overscan）时按虚拟行索引判断在可视区上方还是下方。
    const rowIndex = findPinnedRowIndex(rows, pinnedMessageId)
    if (rowIndex < 0) {
      setPinnedOverlay(false)
      return
    }
    const virtualIndex = rowIndex + (hasLoadOlderRow ? 1 : 0)
    const items = rowVirtualizer.getVirtualItems()
    const firstItem = items[0]
    setPinnedOverlay(Boolean(firstItem && virtualIndex < firstItem.index))
  }, [hasLoadOlderRow, pinnedMessageId, rows, rowVirtualizer, setPinnedOverlay])

  // ── Jump back to the pinned current-turn user message ───────────
  const handleJumpToPinnedMessage = React.useCallback(() => {
    if (!pinnedMessageId) return
    autoScrollModeRef.current = 'off'
    setIsAtBottom(false)
    const highlightTarget = (): void => {
      setHighlightedMessageId(pinnedMessageId)
      if (highlightedMessageTimerRef.current !== null) {
        window.clearTimeout(highlightedMessageTimerRef.current)
      }
      highlightedMessageTimerRef.current = window.setTimeout(() => {
        setHighlightedMessageId((prev) => (prev === pinnedMessageId ? null : prev))
        highlightedMessageTimerRef.current = null
      }, USER_LOCATOR_HIGHLIGHT_MS) as unknown as number
    }
    const ref = listRef.current
    if (!ref) return
    const target =
      ref.querySelector<HTMLElement>(
        `[data-origin-message-id="${CSS.escape(pinnedMessageId)}"]`
      ) ?? ref.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(pinnedMessageId)}"]`)
    if (target) {
      markProgrammaticScroll()
      highlightTarget()
      const targetTop =
        ref.scrollTop + (target.getBoundingClientRect().top - ref.getBoundingClientRect().top)
      ref.scrollTo({ top: Math.max(0, targetTop - 8), behavior: 'smooth' })
      return
    }
    const rowIndex = findPinnedRowIndex(rows, pinnedMessageId)
    if (rowIndex < 0) return
    markProgrammaticScroll()
    highlightTarget()
    rowVirtualizer.scrollToIndex(rowIndex + (hasLoadOlderRow ? 1 : 0), { align: 'start' })
  }, [hasLoadOlderRow, markProgrammaticScroll, pinnedMessageId, rows, rowVirtualizer])

  // ── Jump to assistant message (delegated to scroll-utils) ──────
  const handleJumpToAssistantMessage = React.useCallback(
    createJumpToAssistantMessage({
      listRef,
      activeSessionId,
      markProgrammaticScroll,
      requestAssistantRailSync,
      rowVirtualizer: rowVirtualizer as any,
      setActiveAssistantRailIds,
      setHighlightedMessageId,
      highlightedMessageTimerRef,
      autoScrollModeRef,
      setIsAtBottom,
    }),
    [activeSessionId, markProgrammaticScroll, requestAssistantRailSync, rowVirtualizer, setActiveAssistantRailIds]
  )

  // ── Load older messages ─────────────────────────────────────────
  // flushSync 同步提交 DOM 后立即用 scrollHeight 差值补偿 scrollTop。
  // shouldAdjustScrollPositionOnItemSizeChange 在加载期间返回 false，
  // 不让虚拟列表干扰 scrollTop。
  const loadOlderMessages = React.useCallback(
    async (_preserveResidentHistory = false): Promise<number> => {
      if (!activeSessionId || isLoadingOlderMessagesRef.current || loadedRangeStart <= 0) return 0
      autoScrollModeRef.current = 'off'
      pendingInitialScrollSessionIdRef.current = null
      if (initialTailReleaseFrameRef.current !== null) {
        window.clearTimeout(initialTailReleaseFrameRef.current as unknown as number)
        initialTailReleaseFrameRef.current = null
      }
      isLoadingOlderMessagesRef.current = true
      setIsAtBottom(false)
      setIsLoadingOlderMessages(true)
      try {
        const ref = listRef.current
        const oldScrollTop = ref?.scrollTop ?? 0
        const oldHeight = ref?.scrollHeight ?? 0

        const { messages: newMessages, rangeStart, hasMore, totalTurns } = await useChatStore
          .getState()
          .fetchOlderMessages?.(activeSessionId) ?? { messages: [], rangeStart: 0, hasMore: false, totalTurns: 0 }

        if (newMessages.length === 0) return 0

        flushSync(() => {
          useChatStore.getState().prependMessages?.(activeSessionId, newMessages, rangeStart, hasMore, totalTurns)
        })
        if (ref) {
          const newHeight = ref.scrollHeight
          const delta = newHeight - oldHeight
          if (delta > 0) {
            markProgrammaticScroll()
            ref.scrollTop = oldScrollTop + delta
          }
        }

        syncBottomState()
        requestAssistantRailSync()
        return newMessages.length
      } finally {
        isLoadingOlderMessagesRef.current = false
        setIsLoadingOlderMessages(false)
      }
    },
    [activeSessionId, loadedRangeStart, markProgrammaticScroll, requestAssistantRailSync, syncBottomState]
  )

  // ── Scroll handler ──────────────────────────────────────────────
  const handleListScroll = React.useCallback(() => {
    // Older history is loaded only via the explicit top button (click-triggered);
    // scrolling to the top never fetches anything by itself.
    syncBottomState()
    syncPinnedTurnOverlay()
    // 同 ASSISTANT_RAIL_MEASURE_THROTTLE_MS 处的注释：跟随 / 回收 / 救援写 scrollTop
    // 会派发 scroll 事件，此时同步 rail **既无意义**（用户没在滚）**又最贵**
    // （流式中必然触发重测）。程序化滚动的位移由那三处自己按几何处理，
    // rail 位置在滚动停下后由下一次真实滚动或尾调用补上。
    if (window.performance.now() < programmaticScrollUntilRef.current) return
    requestAssistantRailSync()
  }, [requestAssistantRailSync, syncBottomState, syncPinnedTurnOverlay])

  // ── Load recent messages on session change ──────────────────────
  React.useEffect(() => {
    if (!activeSessionId) return
    void useChatStore.getState().loadRecentSessionMessages(activeSessionId)
  }, [activeSessionId])

  React.useEffect(() => {
    if (!activeSessionId || !streamingMessageId) return
    if (messages.some((m) => m.id === streamingMessageId)) return
    void useChatStore.getState().loadRecentSessionMessages(activeSessionId, true)
  }, [activeSessionId, messages, streamingMessageId])

  // ── Session reset layout effect ─────────────────────────────────
  React.useLayoutEffect(() => {
    pendingInitialScrollSessionIdRef.current = activeSessionId
    lastGeometryRef.current = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 }
    programmaticScrollUntilRef.current = 0
    measuredMessageHeightsRef.current.clear()
    setAssistantRailMeasureVersion((version) => version + 1)
    setActiveAssistantRailIds(new Set())
    setIsPinnedTurnOverlayVisible(false)
    // T-566：几何快照不跨会话 —— 上个会话的 scrollHeight 与本会话没有可比性，
    // 留着会让新会话第一帧被误判成「布局 clamp」。
    lastGeometryRef.current = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 }
  }, [activeSessionId, setActiveAssistantRailIds])

  // ── Initial scroll to bottom ────────────────────────────────────
  React.useLayoutEffect(() => {
    if (!activeSessionId) return
    if (pendingInitialScrollSessionIdRef.current !== activeSessionId) return
    if (!(messages.length > 0 || streamingMessageId)) return
    autoScrollModeRef.current = isSessionOutputting ? 'stream' : 'user'
    scrollToBottomImmediate()
    if (initialTailReleaseFrameRef.current !== null) {
      window.clearTimeout(initialTailReleaseFrameRef.current as unknown as number)
    }
    const initializedSessionId = activeSessionId
    initialTailReleaseFrameRef.current = window.setTimeout(() => {
      if (pendingInitialScrollSessionIdRef.current === initializedSessionId) {
        pendingInitialScrollSessionIdRef.current = null
      }
      initialTailReleaseFrameRef.current = null
    }, 300) as unknown as number
    return () => {
      if (initialTailReleaseFrameRef.current !== null) {
        window.clearTimeout(initialTailReleaseFrameRef.current as unknown as number)
      }
    }
  }, [activeSessionId, isSessionOutputting, messages.length, scrollToBottomImmediate, streamingMessageId])

  // ── Streaming state transition ──────────────────────────────────
  React.useLayoutEffect(() => {
    const previousStreamingMessageId = previousStreamingMessageIdRef.current
    previousStreamingMessageIdRef.current = streamingMessageId
    if (
      !activeSessionId ||
      !streamingMessageId ||
      previousStreamingMessageId === streamingMessageId ||
      pendingAskUserQuestion ||
      isLoadingOlderMessagesRef.current
    ) {
      return
    }

    autoScrollModeRef.current = 'stream'
    setIsAtBottom(true)
    scrollToBottomImmediate()
    const frameId = window.requestAnimationFrame(() => {
      if (previousStreamingMessageIdRef.current === streamingMessageId) {
        scrollToBottomImmediate()
      }
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [
    activeSessionId,
    pendingAskUserQuestion,
    scrollToBottomImmediate,
    streamingMessageId
  ])

  React.useEffect(() => {
    const wasOutputting = wasSessionOutputtingRef.current
    if (!wasOutputting && isSessionOutputting && isAtBottom && !pendingAskUserQuestion) {
      autoScrollModeRef.current = 'stream'
    } else if (wasOutputting && !isSessionOutputting && autoScrollModeRef.current === 'stream') {
      autoScrollModeRef.current = 'off'
    }
    wasSessionOutputtingRef.current = isSessionOutputting
  }, [isAtBottom, isSessionOutputting, pendingAskUserQuestion])

  // ── Auto-scroll on new rows ─────────────────────────────────────
  React.useLayoutEffect(() => {
    if (pendingAskUserQuestion) return
    if (isLoadingOlderMessagesRef.current) return
    if (!canAutoScroll()) return
    scrollToBottomImmediate()
  }, [canAutoScroll, pendingAskUserQuestion, rows.length, scrollToBottomImmediate])

  // ── Bottom anchor: re-pin on virtual size change ────────────────
  //
  // T-566：这里原本是整个「水位线 + 单调下界 + 回收」的主场（约 100 行）。现在只剩一句
  // 话：布局变了，如果还在跟随姿态，就再贴一次底。
  //
  // 内容**变矮**时（工具卡自动折叠）这里同样会跑 —— 那是对的：浏览器会先 clamp 掉
  // scrollTop，而 isLayoutClamp 保证这不算「用户往上滚」，所以 canAutoScroll 仍为真，
  // 这一句会接着把视口拉回新底部。这就是「一折叠就永久失去跟随」的正面修法。
  const virtualListTotalSize = rowVirtualizer.getTotalSize()
  React.useLayoutEffect(() => {
    if (pendingAskUserQuestion) return
    if (isLoadingOlderMessagesRef.current) return
    if (!canAutoScroll() && !isAtBottom) return
    scrollToBottomImmediate()
  }, [canAutoScroll, isAtBottom, scrollToBottomImmediate, virtualListTotalSize])

  // ── Pinned overlay sync on anchor/layout changes ────────────────
  React.useEffect(() => {
    syncPinnedTurnOverlay()
  }, [rows.length, syncPinnedTurnOverlay, virtualListTotalSize])

  // ── Resize observer ─────────────────────────────────────────────
  React.useEffect(() => {
    const viewport = listRef.current
    const content = virtualContentRef.current
    if (!activeSessionId || !viewport || !content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (canAutoScrollRef.current() && !isLoadingOlderMessagesRef.current) scrollToBottomImmediate()
    })
    observer.observe(viewport)
    observer.observe(content)
    return () => observer.disconnect()
  }, [activeSessionId, scrollToBottomImmediate])

  // ── Rail sync on mount ──────────────────────────────────────────
  React.useEffect(() => {
    requestAssistantRailSync()
  }, [requestAssistantRailSync])

  // ── Cleanup ─────────────────────────────────────────────────────
  React.useEffect(() => {
    return () => {
      if (initialTailReleaseFrameRef.current !== null) window.clearTimeout(initialTailReleaseFrameRef.current as unknown as number)
      if (scheduledAssistantRailSyncRef.current !== null) window.cancelAnimationFrame(scheduledAssistantRailSyncRef.current)
      // S-274 续：rail 重测的尾调用定时器同样不能活过组件。
      if (railMeasureTimerRef.current !== null) window.clearTimeout(railMeasureTimerRef.current)
      if (highlightedMessageTimerRef.current !== null) window.clearTimeout(highlightedMessageTimerRef.current)
    }
  }, [])

  // ── Public scroll-to-bottom ─────────────────────────────────────
  const scrollToBottom = React.useCallback(() => {
    autoScrollModeRef.current = 'user'
    setIsAtBottom(true)
    scrollToBottomImmediate('smooth')
  }, [scrollToBottomImmediate])

  // ── Apply suggested prompt (delegated to scroll-utils) ─────────
  const applySuggestedPrompt = React.useCallback(applySuggestedPromptImpl, [])

  return {
    listRef,
    containerRef,
    virtualContentRef,
    rowVirtualizer: rowVirtualizer as any,
    isAtBottom,
    isLoadingOlderMessages,
    isPinnedTurnOverlayVisible,
    activeAssistantRailMessageIds,
    bottomReserve,
    highlightedMessageId,
    handleListScroll,
    scrollToBottom,
    handleJumpToPinnedMessage,
    handleJumpToAssistantMessage,
    loadOlderMessages,
    requestAssistantRailSync,
    applySuggestedPrompt,
  }
}
