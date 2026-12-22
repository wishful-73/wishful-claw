import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'

import { decodeStructuredToolResult } from '@renderer/lib/tools/tool-result-format'
import { formatTokens, getBillableTotalTokens } from '@renderer/lib/format-tokens'
import { parseSubAgentMeta } from '@renderer/lib/agent/sub-agents/create-tool'
import { useAgentStore } from '@renderer/stores/agent-store'
import { deriveSubAgentExpanded } from './render-density'
import { useDensityOverride, useDensityPolicy } from './use-density-override'
import { useUIStore } from '@renderer/stores/ui-store'
import { agentBridge } from '@renderer/lib/ipc/agent-bridge'
import type { ToolResultContent } from '@renderer/lib/api/types'
import type { ToolCallState } from '@renderer/lib/agent/types'
import {
  findSubAgentInSelection,
  selectSessionScopedAgentState
} from '@renderer/lib/agent/session-scoped-agent-state'
import {
  resolveSubAgentStatusText,
  resolveSubAgentSummaryText,
  SubAgentCardView
} from './sub-agent-card-view'
import { resolveSubAgentIsError, resolveSubAgentTitle } from '@renderer/lib/agent/sub-agents/card-model'

interface SubAgentCardProps {
  name: string
  toolUseId: string
  input: Record<string, unknown>
  output?: ToolResultContent
  isLive?: boolean
  sessionId?: string | null
  isBackground?: boolean
}

function extractToolResultText(content?: ToolResultContent): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  return content
    .filter(
      (block): block is Extract<ToolResultContent[number], { type: 'text' }> =>
        block.type === 'text'
    )
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function SubAgentCardInner({
  name,
  toolUseId,
  input,
  output,
  isLive = false,
  sessionId,
  isBackground = false
}: SubAgentCardProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  void isLive

  const displayName = String(input.subagent_type ?? name)
  const tracked = useAgentStore(
    useShallow((s) => {
      const scoped = sessionId
        ? findSubAgentInSelection(
            selectSessionScopedAgentState(s, sessionId),
            toolUseId
          )
        : null
      const item =
        scoped ??
        s.activeSubAgents[toolUseId] ??
        s.completedSubAgents[toolUseId] ??
        s.subAgentHistory.find((entry) => entry.toolUseId === toolUseId) ??
        null

      if (!item) return null

      return {
        isRunning: item.isRunning,
        isQueued: item.isQueued ?? false,
        reportStatus: item.reportStatus,
        success: item.success,
        endReason: item.endReason,
        errorMessage: item.errorMessage,
        iteration: item.iteration,
        toolCallCount: item.toolCalls.length,
        toolCalls: item.toolCalls,
        usage: item.usage ?? null,
        startedAt: item.startedAt,
        completedAt: item.completedAt
      }
    })
  )

  const outputStr = extractToolResultText(output)
  const parsed = React.useMemo(() => {
    if (!outputStr) return { meta: null, text: '' }
    return parseSubAgentMeta(outputStr)
  }, [outputStr])

  const histMeta = parsed.meta
  const histText = parsed.text || outputStr || ''
  const usage = tracked?.usage ?? histMeta?.usage ?? null
  const isQueued = tracked?.isQueued ?? false
  const reportStatus = tracked?.reportStatus
  const endReason = tracked?.endReason
  const isRunning = (tracked?.isRunning ?? false) && !isQueued
  const historicalError = outputStr
    ? (() => {
        const parsedOutput = decodeStructuredToolResult(outputStr)
        if (
          parsedOutput &&
          !Array.isArray(parsedOutput) &&
          typeof parsedOutput.error === 'string'
        ) {
          return true
        }

        const parsedHistText = decodeStructuredToolResult(histText)
        return !!(
          parsedHistText &&
          !Array.isArray(parsedHistText) &&
          typeof parsedHistText.error === 'string'
        )
      })()
    : false
  const isError = resolveSubAgentIsError({
    success: tracked?.success,
    errorMessage: tracked?.errorMessage,
    historicalError,
    endReason
  })

  const [now, setNow] = React.useState(tracked?.startedAt ?? 0)
  React.useEffect(() => {
    if (!tracked?.isRunning) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [tracked?.isRunning, tracked?.startedAt])

  // S-225：展开态由全局档位派生 —— 内联子 Agent 紧凑/详情档进行中展开、结束后收起，
  // 纯文本档全程收起；后台子 Agent 三档一律收起（它不是过程细节，是不该占视线）。
  const { density } = useDensityPolicy()
  const [isExpanded, setIsExpanded, resetExpanded] = useDensityOverride<boolean>(() =>
    deriveSubAgentExpanded(density, isRunning, isBackground)
  )

  // 开跑 / 收尾这两个迁移点撤掉本档内的手动覆盖，回落到该档默认值
  const wasRunningRef = React.useRef(false)
  React.useEffect(() => {
    if (isBackground) return
    if (isRunning) {
      wasRunningRef.current = true
      resetExpanded()
    } else if (wasRunningRef.current) {
      wasRunningRef.current = false
      resetExpanded()
    }
  }, [isBackground, isRunning, resetExpanded])

  const elapsed = tracked
    ? (tracked.completedAt ?? (tracked.isRunning ? now : tracked.startedAt)) - tracked.startedAt
    : histMeta?.elapsed

  const descriptionText = input.description ? String(input.description) : ''
  const promptText = [input.prompt, input.query, input.task, input.target]
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .join('\n\n')

  const iterationCount = tracked?.iteration ?? histMeta?.iterations ?? 0
  const callCount = tracked?.toolCallCount ?? histMeta?.toolCalls.length ?? 0
  const totalTokens = usage ? formatTokens(getBillableTotalTokens(usage)) : null
  const statusText = resolveSubAgentStatusText(
    { isQueued, isRunning, isError, reportStatus, endReason },
    t
  )
  const summaryText = resolveSubAgentSummaryText({
    isRunning,
    callCount,
    descriptionText,
    promptText,
    statusText
  })
  const cardTitle = resolveSubAgentTitle({ descriptionText, promptText, displayName })

  const handleOpenPanel = (): void => {
    // 与右栏面板同源（card-model.ts）
    const panelTitle = resolveSubAgentTitle({ descriptionText, promptText, displayName })
    useUIStore
      .getState()
      .openSubAgentExecutionDetail(toolUseId, histText ?? undefined, panelTitle, sessionId ?? undefined)
  }

  const handleStop = (): void => {
    void agentBridge.cancelSubAgent(toolUseId, sessionId ?? undefined).catch((error) => {
      console.warn('[SubAgentCard] cancel sub-agent failed:', error)
    })
  }

  const hasSteps = (tracked?.toolCalls?.length ?? 0) > 0 || (histMeta?.toolCalls?.length ?? 0) > 0

  // Build tool calls list: prefer live tracked data, fall back to historical meta
  const effectiveToolCalls: ToolCallState[] = tracked?.toolCalls?.length
    ? tracked.toolCalls
    : (histMeta?.toolCalls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.input,
        status: (['streaming','pending_approval','running','completed','error','canceled'].includes(tc.status) ? tc.status : 'completed') as ToolCallState['status'],
        output: tc.output,
        error: tc.error,
        requiresApproval: false,
        startedAt: tc.startedAt,
        completedAt: tc.completedAt
      }))

  return (
    <SubAgentCardView
      displayName={displayName}
      title={cardTitle}
      summaryText={summaryText}
      statusText={statusText}
      elapsed={elapsed}
      iterationCount={iterationCount}
      callCount={callCount}
      totalTokens={totalTokens}
      isRunning={isRunning}
      isQueued={isQueued}
      isError={isError}
      isBackground={isBackground}
      toolCalls={effectiveToolCalls}
      hasSteps={hasSteps}
      isExpanded={isExpanded}
      onToggleExpanded={() => setIsExpanded((v) => !v)}
      onStop={handleStop}
      onOpenDetail={handleOpenPanel}
      activationMode="toggle"
      showOpenDetailEntry
    />
  )
}

export const SubAgentCard = React.memo(SubAgentCardInner)
