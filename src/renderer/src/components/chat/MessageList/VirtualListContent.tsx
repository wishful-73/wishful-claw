import * as React from 'react'
import { ArrowDown } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { AssistantReplyRail } from './AssistantReplyRail'
import { MessageRow } from './MessageRow'
import { PinnedTurnBar } from './PinnedTurnBar'
import {
  getMessageColumnClass,
  hasEmptyAssistantContent,
  TAIL_LIVE_MESSAGE_COUNT,
  TAIL_STATIC_MESSAGE_COUNT,
  type MessageListRow,
  type MessageListProps
} from './utils'
import type { UnifiedMessage } from '@renderer/lib/api/types'
import type { RequestRetryState } from '@renderer/lib/agent/types'
import { isPinnedRow, shouldHidePinnedOriginal } from './pinned-turn-overlay'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

interface VirtualListContentProps {
  containerRef: React.RefObject<HTMLDivElement | null>
  listRef: React.RefObject<HTMLDivElement | null>
  virtualContentRef: React.RefObject<HTMLDivElement | null>
  rowVirtualizer: any & {
    getTotalSize: () => number
    getVirtualItems: () => Array<{ key: string | number; index: number; start: number }>
    measureElement: (el: Element | null) => void
  }
  handleListScroll: () => void
  hasLoadOlderRow: boolean
  loadOlderMessages: (preserveResidentHistory?: boolean) => Promise<number>
  isLoadingOlderMessages: boolean
  totalTurns: number
  loadedTurns: number
  pinnedTurnMessage: UnifiedMessage | null
  isPinnedTurnOverlayVisible: boolean
  onJumpToPinnedMessage: () => void
  rows: MessageListRow[]
  lastMessageRowIndex: number
  messageLookup: Map<string, UnifiedMessage>
  toolResultsLookup: Map<string, unknown>
  duplicatePlanReviewToolUseIds: Set<string>
  sessionAssistantMessageIds: string[]
  sessionToolUseIds: string[]
  streamingMessageId: string | null
  isAgentExecutionActive: boolean
  highlightedMessageId: string | null
  sessionRequestRetryState: RequestRetryState | null
  targetSessionId: string | null
  fullWidth: boolean
  isAtBottom: boolean
  /** T-583：流式期底部预留高度（px），加在内容区高度上，不是滚动目标的偏移量。 */
  bottomReserve: number
  animationsEnabled: boolean
  assistantRailItems: Array<{ id: string; sortOrder: number }>
  activeAssistantRailMessageIds: Set<string>
  handleJumpToAssistantMessage: (item: { id: string; sortOrder: number }) => Promise<void>
  scrollToBottom: () => void
  t: (key: string, options?: Record<string, unknown>) => string
  onEditUserMessage: MessageListProps['onEditUserMessage']
}

export function VirtualListContent(props: VirtualListContentProps): React.JSX.Element {
  const {
    containerRef,
    listRef,
    virtualContentRef,
    rowVirtualizer,
    handleListScroll,
    hasLoadOlderRow,
    loadOlderMessages,
    isLoadingOlderMessages,
    totalTurns,
    loadedTurns,
    pinnedTurnMessage,
    isPinnedTurnOverlayVisible,
    onJumpToPinnedMessage,
    rows,
    lastMessageRowIndex,
    toolResultsLookup,
    duplicatePlanReviewToolUseIds,
    sessionAssistantMessageIds,
    sessionToolUseIds,
    streamingMessageId,
    isAgentExecutionActive,
    highlightedMessageId,
    sessionRequestRetryState,
    targetSessionId,
    fullWidth,
    isAtBottom,
    bottomReserve,
    animationsEnabled,
    assistantRailItems,
    activeAssistantRailMessageIds,
    handleJumpToAssistantMessage,
    scrollToBottom,
    t,
    onEditUserMessage
  } = props

  // T-626-21：dsh 的 conversation.chat.flow（single 座）—— 聊天行列表。有注册条目时接管虚拟行
  // 渲染（滚动容器 / onScroll / 置顶条 / 回复轨 / 滚到底仍由本组件保留）；空座时不渲染任何节点，
  // 走现有虚拟列表，界面与改动前一致。
  const chatFlowEntries = useSlotEntries('conversation.chat.flow')

  // T-579（2026-12-06 17:54）：把聊天滚动区的**实测**高度写给子树。
  //
  // 过程块的封顶原来只写 `60vh` —— vh 只看窗口，可聊天区还要被输入框、固定层吃掉一截，
  // 窗口不最大化时 60vh 会越过可视区，“封住”看起来就像没封住。
  // 这里只挂一个 CSS 变量（`--chat-viewport-h`），不改布局、不进 state，
  // 消费端自己取 `min(60vh, 聊天区高度 * 0.6)`（见 render-density 的 deriveCapMaxHeight）。
  React.useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    const apply = (): void => {
      el.style.setProperty('--chat-viewport-h', `${el.clientHeight}px`)
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    return () => observer.disconnect()
  }, [listRef])

  // S-255: 吸附卡改成复合预览（图片 / 粘贴块 / 选中文件 / 命令 + 两行文本），
  // 组件内部的 memo 负责解析，这里只需要「消息是否换了一条」来做高度重测。
  // R-10.5 的「紧凑、不展开、不占满窗口」由 PinnedTurnBar 自己守着。
  const pinnedTurnMessageId = pinnedTurnMessage?.id ?? null

  // T-9: 吸附卡是浮在内容区顶部之上（absolute overlay），首行需要让出它的高度，
  // 否则顶部第一条消息被遮住。卡高走 ResizeObserver —— 两行截断时高度随内容变化。
  const pinnedCardRef = React.useRef<HTMLDivElement>(null)
  const [pinnedCardHeight, setPinnedCardHeight] = React.useState(0)

  React.useLayoutEffect(() => {
    const el = pinnedCardRef.current
    if (!el) {
      setPinnedCardHeight(0)
      return
    }
    const measure = (): void => setPinnedCardHeight(el.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [pinnedTurnMessageId, isPinnedTurnOverlayVisible])

  return (
    <div ref={containerRef} className="relative h-full w-full">
      <div
        ref={listRef}
        className="absolute inset-0 overflow-y-auto pl-7 md:pl-9"
        data-message-content
        // 同 ThinkingBlock：全局 `* { scroll-behavior: smooth }`（assets/main.css:323）会把每次
        // scrollTop 赋值变成平滑动画，与逐帧跟随对打。inline 覆盖成 auto（瞬时）。
        style={{ overflowAnchor: 'none', scrollBehavior: 'auto' }}
        onScroll={handleListScroll}
      >
        <div
          ref={virtualContentRef}
          className="relative w-full chat-content-surface"
          style={{
            // T-583：预留高度直接加在内容区高度上 —— “贴的底是有预留高度的底”。
            // 不能写成 padding-bottom：Tailwind preflight 是 border-box，
            // `height = totalSize` + 240 的 padding 会把最后一行裁掉 240px。
            height: `${rowVirtualizer.getTotalSize() + bottomReserve}px`
            // 注：R-10.2 的执行中高度水位线**不写在这里** —— 由 useMessageListScroll
            // 直写 el.style.minHeight（见 applyMinHeight）。只要 minHeight 不出现在 JSX 的
            // style 里，React 的 diff 就不会碰这个属性，手写的值留得住；写成 state 等于
            // 每抬一次水位线就整树 re-render 一趟。
          }}
        >
          {/* T-626-21：dsh 的 conversation.chat.flow（single 座）—— 有注册条目时用 SlotOutlet 接管
              行列表，取代虚拟行渲染；否则走现有虚拟列表。只传本仓真实存在的字段：entries（行数据）
              与 pendingInputs（本仓无待发队列模型，传 []）；上游 cwd/openFile/... 本仓无数据，省略。 */}
          {chatFlowEntries.length > 0 ? (
            <SlotOutlet name="conversation.chat.flow" props={{ entries: rows, pendingInputs: [] }} />
          ) : (
            rowVirtualizer.getVirtualItems().map((virtualRow: any) => {
            const isLoadOlderRow = hasLoadOlderRow && virtualRow.index === 0
            const rowIndex = virtualRow.index - (hasLoadOlderRow ? 1 : 0)
            // 顶部间距加在行上而不是滚动容器上：容器 padding-top 会让虚拟列表的
            // item 0 起点与 scrollTop=0 错开（virtualizer 未设 scrollMargin），
            // 行内 padding 则由 measureElement 自动量进行高，不动任何滚动数学。
            // 有「加载更早」行时它自带 pt-3，不叠加。
            const isFirstVisualRow = rowIndex === 0 && !hasLoadOlderRow

            // T-624：副本出现后，原文那一行藏起来（保留高度）。
            // 卡片只显示两行截断，长消息的原文会从卡片下摆露出来变成两份。
            const pinnedRow =
              !isLoadOlderRow && pinnedTurnMessageId ? rows[rowIndex] : undefined
            const hidePinnedOriginal = shouldHidePinnedOriginal({
              overlayVisible: isPinnedTurnOverlayVisible,
              rowIsPinnedMessage: pinnedRow
                ? isPinnedRow(pinnedRow, pinnedTurnMessageId as string)
                : false
            })

            return (
              <div
                key={virtualRow.key}
                ref={rowVirtualizer.measureElement}
                data-index={virtualRow.index}
                className={
                  isFirstVisualRow
                    ? 'absolute left-0 top-0 w-full pt-3'
                    : 'absolute left-0 top-0 w-full'
                }
                style={{
                  transform: `translateY(${virtualRow.start}px)`,
                  // T-9: 吸附卡可见时首行让位（inline style 覆盖 pt-3）
                  ...(isFirstVisualRow && isPinnedTurnOverlayVisible && pinnedCardHeight > 0
                    ? { paddingTop: `${Math.ceil(pinnedCardHeight)}px` }
                    : {}),
                  // T-624：`visibility` 不动布局（高度仍参与测量），不会把下面的内容顶上去
                  ...(hidePinnedOriginal ? { visibility: 'hidden' as const } : {})
                }}
              >
                {isLoadOlderRow ? (
                  <div
                    className={`${getMessageColumnClass(fullWidth)} flex justify-center pb-3 pt-3 animate-in fade-in-0 duration-200`}
                  >
                    <button
                      type="button"
                      className="rounded-full border border-border/70 bg-background/92 px-3 py-1.5 text-xs text-muted-foreground shadow-sm backdrop-blur-sm transition-colors hover:text-foreground disabled:cursor-wait disabled:opacity-70"
                      onClick={() => void loadOlderMessages(true)}
                      disabled={isLoadingOlderMessages}
                    >
                      {t(
                        isLoadingOlderMessages
                          ? 'messageList.loadingOlderProgress'
                          : 'messageList.loadOlderProgress',
                        { loadedTurns, totalTurns }
                      )}
                    </button>
                  </div>
                ) : (
                  (() => {
                    const row = rows[rowIndex]
                    if (!row) return null

                    const liveCutoffIndex = Math.max(
                      0,
                      lastMessageRowIndex - TAIL_LIVE_MESSAGE_COUNT
                    )
                    const disableAnimation =
                      lastMessageRowIndex >= 0
                        ? rowIndex >=
                          Math.max(0, lastMessageRowIndex - (TAIL_STATIC_MESSAGE_COUNT - 1))
                        : false

                    const item = row.data
                    const message = item.kind === 'message' ? item.message : undefined
                    const originMessageId = item.kind === 'message' ? item.originMessageId : null
                    const isLastUserMessage = item.isLastUserMessage
                    const isLastAssistantMessage = item.isLastAssistantMessage
                    const isEmptyAssistantLoading =
                      message !== undefined &&
                      isLastAssistantMessage &&
                      isAgentExecutionActive &&
                      hasEmptyAssistantContent(message)
                    const isStreaming =
                      Boolean(message) &&
                      (streamingMessageId === originMessageId || isEmptyAssistantLoading)
                    const rowRenderMode =
                      !isStreaming && rowIndex < liveCutoffIndex ? 'static' : undefined

                    return (
                      <MessageRow
                        item={item}
                        sessionId={targetSessionId}
                        sessionAssistantMessageIds={sessionAssistantMessageIds}
                        sessionToolUseIds={sessionToolUseIds}
                        isStreaming={isStreaming}
                        isLastUserMessage={isLastUserMessage}
                        isLastAssistantMessage={isLastAssistantMessage}
                        disableAnimation={disableAnimation}
                        toolResults={originMessageId ? (toolResultsLookup.get(originMessageId) as any) : undefined}
                        hiddenToolUseIds={duplicatePlanReviewToolUseIds}
                        anchorMessageId={null}
                        highlightMessageId={highlightedMessageId}
                        renderMode={rowRenderMode}
                        requestRetryState={
                          isLastAssistantMessage ? (sessionRequestRetryState ?? null) : null
                        }
                        fullWidth={fullWidth}
                        onEditUserMessage={onEditUserMessage}
                      />
                    )
                  })()
                )}
              </div>
            )
            })
          )}
        </div>
      </div>

      <AnimatePresence>
        {pinnedTurnMessage && isPinnedTurnOverlayVisible && (
          <motion.div
            key="pinned-turn"
            ref={pinnedCardRef}
            className="pinned-turn-surface absolute left-0 right-0 top-0 z-20 bg-background pb-2 pl-7 pr-14 pt-1 md:pl-9"
            initial={animationsEnabled ? { opacity: 0, y: -6 } : false}
            animate={{ opacity: 1, y: 0 }}
            exit={animationsEnabled ? { opacity: 0, y: -6 } : undefined}
            transition={animationsEnabled ? { duration: 0.15, ease: 'easeOut' } : { duration: 0 }}
          >
            <div className={getMessageColumnClass(fullWidth)}>
              <PinnedTurnBar message={pinnedTurnMessage} onJump={onJumpToPinnedMessage} />
            </div>
            {/* R-10.1: 底部渐隐遮罩——吸附卡是不透明底色，向下渐隐融入消息流 */}
            <div
              aria-hidden
              className="pinned-turn-fade pointer-events-none absolute inset-x-0 top-full h-4 bg-gradient-to-b from-background to-transparent"
            />
          </motion.div>
        )}
      </AnimatePresence>

      <AssistantReplyRail
        items={assistantRailItems as any}
        activeMessageIds={activeAssistantRailMessageIds}
        onJump={handleJumpToAssistantMessage}
      />

      {/* 渲染档位快捷入口已移到右上角会话操作块内（S-225）：
          挂在这里会被那块 `right-3 top-3 z-30` 整个盖住，见 RenderDensityToggle 文件头。 */}

      <AnimatePresence>
        {!isAtBottom && (
          <motion.div
            key="scroll-to-bottom"
            className="absolute bottom-4 left-1/2 z-10"
            initial={animationsEnabled ? { opacity: 0, scale: 0.9, y: 4, x: '-50%' } : false}
            animate={{ opacity: 1, scale: 1, y: 0, x: '-50%' }}
            exit={animationsEnabled ? { opacity: 0, scale: 0.9, y: 4, x: '-50%' } : undefined}
            transition={animationsEnabled ? { duration: 0.15, ease: 'easeOut' } : { duration: 0 }}
          >
            <button
              onClick={scrollToBottom}
              className="flex items-center gap-1.5 rounded-full border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-lg backdrop-blur-sm transition-all duration-200 hover:-translate-y-0.5 hover:text-foreground hover:shadow-xl"
            >
              <ArrowDown className="size-3" />
              {t('messageList.scrollToBottom')}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
