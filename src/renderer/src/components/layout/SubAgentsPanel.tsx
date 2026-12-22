import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Bot, Square } from 'lucide-react'
import { FadeIn, spring } from '@renderer/components/animate-ui/transitions'
import { agentBridge } from '@renderer/lib/ipc/agent-bridge'
import { formatTokens, getBillableTotalTokens } from '@renderer/lib/format-tokens'
import { useAgentStore, type SubAgentState } from '@renderer/stores/agent-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useUIStore } from '@renderer/stores/ui-store'
import { readActiveRightPanelTabId } from '@renderer/stores/right-panel-scope'
import {
  EMPTY_SESSION_MESSAGES,
  mergeSessionSubAgents,
  selectVisibleSubAgents
} from './sub-agent-run-data'
import { SubAgentExecutionDetail } from './SubAgentExecutionDetail'
import {
  resolveSubAgentStatusText,
  resolveSubAgentSummaryText,
  SubAgentCardView
} from '@renderer/components/chat/sub-agent-card-view'
import { resolveSubAgentIsError, resolveSubAgentTitle } from '@renderer/lib/agent/sub-agents/card-model'

function isActiveAgent(agent: SubAgentState): boolean {
  return agent.isRunning || Boolean(agent.isQueued)
}

function getLatestErroredTool(agent: SubAgentState): SubAgentState['toolCalls'][number] | null {
  for (let index = agent.toolCalls.length - 1; index >= 0; index -= 1) {
    const toolCall = agent.toolCalls[index]
    if (toolCall.status === 'error') return toolCall
  }
  return null
}

function getAgentSummary(agent: SubAgentState): string {
  const failedTool = getLatestErroredTool(agent)
  const source =
    agent.errorMessage?.trim() ||
    failedTool?.error?.trim() ||
    agent.report.trim() ||
    agent.streamingText.trim() ||
    agent.description.trim() ||
    agent.prompt.trim()

  return source.replace(/\s+/g, ' ').trim()
}

function SubAgentCardItem({
  agent,
  now,
  onOpen,
  onStop
}: {
  agent: SubAgentState
  now: number
  onOpen: () => void
  onStop: (agent: SubAgentState) => void
}): React.JSX.Element {
  const { t } = useTranslation('chat')
  const [isExpanded, setIsExpanded] = React.useState(false)
  const displayName = agent.displayName ?? agent.name
  const isQueued = Boolean(agent.isQueued)
  const isRunning = agent.isRunning && !isQueued
  const endReason = agent.endReason
  const isError = resolveSubAgentIsError({
    success: agent.success,
    errorMessage: agent.errorMessage,
    endReason
  })
  const statusText = resolveSubAgentStatusText(
    { isQueued, isRunning, isError, reportStatus: agent.reportStatus, endReason },
    t
  )
  const elapsed = (agent.completedAt ?? (agent.isRunning ? now : agent.startedAt)) - agent.startedAt
  const iterationCount = agent.iteration ?? 0
  const callCount = agent.toolCalls.length
  const totalTokens = agent.usage ? formatTokens(getBillableTotalTokens(agent.usage)) : null
  const descriptionText = agent.description?.trim() ?? ''
  const promptText = agent.prompt?.trim() ?? ''
  const summaryText = resolveSubAgentSummaryText({
    isRunning,
    callCount,
    descriptionText,
    promptText,
    statusText,
    fallbackText: getAgentSummary(agent)
  })
  const cardTitle = resolveSubAgentTitle({
    descriptionText,
    promptText,
    displayName,
    name: agent.name
  })
  const hasSteps = agent.toolCalls.length > 0

  return (
    <SubAgentCardView
      dataSubagentCard={agent.toolUseId}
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
      isBackground={Boolean(agent.isBackground)}
      toolCalls={agent.toolCalls}
      hasSteps={hasSteps}
      isExpanded={isExpanded}
      onToggleExpanded={() => setIsExpanded((value) => !value)}
      onStop={() => onStop(agent)}
      onOpenDetail={onOpen}
      activationMode="open-detail"
      showOpenDetailEntry={false}
    />
  )
}

function SubAgentList({
  agents,
  now,
  onOpen,
  onStop
}: {
  agents: SubAgentState[]
  now: number
  onOpen: (agent: SubAgentState) => void
  onStop: (agent: SubAgentState) => void
}): React.JSX.Element {
  const animationsEnabled = useSettingsStore((s) => s.animationsEnabled)

  if (!animationsEnabled) {
    return (
      <div className="space-y-0.5">
        {agents.map((agent) => (
          <SubAgentCardItem
            key={agent.toolUseId}
            agent={agent}
            now={now}
            onOpen={() => onOpen(agent)}
            onStop={onStop}
          />
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-0.5">
      <AnimatePresence initial={false}>
        {agents.map((agent) => (
          <motion.div
            key={agent.toolUseId}
            layout
            layoutId={`sub-agent-card-${agent.toolUseId}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ ...spring.stiff, opacity: { duration: 0.15 } }}
          >
            <SubAgentCardItem
              agent={agent}
              now={now}
              onOpen={() => onOpen(agent)}
              onStop={onStop}
            />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}

export function SubAgentsPanel({
  sessionId
}: {
  sessionId?: string | null
} = {}): React.JSX.Element {
  const { t } = useTranslation('layout')
  const chatActiveSessionId = useChatStore((state) => state.activeSessionId)
  const activeSessionId = sessionId ?? chatActiveSessionId
  const sessionMessages = useChatStore((state) =>
    activeSessionId ? state.getSessionMessages(activeSessionId) : EMPTY_SESSION_MESSAGES
  )

  // 这里刻意直接读 store 的原始 map，不走 selectSessionScopedAgentState：
  // 下面的 mergeSessionSubAgents 要拿「全量 map + 本会话消息」自己合并，
  // 选择器已经按会话过滤过一轮，直接用会丢掉合并所需的上下文。
  const activeSubAgents = useAgentStore((state) => state.activeSubAgents)
  const completedSubAgents = useAgentStore((state) => state.completedSubAgents)
  const subAgentHistory = useAgentStore((state) => state.subAgentHistory)

  // Selected agent = the per-agent subagent tab that is currently active
  // (toolUseId set on the tab), not a global single-selection field.
  const rightPanelTabs = useUIStore((state) => state.rightPanelTabs)
  const activeSubAgentTabId = useUIStore((state) =>
    readActiveRightPanelTabId(state, activeSessionId ?? null)
  )
  const activeSubAgentTab = rightPanelTabs.find(
    (tab) => tab.kind === 'subagent' && tab.id === activeSubAgentTabId && tab.toolUseId
  )
  const selectedToolUseId = activeSubAgentTab?.toolUseId ?? null
  const inlineText = activeSubAgentTab?.inlineText ?? null
  const openSubAgentExecutionDetail = useUIStore((state) => state.openSubAgentExecutionDetail)
  const setRightPanelActiveTab = useUIStore((state) => state.setRightPanelActiveTab)
  const [now, setNow] = React.useState(() => Date.now())

  const allAgents = React.useMemo(() => {
    const agents = mergeSessionSubAgents({
      sessionId: activeSessionId,
      messages: sessionMessages as any,
      activeSubAgents,
      completedSubAgents,
      subAgentHistory
    })

    // T-686：活跃/排队全保留 + 已完成只留最近 3 条（数据层收敛，不再全量喂给列表）。
    return selectVisibleSubAgents(agents, 3)
  }, [activeSessionId, activeSubAgents, completedSubAgents, sessionMessages, subAgentHistory])

  const selectedAgent = React.useMemo(
    () => allAgents.find((agent) => agent.toolUseId === selectedToolUseId) ?? null,
    [allAgents, selectedToolUseId]
  )
  const activeAgents = React.useMemo(
    () => allAgents.filter((agent) => isActiveAgent(agent)),
    [allAgents]
  )
  const completedAgents = React.useMemo(
    () => allAgents.filter((agent) => !isActiveAgent(agent)),
    [allAgents]
  )

  React.useEffect(() => {
    if (!allAgents.some((agent) => isActiveAgent(agent))) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [allAgents])

  const openAgent = React.useCallback(
    (agent: SubAgentState) => {
      // 与聊天窗同源（card-model.ts）：描述 → prompt 首行 → displayName → name
      const title = resolveSubAgentTitle({
        descriptionText: agent.description,
        promptText: agent.prompt,
        displayName: agent.displayName,
        name: agent.name
      })
      openSubAgentExecutionDetail(
        agent.toolUseId,
        null,
        title,
        activeSessionId ?? undefined
      )
    },
    [activeSessionId, openSubAgentExecutionDetail]
  )

  const backToList = React.useCallback(() => {
    const overviewTab = rightPanelTabs.find(
      (tab) => tab.kind === 'subagent' && !tab.toolUseId && (tab.sessionId ?? null) === (activeSessionId ?? null)
    )
    if (overviewTab) {
      setRightPanelActiveTab(overviewTab.id)
      return
    }
    // No overview tab yet — create one without a toolUseId.
    openSubAgentExecutionDetail('', null, 'SubAgents', activeSessionId ?? undefined)
  }, [rightPanelTabs, activeSessionId, setRightPanelActiveTab, openSubAgentExecutionDetail])

  const stopAgent = React.useCallback(
    (agent: SubAgentState) => {
      const agentSessionId = agent.sessionId ?? activeSessionId ?? undefined
      void agentBridge.cancelSubAgent(agent.toolUseId, agentSessionId).catch((error) => {
        console.warn('[SubAgentsPanel] cancel sub-agent failed:', error)
      })
    },
    [activeSessionId]
  )

  let contentKey: string
  let content: React.JSX.Element

  if (selectedAgent) {
    contentKey = `detail-${selectedAgent.toolUseId}`
    content = (
      <FadeIn
        key={contentKey}
        duration={0.15}
        className="h-full min-h-0 bg-background right-panel-flat"
      >
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
            <button
              type="button"
              onClick={backToList}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <ArrowLeft className="size-3" />
              {t('subAgentsPanel.backToList', { defaultValue: 'Back to SubAgents' })}
            </button>
            {/* S-308：详情态原本没有任何停止入口 —— 列表里 hover 才出现的按钮在详情页看不见。 */}
            {selectedAgent.isRunning || selectedAgent.isQueued ? (
              <>
                <span className="flex-1" />
                <button
                  type="button"
                  onClick={() => stopAgent(selectedAgent)}
                  className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  title={t('subAgentsPanel.stop', { defaultValue: 'Stop' })}
                >
                  <Square className="size-3 fill-current" />
                  {t('subAgentsPanel.stop', { defaultValue: 'Stop' })}
                </button>
              </>
            ) : null}
          </div>
          <div className="min-h-0 flex-1">
            <SubAgentExecutionDetail
              embedded
              toolUseId={selectedAgent.toolUseId}
              inlineText={inlineText ?? undefined}
              sessionId={activeSessionId}
            />
          </div>
        </div>
      </FadeIn>
    )
  } else if (selectedToolUseId) {
    // ToolUseId is set but agent not found in allAgents (historical session).
    // SubAgentExecutionDetail has its own fallback (DB load + inlineText).
    contentKey = `detail-fallback-${selectedToolUseId}`
    content = (
      <FadeIn
        key={contentKey}
        duration={0.15}
        className="h-full min-h-0 bg-background right-panel-flat"
      >
        <SubAgentExecutionDetail
          embedded
          toolUseId={selectedToolUseId}
          inlineText={inlineText ?? undefined}
          sessionId={activeSessionId}
        />
      </FadeIn>
    )
    } else if (!activeSessionId || allAgents.length === 0) {
    contentKey = 'empty'
    content = (
      <FadeIn
        key={contentKey}
        duration={0.15}
        className="flex h-full flex-col items-center justify-center px-6 text-center"
      >
        <Bot className="mb-3 size-7 text-muted-foreground/35" />
        <p className="text-sm text-muted-foreground">
          {t('detailPanel.noSubAgentRecords', { defaultValue: 'No SubAgent records' })}
        </p>
        <p className="mt-1 text-xs text-muted-foreground/55">
          {t('detailPanel.subAgentActivity', {
            defaultValue: 'SubAgent activity will appear here'
          })}
        </p>
      </FadeIn>
    )
  } else {
    contentKey = 'list'
    content = (
      <FadeIn
        key={contentKey}
        duration={0.15}
        className="h-full min-h-0 overflow-y-auto bg-background right-panel-flat px-2 py-4"
      >
        <section>
          <div className="mb-2 px-1 text-xs font-medium text-muted-foreground/65">
            {t('subAgentsPanel.started', { defaultValue: 'Started' })}
          </div>
          {activeAgents.length > 0 ? (
            <SubAgentList agents={activeAgents} now={now} onOpen={openAgent} onStop={stopAgent} />
          ) : (
            <p className="px-1 pb-1 text-xs leading-5 text-muted-foreground/55">
              {t('subAgentsPanel.noStarted', { defaultValue: 'No SubAgents have been started' })}
            </p>
          )}
        </section>

        {completedAgents.length > 0 ? (
          <section className="mt-6">
            <div className="mb-2 px-1 text-xs font-medium text-muted-foreground/65">
              {t('subAgentsPanel.completedGroup', { defaultValue: 'Completed' })}
            </div>
            <SubAgentList
              agents={completedAgents}
              now={now}
              onOpen={openAgent}
              onStop={stopAgent}
            />
          </section>
        ) : null}
      </FadeIn>
    )
  }

  return (
    <AnimatePresence mode="wait" initial={false}>
      {content}
    </AnimatePresence>
  )
}
