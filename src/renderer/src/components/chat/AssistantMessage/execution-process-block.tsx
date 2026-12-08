// ExecutionProcessBlock — wraps the "execution process" (thinking + tool calls + intermediate text)
// in a collapsible block. The final reply text is rendered outside this block.
//
// Behavior:
// - collapsible=false: not rendered (no process content)
// - collapsible=true + isStreaming: expanded, showing live process
// - collapsible=true + !isStreaming: collapsed unless the tier says stay open（极简档）
// - 内容区封顶高度、执行中是否也封，由 `contentMaxVh` / `capWhileStreaming` 给
// - User can manually toggle; once toggled, auto behavior is overridden

import * as React from 'react'
import { useState, useEffect, useCallback, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@renderer/lib/utils'
import { CollapsibleHeightPanel } from '../CollapsibleHeightPanel'
import { AUTO_COLLAPSE_SETTLE_MS, notifyAutoCollapse } from '../MessageList/auto-collapse-signal'
import { deriveCapMaxHeight } from '../render-density'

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
   * **默认**开合（用户未手动改过时）。缺省值就是 `isStreaming`（流式中展开）。
   *
   * T-579 起由 `deriveProcessBlockExpanded(density, isStreaming)` 算好传进来：
   * 三档执行中都展开，结束后三档一律收起（极简档也不例外）。
   */
  defaultExpanded?: boolean
  /** 内容区封顶高度（vh），缺省 60。极简档过程盒子传 50。 */
  contentMaxVh?: number
  /** 执行中也封顶？缺省 false（R-10.3 老口径：只有定格后封）。极简档传 true。 */
  capWhileStreaming?: boolean
  /**
   * **执行中**是否也出折叠块 header（可收起）。缺省 false = 执行中不出现 header。
   *
   * 老大 2026-12-05 17:35：只有极简档执行中就有折叠块；紧凑 / 详情执行中过程直接摊开，
   * 结束后才出现折叠块——三档收尾后都收起（2026-12-05 20:36）。
   */
  showChromeWhileStreaming?: boolean
  /**
   * header 是否 sticky（贴在滚动容器顶部常驻）。
   *
   * T-579 返工（老大 2026-12-07 09:19）：「滚动滚动条能出新内容，然后折叠块的标题不见了」。
   * 执行中整条消息封顶后，滚动容器在 `ContentRenderer` 外层，header 就在它内部 ——
   * 不给 sticky 就跟着内容一起滚走。只在「外层真的封了」时传 true。
   */
  stickyHeader?: boolean
  /** Process content: thinking blocks, tool calls, intermediate text. */
  children: React.ReactNode
}

export function ExecutionProcessBlock({
  collapsible,
  isStreaming,
  summary,
  activeDetail,
  defaultExpanded,
  contentMaxVh = 60,
  capWhileStreaming = false,
  showChromeWhileStreaming = false,
  stickyHeader = false,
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

  // Auto behavior: 默认展开度由档位给（缺省＝流式中展开）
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

  // 流式态默认不出 header（过程就摊在眼前，多一行是噪声）—— 但极简档例外：
  // 它执行中就是那个可收起的折叠块（`showChromeWhileStreaming`）。定格后三档都要 header。
  const showHeader = !isStreaming || showChromeWhileStreaming

  // T-579：内容区是否封顶。R-10.3 老口径是「只有定格 + 展开才封」，极简档把这个盒子
  // 当屏幕占位来用，所以执行中也封（`capWhileStreaming`），否则流式一久就又漫出一屏。
  const capContent = expanded && (capWhileStreaming || !isStreaming)

  // 盒子封顶后整页不再跟着长，真正在动的是盒子自己的滚动条 —— 不跟底的话
  // 用户永远停在盒子开头那几行（看起来和「流式卡死」一模一样）。只在用户没手动上翻时跟，
  // 新一轮流式（isStreaming 重新变 true）复位成跟随。
  const contentRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  useEffect(() => {
    if (isStreaming) stickToBottomRef.current = true
  }, [isStreaming])
  useEffect(() => {
    if (!isStreaming || !capContent) return
    const el = contentRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [children, isStreaming, capContent])
  const handleContentScroll = useCallback(() => {
    const el = contentRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
  }, [])

  if (!collapsible) return null

  // Determine display text: streaming shows activeDetail, done shows summary
  // 流式态没有 activeDetail 时退一步用统计文案（极简档这个头部是常驻的，不能只剩一个箭头）。
  const displayText = isStreaming
    ? (activeDetail ?? summary ?? undefined)
    : (summary ?? undefined)

  // T-376（2026-11-17）：流式态与完成态共用同一个 CollapsibleHeightPanel，只让 header 条件渲染。
  //
  // 以前流式态直接裸渲染 children、完成态才换成「header + 面板」，面板要到完成态才第一次
  // mount、初始 height 0 —— 收缩于是是**结构替换**而不是折叠，实测一帧就掉 227 / 100 px
  // （T-376 §6.1），观感就是聊天窗抖。现在结束时面板从当前像素高度过渡到 0，同样的收缩摊到 0.2s。
  //
  // 视觉等价：流式态本来就没有 header、没有左边框，这两项仍按 !isStreaming 挂。
  return (
    <div className="space-y-1">
      {showHeader && (
      // T-604 续（老大 2026-12-08 08:4x「元素还是会滚动到标题背后去」）：
      // sticky 和背景必须挂在**满宽**的那一层上。原来它们跟 button 挤在一起，而
      // `<button>` 是 shrink-to-fit（宽 = 内容宽，实测 121px），背景只有文字那么宽，
      // 正文滚上来时从右侧整片透出 —— 看上去就像标题被内容压住。
      // 现在外包一层 div 承担 sticky / 背景 / 15px 间隔带，button 保持原样
      // （箭头仍紧跟文字，T-598 的 `py-1` 与截断都不动）。
      <div
        className={cn(
          stickyHeader && [
            'sticky top-0 z-10 bg-background/85 backdrop-blur-sm',
            'after:pointer-events-none after:absolute after:inset-x-0 after:top-full',
            'after:h-[15px] after:bg-background/85 after:backdrop-blur-sm'
          ]
        )}
      >
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={expanded}
        className={cn(
          // T-598：标题只是「这一堆过程叫什么」，不该比下面那些思考/工具条目更抢眼 ——
          // 字号比条目小一档（text-xs vs text-sm），颜色再压一层（-foreground/80）。
          'group flex max-w-full items-center gap-1.5 rounded-md py-1 text-left text-xs text-muted-foreground/80 transition-colors hover:text-foreground',
          // 外层滚动容器就在上一层，sticky 参照它；背景必须能挡住内容，否则会从字缝里穿过去。
          // T-598：原来是不透明 `bg-background` —— 开着背景图时像贴上去一张灰纸，
          // 与 `SessionTodoPanel` / 贴底按钮那批浮层（`bg-background/80 + backdrop-blur`）不是一套。
          //
          // T-598 续（老大 2026-12-07 14:50「右边有圆角左边没有」）：原来还有 `-mx-2`，
          // 把这块横向推出滚动容器内容区 8px。`overflow-y-auto` 会顺带把 `overflow-x` 算成 auto，
          // 而左侧溢出在 LTR 里是够不着的 —— 于是左圆角被裁平、右侧因宽度被封在内容区里圆角完好，
          // 看上去就像只切了一边。现在去掉 `-mx-2`：盒子贴在滚动容器左右边界上（内容区本来就没有
          // 横向 padding，宽度没变小），文字位置不动（仍靠 `px-2` 的 8px 缩进），两边圆角一致。
          //
          // T-604：15px 间隔与 sticky/背景一起移到了外层满宽 div 上（见上方注释）。
          'px-2'
        )}
      >
        {displayText && (
          // T-598：极简档这个标题装的是「正在执行 Shell 命令: <整条命令>」，
          // 原来 `shrink-0` 让它整条铺开，箭头被挤到远右端。改成单行省略。
          <span className="min-w-0 truncate">{displayText}</span>
        )}
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-hover:text-foreground',
            !expanded && '-rotate-90'
          )}
        />
      </button>
      </div>
      )}
      <CollapsibleHeightPanel open={expanded} className="overflow-hidden">
        {/* R-10.3 + T-579：封顶高度由档位给（默认 60vh，极简过程盒子 50vh），执行中是否封由 capWhileStreaming 定。
            用内联 style 而不是动态 Tailwind 类 —— 档位算出来的数字拼不进类名，Tailwind 扫不到就静默失效。 */}
        <div
          ref={contentRef}
          onScroll={handleContentScroll}
          style={capContent ? { maxHeight: deriveCapMaxHeight(contentMaxVh) } : undefined}
          className={cn(
            'space-y-2',
            // 流式态没有边框（旧分支就是这样），只有定格后的过程块才带左侧竖线
            !isStreaming && 'border-l border-border/40 ml-2 pl-3',
            capContent && 'overflow-y-auto'
          )}
        >
          {children}
        </div>
      </CollapsibleHeightPanel>
    </div>
  )
}
