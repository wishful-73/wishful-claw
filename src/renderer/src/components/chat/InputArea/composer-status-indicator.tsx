// Lightweight status indicator (icon + text) for placement inside the composer shell.
// Renders only the status portion of ComposerRuntimeStatus.

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  Sparkles, ImageIcon, CheckCircle2, RefreshCcw, ShieldAlert,
  Wrench, Users, Brain, Activity, Clock
} from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { cn } from '@renderer/lib/utils'
import { useChatStore } from '@renderer/stores/chat-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import type { RuntimeStatusView, ComposerRuntimeStatusProps } from './types'
import { collectRuntimeOutputSnapshot } from './utils'
import { resolveRunningElapsedLabel } from '@renderer/lib/format-duration'
import { resolveStatusToolName } from '@renderer/lib/tools/tool-display-name'

export function ComposerStatusIndicator({
  sessionId,
  isStreaming,
  isOptimizing = false,
  pendingImageReads = 0,
  contextCompressionStatus,
  contextCompressionStatusLabel,
  className,
  messagesOverride,
  streamingMessageIdOverride,
}: ComposerRuntimeStatusProps): React.JSX.Element | null {
  const { t } = useTranslation('chat')
  const live = useChatStore(
    useShallow((s) => {
      const targetSessionId = sessionId
      const idx = s.sessionsById[targetSessionId]
      const session = idx !== undefined ? s.sessions[idx] : undefined
      const sessionMessages = session?.messages
      const messages = messagesOverride ?? sessionMessages
      const streamingMessageId = messagesOverride
        ? (streamingMessageIdOverride ?? null)
        : (s.streamingMessages[targetSessionId] ?? null)
      const message = streamingMessageId
        ? messages?.find((item) => item.id === streamingMessageId)
        : undefined
      const snapshot = collectRuntimeOutputSnapshot(message)
      return {
        hasActiveThinking: snapshot.hasActiveThinking,
        hasTextOutput: snapshot.hasTextOutput,
        isGeneratingImage: streamingMessageId
          ? Boolean(s.generatingImageMessages[streamingMessageId])
          : false,
        thinkingEncrypted: streamingMessageId
          ? Boolean((message as { thinkingEncrypted?: boolean } | undefined)?.thinkingEncrypted)
          : false,
        sessionCacheHit: session?.sessionCacheHit,
        sessionCacheMiss: session?.sessionCacheMiss,
        // iter-39 S-197：本轮 run 的起点 = 当前流式消息的 createdAt（开跑时刻，不含排队）。
        // run 一结束，streamingMessages[sessionId] 被清 ⇒ 这里回到 null ⇒ 动态耗时立即收起。
        streamingStartedAt: message?.createdAt ?? null
      }
    })
  )
  const agentRuntime = useAgentStore(
    useShallow((s) => {
      const useLiveBuckets = sessionId === s.liveSessionId
      const cache = sessionId ? s.sessionToolCallsCache[sessionId] : undefined
      const subAgentCache = sessionId ? s.sessionSubAgentLiveCache[sessionId] : undefined
      const pending = useLiveBuckets ? s.pendingToolCalls : (cache?.pending ?? [])
      const executed = useLiveBuckets ? s.executedToolCalls : (cache?.executed ?? [])
      const activeSubAgents = useLiveBuckets ? s.activeSubAgents : (subAgentCache?.active ?? {})
      const allToolCalls = [...pending, ...executed]
      const activeTool = [...allToolCalls]
        .reverse()
        .find((toolCall) => toolCall.status === 'streaming' || toolCall.status === 'running')
      const pendingApprovalTool = pending.find((toolCall) => toolCall.status === 'pending_approval')
      // T-642：右上角 chip 的口径 —— 排队中的也算「没跑完」（老大 2026-12-14 10:09 定）。
      const runningSubAgents = Object.values(activeSubAgents).filter(
        (subAgent) =>
          (subAgent.isRunning || subAgent.isQueued) && subAgent.sessionId === sessionId
      )
      const activeSubAgentCount = runningSubAgents.length
      // T-642（11:06 老大定）：tooltip 只报状态汇总，不列名字。
      // 子 agent 的 `displayName` 在没传 `subagent_type` 时退成模板名，三个全是 `custom`，
      // 列出来等于没信息量。这里只算两个数（都是原始值，`useShallow` 比对无抖动风险）。
      const activeSubAgentRunningCount = runningSubAgents.filter(
        (subAgent) => subAgent.isRunning
      ).length
      const activeSubAgentQueuedCount = runningSubAgents.filter(
        (subAgent) => subAgent.isQueued
      ).length
      return {
        sessionStatus: sessionId ? (s.runningSessions[sessionId] ?? null) : null,
        retryAttempt: sessionId ? (s.sessionRequestRetryState[sessionId]?.attempt ?? null) : null,
        retryMaxAttempts: sessionId ? (s.sessionRequestRetryState[sessionId]?.maxAttempts ?? null) : null,
        // S-270：这里只取**原始**工具名 + 入参。中文名要过 `resolveToolDisplayName`，
        // 而那需要组件作用域的 `t`；能力代理的解析又要等 args 到齐 —— 都留到下面的
        // `useMemo` 里做（见 `resolveStatusToolName`）。
        activeToolName: activeTool?.name ?? null,
        activeToolInput: activeTool?.input,
        pendingApprovalToolName: pendingApprovalTool?.name ?? null,
        pendingApprovalToolInput: pendingApprovalTool?.input,
        activeSubAgentCount,
        activeSubAgentRunningCount,
        activeSubAgentQueuedCount
      }
    })
  )
  const outputSnapshot = {
    hasActiveThinking: live.hasActiveThinking,
    hasTextOutput: live.hasTextOutput
  }
  const outputTokens = 0 // Not needed for status view; only used for metrics

  // S-270 第六个漏点：状态栏以前只过 `resolveProxyStatusName`，非代理工具原样露英文名。
  const activeToolLabel = React.useMemo(
    () => resolveStatusToolName(agentRuntime.activeToolName, agentRuntime.activeToolInput, t),
    [agentRuntime.activeToolName, agentRuntime.activeToolInput, t]
  )
  const pendingApprovalToolLabel = React.useMemo(
    () =>
      resolveStatusToolName(
        agentRuntime.pendingApprovalToolName,
        agentRuntime.pendingApprovalToolInput,
        t
      ),
    [agentRuntime.pendingApprovalToolName, agentRuntime.pendingApprovalToolInput, t]
  )

  // iter-39 S-197：状态栏动态耗时。起点 = 当前流式消息的 createdAt（本轮 run 开跑时刻），
  // 每秒 tick 一次；run 一结束 streamingStartedAt 变 null ⇒ 立即收起，**不做保留**。
  // 计数与格式化走纯函数 resolveRunningElapsedLabel（口径四条不变量在 tests/composer-status-elapsed 钉死）。
  const elapsedStartedAt = live.streamingStartedAt
  const [nowTick, setNowTick] = React.useState(0)
  React.useEffect(() => {
    if (messagesOverride || elapsedStartedAt == null) return
    const tick = (): void => setNowTick(Date.now())
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer) // 卸载 / 切会话 / run 结束即清，不泄漏
  }, [elapsedStartedAt, messagesOverride])

  const runningElapsedLabel = resolveRunningElapsedLabel({
    startedAt: elapsedStartedAt,
    now: nowTick,
    disabled: messagesOverride != null
  })

  const statusView = React.useMemo<RuntimeStatusView>(() => {
    if (isOptimizing) {
      return {
        text: t('input.runtimeStatus.optimizing', { defaultValue: 'Optimizing' }),
        Icon: Sparkles,
        className: 'text-violet-500/80 dark:text-violet-300/80'
      }
    }
    if (pendingImageReads > 0) {
      return {
        text: t('input.runtimeStatus.loadingMedia', { defaultValue: 'Loading media' }),
        Icon: ImageIcon,
        className: 'text-amber-500/85 dark:text-amber-300/85'
      }
    }
    if (contextCompressionStatus !== 'idle' && contextCompressionStatusLabel) {
      return {
        text: contextCompressionStatusLabel,
        Icon: contextCompressionStatus === 'compressed' ? CheckCircle2 : RefreshCcw,
        className:
          contextCompressionStatus === 'compressed'
            ? 'text-emerald-500/80 dark:text-emerald-300/80'
            : contextCompressionStatus === 'failed'
              ? 'text-red-500/80 dark:text-red-300/80'
              : 'text-amber-500/85 dark:text-amber-300/85',
        spin: contextCompressionStatus === 'compressing'
      }
    }
    if (pendingApprovalToolLabel) {
      return {
        text: t('input.runtimeStatus.awaitingApproval', {
          defaultValue: 'Awaiting approval: {{tool}}',
          tool: pendingApprovalToolLabel
        }),
        Icon: ShieldAlert,
        className: 'text-amber-500/90 dark:text-amber-300/90'
      }
    }
    if (agentRuntime.sessionStatus === 'retrying') {
      const attempt =
        agentRuntime.retryAttempt
          ? agentRuntime.retryMaxAttempts
            ? `${agentRuntime.retryAttempt}/${agentRuntime.retryMaxAttempts}`
            : `${agentRuntime.retryAttempt}/∞`
          : ''
      return {
        text: t('input.runtimeStatus.retrying', {
          defaultValue: 'Retrying {{attempt}}',
          attempt
        }).trim(),
        Icon: RefreshCcw,
        className: 'text-amber-500/90 dark:text-amber-300/90',
        spin: true
      }
    }
    if (live.isGeneratingImage) {
      return {
        text: t('input.runtimeStatus.generatingImage', { defaultValue: 'Generating image' }),
        Icon: ImageIcon,
        className: 'text-violet-500/80 dark:text-violet-300/80'
      }
    }
    if (activeToolLabel) {
      return {
        text: t('input.runtimeStatus.runningTool', {
          defaultValue: 'Running {{tool}}',
          tool: activeToolLabel
        }),
        Icon: Wrench,
        className: 'text-sky-500/85 dark:text-sky-300/85'
      }
    }
    // T-642：子 agent 计数不再挤进这条优先级链 —— 它单独渲染在状态行右端（见下方 JSX），
    // 左侧只负责「这一刻在干什么」。以前两支共用一条链，工具一跑就把计数挤掉。
    const isThinkingPhase =
      (outputSnapshot.hasActiveThinking || live.thinkingEncrypted) && !outputSnapshot.hasTextOutput
    if (isStreaming && isThinkingPhase) {
      return {
        text: t('input.runtimeStatus.thinking', { defaultValue: 'Thinking' }),
        Icon: Brain,
        className: 'text-violet-500/85 dark:text-violet-300/85'
      }
    }
    if (isStreaming && (outputTokens > 0 || outputSnapshot.hasTextOutput)) {
      return {
        text: t('input.runtimeStatus.receiving', { defaultValue: 'Generating' }),
        Icon: Activity,
        className: 'text-emerald-500/85 dark:text-emerald-300/85'
      }
    }
    if (isStreaming) {
      return {
        text: t('input.runtimeStatus.waiting', { defaultValue: 'Waiting' }),
        Icon: Clock,
        className: 'text-sky-500/80 dark:text-sky-300/80'
      }
    }
    return {
      text: t('input.runtimeStatus.ready', { defaultValue: 'Ready' }),
      Icon: CheckCircle2,
      className: 'text-muted-foreground/55'
    }
  }, [
    activeToolLabel,
    pendingApprovalToolLabel,
    agentRuntime.retryAttempt,
    agentRuntime.retryMaxAttempts,
    agentRuntime.sessionStatus,
    contextCompressionStatus,
    contextCompressionStatusLabel,
    isOptimizing,
    isStreaming,
    live.isGeneratingImage,
    live.hasActiveThinking,
    live.hasTextOutput,
    live.thinkingEncrypted,
    outputTokens,
    t
  ])

  const StatusIcon = statusView.Icon

  // T-642：chip 的气泡文案。只报「还有几个没跑完」的两段计数，为空时说明只剩收尾中的壳，退回总数。
  const subAgentChipTooltip = [
    agentRuntime.activeSubAgentRunningCount > 0
      ? t('input.runtimeStatus.subAgentChipRunning', {
          count: agentRuntime.activeSubAgentRunningCount
        })
      : null,
    agentRuntime.activeSubAgentQueuedCount > 0
      ? t('input.runtimeStatus.subAgentChipQueued', {
          count: agentRuntime.activeSubAgentQueuedCount
        })
      : null
  ]
    .filter(Boolean)
    .join(' · ') ||
    t('input.runtimeStatus.runningSubAgents', { count: agentRuntime.activeSubAgentCount })

  // T-642：这一行分两栏 —— 左端只说「这一刻在干什么」，右端只说「还有几个子会话没跑完」。
  // 右端从「图标 + 数字」改成「图标 + 文字」（老大 2026-12-14 10:49：光一个数字看不出是什么），
  // 并给它 `pointer-events-auto` + tooltip：父容器的 `pointer-events-none` 本是避免挡住
  // 拖拽把手与编辑器点击，但 chip 坐在右端空白区，吃自己的事件才可能有 hover 反馈与名字提示。
  return (
    <div className="pointer-events-none absolute inset-x-5 top-2 z-10 flex items-center justify-between gap-3">
      <div
        className={cn(
          'inline-flex min-w-0 items-center gap-1 text-[10px] leading-4',
          statusView.className,
          className
        )}
        aria-live={isStreaming ? 'polite' : 'off'}
      >
        <StatusIcon className={cn('size-3 shrink-0', statusView.spin && 'animate-spin')} />
        <span className="min-w-0 truncate">{statusView.text}</span>
        {runningElapsedLabel ? (
          // 形态 B：紧跟状态词后一小段（ml-1 = 额外 4px，连容器 gap-1 共 8px），**不贴右边缘**。
          // 与状态词靠「颜色 + 前缀」分组，而不是靠拉开的距离 —— 参照 Reasonix 的 run strip：
          // 读数色**不跟随状态色**（否则 thinking 的紫 + 紧邻的耗时读成「思考了 12s」），
          // 固定用 sky —— 与 runtime-metrics 的数值色同源，且深色主题 --primary 本就是蓝。
          // 前缀「耗时」二字把读数钉成名词短语，彻底断开与状态词的连读。
          // shrink-0 保证空间不够时先截状态词（截在词上），读数不被挤掉（截在数字里最糟）；
          // tabular-nums 让每秒跳字时宽度不抖；aria-hidden 避免 aria-live 每秒播报。
          <span className="ml-1 shrink-0 tabular-nums text-sky-500/85 dark:text-sky-300/85" aria-hidden="true">
            {t('input.runtimeStatus.elapsed', { duration: runningElapsedLabel, defaultValue: 'Elapsed {{duration}}' })}
          </span>
        ) : null}
      </div>
      {agentRuntime.activeSubAgentCount > 0 ? (
        // T-642（12-14 11:36 老大验收打回）：气泡「黑边厚框方块」与「输出中一会儿消失一会儿消失」
        // 都不是我们画的 —— 之前挂的是 `ui/tooltip.tsx`，它只是原生 `title` 的薄壳，气泡归操作系统画，
        // 聊天窗每秒重渲染这一行时系统会把它收起来，于是闪。全仓 40+ 处用的是同一个壳，单点改壳等于大改
        // 所有浮层，所以这里换成项目里已有、且其它浮层都在用的 radix HoverCard：真实浮层、portal 到 body
        // （不受 composer overflow 裁剪）、开合只认 pointerenter/pointerleave，重渲染打断不了它。
        <HoverCard openDelay={120}>
          <HoverCardTrigger asChild>
            <button
              type="button"
              onClick={() =>
                useUIStore.getState().openSubAgentsPanel(null, sessionId ?? undefined)
              }
              aria-label={t('input.runtimeStatus.openSubAgentsPanel', {
                count: agentRuntime.activeSubAgentCount
              })}
              className={cn(
                'pointer-events-auto relative inline-flex shrink-0 cursor-pointer items-center gap-1',
                'rounded-full bg-cyan-500/10 px-1.5 text-[10px] leading-4 tabular-nums',
                // T-642（11:11）：胶囊本身只有 16px 高，`rounded-full` 又把上下两端切成 8px 半径的角，
                // 上方 4px 还被 `.composer-drag-handle` 压着 —— 实际能悬停的就中间 14px 一条窄带。
                // 用透明 `::after` 向外撑 3px（纵向）/ 2px（横向）把命中区撑到 22×80，
                // 不动尺寸、不动布局（绝对定位伪元素不参与排版），视觉上完全不变。
                "after:absolute after:inset-x-[-2px] after:inset-y-[-3px] after:content-['']",
                'text-cyan-600/90 transition-colors hover:bg-cyan-500/20',
                'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                'dark:text-cyan-300/90 dark:hover:bg-cyan-400/20'
              )}
            >
              <Users className="size-3 shrink-0" />
              {t('input.runtimeStatus.runningSubAgents', {
                count: agentRuntime.activeSubAgentCount
              })}
            </button>
          </HoverCardTrigger>
          <HoverCardContent
            side="top"
            align="end"
            sideOffset={6}
            className="w-auto max-w-[260px] rounded-md border-border/60 p-2 text-[11px] leading-4 shadow-md"
          >
            {subAgentChipTooltip}
          </HoverCardContent>
        </HoverCard>
      ) : null}
    </div>
  )
}
