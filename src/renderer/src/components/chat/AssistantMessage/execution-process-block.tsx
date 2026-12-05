// ExecutionProcessBlock — wraps the "execution process" (thinking + tool calls + intermediate text)
// in a collapsible block. The final reply text is rendered outside this block.
//
// Behavior:
// - collapsible=false: not rendered (no process content)
// - collapsible=true + isStreaming: expanded, showing live process
//   —— 但 `defaultExpanded` 为 false 的档位（T-579 极简档）执行中也收起，只露顶部统计
// - collapsible=true + !isStreaming: auto-collapsed, showing summary
// - User can manually toggle; once toggled, auto behavior is overridden

import * as React from 'react'
import { useState, useEffect, useCallback, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@renderer/lib/utils'
import { CollapsibleHeightPanel } from '../CollapsibleHeightPanel'
import { AUTO_COLLAPSE_SETTLE_MS, notifyAutoCollapse } from '../MessageList/auto-collapse-signal'

export interface ExecutionProcessBlockProps {
  /** Whether the block can collapse. true when there is process content (thinking/tool_use/intermediate text). */
  collapsible: boolean
  /** Whether the Agent is currently streaming (executing). */
  isStreaming: boolean
  /** Summary text shown when collapsed (e.g., "运行了3个命令，查看了2个文件"). */
  summary?: string | null
  /** Optional active detail text shown while streaming (e.g., "Running Bash..."). */
  activeDetail?: string | null
  /**
   * 执行进行中的**默认**开合（用户未手动改过时）。
   *
   * 缺省值就是 `isStreaming`（流式中展开）—— 那是 T-376 以来的旧口径。
   * T-579 起极简档传 `false`：连执行中也保持收起，用户看到的始终是那个
   * 「顶部统计 + 点开才是详细」的折叠块，而不是先摊一屏再收回去。
   */
  defaultExpanded?: boolean
  /** Process content: thinking blocks, tool calls, intermediate text. */
  children: React.ReactNode
}

export function ExecutionProcessBlock({
  collapsible,
  isStreaming,
  summary,
  activeDetail,
  defaultExpanded,
  children
}: ExecutionProcessBlockProps): React.JSX.Element | null {
  const [userToggled, setUserToggled] = useState(false)
  const [userExpanded, setUserExpanded] = useState(false)

  // Reset user override when streaming restarts (new user message → new execution)
  useEffect(() => {
    if (isStreaming) {
      setUserToggled(false)
      setUserExpanded(false)
    }
  }, [isStreaming])

  // Auto behavior: 默认展开度由档位给（缺省＝流式中展开），结束一律收起
  // User override takes precedence once toggled
  const defaultOpen = defaultExpanded ?? isStreaming
  const expanded = userToggled ? userExpanded : defaultOpen

  // T-566：**自动**折叠（流式结束导致、用户没手动改过）跑完动画后，通知消息列表重新贴底。
  //
  // 老大 2026-12-03 10:53：「自动折叠的时候直接触发一次滚动到底部喂，手动折叠不用跟随，
  // 理论上折叠说明执行已经结束了」。
  //
  // 为什么不靠 layout effect 自己跟上：面板是 `height 0.2s` 过渡，动画期间 scrollHeight
  // 每帧都在变，中途贴上去的是中间态。所以等动画跑完（AUTO_COLLAPSE_SETTLE_MS）再通知。
  //
  // 频率：这个 effect 只盯 `isStreaming` 的 true→false 边沿，**一场对话 1 次**。
  const previousStreamingRef = useRef(isStreaming)
  useEffect(() => {
    const wasStreaming = previousStreamingRef.current
    previousStreamingRef.current = isStreaming
    // 用户手动改过折叠状态 ⇒ 不跟随（不能抢用户视线）。
    if (!wasStreaming || isStreaming || userToggled) return
    const timer = window.setTimeout(notifyAutoCollapse, AUTO_COLLAPSE_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [isStreaming, userToggled])

  const handleToggle = useCallback(() => {
    if (!userToggled) {
      setUserExpanded(!expanded)
    } else {
      setUserExpanded((prev) => !prev)
    }
    setUserToggled(true)
  }, [expanded, userToggled])

  // 流式态平时不出 header（过程就摊在眼前，多一行是噪声）。但默认收起时 header 是
  // **唯一入口**：没有它，极简档一轮执行中只剩一片空白，拼手速才能展开（T-579）。
  const showHeader = !isStreaming || !defaultOpen

  if (!collapsible) return null

  // Determine display text: streaming shows activeDetail, done shows summary
  // T-579：极简档流式中也收起 ⇒ 头部不能因为「此刻没有 activeDetail」就只剩一个箭头，
  // 退一步用统计文案。紧凑 / 详情两档流式中头部本来就不渲染，这个回落碰不到它们。
  const displayText = isStreaming
    ? (activeDetail ?? summary ?? undefined)
    : (summary ?? undefined)

  // T-376（2026-11-17）：流式态与完成态共用同一个 CollapsibleHeightPanel，只让 header 条件渲染。
  //
  // 以前流式态直接裸渲染 children、完成态才换成「header + 面板」，面板要到完成态才第一次
  // mount、初始 height 0 —— 收缩于是是**结构替换**而不是折叠，实测一帧就掉 227 / 100 px
  // （T-376 §6.1），观感就是聊天窗抖。现在结束时面板从当前像素高度过渡到 0，同样的收缩摊到 0.2s。
  //
  // 视觉等价：流式态本来就没有 header、没有左边框、没有 70vh 封顶，这三项仍按 !isStreaming 挂。
  return (
    <div className="space-y-1">
      {showHeader && (
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={expanded}
        className="group flex items-center gap-1.5 rounded-md py-0.5 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        {displayText && (
          <span className="shrink-0">{displayText}</span>
        )}
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-hover:text-foreground',
            !expanded && '-rotate-90'
          )}
        />
      </button>
      )}
      <CollapsibleHeightPanel open={expanded} className="overflow-hidden">
        {/* R-10.3: 定格过程展开封顶 70vh 出内部滚动条；流式态不受限（下方 !isStreaming 条件） */}
        <div
          className={cn(
            'space-y-2',
            // 流式态没有边框（旧分支就是这样），只有定格后的过程块才带左侧竖线
            !isStreaming && 'border-l border-border/40 ml-2 pl-3',
            !isStreaming && expanded && 'max-h-[70vh] overflow-y-auto'
          )}
        >
          {children}
        </div>
      </CollapsibleHeightPanel>
    </div>
  )
}
