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
import { ChevronDown, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@renderer/lib/utils'
import { CollapsibleHeightPanel } from '../CollapsibleHeightPanel'
import { AUTO_COLLAPSE_SETTLE_MS, notifyAutoCollapse } from '../MessageList/auto-collapse-signal'
import { deriveCapMaxHeight } from '../render-density'
import { useStickToBottom } from './use-stick-to-bottom'

export interface ExecutionProcessBlockProps {
  /** Whether the block can collapse. true when there is process content (thinking/tool_use/intermediate text). */
  collapsible: boolean
  /** Whether the Agent is currently streaming (executing). */
  isStreaming: boolean
  /**
   * **这一块**是否还在跑（T-623 二轮，2026-12-10 08:39）。
   *
   * 与 `isStreaming` 不是一回事：一轮被上下文压缩卡片切成多段时，
   * 前序段（`fragment.position === 'before'`）属于「这一轮在跑、但这一块已经跑完」。
   * 老大原话：「任何档位在压缩组件上方的 都应该按已结束形态渲染」。
   *
   * 外观全部认它：转圈、「执行中」占位、hover 动作文案、结束态的左侧竖线。
   * 缺省等于 `isStreaming`（不传就是旧行为）。
   */
  isActive?: boolean
  /** Summary text shown when collapsed (e.g., "运行了3个命令，查看了2个文件"). */
  summary?: string | null
  /** Optional active detail text shown while streaming (e.g., "Running Bash...").
   *  T-619（2026-12-09）起**不再当标题文案** —— 它只在 hover 时作 `title` 露出，
   *  可见的那一行永远是统计。 */
  activeDetail?: string | null
  /**
   * **默认**开合（用户未手动改过时）。缺省值就是 `isStreaming`（流式中展开）。
   *
   * T-579 起由 `deriveProcessBlockExpanded(density, isStreaming)` 算好传进来：
   * 三档执行中都展开，结束后三档一律收起（极简档也不例外）。
   */
  defaultExpanded?: boolean
  /** 内容区封顶高度（vh），缺省 60。极简档过程盒子传 55。 */
  contentMaxVh?: number
  /** 内容盒的最低高度（px），0 = 不设底线。T-605：极简档执行中不让窗体缩小把盒子压成一条。 */
  minContentPx?: number
  /** 执行中也封顶？缺省 false（R-10.3 老口径：只有定格后封）。极简档传 true。 */
  capWhileStreaming?: boolean
  /**
   * **执行中**是否也出折叠块 header（可收起）。缺省 false = 执行中不出现 header。
   *
   * 老大 2026-12-05 17:35：只有极简档执行中就有折叠块；紧凑 / 详情执行中过程直接摊开，
   * 结束后才出现折叠块——三档收尾后都收起（2026-12-05 20:36）。
   */
  showChromeWhileStreaming?: boolean
  /** Process content: thinking blocks, tool calls, intermediate text. */
  children: React.ReactNode
}

export function ExecutionProcessBlock({
  collapsible,
  isStreaming,
  isActive,
  summary,
  activeDetail,
  defaultExpanded,
  contentMaxVh = 60,
  minContentPx = 0,
  capWhileStreaming = false,
  showChromeWhileStreaming = false,
  children
}: ExecutionProcessBlockProps): React.JSX.Element | null {
  const { t } = useTranslation('chat')
  // 「这一块在跑」与「这一轮在跑」是两件事：压缩卡片切出来的前序段属于前者 false。
  // 外观（转圈 / 占位 / 竖线 / hover 文案）全认 `active`；
  // 生命周期（重置、自动折叠通知、贴底跟随）仍认 `isStreaming` —— 那一轮确实还在跑。
  const active = isActive ?? isStreaming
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

  // 非活跃块（前序段）按**已结束形态**出 header（T-623 二轮）：
  // 否则紧凑 / 详情的前序段收起后既没 header、内容又高度归零，整段过程人间蒸发。
  const showHeader = !active || showChromeWhileStreaming

  // T-579：内容区是否封顶。R-10.3 老口径是「只有定格 + 展开才封」，极简档把这个盒子
  // 当屏幕占位来用，所以执行中也封（`capWhileStreaming`），否则流式一久就又漫出一屏。
  const capContent = expanded && (capWhileStreaming || !active)

  // 盒子封顶后整页不再跟着长，真正在动的是盒子自己的滚动条 —— 不跟底的话
  // 用户永远停在盒子开头那几行（看起来和「流式卡死」一模一样）。
  //
  // T-611（2026-12-08 15:20 老大：「跑着跑着就没有贴底了」）：跟随**不能**靠 `children` 引用变化
  // 触发 —— 思考块/工具输出在自己的容器里长高，这一层的 `children` 引用根本不变；
  // 判据也**不能**是「距离 < 24」—— 内容越长距离越大，长高触发的 onScroll 会把跟随判成关。
  // 现在交给 `useStickToBottom`：`ResizeObserver` 盯内容层几何，长高 ≠ 用户上滚。
  const stickEnabled = isStreaming && capContent
  const { ref: contentRef, onScroll: handleContentScroll } = useStickToBottom<HTMLDivElement>({
    enabled: stickEnabled,
    restart: isStreaming
  })

  if (!collapsible) return null

  // T-619（2026-12-09 老大：「极简模式下执行中 折叠块的标题只需要统计就行 不需要显示当前是运行读取文件
  // 还是shell，主要是这个本身在聊天输入框上方有状态显示的」）：
  // 执行中这一行**只放统计**。动作（「正在执行 Shell 命令: …」）交给输入框上方那条状态条，
  // 两处说是重复，而且标题还会把命令截成半句（T-598 的账）。
  //
  // 但统计要等第一个工具落地才由 `buildProcessSummary` 算得出来 —— 一轮刚起步那几秒是空的：
  //   · 不能回落 `activeDetail`：会先闪一句动作文案、半秒后换成统计，**同一行跳一下**，比空着更难看；
  //   · 也不能什么都不放：极简档这个 header 是常驻的，只剩一个箭头就是 T-579 踩过的坑。
  // 所以给一个固定占位「执行中」：占位 → 统计是同一语义的延展，切过去不跳。
  //
  // 结束态本来就是统计，这里一个字都不改（结束无统计时也不硬塞占位）。
  const runningPlaceholder = active
    ? t('assistantMessage.processRunning', { defaultValue: '执行中' })
    : undefined
  const displayText = summary?.trim() ? summary : runningPlaceholder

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
      // T-605（老大 2026-12-08 10:36）：闸门已在内容盒里，标题永远在流内 —— 不用 sticky，
      // 也就不需要遮罩。于是四轮补丁的互相牺牲全部消失，标题回到 T-598 验收时的药丸本身。
      //
      // 外层仍然保留，但只干一件事：标题下方 15px 留白（老大 2026-12-07 17:47）。
      // 它完全透明（无底色 / 无模糊 / 无圆角），所以不会被看成一条横条。
      <div className="pb-[15px]">
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={expanded}
        // T-619：标题只放统计；完整动作文案退到原生 title（hover 才看得到），不占那一行。
        // T-623 二轮：非活跃块（前序段）不挂动作文案 —— 那是当前正在跑的那一段的事。
        title={active ? activeDetail ?? undefined : undefined}
        className={cn(
          // 标题只是「这一堆过程叫什么」，不该比下面那些思考/工具条目更抢眼 ——
          // 字号比条目小一档（text-xs vs text-sm），颜色再压一层（-foreground/80）。
          //
          // 2026-12-08 11:26 老大：「完全透明，执行前和执行结束都是，不需要去研究其它乱七八糟」。
          // 药丸不要底色、不要模糊 —— 就是一行文字 + 箭头，浮在背景图上不抢注意力。
          // 注意：别再加回 `bg-background/*` —— 有底就是一块色块，无论多透都显突兀。
          'group flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-muted-foreground/80 transition-colors hover:text-foreground'
        )}
      >
        {/* T-619：执行中的转圈标记。复用左栏项目行运行态同款 `Loader2` + `animate-spin`
            （`workspace-sidebar-items.tsx:439-441`）—— 它只是个**状态指示**，不是「点一下重跑」的按钮，
            所以不挂 onClick（点它跟点标题一样只是收/展）。 */}
        {active && (
          <Loader2
            className="size-3 shrink-0 animate-spin text-muted-foreground/60 pointer-events-none"
            aria-hidden="true"
          />
        )}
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
          onScroll={stickEnabled ? handleContentScroll : undefined}
          style={capContent ? { maxHeight: deriveCapMaxHeight(contentMaxVh, minContentPx) } : undefined}
          className={cn(
            'space-y-2',
            // 流式态没有边框（旧分支就是这样），只有定格后的过程块才带左侧竖线。
            // T-623 二轮：判据换成「这一块在跑吗」—— 前序段已经是结束形态，带竖线。
            !active && 'border-l border-border/40 ml-2 pl-3',
            capContent && 'overflow-y-auto'
          )}
        >
          {children}
        </div>
      </CollapsibleHeightPanel>
    </div>
  )
}
