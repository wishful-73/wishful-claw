/*
 * T-658：聊天窗 SubAgentCard 与右栏 SubAgentsPanel 共用的子 Agent 卡片展示层。
 *
 * 只做纯展示：数据与回调全部由适配器喂入（见 SubAgentCardViewProps）；不读 store、
 * 不发 IPC。标题/状态/摘要口径在这里收口，避免聊天窗与面板两套文案分叉。
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Brain, ChevronDown, ChevronRight, Square, icons } from 'lucide-react'
import { motion, AnimatePresence } from 'motion/react'

import { formatDurationMs } from '@renderer/lib/format-duration'
import { subAgentRegistry } from '@renderer/lib/agent/sub-agents/registry'
import { generateStepDescription, getStepStatusColor, getStepStatusIcon } from '@renderer/lib/agent/sub-agents/step-descriptions'
import { isEarlyResolved, resolveSubAgentApproval } from '@renderer/lib/tools/sub-agent-approval'
import { cn } from '@renderer/lib/utils'
import type { ToolCallState } from '@renderer/lib/agent/types'

export type SubAgentCardActivationMode = 'toggle' | 'open-detail'

type TranslateFn = (key: string, options?: Record<string, unknown>) => string

export interface SubAgentStatusParams {
  isQueued: boolean
  isRunning: boolean
  isError: boolean
  reportStatus?: string | null
  endReason?: string | null
}

export interface SubAgentSummaryParams {
  isRunning: boolean
  callCount: number
  descriptionText: string
  promptText: string
  statusText: string
  /** 可选兜底（面板侧可传报告/错误摘要）；聊天窗不传，保持原有口径。 */
  fallbackText?: string
}

export interface SubAgentCardViewProps {
  displayName: string
  /** 卡片标题（T-686：Description → prompt 首行 → displayName）；不传则回退 displayName。 */
  title?: string
  summaryText: string
  statusText: string
  elapsed?: number | null
  iterationCount: number
  callCount: number
  totalTokens: string | null
  isRunning: boolean
  isQueued: boolean
  isError: boolean
  isBackground: boolean
  toolCalls: ToolCallState[]
  hasSteps: boolean
  isExpanded: boolean
  onToggleExpanded: () => void
  onStop: () => void
  onOpenDetail: () => void
  /** 聊天窗 = toggle（点行切展开）；面板 = open-detail（点行进详情）。 */
  activationMode?: SubAgentCardActivationMode
  /** 是否显示聊天窗 header 右侧的「查看详情」显式入口（面板整行即入口，不显示）。 */
  showOpenDetailEntry?: boolean
  /** 仅面板侧传入：保持 `[data-subagent-card]` 选择器；聊天窗不传，不新增 DOM 属性。 */
  dataSubagentCard?: string
}

export function getSubAgentIcon(agentName: string): React.ReactNode {
  const def = subAgentRegistry.get(agentName)
  if (def?.icon && def.icon in icons) {
    const IconComp = icons[def.icon as keyof typeof icons]
    return <IconComp className="size-3.5" />
  }
  return <Brain className="size-3.5" />
}

export function formatElapsed(ms: number): string {
  // S-245：与工具卡 / 操作栏同一口径，别在这里另写一套（原来秒档带 1 位小数）。
  return formatDurationMs(ms)
}

export function resolveSubAgentStatusText(params: SubAgentStatusParams, t: TranslateFn): string {
  const { isQueued, isRunning, isError, reportStatus, endReason } = params
  if (isQueued) return t('subAgent.queued', { defaultValue: 'Queued' })
  if (isRunning) {
    return reportStatus === 'retrying'
      ? t('subAgent.synthesizing', { defaultValue: 'Synthesizing report…' })
      : t('subAgent.working')
  }
  if (isError) {
    if (endReason === 'max_iterations') {
      return t('subAgent.maxIterations', { defaultValue: 'iteration limit reached' })
    }
    if (endReason === 'aborted') {
      return t('subAgent.aborted', { defaultValue: 'aborted' })
    }
    return t('subAgent.failed')
  }
  return reportStatus === 'fallback'
    ? t('subAgent.doneSynthesized', { defaultValue: 'Done (synthesized)' })
    : t('subAgent.done')
}

export function resolveSubAgentSummaryText(params: SubAgentSummaryParams): string {
  const { isRunning, callCount, descriptionText, promptText, statusText, fallbackText } = params
  if (!isRunning && callCount > 0) return `完成 ${callCount} 次工具调用`
  if (isRunning && callCount > 0) return `已执行 ${callCount} 次工具调用`
  return (
    descriptionText ||
    promptText.replace(/\s+/g, ' ').trim() ||
    fallbackText ||
    statusText
  )
}

// ── Step List ──

function SubAgentStepList({
  toolCalls,
  isRunning
}: {
  toolCalls: ToolCallState[]
  isRunning: boolean
}): React.JSX.Element {
  const [, forceUpdate] = React.useReducer((x: number) => x + 1, 0)
  const listRef = React.useRef<HTMLDivElement | null>(null)

  // S-179: the step list only ever grows downwards, so the 240px viewport has to follow it.
  // The effect keys on the length alone: that is the only signal for "one more step", and it also
  // catches in-place mutations of the array. Keying on the array itself would fire on every frame
  // along the fallback path, where `toolCalls` is rebuilt by a `.map()` on each render.
  // The scroll runs inside a rAF because the appended row is not laid out yet when the effect fires.
  // These hooks must stay ABOVE the early return below: splitting them across the two render paths
  // breaks the rules of hooks.
  React.useEffect(() => {
    const node = listRef.current
    if (!node) return
    const frame = requestAnimationFrame(() => {
      node.scrollTop = node.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [toolCalls.length])

  if (toolCalls.length === 0) {
    return (
      <div className="px-3 py-1.5 text-[11px] text-muted-foreground/50">
        {isRunning ? '准备中...' : '无工具调用'}
      </div>
    )
  }

  return (
    <div ref={listRef} className="max-h-[240px] overflow-y-auto px-3 py-1">
      {toolCalls.map((tc, idx) => {
        const desc = generateStepDescription(tc)
        const statusIcon = getStepStatusIcon(tc.status)
        const statusColor = getStepStatusColor(tc.status)
        const needsApproval = tc.status === 'pending_approval'
        const alreadyResolved = needsApproval && isEarlyResolved(tc.id)
        return (
          <div
            key={tc.id ?? idx}
            className="flex items-center gap-2 py-0.5 text-[11px] leading-5"
          >
            <span className={cn('shrink-0 text-[10px]', statusColor)} aria-hidden="true">
              {statusIcon}
            </span>
            <span className="min-w-0 truncate text-foreground/70">{desc}</span>
            {needsApproval && !alreadyResolved ? (
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 transition-colors hover:bg-emerald-500/20 dark:text-emerald-400"
                  onClick={(e) => { e.stopPropagation(); resolveSubAgentApproval(tc.id, true); forceUpdate() }}
                >
                  同意
                </button>
                <button
                  type="button"
                  className="rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive transition-colors hover:bg-destructive/20"
                  onClick={(e) => { e.stopPropagation(); resolveSubAgentApproval(tc.id, false); forceUpdate() }}
                >
                  拒绝
                </button>
              </span>
            ) : alreadyResolved ? (
              <span className="shrink-0 text-[10px] text-muted-foreground/50">处理中...</span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

// ── Shared View ──

export function SubAgentCardView({
  displayName,
  title,
  summaryText,
  statusText,
  elapsed,
  iterationCount,
  callCount,
  totalTokens,
  isRunning,
  isQueued,
  isError,
  isBackground,
  toolCalls,
  hasSteps,
  isExpanded,
  onToggleExpanded,
  onStop,
  onOpenDetail,
  activationMode = 'toggle',
  showOpenDetailEntry = false,
  dataSubagentCard
}: SubAgentCardViewProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const icon = getSubAgentIcon(displayName)
  const metaText = [
    statusText,
    elapsed != null ? formatElapsed(elapsed) : '',
    iterationCount > 0 ? t('subAgent.iter', { count: iterationCount }) : '',
    callCount > 0 ? t('subAgent.calls', { count: callCount }) : '',
    totalTokens ? `${totalTokens} tok` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const activate = (): void => {
    if (activationMode === 'open-detail') {
      onOpenDetail()
      return
    }
    if (hasSteps) onToggleExpanded()
  }

  const handleHeaderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    activate()
  }

  const handleStopKeyDown = (e: React.KeyboardEvent<HTMLSpanElement>): void => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    e.stopPropagation()
    onStop()
  }

  const card = (
    <div
      data-subagent-card={dataSubagentCard}
      className={cn(
        'group my-1 w-full min-w-0 overflow-hidden rounded-md border border-border/30 transition-colors duration-200',
        'hover:border-border/50',
        isError && 'border-destructive/20 hover:border-destructive/35'
      )}
    >
      {/* Header row — S-308：role=button 的 div，避免 button 里套 button；键盘行为手工补回来。
          S-310：聊天窗行点击**只**切展开，打开详情走 header 右侧的显式文字入口；
          T-658：面板侧改走 open-detail（整行进详情），步骤展开改为独立 button 控件。 */}
      <div
        role="button"
        tabIndex={0}
        onClick={activate}
        onKeyDown={handleHeaderKeyDown}
        title={metaText}
        className={cn(
          'flex w-full min-w-0 cursor-pointer items-center gap-2 px-1.5 py-1.5 text-left text-[12px] transition-colors duration-200',
          'hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/45 dark:hover:bg-white/[0.035]',
          isError && 'hover:bg-destructive/[0.035]'
        )}
      >
        {/* Expand/collapse chevron（面板侧为独立可聚焦控件） */}
        {hasSteps ? (
          activationMode === 'open-detail' ? (
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-label={t('subAgent.toolCalls')}
              title={t('subAgent.toolCalls')}
              onClick={(e) => { e.stopPropagation(); onToggleExpanded() }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
              className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/50 transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
            >
              {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            </button>
          ) : (
            <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">
              {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            </span>
          )
        ) : (
          <span className="w-3 shrink-0" />
        )}

        <span
          className={cn(
            'flex size-5 shrink-0 items-center justify-center rounded-full border text-muted-foreground transition-colors',
            isQueued && 'border-amber-500/30 text-amber-600 dark:text-amber-300',
            isRunning && 'border-sky-500/25 text-sky-600 dark:text-sky-300',
            isError && 'border-destructive/25 text-destructive',
            !isQueued &&
              !isRunning &&
              !isError &&
              'border-lime-500/25 text-lime-600 dark:text-lime-400'
          )}
          aria-hidden="true"
        >
          {icon}
        </span>

        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span
            className={cn(
              'font-mono text-[12px] font-medium text-foreground/82',
              activationMode === 'open-detail'
                ? 'min-w-0 max-w-[45%] shrink truncate'
                : 'shrink-0'
            )}
          >
            {title || displayName}
          </span>
          {isBackground ? (
            <span className="hidden shrink-0 rounded-full border border-cyan-500/20 bg-cyan-500/[0.07] px-1.5 py-0.5 text-[9px] font-medium leading-none text-cyan-700 sm:inline-flex dark:text-cyan-300">
              {t('subAgent.background', { defaultValue: 'Background' })}
            </span>
          ) : null}
          <span className="min-w-0 truncate text-[12px] text-muted-foreground/55">
            ({summaryText})
          </span>
        </span>

        {/* S-308：运行中 / 排队中才有停止入口。 */}
        {isRunning || isQueued ? (
          <span
            role="button"
            tabIndex={0}
            title={t('subAgent.stop', { defaultValue: 'Stop this sub-agent' })}
            aria-label={t('subAgent.stop', { defaultValue: 'Stop this sub-agent' })}
            onClick={(e) => {
              e.stopPropagation()
              onStop()
            }}
            onKeyDown={handleStopKeyDown}
            className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/45 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
          >
            <Square className="size-2.5 fill-current" />
          </span>
        ) : null}

        {/* S-310：聊天窗打开右侧详情的显式入口；面板整行即入口，不渲染此入口。 */}
        {showOpenDetailEntry ? (
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation()
              onOpenDetail()
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              e.stopPropagation()
              onOpenDetail()
            }}
            className="shrink-0 cursor-pointer whitespace-nowrap rounded px-1 text-[11px] text-muted-foreground/55 transition-colors hover:text-foreground/85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
          >
            {t('subAgent.viewDetail', { defaultValue: 'View details' })}
          </span>
        ) : null}

        <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground/65">
          <span
            className={cn(
              'size-1.5 rounded-full',
              isQueued && 'bg-amber-500',
              isRunning && 'animate-pulse bg-sky-500 motion-reduce:animate-none',
              isError && 'bg-destructive',
              !isQueued && !isRunning && !isError && 'bg-emerald-500'
            )}
            aria-hidden="true"
          />
          <span className="max-w-28 truncate">{statusText}</span>
          {elapsed != null ? (
            <span className="tabular-nums text-muted-foreground/55">{formatElapsed(elapsed)}</span>
          ) : null}
        </span>
      </div>

      {/* Expanded step list */}
      <AnimatePresence initial={false}>
        {isExpanded && hasSteps && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="overflow-hidden border-t border-border/20"
          >
            <SubAgentStepList toolCalls={toolCalls} isRunning={isRunning} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )

  return card
}
