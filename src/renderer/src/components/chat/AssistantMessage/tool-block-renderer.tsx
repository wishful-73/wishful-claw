// Renders a single tool_use block as the appropriate tool card

import * as React from 'react'
import { ScaleIn } from '@renderer/components/animate-ui'
import type { ContentBlock, ToolResultContent } from '@renderer/lib/api/types'
import type { ToolCallState } from '@renderer/lib/agent/types'
import type { AgentRunFileChange } from '@renderer/stores/agent-store'
import type { TFunction } from 'i18next'
import {
  buildToolExecutionOutline, INTERACTIVE_TOOL_NAMES
} from '../execution-outline'
import { shouldRenderToolAsLine } from '../render-density'
import { useDensityPolicy } from '../use-density-override'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { resolveKeyed } from '@renderer/lib/slots/registry'
import { ProcessTextLine } from './process-text-line'
import { AskUserQuestionCard } from '../AskUserQuestionCard'
import { PlanReviewCard } from '../PlanReviewCard'
import { GoalConfirmCard } from '../GoalConfirmCard'
import { ToolCallCard, WidgetOutputBlock } from '../ToolCallCard'
import { FileChangeCard } from '../FileChangeCard'
import { BashArtifactsCard } from '../BashArtifactsCard'
import { SubAgentCard } from '../SubAgentCard'
import { ImagePluginToolCard } from '../ImagePluginToolCard'
import { BrowserToolCard } from '../BrowserToolCard'
import { DesktopActionToolCard } from '../DesktopActionToolCard'
import { TASK_TOOL_NAME } from '@renderer/lib/agent/sub-agents/create-tool'
import {
  BROWSER_SCREENSHOT_TOOL_NAME,
  DESKTOP_CAPTURE_WINDOW_TOOL_NAME, DESKTOP_CLICK_TOOL_NAME, DESKTOP_LIST_WINDOWS_TOOL_NAME,
  DESKTOP_SCREENSHOT_TOOL_NAME, DESKTOP_SCROLL_TOOL_NAME, DESKTOP_TYPE_TOOL_NAME,
  DESKTOP_WAIT_TOOL_NAME, IMAGE_GENERATE_TOOL_NAME
} from '@renderer/lib/app-plugin/types'
import { isBrowserToolName } from '@renderer/lib/app-plugin/browser-tool-names'
import {
  resolveToolCallStatus, resolvePendingToolCallStatus,
  mergeWidgetToolInput, buildToolCallRenderState,
  shouldShowToolInMessageList, decodeBashArtifacts
} from './utils'

/**
 * S-248：这些工具在极简档也不降级成一行 —— 它们的存在形式就是卡片。
 *
 * 交互类（答题 / 审批 / 目标确认）一行字点不了，功能直接消失；
 * 子 agent / 团队事件 / 生成图 / widget，输出本身就是结果或者有展开内容。
 *
 * **桌面截图不在这个名单里**（2026-10-29 15:46 老大报「极简模式还是个卡片，
 * 卡片内容对我来说没什么意义」）。当初把它算作「输出即结果」是想让图露出来，
 * 但整屏截图拍的是用户桌面，极简档的语义是「只看消息」—— 一张随时会变的实时
 * 画面糊在消息流中间，比一行「1920×1080」更烦人。要看图切紧凑或详情档。
 */
export const PROCESS_LINE_CARD_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ...INTERACTIVE_TOOL_NAMES,
  TASK_TOOL_NAME,
  IMAGE_GENERATE_TOOL_NAME,
  'visualize_show_widget'
])

export interface ToolBlockRendererProps {
  block: Extract<ContentBlock, { type: 'tool_use' }>
  toolExecutionOutline: ReturnType<typeof buildToolExecutionOutline>
  hiddenToolUseIds?: Set<string>
  isStreaming: boolean | undefined
  isLastAssistantMessage?: boolean
  toolResults?: Map<string, { content: ToolResultContent; isError?: boolean }>
  effectiveLiveToolCallMap?: Map<string, ToolCallState> | null
  liveScaleInClassName: string
  sessionId?: string | null
  trackedChangeByToolUseId: Map<string, AgentRunFileChange>
  t: TFunction
}

export function ToolBlockRenderer({
  block,
  toolExecutionOutline,
  hiddenToolUseIds,
  isStreaming,
  isLastAssistantMessage,
  toolResults,
  effectiveLiveToolCallMap,
  liveScaleInClassName,
  sessionId,
  trackedChangeByToolUseId,
}: ToolBlockRendererProps): React.JSX.Element | null {
  // S-248：档位要读在最前面 —— 下面有多个早退，hook 不能藏在条件分支里。
  const { density } = useDensityPolicy()
  // T-626-63：dsh 的 `tool.call.toolview`（keyed 座，key = wire 工具名），hook 必须在下方早退之前。
  const toolViewEntries = useSlotEntries('tool.call.toolview')
  const executionItem = toolExecutionOutline.itemByToolUseId.get(block.id)
  if (
    executionItem?.visibility === 'hidden' ||
    (!executionItem && !shouldShowToolInMessageList(block.name))
  ) {
    return null
  }
  if (hiddenToolUseIds?.has(block.id)) {
    if (block.name !== TASK_TOOL_NAME) return null
  }

  // S-248：纯文本档换形态 —— 过程降级成一行文本，卡片壳整个不渲染（也不可点）。
  const liveToolCall = effectiveLiveToolCallMap?.get(block.id)
  const toolResult = toolResults?.get(block.id)
  const toolOutput = toolResult?.content ?? liveToolCall?.output
  const lineStatus: string = executionItem?.status ?? (isStreaming ? 'streaming' : 'completed')

  // T-626-63：命中插件工具视图时先于内置行渲染 / 各工具分支接管整块视图；未命中或无插件回落。
  // phase 是上游 `preparing | start | result` 的本仓近似：有终态（结果 / 错误 / 取消）→ result；
  // 已有 live 工具调用在跑 → start；否则（流式占位、尚无调用态）→ preparing。
  if (resolveKeyed(toolViewEntries, block.name) !== null) {
    const toolViewPhase: 'preparing' | 'start' | 'result' =
      toolResult ||
      liveToolCall?.status === 'completed' ||
      liveToolCall?.status === 'error' ||
      liveToolCall?.status === 'canceled'
        ? 'result'
        : liveToolCall
          ? 'start'
          : 'preparing'
    return (
      <ScaleIn className={liveScaleInClassName}>
        <SlotOutlet
          name="tool.call.toolview"
          entryKey={block.name}
          props={{
            toolUseId: block.id,
            name: block.name,
            input: liveToolCall?.input ?? block.input,
            output: toolOutput,
            status: lineStatus,
            phase: toolViewPhase,
            error: liveToolCall?.error,
            startedAt: liveToolCall?.startedAt,
            completedAt: liveToolCall?.completedAt,
            isLive: !!isStreaming,
            sessionId
          }}
        />
      </ScaleIn>
    )
  }
  if (
    shouldRenderToolAsLine({
      density,
      toolName: block.name,
      status: lineStatus,
      requiresApproval: !!executionItem?.requiresApproval,
      hasVisualResult:
        block.name === IMAGE_GENERATE_TOOL_NAME ||
        block.name === 'visualize_show_widget' ||
        block.name === BROWSER_SCREENSHOT_TOOL_NAME ||
        !!decodeBashArtifacts(toolOutput),
      keepAsCardToolNames: PROCESS_LINE_CARD_ONLY_TOOL_NAMES
    })
  ) {
    return (
      <ProcessTextLine
        name={block.name}
        summary={executionItem?.summary ?? ''}
        status={lineStatus}
        hasError={!!executionItem?.hasError || !!liveToolCall?.error}
        startedAt={liveToolCall?.startedAt}
        completedAt={liveToolCall?.completedAt}
        input={block.input}
        trackedChange={trackedChangeByToolUseId.get(block.id)}
      />
    )
  }

  if (block.name === 'AskUserQuestion') {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const shouldUsePendingFallback = isLastAssistantMessage && !result && !liveTc
    const statusValue = shouldUsePendingFallback
      ? resolvePendingToolCallStatus(true, liveTc, result)
      : (executionItem?.status ?? resolvePendingToolCallStatus(isStreaming, liveTc, result))
    return (
      <ScaleIn className={liveScaleInClassName}>
        <AskUserQuestionCard
          toolUseId={block.id}
          input={block.input}
          output={result?.content ?? liveTc?.output}
          status={statusValue}
          isLive={!!isStreaming}
        />
      </ScaleIn>
    )
  }
  if (block.name === 'SubmitPlanReview') {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const shouldUsePendingFallback = isLastAssistantMessage && !result && !liveTc
    const statusValue = shouldUsePendingFallback
      ? resolvePendingToolCallStatus(true, liveTc, result)
      : (executionItem?.status ?? resolvePendingToolCallStatus(isStreaming, liveTc, result))
    return (
      <ScaleIn className={liveScaleInClassName}>
        <PlanReviewCard
          output={result?.content ?? liveTc?.output}
          status={statusValue}
          isLive={!!isStreaming}
          sessionId={sessionId}
        />
      </ScaleIn>
    )
  }
  if (block.name === 'create_goal') {
    return (
      <ScaleIn className={liveScaleInClassName}>
        <GoalConfirmCard sessionId={sessionId} />
      </ScaleIn>
    )
  }
  if (block.name === 'visualize_show_widget') {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const widgetInput = mergeWidgetToolInput(block.input, liveTc?.input)
    const statusValue =
      executionItem?.status ?? resolvePendingToolCallStatus(isStreaming, liveTc, result)
    return (
      <ScaleIn className={liveScaleInClassName}>
        <WidgetOutputBlock input={widgetInput} status={statusValue} />
      </ScaleIn>
    )
  }
  if (block.name === TASK_TOOL_NAME) {
    const result = toolResults?.get(block.id)
    return (
      <ScaleIn className={liveScaleInClassName}>
        <SubAgentCard
          name={block.name}
          toolUseId={block.id}
          input={block.input}
          output={result?.content}
          isLive={!!isStreaming}
          sessionId={sessionId}
          // T-654：Task 统一后台，不再要求入参带 background。保留旧数据兼容：
          // 历史上显式 background: false 的内联调用仍按内联呈现；无该字段的新调用一律后台。
          isBackground={block.input.background !== false}
        />
      </ScaleIn>
    )
  }
  if (['Write', 'Edit', 'Delete'].includes(block.name)) {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const statusValue =
      executionItem?.status ?? resolveToolCallStatus(isStreaming, liveTc, result)
    return (
      <ScaleIn className={liveScaleInClassName}>
        <FileChangeCard
          name={block.name}
          input={block.input}
          output={result?.content ?? liveTc?.output}
          status={statusValue}
          error={liveTc?.error}
          startedAt={liveTc?.startedAt}
          completedAt={liveTc?.completedAt}
          trackedChange={trackedChangeByToolUseId.get(block.id)}
          forceOpen={executionItem?.forceExpanded}
        />
      </ScaleIn>
    )
  }
  if (block.name === IMAGE_GENERATE_TOOL_NAME) {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const statusValue =
      executionItem?.status ?? resolveToolCallStatus(isStreaming, liveTc, result)
    return (
      <ScaleIn className={liveScaleInClassName}>
        <ImagePluginToolCard
          input={liveTc?.input ?? block.input}
          output={result?.content ?? liveTc?.output}
          status={statusValue}
          error={liveTc?.error}
          forceOpen={executionItem?.forceExpanded}
        />
      </ScaleIn>
    )
  }
  if (isBrowserToolName(block.name)) {
    const toolCallState = buildToolCallRenderState(block, {
      isStreaming,
      toolResults,
      liveToolCallMap: effectiveLiveToolCallMap,
      executionItem
    })
    return (
      <ScaleIn className={liveScaleInClassName}>
        <BrowserToolCard
          name={toolCallState.name}
          input={toolCallState.input}
          output={toolCallState.output}
          status={toolCallState.status}
          error={toolCallState.error}
          forceOpen={executionItem?.forceExpanded}
        />
      </ScaleIn>
    )
  }
  if (
    block.name === DESKTOP_SCREENSHOT_TOOL_NAME ||
    // S-294：CaptureAppWindow 与桌面截图返回同形（image + text），只是借用桌面 transport
    // 截本应用自己的窗口。以前漏在这条 if 外面，掉进通用卡片按裸 JSON 文本渲染。
    block.name === DESKTOP_CAPTURE_WINDOW_TOOL_NAME ||
    block.name === DESKTOP_LIST_WINDOWS_TOOL_NAME ||
    block.name === DESKTOP_CLICK_TOOL_NAME ||
    block.name === DESKTOP_TYPE_TOOL_NAME ||
    block.name === DESKTOP_SCROLL_TOOL_NAME ||
    block.name === DESKTOP_WAIT_TOOL_NAME
  ) {
    const result = toolResults?.get(block.id)
    const liveTc = effectiveLiveToolCallMap?.get(block.id)
    const statusValue =
      executionItem?.status ?? resolveToolCallStatus(isStreaming, liveTc, result)
    // S-294：output **必须 result 优先**，与 utils.ts 的 buildToolCallRenderState 一致。
    // 落库那份是剥过 base64 的完整 JSON（截图约 0.6 KB，可直接解析成块数组）；live 那份
    // 带着完整 base64（670 KB+），过 IPC 会被截断，JSON 一断就解不出图片块 —— 症状是
    // 卡片右上角 `? × ?`、点开空白。这里原来 live 优先，等于把最坏的那份喂给解码器。
    return (
      <ScaleIn className={liveScaleInClassName}>
        <DesktopActionToolCard
          name={block.name}
          input={block.input}
          output={result?.content ?? liveTc?.output}
          status={statusValue}
          error={liveTc?.error}
          forceOpen={executionItem?.forceExpanded}
        />
      </ScaleIn>
    )
  }
  if (block.name === 'Skill') {
    const toolCallState = buildToolCallRenderState(block, {
      isStreaming,
      toolResults,
      liveToolCallMap: effectiveLiveToolCallMap,
      executionItem
    })
    return (
      <ScaleIn className={liveScaleInClassName}>
        <ToolCallCard
          toolUseId={toolCallState.toolUseId}
          name={toolCallState.name}
          input={toolCallState.input}
          output={toolCallState.output}
          status={toolCallState.status}
          error={toolCallState.error}
          startedAt={toolCallState.startedAt}
          completedAt={toolCallState.completedAt}
          forceOpen={executionItem?.forceExpanded}
        />
      </ScaleIn>
    )
  }
  if (block.name === 'Bash' || block.name === 'Shell') {
    const toolCallState = buildToolCallRenderState(block, {
      isStreaming,
      toolResults,
      liveToolCallMap: effectiveLiveToolCallMap,
      executionItem
    })
    const bashArtifacts = decodeBashArtifacts(toolCallState.output)
    return (
      <ScaleIn className={liveScaleInClassName}>
        <ToolCallCard
          toolUseId={toolCallState.toolUseId}
          name={toolCallState.name}
          input={toolCallState.input}
          output={toolCallState.output}
          status={toolCallState.status}
          error={toolCallState.error}
          startedAt={toolCallState.startedAt}
          completedAt={toolCallState.completedAt}
          forceOpen={executionItem?.forceExpanded}
        />
        {bashArtifacts ? (
          <BashArtifactsCard
            artifacts={bashArtifacts.artifacts}
            truncated={bashArtifacts.truncated}
          />
        ) : null}
      </ScaleIn>
    )
  }

  // Generic ToolCallCard
  const toolCallState = buildToolCallRenderState(block, {
    isStreaming,
    toolResults,
    liveToolCallMap: effectiveLiveToolCallMap,
    executionItem
  })
  return (
    <ScaleIn className={liveScaleInClassName}>
      <ToolCallCard
        toolUseId={toolCallState.toolUseId}
        name={toolCallState.name}
        input={toolCallState.input}
        output={toolCallState.output}
        status={toolCallState.status}
        error={toolCallState.error}
        startedAt={toolCallState.startedAt}
        completedAt={toolCallState.completedAt}
        forceOpen={executionItem?.forceExpanded}
      />
    </ScaleIn>
  )
}
