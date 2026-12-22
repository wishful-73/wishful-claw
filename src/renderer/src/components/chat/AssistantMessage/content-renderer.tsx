// Main content renderer: handles string, empty, and block-by-block rendering
//
// 500 行豁免（2026-10-28，行数以实际为准）：这个文件就是「一条 assistant 消息怎么画」的
// 单一渲染分派器 —— 文本 / 思考 / 工具 / 图片 / 编排 / 过程折叠全按 block 类型走同一张
// 表，共用一个 renderItem 与同一套 folding 判定。拆成多个文件只会把一个 switch 切成
// 几个互相 import 的碎片，判定口径立刻分叉（iter-40 S-210 的回填逻辑就依赖这个
// 单点）。依据 AGENTS.md §大文件拆分 第 5 条第 1 类（单一职责分派器）。

import * as React from 'react'
import { Eraser, Pencil } from 'lucide-react'
import { ScaleIn } from '@renderer/components/animate-ui'
import type { ContentBlock, MessageRunEndMeta } from '@renderer/lib/api/types'
import type { ToolCallState } from '@renderer/lib/agent/types'
import type { ChatRenderDensity } from '@renderer/stores/settings-store-types'
import type { AgentRunFileChange } from '@renderer/stores/agent-store'
import type { TFunction } from 'i18next'
import {
  buildToolExecutionOutline,
  type ToolExecutionItem,
  type ToolExecutionRun
} from '../execution-outline'
import {
  deriveCapMaxHeight,
  deriveProcessBlockCap,
  deriveProcessBlockExpanded,
  deriveProcessBlockShowsChrome,
  deriveProcessRenderForm,
  deriveToolRunCap,
  shouldPinOutsideCollapsedRun
} from '../render-density'
import { PROCESS_LINE_CARD_ONLY_TOOL_NAMES } from './tool-block-renderer'
import { ThinkingBlock } from '../ThinkingBlock'
import { CollapsibleHeightPanel } from '../CollapsibleHeightPanel'
import { useStickToBottom } from './use-stick-to-bottom'
import { WebSearchBlock } from '../WebSearchBlock'
import { ImageGeneratingLoader } from '../ImageGeneratingLoader'
import { ImagePreview } from '../ImagePreview'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { ImageGenerationErrorCard } from '../ImageGenerationErrorCard'
import { AgentErrorCard } from '../AgentErrorCard'
import { imageBlockToAttachment } from '@renderer/lib/image-attachments'
import { filePathToMediaUrl } from '@renderer/lib/local-media-url'
import { resolveImageBlockSourceMemoized } from '@renderer/lib/tools/image-block-source'
import { getLiveOutputCursorClass } from '@renderer/lib/live-output-animation'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useImageEditStore } from '@renderer/stores/image-edit-store'
import type { AssistantRenderItem, ThinkSegment } from './types'
import { isPrecedingFragmentPosition, type MessageFragmentPosition } from '../renderable-chat-items'
import { MARKDOWN_WRAPPER_CLASS as MD_CLASS } from './types'
import { parseThinkTags } from './think-parser'
import { shouldShowTrailingCursor } from './live-cursor'
import { StreamingMarkdownContent } from './markdown-renderer'
import { ModelThinkingIndicator, GenerationProcessLine } from './ui-buttons'
import { ToolBlockRenderer } from './tool-block-renderer'
import type { ToolBlockRendererProps } from './tool-block-renderer'
import { ExecutionProcessBlock } from './execution-process-block'
import { buildProcessSummary, splitProcessAndFinal } from './process-summary'
import { resolveRunEndLabel } from '@renderer/lib/agent/run-end-label'

export interface ContentRendererProps {
  content: string | ContentBlock[]
  isStreaming: boolean | undefined
  normalizedContent: ContentBlock[] | null
  stringSegments: ThinkSegment[] | null
  renderItems: AssistantRenderItem[]
  renderMode?: 'default' | 'transcript' | 'static'
  thinkingModelName: string
  liveComponentClassName: string
  liveScaleInClassName: string
  hasStructuredThinkingBlocks: boolean
  lastStructuredTextIdx: number
  isGeneratingImage: boolean
  imageGenerationTiming?: { startedAt?: number }
  generatingImagePreview?: {
    source: {
      type: string; data?: string; mediaType?: string; url?: string; filePath?: string
    }
  } | null
  toolExecutionOutline: ReturnType<typeof buildToolExecutionOutline>
  /** 当前渲染档位（S-248：决定过程层是卡片还是文本行） */
  renderDensity: ChatRenderDensity
  toolRunSummaryById: Map<string, string>
  getToolRunCollapsed: (run: ToolExecutionRun) => boolean
  toggleToolRunCollapsed: (run: ToolExecutionRun) => void
  toolResults?: Map<string, { content: import('@renderer/lib/api/types').ToolResultContent; isError?: boolean }>
  effectiveLiveToolCallMap?: Map<string, ToolCallState> | null
  isLastAssistantMessage?: boolean
  hiddenToolUseIds?: Set<string>
  sessionId?: string | null
  trackedChangeByToolUseId: Map<string, AgentRunFileChange>
  canEditGeneratedImages: boolean
  /** 这一轮怎么结束的（落库数据）；缺失 = 不知道，按旧文案兜底。 */
  runEnd?: MessageRunEndMeta | null
  /**
   * 压缩把一条 assistant 消息劈成两段时，这段是劈出来的哪一截。
   * `before` = 压缩卡片之前那半截，这一轮并没有结束，尾部提示不能说「任务暂告一段落」。
   */
  fragmentPosition?: MessageFragmentPosition
  /**
   * **这一块**是否还在跑（T-623 三轮，2026-12-10 09:05）。缺省按
   * `isStreaming && fragmentPosition !== 'before'` 自算，与 `AssistantMessage` 同口径。
   *
   * 与 `isStreaming` 不是一回事：压缩卡片上方的前序段属于「这一轮在跑、这一块已跑完」，
   * 它该跟结束态一样把尾部统计亮出来。
   */
  blockActive?: boolean
  t: TFunction
}

/**
 * 工具 run 的内容区容器（标题条下面那一块）。
 *
 * 单独抽出来的唯一理由：封顶后需要「盒内跟底」。执行中盒子被限高，整页不再跟着长，
 * 真正在动的是这块自己的滚动条 —— 不跟底用户就永远停在开头那几张工具卡上，
 * 看起来和「执行卡死」一模一样。
 *
 * 跟底只在执行中且实际封顶时生效，且用户自己上翻过就让位。
 *
 * 封顶高度用内联 style 而不是 Tailwind 类 —— 档位算出来的数字拼不进类名，
 * Tailwind 扫不到就静默失效。
 */
function ToolRunContentPanel({
  open,
  capped,
  maxVh,
  stickToBottom,
  className,
  children
}: {
  open: boolean
  capped: boolean
  maxVh: number
  stickToBottom: boolean
  className: string
  children: React.ReactNode
}): React.JSX.Element {
  // T-611：跟底交给 `useStickToBottom`（`ResizeObserver` 盯内容层），
  // 不再靠 `children` 引用变化触发、也不再用「距离 < 24」当判据（长高时必假）。
  const follow = stickToBottom && capped
  const { ref: contentRef, onScroll: handleScroll } = useStickToBottom<HTMLDivElement>({
    enabled: follow,
    restart: follow
  })

  return (
    <CollapsibleHeightPanel open={open} className="overflow-hidden">
      <div
        ref={contentRef}
        onScroll={follow ? handleScroll : undefined}
        style={capped ? { maxHeight: deriveCapMaxHeight(maxVh) } : undefined}
        className={capped ? `${className} overflow-y-auto` : className}
      >
        {children}
      </div>
    </CollapsibleHeightPanel>
  )
}

export function ContentRenderer({
  content,
  isStreaming,
  normalizedContent,
  stringSegments,
  renderItems,
  renderMode,
  thinkingModelName,
  liveComponentClassName,
  liveScaleInClassName,
  hasStructuredThinkingBlocks,
  lastStructuredTextIdx,
  isGeneratingImage,
  imageGenerationTiming,
  generatingImagePreview,
  toolExecutionOutline,
  renderDensity,
  toolRunSummaryById,
  getToolRunCollapsed,
  toggleToolRunCollapsed,
  toolResults,
  effectiveLiveToolCallMap,
  isLastAssistantMessage,
  hiddenToolUseIds,
  sessionId,
  trackedChangeByToolUseId,
  canEditGeneratedImages,
  runEnd,
  fragmentPosition,
  blockActive,
  t
}: ContentRendererProps): React.JSX.Element {
  const openImageEditor = useImageEditStore((s) => s.openEditor)
  const liveOutputAnimationStyle = useSettingsStore((s) => s.liveOutputAnimationStyle)
  // T-648：极简档执行中过程盒的限高（vh）改成可设置，默认 28。
  const chatProcessBlockMaxVh = useSettingsStore((s) => s.chatProcessBlockMaxVh)
  // T-626-95：dsh 的 `conversation.chat.message.images`（assistant 消息图片组渲染器，single 座）。
  // 空座时沿用内置 ImagePreview；有条目时把相邻 image block 归成一组交给占座者。
  const messageImageEntries = useSlotEntries('conversation.chat.message.images')

  /**
   * The trailing cursor (T-4 口径修正，2026-09-15）。
   *
   * **The rule — and the reason it is not computed here — lives in `live-cursor.ts`:**
   * never more than one cursor on screen. Thinking keeps its own inside `ThinkingBlock`;
   * otherwise the trailing one shows, and only on the last assistant message so a
   * compression cannot light up two.
   *
   * All the render sites below share this single value rather than each deciding for
   * itself — that is exactly how the rule got broken before (three sites, three
   * independent `isStreaming` checks, nothing coordinating them).
   */
  const showTrailingCursor = shouldShowTrailingCursor({
    isStreaming,
    stringSegments,
    normalizedContent,
    isLastAssistantMessage
  })
  const trailingCursor = showTrailingCursor ? (
    <span className={getLiveOutputCursorClass(liveOutputAnimationStyle)} />
  ) : null

  const shouldShowImageGeneratingLoader = isGeneratingImage && isStreaming
  const hasEmptyContent =
    (typeof content === 'string' && content.length === 0) ||
    (Array.isArray(normalizedContent) && normalizedContent.length === 0)
  const generatingImagePreviewSrc = (() => {
    const source = generatingImagePreview?.source
    if (!source) return ''
    if (source.type === 'base64' && source.data) {
      return `data:${source.mediaType || 'image/png'};base64,${source.data}`
    }
    // S-284：base64 落库时被剥掉，重开会话只剩 filePath，这里必须兜底成 oc-media://。
    return source.url ?? (source.filePath ? filePathToMediaUrl(source.filePath) : '')
  })()
  if (shouldShowImageGeneratingLoader && hasEmptyContent) {
    return (
      <div className={liveComponentClassName || undefined}>
        <ImageGeneratingLoader
          previewSrc={generatingImagePreviewSrc || undefined}
          previewFilePath={generatingImagePreview?.source.filePath}
          startedAt={imageGenerationTiming?.startedAt}
        />
      </div>
    )
  }

  if (generatingImagePreviewSrc && hasEmptyContent) {
    return (
      <div className={liveComponentClassName || undefined}>
        <ImagePreview
          src={generatingImagePreviewSrc}
          alt="Generated image preview"
          filePath={generatingImagePreview?.source.filePath}
        />
      </div>
    )
  }

  if (isStreaming && hasEmptyContent) {
    return (
      <div className={liveComponentClassName || undefined}>
        <ModelThinkingIndicator
          modelName={thinkingModelName}
          label={t('assistantMessage.thinkingStatus', { defaultValue: 'Thinking...' })}
        />
      </div>
    )
  }

  if (hasEmptyContent) {
    return <></>
  }

  if (typeof content === 'string') {
    const segments = stringSegments ?? []
    const hasThink = segments.some((s) => s.type === 'think')

    if (!hasThink) {
      return (
        <div className="space-y-2">
          {isStreaming ? (
            <ModelThinkingIndicator
              modelName={thinkingModelName}
              label={t('assistantMessage.thinkingStatus', { defaultValue: 'Thinking...' })}
            />
          ) : null}
          <div className={MD_CLASS}>
            <StreamingMarkdownContent text={content} isStreaming={!!isStreaming} />
            {trailingCursor}
          </div>
        </div>
      )
    }

    const lastTextSegIdx = segments.reduce(
      (acc: number, s, idx) => (s.type === 'text' ? idx : acc),
      -1
    )
    return (
      <div className="space-y-2">
        {isStreaming ? (
          <ModelThinkingIndicator
            modelName={thinkingModelName}
            label={t('assistantMessage.thinkingStatus', { defaultValue: 'Thinking...' })}
          />
        ) : null}
        {segments.map((seg, idx) => {
          if (seg.type === 'think') {
            return (
              <ThinkingBlock
                key={`${idx}-${seg.closed ? 'settled' : 'active'}`}
                thinking={seg.content}
                isStreaming={!!isStreaming && !seg.closed}
              />
            )
          }
          return (
            <div key={idx} className={MD_CLASS}>
              <StreamingMarkdownContent
                text={seg.content}
                isStreaming={!!isStreaming && idx === lastTextSegIdx}
              />
              {/* 光标只跟最后一段文本；末尾是思考段时不跟（那段由 ThinkingBlock 自己亮）。 */}
              {idx === lastTextSegIdx && idx === segments.length - 1 ? trailingCursor : null}
            </div>
          )
        })}
      </div>
    )
  }

  if (!normalizedContent) {
    return <div className={MD_CLASS} />
  }

  // Tool block renderer props bundle
  const toolBlockProps: Omit<ToolBlockRendererProps, 'block'> = {
    toolExecutionOutline,
    hiddenToolUseIds,
    isStreaming,
    isLastAssistantMessage,
    toolResults,
    effectiveLiveToolCallMap,
    liveScaleInClassName,
    sessionId,
    trackedChangeByToolUseId,
    t,
  }

  const renderToolRun = (runId: string): React.JSX.Element | null => {
    const run = toolExecutionOutline.runById.get(runId)
    if (!run) return null

    const collapsed = getToolRunCollapsed(run)
    const detail =
      run.activeSummary ||
      toolRunSummaryById.get(run.id) ||
      (run.activeCount > 0
        ? t('assistantMessage.activeTools', { count: run.activeCount })
        : run.ordinaryItemCount > 0
          ? t('assistantMessage.toolExecutions', { count: run.ordinaryItemCount })
          : null)

    const renderedTools = run.itemIds
      .map((toolUseId) => {
        const item = toolExecutionOutline.itemByToolUseId.get(toolUseId)
        if (!item || item.visibility === 'hidden') return null
        if (item.visibility === 'ordinary' && collapsed && !run.showToggle) return null

        const block = normalizedContent[item.blockIndex]
        if (!block || block.type !== 'tool_use') return null

        return {
          item,
          node: (
            <ToolBlockRenderer
              key={`${run.id}:${toolUseId}`}
              block={block}
              {...toolBlockProps}
            />
          )
        }
      })
      .filter(
        (entry): entry is { item: ToolExecutionItem; node: React.JSX.Element } => !!entry
      )

    // S-225 §8：折叠态下 attention / force 项必须露在折叠面板之外 —— 档位不得藏错误。
    // 否则「纯文本」档里一个失败的 Edit 会跟着面板一起沉下去，用户只看到「运行了 N 个工具」。
    //
    // S-248：纯文本档里错误已经降级成红行了（老大 2026-10-28 09:40「错误丢了就丢了」），
    // 再浮出来就又是一张卡片壳 —— 所以这一档只浮出**仍然必须是卡片**的项（答题 / 子 agent /
    // 生成图），其余留在面板里当行。
    //
    // 2026-10-29 15:46 去掉 `category === 'desktop'`：桌面操作本身不是「必须卡片」，
    // 老大在极简档里看到的就是被这一句拎出来的那张截图卡。现在它们跟其它工具一样进折叠块，
    // 一行「桌面截图 · 1920×1080」就够。
    const processForm = deriveProcessRenderForm(renderDensity)
    // T-579：run 内容区封顶责任按档分 —— 执行中只有极简档封 60vh，紧凑 / 详情不封（详见 deriveToolRunCap）。
    const runCap = deriveToolRunCap(renderDensity, !!isStreaming)
    const pinnedTools = renderedTools.filter(
      (entry) =>
        shouldPinOutsideCollapsedRun(collapsed, entry.item.visibility) &&
        (processForm === 'card' ||
          PROCESS_LINE_CARD_ONLY_TOOL_NAMES.has(entry.item.name) ||
          entry.item.category === 'interactive')
    )
    const panelTools =
      pinnedTools.length > 0
        ? renderedTools.filter((entry) => !pinnedTools.includes(entry))
        : renderedTools

    if (!run.showToggle && renderedTools.length === 0) return null

    return (
      <React.Fragment key={run.id}>
        {run.showToggle ? (
          <GenerationProcessLine
            active={run.activeCount > 0}
            label={t('assistantMessage.processTools')}
            detail={detail}
            collapsible={run.showToggle}
            expanded={!collapsed}
            failedCount={run.failedCount}
            failedLabel={
              run.failedCount > 0
                ? t('assistantMessage.toolRunFailed', { count: run.failedCount })
                : undefined
            }
            onClick={() => toggleToolRunCollapsed(run)}
          />
        ) : null}
        {pinnedTools.length > 0 ? (
          <div className={processForm === 'line' ? 'space-y-0' : 'space-y-2'}>
            {pinnedTools.map((entry) => entry.node)}
          </div>
        ) : null}
        {run.showToggle ? (
          <ToolRunContentPanel
            open={!collapsed}
            capped={!collapsed && runCap.capped}
            maxVh={runCap.maxVh}
            stickToBottom={!!isStreaming}
            className={processForm === 'line' ? 'space-y-0' : 'space-y-2'}
          >
            {panelTools.map((entry) => entry.node)}
          </ToolRunContentPanel>
        ) : (
          panelTools.map((entry) => entry.node)
        )}
      </React.Fragment>
    )
  }

  // Split items into process (thinking/tool_use) and final output (text/image).
  // hasProcessContent is true only when there are tool calls — thinking-only won't collapse.
  const { processItems, finalItems, hasProcessContent } = splitProcessAndFinal(
    renderItems,
    normalizedContent
  )

  // Count thinking blocks for summary
  const thinkingBlockCount = normalizedContent?.filter((b) => b.type === 'thinking').length ?? 0
  const processSummary = buildProcessSummary(toolExecutionOutline, thinkingBlockCount, t)

  // 结束原因照实显示（S-210）：数据来自消息 meta.runEnd，没有就一个字都不说。
  const runEndLabel = isStreaming || renderMode === 'transcript' ? null : resolveRunEndLabel(runEnd)
  const runEndText = runEndLabel
    ? t(runEndLabel.key, { ...runEndLabel.params, defaultValue: runEndLabel.fallback })
    : null

  /** `trailing` marks the last rendered item, which is where the cursor belongs. */
  const renderItem = (item: AssistantRenderItem, trailing = false): React.JSX.Element | null => {
    if (item.kind === 'block') {
      const block = normalizedContent![item.index]
      switch (block.type) {
        case 'thinking':
          return (
            <ThinkingBlock
              key={`${item.index}-${block.completedAt ? 'settled' : 'active'}`}
              thinking={block.thinking}
              isStreaming={isStreaming}
              startedAt={block.startedAt}
              completedAt={block.completedAt}
            />
          )
        case 'text': {
          if (hasStructuredThinkingBlocks) {
            // S-247（2026-10-31）：normalizeStructuredBlocks 已按同一判据 strip 过，
            // 这里再 strip 一次会让同一段 ConsString 每帧多 flatten 一遍。
            if (!block.text) return null
            return (
              <div key={item.index} className={MD_CLASS}>
                <StreamingMarkdownContent
                  text={block.text}
                  isStreaming={!!isStreaming && item.index === lastStructuredTextIdx}
                />
                {trailing ? trailingCursor : null}
              </div>
            )
          }

          const textSegments = parseThinkTags(block.text)
          const hasThinkInBlock = textSegments.some((s) => s.type === 'think')
          if (!hasThinkInBlock) {
            return (
              <div key={item.index} className={MD_CLASS}>
                <StreamingMarkdownContent
                  text={block.text}
                  isStreaming={!!isStreaming && item.index === lastStructuredTextIdx}
                />
                {trailing ? trailingCursor : null}
              </div>
            )
          }
          const isBlockStreaming = !!(isStreaming && item.index === lastStructuredTextIdx)
          const lastTxtSeg = textSegments.reduce(
            (acc: number, s, j) => (s.type === 'text' ? j : acc),
            -1
          )
          return (
            <div key={item.index}>
              {textSegments.map((seg, j) => {
                if (seg.type === 'think') {
                  return (
                    <ThinkingBlock
                      key={`${item.index}-${j}-${seg.closed ? 'settled' : 'active'}`}
                      thinking={seg.content}
                      isStreaming={isBlockStreaming && !seg.closed}
                    />
                  )
                }
                return (
                  <div key={j} className={MD_CLASS}>
                    <StreamingMarkdownContent
                      text={seg.content}
                      isStreaming={isBlockStreaming && j === lastTxtSeg}
                    />
                    {trailing && j === lastTxtSeg && j === textSegments.length - 1
                      ? trailingCursor
                      : null}
                  </div>
                )
              })}
            </div>
          )
        }
        case 'image': {
          const imgBlock = block as Extract<ContentBlock, { type: 'image' }>
          // T-042：`resolveImageBlockSource` 会拼 `data:…;base64,${data}`，一张几 MB 的图
          // 就是一条几 MB 的新字符串。这个 switch 在流式期间每个 token 都会重跑，
          // 所以走记忆化版本：同一个 `source` 对象且内容没变就复用同一个 src 字符串。
          const imgSrc = resolveImageBlockSourceMemoized(imgBlock)?.src ?? ''
          if (!imgSrc && !imgBlock.source.filePath) return null
          const editableImage = imageBlockToAttachment(imgBlock)
          const actions =
            canEditGeneratedImages && sessionId && editableImage
              ? [
                  {
                    key: 'edit',
                    label: t('assistantMessage.editImage', { defaultValue: 'Edit image' }),
                    icon: <Pencil className="size-4" />,
                    onClick: () => openImageEditor({ sessionId, image: editableImage, mode: 'edit' })
                  },
                  {
                    key: 'mask',
                    label: t('assistantMessage.maskEditImage', { defaultValue: 'Mask edit' }),
                    icon: <Eraser className="size-4" />,
                    onClick: () => openImageEditor({ sessionId, image: editableImage, mode: 'mask' })
                  }
                ]
              : undefined
          return (
            <ScaleIn key={item.index} className={liveScaleInClassName}>
              <ImagePreview
                src={imgSrc}
                alt="Generated image"
                filePath={imgBlock.source.filePath}
                actions={actions}
              />
            </ScaleIn>
          )
        }
        case 'image_error': {
          const imageError = block as Extract<ContentBlock, { type: 'image_error' }>
          return (
            <ScaleIn key={item.index} className={liveScaleInClassName}>
              <ImageGenerationErrorCard code={imageError.code} message={imageError.message} />
            </ScaleIn>
          )
        }
        case 'agent_error': {
          const agentError = block as Extract<ContentBlock, { type: 'agent_error' }>
          return (
            <ScaleIn key={item.index} className={liveScaleInClassName}>
              <AgentErrorCard
                code={agentError.code}
                message={agentError.message}
                errorType={agentError.errorType}
                details={agentError.details}
                stackTrace={agentError.stackTrace}
              />
            </ScaleIn>
          )
        }
        case 'tool_use':
          return <ToolBlockRenderer key={block.id} block={block} {...toolBlockProps} />
        case 'web_search': {
          const webSearch = block as Extract<ContentBlock, { type: 'web_search' }>
          return (
            <ScaleIn key={item.index} className={liveScaleInClassName}>
              <WebSearchBlock block={webSearch} />
            </ScaleIn>
          )
        }
        default:
          return null
      }
    }

    return renderToolRun(item.runId)
  }

  // T-605（2026-12-08）：极简档执行中的所有输出（过程 + 正文）都进过程块内容盒，
  // 闸门也随之搬进盒内 —— 外面的整条消息不重复封。
  // T-622（2026-12-09）：整条消息封顶**全部拆除**（老大 14:40「这个封它做什么？我们一直只是想处理极简模式」）。
  // 执行中的滚动只有两处：极简档的内容盒、其余情况都交给聊天窗（它本来就是定高滚动容器）。
  // T-623 二轮（2026-12-10 08:39 老大：「任何档位在压缩组件上方的 都应该按已结束形态渲染」）：
  // 把「这一块在跑吗」从整轮里拆出来。
  // 压缩卡片切出来的前序段（`fragment.position === 'before'`）属于「这一轮在跑、但这一块已跑完」，
  // 外观与开合全走结束形态：出 header、收起、不转圈、不显示「执行中」。
  const isBlockActive = blockActive ?? (!!isStreaming && !isPrecedingFragmentPosition(fragmentPosition))
  const processBlockCap = deriveProcessBlockCap(renderDensity, isBlockActive, chatProcessBlockMaxVh)
  // 必须排除 transcript：那一档不渲染 `ExecutionProcessBlock`（过程直接摊开），
  // 正文若被标成"已放进盒里"就会整段消失。
  const outputInsideProcessBlock =
    isBlockActive && renderDensity === 'text' && hasProcessContent && renderMode !== 'transcript'

  const processBlockShowsChrome = deriveProcessBlockShowsChrome(renderDensity, !!isStreaming)

  const renderItemSequence = (
    items: AssistantRenderItem[],
    markTrailing = false
  ): React.ReactNode[] => {
    const nodes: React.ReactNode[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (messageImageEntries.length > 0 && item.kind === 'block' && normalizedContent) {
        const firstBlock = normalizedContent[item.index]
        if (firstBlock?.type === 'image') {
          const group: Array<Extract<ContentBlock, { type: 'image' }>> = []
          let j = i
          while (j < items.length) {
            const next = items[j]
            if (next.kind !== 'block') break
            const block = normalizedContent[next.index]
            if (!block || block.type !== 'image') break
            group.push(block)
            j += 1
          }
          nodes.push(
            <ScaleIn key={`images-${item.index}`} className={liveScaleInClassName}>
              <SlotOutlet
                name="conversation.chat.message.images"
                props={{ images: group, align: 'start' }}
              />
            </ScaleIn>
          )
          i = j - 1
          continue
        }
      }
      nodes.push(renderItem(item, markTrailing && i === items.length - 1))
    }
    return nodes
  }

  return (
    <div className="space-y-2">
      {hasProcessContent ? (
        renderMode === 'transcript' ? (
          <div className="space-y-2">
            {renderItemSequence(processItems)}
          </div>
        ) : (
        <ExecutionProcessBlock
          collapsible={true}
          isStreaming={!!isStreaming}
          // T-579 ②：这一块在跑就展开，跑完三档都收起
          // T-623 二轮（2026-12-10）：判据是「这一块是否活跃」，不是「第几段」——
          // 压缩卡片切出来的前序段三档都按已结束形态（收起 + 出 header + 不转圈）。
          defaultExpanded={deriveProcessBlockExpanded(renderDensity, isBlockActive)}
          isActive={isBlockActive}
          contentMaxVh={processBlockCap.maxVh}
          minContentPx={processBlockCap.minPx}
          capWhileStreaming={processBlockCap.capWhileStreaming}
          // T-579：执行中只有极简档出折叠块（可收起），紧凑 / 详情结束后才有
          showChromeWhileStreaming={processBlockShowsChrome}
          summary={processSummary}
          activeDetail={toolExecutionOutline.activeSummary}
        >
          {renderItemSequence(processItems)}
          {/* T-605：极简档执行中，正文也是过程 —— 按顺序接在过程后面一起滚。 */}
          {outputInsideProcessBlock ? renderItemSequence(finalItems, true) : null}
        </ExecutionProcessBlock>
        )
      ) : (
        renderItemSequence(processItems)
      )}
      {!outputInsideProcessBlock && finalItems.length > 0 ? (
        renderItemSequence(finalItems, true)
      ) : !outputInsideProcessBlock && hasProcessContent && !isBlockActive && renderMode !== 'transcript' && !runEndText && fragmentPosition !== 'insert-before' ? (
        // 折叠块外面没正文时补一句，说明「为什么这儿没正文」：
        // - `before` 分片 = 压缩卡片把这一轮劈成两半，前半截本来就没有收尾正文，任务没结束；
        // - 其余 = 老消息没有 runEnd（那会儿还没落库这个数据），只能沿用旧文案，不编原因。
        //
        // T-623 三轮（2026-12-10 09:05 老大：「缺少的是下方的 上下文已压缩，耗时 这些统计」）：
        // 判据从「整轮在跑吗」换成「这一块在跑吗」—— 压缩卡片上方的前序段一跑完，
        // 这句和下面的耗时行就该立刻出现，否则那块只剩一个空标题。
        <div className={MD_CLASS}>
          <p className="text-muted-foreground">
            {fragmentPosition === 'before'
              ? t('assistantMessage.contextCompacted', {
                  defaultValue: '上下文已压缩，执行继续'
                })
              : t('assistantMessage.executionPaused', { defaultValue: '任务暂告一段落' })}
          </p>
        </div>
      ) : null}
      {runEndText ? (
        <div className={MD_CLASS}>
          <p className="text-muted-foreground">{runEndText}</p>
        </div>
      ) : null}
      {shouldShowImageGeneratingLoader && (
        <div className={`pt-3${liveComponentClassName ? ` ${liveComponentClassName}` : ''}`}>
          <ImageGeneratingLoader
            previewSrc={generatingImagePreviewSrc || undefined}
            previewFilePath={generatingImagePreview?.source.filePath}
            startedAt={imageGenerationTiming?.startedAt}
          />
        </div>
      )}
    </div>
  )
}
