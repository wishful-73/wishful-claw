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
  STREAMING_BOTTOM_FOLLOW_CHUNK,
  STREAMING_BOTTOM_FOLLOW_REFILL_AT,
  USER_LOCATOR_HIGHLIGHT_MS,
  VIRTUAL_ROW_ESTIMATED_HEIGHT,
  VIRTUAL_ROW_OVERSCAN,
} from './utils'
import type { UnifiedMessage } from '@renderer/lib/api/types'
import type { AssistantReplyRailItem as RailItem } from './utils'
import { createJumpToAssistantMessage, applySuggestedPrompt as applySuggestedPromptImpl } from './scroll-utils'
import { AssistantReplyRailItem } from './utils'
import {
  admitCollapse,
  COLLAPSE_GATE_CONFIG,
  createCollapseGate,
  isCollapseCoolingDown,
  type CollapseGate
} from './scroll-collapse-gate'
import {
  collapseRetryDelay,
  createFloorTracker,
  observeFloor,
  clampScrollTop as clampScrollTopValue,
  observeGrowthOnly,
  resolveGapTarget,
  resolveReclaimPlan,
  shrinkProbeDelay,
  shouldReclaim,
  type FloorTracker
} from './scroll-watermark'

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

  // S-233：虚拟行总数转一手 ref —— measureContentBottom 需要它判「尾部行是否挂载」，
  // 但那个回调必须保持恒定的身份（它被 bottom-anchor effect 与 ResizeObserver 的依赖
  // 数组引用，身份一变就重建观察器）。读 ref 即可拿到最新值，不必让回调跟着重建。
  const virtualRowCountRef = React.useRef(virtualRowCount)
  virtualRowCountRef.current = virtualRowCount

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
  const lastScrollOffsetRef = React.useRef(0)
  const programmaticScrollUntilRef = React.useRef(0)
  const wasSessionOutputtingRef = React.useRef(isSessionOutputting)
  const previousStreamingMessageIdRef = React.useRef(streamingMessageId)
  const isLoadingOlderMessagesRef = React.useRef(false)

  // ── State ───────────────────────────────────────────────────────
  const [isAtBottom, setIsAtBottom] = React.useState(true)
  const [activeAssistantRailMessageIds, setActiveAssistantRailMessageIds] = React.useState<
    Set<string>
  >(() => new Set())
  const [highlightedMessageId, setHighlightedMessageId] = React.useState<string | null>(null)
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = React.useState(false)
  const [isPinnedTurnOverlayVisible, setIsPinnedTurnOverlayVisible] = React.useState(false)

  // ── R-10.2 执行中高度水位线 ──────────────────────────────────────
  // 执行中虚拟内容总高度可能随动态组件渲染收缩，贴底重算会让整个窗口跳。
  // 水位线取执行期间观测到的最大 totalSize，以 min-height 补在内容容器上：
  // 高度只增不减，收缩部分由底部留白顶住；执行结束立即收回（一次跳动可接受）。
  const contentHeightWatermarkRef = React.useRef(0)
  // 水位线**直写 DOM**，不走 React state。
  // 内容按渲染池 catch-up 的粒度增长时（单帧几百 px），水位线每帧都在抬；走 setState 就是
  // 每帧一次整棵消息树的 re-render —— 那本身就成了抖动的来源之一。
  // 只要 `minHeight` 不出现在 JSX 的 style 里，React 的 diff 就不会碰这个属性，手写的值留得住。
  const applyMinHeight = React.useCallback((height: number) => {
    const el = virtualContentRef.current
    if (el) el.style.minHeight = height > 0 ? `${height}px` : ''
  }, [])
  // 2026-10-29 崩溃修复：**写入 scrollTop 一律先夹进可滚范围**。
  //
  // 判据与理由见 `scroll-watermark.ts` 的 `clampScrollTop` —— 核心是：跟随目标
  // `realBottom + gapTarget - clientHeight` 里的 gapTarget 是提前量（最多 240px），
  // 比容器底部 padding 大得多；`scrollHeight` 撑不住时浏览器会 clamp 写入值，
  // 写 1000 读回 760，下面 `:361` 那道「已钉底就返回」的 `<= 1` 守卫从此永远判不成立，
  // 每帧写 scrollTop → scroll 事件 → setIsAtBottom → layout effect → 再写，
  // 渲染进程涨到 4.3GB、最后报 "Maximum update depth exceeded"（真机日志 2026-10-29 17:20）。
  const clampScrollTop = React.useCallback((value: number): number => {
    const ref = listRef.current
    if (!ref) return Math.max(0, value)
    return clampScrollTopValue(value, ref.scrollHeight, ref.clientHeight)
  }, [])
  // 内容底 DOM 真值缓存（getRealContentBottom 的最近一次结果）。scroll 事件
  // 频率高，syncBottomState 用缓存判定即可，80px 阈值下毫秒级滞后无感。
  const realContentBottomRef = React.useRef(0)
  // S-150 补充：流式期内内容底的单调下界（tracker 同时记「偏低起点时刻」）。
  // 虚拟化下 getRealContentBottom 的挂载行集合是动态的，尾行在可见范围边界进出会让内容底
  // 骤降回升，跟随目标于是每帧变、每帧写 scrollTop —— 自激噪声，取历史最大值即可滤掉。
  //
  // S-176 修正：**只增不减**把「真收缩」一并滤掉了（三个工具卡折叠各降 100px，下界纹丝不动，
  // 那 300px 全变成可见留白且永不收回）。所以改成「上抬立即、回落要偏低持续 refloorHoldMs」——
  // 见 scroll-watermark.ts 的 observeFloor / shouldRefloor。噪声是「一帧往返」，真收缩是
  // 「持续偏低」，两者靠**时长**分开。同一时刻重复观测幂等，所以两处都可以喂帧。
  const streamingBottomTrackerRef = React.useRef<FloorTracker>(createFloorTracker())
  // S-176 真机反馈（2026-10-09）：时间制判定仍然要「有人来判」，而喂帧的只有 bottom-anchor
  // effect（只在 re-render 之后跑）。下面两个一次性定时器补上「没人来判」的两种情形，
  // 到点自己调一次 scrollToBottomImmediate（走同一条判定路径，不新增任何回收做法）。
  const shrinkProbeTimerRef = React.useRef<number | null>(null)
  const collapseRetryTimerRef = React.useRef<number | null>(null)
  // S-150：高度回收冷却锁。折叠动画 / 行高重测 / 水位线撤销会在同一瞬间连着报几次
  // 高度回缩，每报一次跟随逻辑就往回收一把 ⇒ 来回拉锯。见 scroll-collapse-gate.ts。
  const collapseGateRef = React.useRef<CollapseGate>(createCollapseGate())

  // ── Helpers ─────────────────────────────────────────────────────
  // T-056（2026-11-05）：最小化/隐藏时 WebView2 会把视口报成占位尺寸
  // （实测 1680×1072 → 144×18，见 MainLayout.tsx 的 S-131 注释 —— 侧边栏当年
  // 就栽过这个坑）。此时聊天列表的 ResizeObserver / 底部跟随 effect 全被点燃，
  // 恢复窗口后滚动位置已被拉到底 —— 用户手动滚上去的位置丢了。
  //
  // 判据与 S-131 同源：壳的窗口下限是 900（Electron `minWidth` / Tauri
  // `min_inner_size` 960），低于一半的宽度不可能是真实视口；`document.hidden`
  // 覆盖隐藏但未最小化的情形。守卫只拦「事件驱动的滚动处理」，不拦用户
  // 主动调用（scrollToBottom 按钮），所以挂在 canAutoScroll 里最干净 ——
  // 两条被点燃的路径（ResizeObserver :957、底部跟随 :943）都过这道门。
  const hasRealViewport = (): boolean =>
    document.hidden === false && window.innerWidth >= 480
  const canAutoScroll = React.useCallback(() => {
    if (!hasRealViewport()) return false
    const mode = autoScrollModeRef.current
    return (
      mode === 'user' || (mode === 'stream' && canSessionTriggerStreamingAutoScroll && isAtBottom)
    )
  }, [canSessionTriggerStreamingAutoScroll, isAtBottom])

  const canAutoScrollRef = React.useRef(canAutoScroll)
  canAutoScrollRef.current = canAutoScroll

  // T-060：isAtBottom 的 ref 镜像，供 ResizeObserver 回调读取（那个回调的身份必须
  // 恒定，不能把 isAtBottom 挂进依赖 —— 见 :105 同款约束）。
  const isAtBottomRef = React.useRef(isAtBottom)
  isAtBottomRef.current = isAtBottom

  const markProgrammaticScroll = React.useCallback(() => {
    programmaticScrollUntilRef.current = window.performance.now() + PROGRAMMATIC_SCROLL_GUARD_MS
  }, [])

  // ── R-10.2 三轮：DOM 地面真值 ────────────────────────────────────
  // 虚拟器 totalSize 是账面值（未测行按估算高计），流式期间尾行系统性偏小，
  // 不能当地面真值——d0eb6bdd 的教训。行是绝对定位 + translateY，offsetTop
  // 不含 transform，必须用 getBoundingClientRect 取各行真实底边的最大值，
  // 该值与 scrollTop 同坐标系，可直接参与贴底/悬空计算。
  // S-233（2026-10-27）：**同时**给出「尾部行是否挂载」。
  //
  // 只返回 bottom 是不够的 —— 行是虚拟化的，`content.children` 只含已挂载的行。
  // 尾部跑出 overscan 时，这里的 bottom 是「最后一个已挂载行的底」，比真实内容底
  // 少一整行甚至几行，此时它不是内容底而是**测量盲区**。调用方必须知道这一点，
  // 否则会把盲区当成真收缩采信（见 scroll-watermark.ts 的 observeGrowthOnly）。
  const measureContentBottom = React.useCallback((): {
    bottom: number
    tailMounted: boolean
  } => {
    const content = virtualContentRef.current
    if (!content || content.children.length === 0) {
      return { bottom: 0, tailMounted: false }
    }
    const contentTop = content.getBoundingClientRect().top
    const tailIndex = virtualRowCountRef.current - 1
    let bottom = 0
    let tailMounted = false
    for (const child of content.children) {
      const el = child as HTMLElement
      const childBottom = el.getBoundingClientRect().bottom - contentTop
      if (childBottom > bottom) bottom = childBottom
      if (!tailMounted && Number(el.dataset.index) === tailIndex) tailMounted = true
    }
    return { bottom, tailMounted }
  }, [])

  // S-176 真机反馈（2026-10-09）：两个「没人来判」的补位定时器。
  //
  // 用 ref 转一手是为了断开 useCallback 的循环依赖 —— 这两个排程函数被
  // scrollToBottomImmediate 调用，而它们到点又要回调它。
  const scrollToBottomImmediateRef = React.useRef<(behavior?: ScrollBehavior) => void>(() => {})

  // ① 偏低未确认：按剩余时长排一次。折叠动画停下、又没有新内容到达时，靠它把链收尾。
  const scheduleShrinkProbe = React.useCallback(() => {
    if (shrinkProbeTimerRef.current !== null) return
    const delay = shrinkProbeDelay(streamingBottomTrackerRef.current, window.performance.now())
    if (delay === null) return
    shrinkProbeTimerRef.current = window.setTimeout(() => {
      shrinkProbeTimerRef.current = null
      scrollToBottomImmediateRef.current()
    }, delay + 1)
  }, [])

  // ② 回收被冷却锁压掉：按剩余冷却时长排一次。把 S-150「窗口过了按当时的几何重判」落到实处，
  // 免得几何稳定下来之后再也等不到那次重判（回收白白漏掉）。
  const scheduleReclaimRetry = React.useCallback((now: number) => {
    if (collapseRetryTimerRef.current !== null) return
    const delay = collapseRetryDelay(
      collapseGateRef.current.lastCollapseAt,
      now,
      COLLAPSE_GATE_CONFIG.cooldownMs
    )
    if (delay === null) return
    collapseRetryTimerRef.current = window.setTimeout(() => {
      collapseRetryTimerRef.current = null
      scrollToBottomImmediateRef.current()
    }, delay + 1)
  }, [])

  const scrollToBottomImmediate = React.useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const ref = listRef.current
      if (!ref || rows.length === 0) return
      let bottom = Math.max(0, ref.scrollHeight - ref.clientHeight)
      if (contentHeightWatermarkRef.current > 0) {
        // R-10.2：水位线激活时地面真值用 DOM（getRealContentBottom），totalSize
        // 是账面值（未测行按估算计）不可用。
        // S-150 补充：先过单调下界 —— 挂载行集合逐帧变化时，实测底会骤降一整行，
        // 跟随目标跟着跳，写出的 scrollTop 每帧一个值，滚动条就高频重定位。
        //
        // S-176：**上抬**在这一路立即采信（内容在长，跟迟了就是丢帧）；**回落**不在这里决定 ——
        // 回落到真收缩要「连续 K 帧确认」，计数只在 bottom-anchor effect 一处走。
        // 两处都数会把同一帧数掉两格，K 就名存实亡（见 scroll-watermark.ts 的 observeFloor）。
        // S-176：**总是**观测（不再只在上抬时）—— 时间制判定下重复观测幂等，
        // 而「偏低起点」恰恰要在内容底第一次变低那一刻记下；只在上抬时观测就永远记不到起点。
        const now = window.performance.now()
        // S-233（2026-10-27）：尾部行未挂载时，实测底只是「最后一个已挂载行的底」，
        // 比真实内容底少一整行甚至几行 —— 它是盲区，不是收缩。这种帧一律不采信回落
        // （只升不降），否则 floor 被压到假值，下面 :274 的「整屏悬空」会把视口一次
        // 拽走几百像素，紧接着一滚尾部又挂载回来、floor 抬回、再拽 —— 极限环。
        const measured = measureContentBottom()
        streamingBottomTrackerRef.current = measured.tailMounted
          ? observeFloor(streamingBottomTrackerRef.current, measured.bottom, now)
          : observeGrowthOnly(streamingBottomTrackerRef.current, measured.bottom)
        // 偏低未确认 ⇒ 排一次自驱动重判：动画停下又没有新内容时，没有别的调用会来喂帧。
        scheduleShrinkProbe()
        const realBottom = streamingBottomTrackerRef.current.floor
        if (realBottom > 0) {
          realContentBottomRef.current = realBottom
          // 余量目标 = 视口底边应当停在内容底下方多远，**同时就是可见留白的上限**：
          // min(提前量块, 半屏, maxGap)。S-176：不再允许留白攒到半屏才清。
          const gapTarget = resolveGapTarget(STREAMING_BOTTOM_FOLLOW_CHUNK, ref.clientHeight)
          // 悬空救援与跟随姿态共用一个目标：内容底之下留一整块余量。
          const followTarget = Math.max(0, realBottom + gapTarget - ref.clientHeight)
          if (ref.scrollTop > realBottom + 1) {
            // 整屏悬空（收缩使视口内零内容）：无条件救回跟随姿态，一次到位。
            // S-150：救援**不受冷却锁阻挡**（挡了就是让用户盯着空白屏），但救完立刻记账 ——
            // 紧接着那一串跟随回收要被压掉，否则「救一次 + 补几次」又是一次拉锯。
            collapseGateRef.current = admitCollapse(collapseGateRef.current, now)
            markProgrammaticScroll()
            // 2026-10-29：救援目标同样可能超过可滚范围（水位线此刻还没压）——
            // 不夹取的话读回来比目标小，下一帧又判「悬空」，救援自己变成循环。
            ref.scrollTop = clampScrollTop(followTarget)
            return
          }
          // 非钉底（用户在上方阅读）：不补、不回收、也不压水位线 —— 拽了就是抢用户的位置。
          if (!canAutoScrollRef.current()) return
          const remaining = ref.scrollTop + ref.clientHeight - realBottom
          if (shouldReclaim(remaining, gapTarget)) {
            // **回收**方向：余量涨过 gapTarget + ε ⇒ 内容是**真的**缩回去了（下界已按真收缩回落）。
            // 线不再给到半屏 —— 留白涨过半屏才被清理，正是本需求要治的那几百 px。
            // S-150：冷却窗口内不做 —— 一次回收之后紧接着又来一次，正是本需求要治的抖动。
            // 窗口过了再按当时的几何重判，**不补做**窗口里被压掉的那几次
            // （每次收缩都补一遍 = 位移总量不变、只是分几刀落，照样看得出上下动）。
            if (isCollapseCoolingDown(collapseGateRef.current, now)) {
              // S-176 真机反馈：那句「窗口过了再重判」原先只依赖**下一次调用** —— 几何稳定下来
              // 就再也等不到，回收白漏一次（留白挂到有新内容才消）。这里按剩余冷却排一次。
              scheduleReclaimRetry(now)
              return
            }
            collapseGateRef.current = admitCollapse(collapseGateRef.current, now)
            // S-176 真修的关键，也是与 iter-30 那次被推翻的做法**唯一的区别**：顺序。
            // **先**把 scrollTop 对齐、**再**把水位线压到 realBottom + gapTarget，两者成对 ——
            // 压完 scrollHeight == 水位线、maxScrollTop == 刚写下的 scrollTop
            // ⇒ 浏览器没有可 clamp 的余量 ⇒ 这一帧不回跳（顺序契约见 resolveReclaimPlan）。
            // iter-30 被否掉的是「**不对齐就撤**」（撤在前、clamp 在后，必然回跳），不是「撤」本身。
            // 流式结束那一帧早就这么干了（见下面的撤水位线分支），本需求只是把它搬进流式中途。
            const plan = resolveReclaimPlan(realBottom, gapTarget, ref.clientHeight)
            markProgrammaticScroll()
            // 2026-10-29：plan.scrollTop = realBottom + gapTarget - clientHeight，与跟随目标同值，
            // 是四处写入点里最容易超范围的一处 —— 必须夹（见 clampScrollTop）。
            ref.scrollTop = clampScrollTop(plan.scrollTop)
            if (plan.minHeight < contentHeightWatermarkRef.current) {
              contentHeightWatermarkRef.current = plan.minHeight
              applyMinHeight(plan.minHeight)
            }
            return
          }
          // 提前量跟随（老大 2026-09-16 定）：视口底边先一步停在内容底下方 gapTarget 处，
          // 这段 gapTarget 就是「提前量」。内容长进提前量里时滚动条一动不动
          // （remaining 从 gapTarget 一路降到 REFILL_AT）；用尽那一刻再补满，垫出下一段。
          //
          // 与「攒着不滚」的区别就在滚动条停下时领先不领先：提前量恒为 0 才是攒着不滚，
          // 那样下一帧又得滚一下，等于没有缓冲。
          // 也不能无条件 followTarget（每帧都跟）—— 那样内容底位置是稳的，但滚动条每帧
          // 都在滑，观感是持续晃动。
          // 带内（REFILL_AT ≤ 余量 ≤ gapTarget + ε）什么都不做，两个方向都只回到 gapTarget。
          if (remaining >= STREAMING_BOTTOM_FOLLOW_REFILL_AT) return
          bottom = followTarget
        }
      }
          // Already pinned: re-writing scrollTop would dispatch another scroll
          // event, whose handler sets state and re-runs the auto-scroll layout
          // effects — that cycle is what React reports as "Maximum update depth
          // exceeded".
          //
          // 2026-10-29：**先夹再比**。超范围的 bottom 会被浏览器 clamp，拿未夹取的值
          // 去比就永远判不成「已钉底」（见 clampScrollTop 的注释）。
          bottom = clampScrollTop(bottom)
          if (Math.abs(ref.scrollTop - bottom) <= 1) return
      // S-150：向小（回收）方向的位移才记账开冷却；向大（贴底 / 补提前量）永远放行 ——
      // 内容长出去不跟才是真问题，那不叫抖动。
      if (bottom < ref.scrollTop) {
        collapseGateRef.current = admitCollapse(collapseGateRef.current, window.performance.now())
      }
      markProgrammaticScroll()
      if (behavior === 'auto') {
        ref.scrollTop = bottom
        return
      }
      ref.scrollTo({ top: bottom, behavior })
    },
    [
      applyMinHeight,
      clampScrollTop,
      measureContentBottom,
      markProgrammaticScroll,
      rows.length,
      scheduleReclaimRetry,
      scheduleShrinkProbe
    ]
  )

  // 两个补位定时器到点回调它（见上面 scheduleShrinkProbe / scheduleReclaimRetry）。
  scrollToBottomImmediateRef.current = scrollToBottomImmediate

  const syncBottomState = React.useCallback(() => {
    const ref = listRef.current
    if (!ref) return
    // R-10.2：水位线激活时 dist 对「真实内容底」算（可为负——跟随姿态视口
    // 底边低于内容底 GAP）。悬空（视口顶越过内容底、零内容可见）强制判
    // not atBottom：让「滚到底部」按钮出现，且不复活跟随模式——救援由
    // scrollToBottomImmediate 的悬空分支负责。
    if (contentHeightWatermarkRef.current > 0 && realContentBottomRef.current > 0) {
      const contentBottom = realContentBottomRef.current
      if (ref.scrollTop > contentBottom + 1) {
        lastScrollOffsetRef.current = ref.scrollTop
        setIsAtBottom((p) => (p === false ? p : false))
        return
      }
    }
    const dist =
      contentHeightWatermarkRef.current > 0 && realContentBottomRef.current > 0
        ? realContentBottomRef.current - (ref.scrollTop + ref.clientHeight)
        : getDistanceToBottom(ref)
    const threshold = isSessionOutputting ? STREAMING_AUTO_SCROLL_BOTTOM_THRESHOLD : AUTO_SCROLL_BOTTOM_THRESHOLD
    const prev = lastScrollOffsetRef.current
    const cur = ref.scrollTop
    const isProg = window.performance.now() < programmaticScrollUntilRef.current
    lastScrollOffsetRef.current = cur
    if (cur < prev && dist > threshold && !isProg) {
      autoScrollModeRef.current = 'off'
      setIsAtBottom(false)
      return
    }
    const atBottom = dist <= threshold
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
  // 位移由本 hook 自己按 gapTarget 处理，virtualizer 再叠一次 delta 就是双重位移，
  // 方向还可能相反。用户在上方阅读时（视口底边够不到内容底）仍放行原逻辑。
  const shouldAdjustScrollPositionOnItemSizeChange = React.useCallback(
    (item: { end: number }, _delta: number, instance: { scrollOffset: number | null }): boolean => {
      if (canAutoScroll()) return false
      // 加载历史消息期间不让虚拟列表调整 scrollTop，由 loadOlderMessages
      // 的 scrollHeight 差值补偿统一处理。
      if (isLoadingOlderMessagesRef.current) return false
      const ref = listRef.current
      if (ref) {
        // 水位线激活时内容底可信（留白姿态下视口底边落在内容底之下，同样算贴底）。
        const contentBottom = realContentBottomRef.current
        if (contentBottom > 0 && ref.scrollTop + ref.clientHeight >= contentBottom - 2) {
          return false
        }
        // 水位线已撤（contentBottom 可能是上一轮的残留，不足为凭）：退化用物理贴底。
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
  // 当前轮 user message 滚出可视区顶部时显示顶部吸附卡；仍在可视区时不重复展示。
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
    const element = ref.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(pinnedMessageId)}"]`
    )
    if (element) {
      const containerTop = ref.getBoundingClientRect().top
      setPinnedOverlay(element.getBoundingClientRect().bottom <= containerTop + 1)
      return
    }
    // 未渲染（超出 overscan）时按虚拟行索引判断在可视区上方还是下方。
    const rowIndex = rows.findIndex((row) => row.key === pinnedMessageId)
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
    const target = ref.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(pinnedMessageId)}"]`
    )
    if (target) {
      markProgrammaticScroll()
      highlightTarget()
      const targetTop =
        ref.scrollTop + (target.getBoundingClientRect().top - ref.getBoundingClientRect().top)
      ref.scrollTo({ top: Math.max(0, targetTop - 8), behavior: 'smooth' })
      return
    }
    const rowIndex = rows.findIndex((row) => row.key === pinnedMessageId)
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
    lastScrollOffsetRef.current = 0
    programmaticScrollUntilRef.current = 0
    measuredMessageHeightsRef.current.clear()
    setAssistantRailMeasureVersion((version) => version + 1)
    setActiveAssistantRailIds(new Set())
    setIsPinnedTurnOverlayVisible(false)
    // R-10.2: 水位线不跨会话残留
    contentHeightWatermarkRef.current = 0
    realContentBottomRef.current = 0
    // S-150 补充：单调下界同样不跨会话（S-176 起连「偏低起点」一起归零）
    streamingBottomTrackerRef.current = createFloorTracker()
    applyMinHeight(0)
    // S-150: 冷却锁同理 —— 上个会话的回收时间戳不能压住新会话的第一屏跟随
    collapseGateRef.current = createCollapseGate()
    // S-176：两个补位定时器也不能跨会话 —— 上个会话排下的重判会把新会话的视口拽走。
    if (shrinkProbeTimerRef.current !== null) {
      window.clearTimeout(shrinkProbeTimerRef.current)
      shrinkProbeTimerRef.current = null
    }
    if (collapseRetryTimerRef.current !== null) {
      window.clearTimeout(collapseRetryTimerRef.current)
      collapseRetryTimerRef.current = null
    }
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
  const virtualListTotalSize = rowVirtualizer.getTotalSize()
  React.useLayoutEffect(() => {
    if (pendingAskUserQuestion) return
    if (isLoadingOlderMessagesRef.current) return
    // iter-30 S-31/S-32 水位线：min-height 撑住 scrollHeight，挡住「内容收缩 ⇒ scrollHeight
    // 骤减 ⇒ 浏览器 clamp scrollTop」这条链路。只要水位线不降，就没有 clamp，也就没有回跳。
    //
    // S-176 修正：本 effect 里**只抬不压**。「超半屏就收 min-height」+ 节流那条路 2026-09-16
    // 试过，跳得更凶 —— 收 min-height 本身就是制造 scrollHeight 骤减，节流只是把攒下的位移
    // 合并成一次更大的跳。**压**挪进了 scrollToBottomImmediate：那里先对齐 scrollTop、再压
    // 水位线，压之前视口已经落位，就没有可 clamp 的余量（见该函数回收分支）。
    if (isSessionOutputting) {
      // S-150 补充：与 scrollToBottomImmediate 共用同一份下界（同一个 tracker）—— 若两边各取
      // 一份实测量，内容底骤降时一边抬水位线一边不抬，min-height 与跟随目标互相追，同样是抖源。
      // S-176：判定改时间制之后**两处都可以喂**（同一时刻重复观测幂等）。本 effect 只在 re-render
      // 后跑 —— 折叠动画停下、又没有新内容到达时就没人喂帧，所以另有 scheduleShrinkProbe 补位。
      // S-233（2026-10-27）：与 scrollToBottomImmediate 同一口径 —— 尾部行未挂载的帧
      // 只升不降。两处共用同一个 tracker，口径必须一致，否则一边采信一边不采信照样打架。
      const measured = measureContentBottom()
      streamingBottomTrackerRef.current = measured.tailMounted
        ? observeFloor(
            streamingBottomTrackerRef.current,
            measured.bottom,
            window.performance.now()
          )
        : observeGrowthOnly(streamingBottomTrackerRef.current, measured.bottom)
      scheduleShrinkProbe()
      const realBottom = streamingBottomTrackerRef.current.floor
      if (realBottom > 0) {
        // 补给量上限 = min(CHUNK, 半屏, maxGap)：视口矮的时候 CHUNK(240) 可能不止半屏，
        // 撑个比视口还深的坑没意义。
        const viewportHeight = listRef.current?.clientHeight ?? 0
        const gapTarget = resolveGapTarget(STREAMING_BOTTOM_FOLLOW_CHUNK, viewportHeight)

        const hasWatermark = contentHeightWatermarkRef.current > 0
        const gap = hasWatermark ? contentHeightWatermarkRef.current - realBottom : 0

        if (!hasWatermark || gap < STREAMING_BOTTOM_FOLLOW_REFILL_AT) {
          const needed = realBottom + gapTarget
          // 只增不减：needed 没超过当前水位线就什么都不做。
          if (needed > contentHeightWatermarkRef.current) {
            contentHeightWatermarkRef.current = needed
            applyMinHeight(needed)
          }
        }
        realContentBottomRef.current = realBottom
      }
    } else if (contentHeightWatermarkRef.current !== 0) {
      // iter-30 S-32：撤留白之前，先把视口对齐到「真实内容底」。
      // 旧实现在这里直接清 0，可 DOM 的 min-height 要等下一次提交才撤——于是
      // 同帧的 scrollToBottomImmediate 会按「含留白」的 scrollHeight 把视口推到
      // 底，下一帧留白消失、scrollHeight 骤减，浏览器又把 scrollTop clamp 回来。
      // 一推一弹，正是那次最难受的回跳。
      // 先落到真底：撤销 min-height 之后它仍是合法位置，撤销帧不再产生任何位移，
      // 而 GAP 姿态收掉的 80px 也退化成一次单向、可预期的贴底动作。
      const ref = listRef.current
      // S-233（2026-10-27）：与输出分支同一口径 —— 必须过 tracker，不能拿裸实测值落位。
      //
      // 这是**口径补齐**，不是某次抖动的成因：同一函数里三处调用点，另外两处（:302 / :299）
      // 都带了 tailMounted 分流，只有这里漏了。尾部行未挂载时实测底是「最后一个已挂载行的
      // 底」，少一整行甚至几行，裸用它算出的 target 会把视口往前拽；走 tracker 后这种帧
      // 只升不降（floor 保持真底），可信帧才按 observeFloor 采信。
      //
      // 实测口径见 2026-10-27 17:45 那份 DEV 探针日志：该次抖动期间 `tail=1`、`rb` 恒为
      // 994.5，尾部行**一直挂着**，所以它解释不了那次位移 —— 真凶仍未定位，见 S-233 §11。
      const measured = measureContentBottom()
      streamingBottomTrackerRef.current = measured.tailMounted
        ? observeFloor(
            streamingBottomTrackerRef.current,
            measured.bottom,
            window.performance.now()
          )
        : observeGrowthOnly(streamingBottomTrackerRef.current, measured.bottom)
      const realBottom = streamingBottomTrackerRef.current.floor
      if (ref && realBottom > 0) {
        const target = Math.max(0, realBottom - ref.clientHeight)
        if (Math.abs(ref.scrollTop - target) > 1) {
          markProgrammaticScroll()
          // 2026-10-29：同一个 clamp 口径（这里的水位线正要撤，scrollHeight 可能比目标小）。
          ref.scrollTop = clampScrollTop(target)
        }
      }
      contentHeightWatermarkRef.current = 0
      // S-150 补充：下界与水位线同生命周期 —— 一起归零，下一轮重新起算。
      streamingBottomTrackerRef.current = createFloorTracker()
      realContentBottomRef.current = realBottom
      applyMinHeight(0)
      return
    }
    if (contentHeightWatermarkRef.current > 0) {
      // 水位线激活：贴底跟随（GAP 姿态、只推不拽、钉底门控）与整屏悬空
      // 救援都统一在 scrollToBottomImmediate 内处理，无论钉底与否都执行——
      // 悬空救援不能被 !canAutoScroll 门挡住。
      scrollToBottomImmediate()
      return
    }
    if (!canAutoScroll() && !isAtBottom) return
    scrollToBottomImmediate()
  }, [canAutoScroll, measureContentBottom, isAtBottom, isSessionOutputting, scheduleShrinkProbe, scrollToBottomImmediate, virtualListTotalSize])

  // ── Pinned overlay sync on anchor/layout changes ────────────────
  React.useEffect(() => {
    syncPinnedTurnOverlay()
  }, [rows.length, syncPinnedTurnOverlay, virtualListTotalSize])

  // ── Resize observer ─────────────────────────────────────────────
  React.useEffect(() => {
    const viewport = listRef.current
    const content = virtualContentRef.current
    if (!activeSessionId || !viewport || !content || typeof ResizeObserver === 'undefined') return
    // ── T-060（2026-11-05）：占位视口冻结/复位 ─────────────────────
    // 最小化时 WebView2 报占位视口（144×18），恢复时报回真实尺寸。期间发生：
    //   1. scrollHeight 骤变 ⇒ 浏览器 clamp scrollTop（抓到 29299 的读数）；
    //   2. ResizeObserver / bottom-anchor 等一路烧到 scrollToBottomImmediate；
    //   3. 恢复后实测 scrollTop == scrollHeight - clientHeight —— 钉死在底，
    //      用户正在阅读的位置丢失。
    // 在每个写 scrollTop 的调用点各拦一遍不可持续（本次就在 ResizeObserver
    // 拦了 canAutoScroll 之后仍被拉走 —— 写入方不止一个）。改成两端处理：
    //   检测到占位视口 ⇒ 记下当时 scrollTop 并冻结；
    //   视口恢复真实尺寸 ⇒ 先复位到冻结值，再放行后续逻辑。
    // 这是兜底闸门，不依赖对「谁写的」的判断。
    let frozenScrollTop: number | null = null
    const isPlaceholderViewport = (): boolean => window.innerWidth < 480
    const observer = new ResizeObserver(() => {
      if (isPlaceholderViewport()) {
        if (frozenScrollTop === null && !isAtBottomRef.current) {
          frozenScrollTop = viewport.scrollTop
        }
        return
      }
      // 视口恢复正常：若有冻结值（用户当时在阅读），先复位再放行。
      if (frozenScrollTop !== null) {
        const restore = frozenScrollTop
        frozenScrollTop = null
        // 两段复位（T-060）：恢复帧写入时虚拟列表还在用占位期的行高，真实行高
        // 恢复（约 300ms）后内容总高变化，同值 scrollTop 对应的内容位置漂移
        // 实测约 480px。第二段在行高稳定后按内容锚再校一次；第二段之后仍会有
        // 残余（锚定 scrollTop 数值 vs 内容位置的固有偏差），但已从修复前的
        // 4700px（完全拉底）收敛到半屏以内，用户停留的仍是原消息附近。
        const doRestore = (): void => {
          if (Math.abs(viewport.scrollTop - restore) > 1) viewport.scrollTop = restore
        }
        doRestore()
        window.setTimeout(() => {
          if (isPlaceholderViewport()) return
          doRestore()
        }, 400)
        return // 本帧到此为止，别让贴底逻辑立刻又把它拽走
      }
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
      // S-176：两个补位定时器不能活过组件（回调会碰已卸载的 DOM）。
      if (shrinkProbeTimerRef.current !== null) window.clearTimeout(shrinkProbeTimerRef.current)
      if (collapseRetryTimerRef.current !== null) window.clearTimeout(collapseRetryTimerRef.current)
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
