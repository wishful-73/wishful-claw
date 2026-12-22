// 500 行豁免（2026-10-28，行数以实际为准）：这是「一张工具卡怎么画」的单一呈现单元 ——
// 头部状态 / 输入渲染 / 输出分派 / 展开态判定四处共用同一份 open 状态与同一批 props。
// 尤其 S-225 之后，「这张卡默认开还是关」由 open + 档位派生 + 用户覆盖三方合成，
// 拆成两个文件就必须把 open 的读写和 useEffect 门控跨文件传，判定口径立刻分叉。
// 依据 AGENTS.md §大文件拆分 第 5 条第 1 类（单一呈现单元，状态机不可切）。
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, CheckCircle2, XCircle } from 'lucide-react'
import { cn } from '@renderer/lib/utils'
import { MONO_FONT } from '@renderer/lib/constants'
import { formatDurationMs } from '@renderer/lib/format-duration'
import { decodeStructuredToolResult, outputAsString } from '@renderer/lib/tools/tool-result-format'
import { isMcpTool } from '@renderer/lib/mcp/mcp-tools'
import { resolveToolDisplayName } from '@renderer/lib/tools/tool-display-name'
import { parseExtensionToolResult } from '@renderer/lib/extensions/extension-result'
import { inputSummary } from '../tool-call-summary'
import { deriveToolOutputOpen } from '../render-density'
import { useDensityOverride, useDensityPolicy } from '../use-density-override'
import { useLiveElapsed } from '../use-live-elapsed'
import { CollapsibleHeightPanel } from '../CollapsibleHeightPanel'
import { ExtensionToolResultCard } from '../ExtensionToolResultCard'
import { CompactToolCallHeader } from '../CompactToolCallHeader'
import { LazySyntaxHighlighter } from '../LazySyntaxHighlighter'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

import type { ToolCallCardProps } from './types'
import { COMMAND_TOOL_NAMES, COMPACT_BUILTIN_TOOL_NAMES } from './types'
import { areToolCallCardPropsEqual, hasImageBlocks, deriveOutputError, isErrorOnlyOutput, isStructuredBashResult, getBashInputTerminalId, getShellInputCommand, detectLang } from './utils'
import {
  CopyBtn,
  McpToolIcon,
  ToolStatusDot,
  ToolDetailSectionHeader
} from './shared'
import { StructuredInput } from './input-renderers'
import { BashOutputBlock } from './output-blocks/bash-output'
import { GrepOutputBlock, GlobOutputBlock, LSOutputBlock } from './output-blocks/search-output'
import {
  ImageOutputBlock,
  OutputBlock,
  ReadOutputBlock
} from './output-blocks/text-output'
import { MemoryOutputBlock } from './output-blocks/memory-output'
import {
  buildCompactToolHeaderModel,
  compactStatusLabel,
  getToolNamespace,
  hasFocusedExpandedOutput
} from './compact-header'

function ToolCallCardInner({
  toolUseId,
  name,
  input,
  output,
  status,
  error,
  startedAt,
  completedAt,
  forceOpen = false
}: ToolCallCardProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const isProcessing = status === 'streaming' || status === 'running'
  const isActive = isProcessing || status === 'pending_approval'
  const isCommandTool = COMMAND_TOOL_NAMES.has(name)
  const isLiveCommandTool = isCommandTool && isProcessing
  const toolNamePulseClass =
    status === 'running'
      ? 'tool-name-live-pulse tool-name-live-pulse--running'
      : status === 'streaming'
        ? 'tool-name-live-pulse tool-name-live-pulse--streaming'
        : null
  const hasVisualOutput = hasImageBlocks(output)
  // T-626-82：工具调用结果图片组座位（single）。空座时回落内置 `ImageOutputBlock`。
  const toolImageEntries = useSlotEntries('tool.call.images')
  const isReadTextTool = name === 'Read' && !hasVisualOutput
  const { density, policy } = useDensityPolicy()
  // S-225：默认展开态由全局档位派生；手动开合写在 override 里，切档自动失效。
  const [open, setOpen] = useDensityOverride<boolean>(() =>
    deriveToolOutputOpen(density, { forceOpen, hasVisualOutput, isLiveCommand: isLiveCommandTool })
  )
  const [readTextOutputRevealed, setReadTextOutputRevealed] = React.useState(false)
  const prevIsActiveRef = React.useRef(isActive)
  const wasLiveCommandToolRef = React.useRef(isLiveCommandTool)
  const toggleOpen = React.useCallback(() => {
    if (forceOpen) return
    if (isLiveCommandTool) return
    if (name === 'Read' && !open) {
      setReadTextOutputRevealed(true)
    }
    setOpen((current) => !current)
  }, [forceOpen, isLiveCommandTool, name, open])

  React.useEffect(() => {
    if (forceOpen) {
      setOpen(true)
      if (isReadTextTool) {
        setReadTextOutputRevealed(true)
      }
      prevIsActiveRef.current = isActive
      wasLiveCommandToolRef.current = isLiveCommandTool
      return
    }
    if (hasVisualOutput) {
      setOpen(true)
      prevIsActiveRef.current = isActive
      wasLiveCommandToolRef.current = isLiveCommandTool
      return
    }
    if (isLiveCommandTool) {
      setOpen(true)
      prevIsActiveRef.current = isActive
      wasLiveCommandToolRef.current = true
      return
    }
    if (wasLiveCommandToolRef.current) {
      // S-225：只有「不默认展开输出」的档位才在命令收尾时收起；详情档保持摊开。
      if (!policy.toolOutputOpen) setOpen(false)
      wasLiveCommandToolRef.current = false
      prevIsActiveRef.current = isActive
      return
    }
    if (isReadTextTool) {
      if (!readTextOutputRevealed) {
        setOpen(false)
      }
      prevIsActiveRef.current = isActive
      wasLiveCommandToolRef.current = isLiveCommandTool
      return
    }
    if (prevIsActiveRef.current && !isActive && !policy.toolOutputOpen) {
      setOpen(false)
    }
    prevIsActiveRef.current = isActive
    wasLiveCommandToolRef.current = isLiveCommandTool
  }, [
    forceOpen,
    hasVisualOutput,
    isActive,
    isLiveCommandTool,
    isReadTextTool,
    policy.toolOutputOpen,
    readTextOutputRevealed
  ])
  const outputText = React.useMemo(() => outputAsString(output), [output])
  const extensionToolResult = React.useMemo(
    () => (open ? parseExtensionToolResult(output) : null),
    [open, output]
  )
  const summary = React.useMemo(
    () => inputSummary(name, input, outputText),
    [input, name, outputText]
  )
  // S-270：工具名的唯一显示出口，不要再写 `t(\`permission.toolLabels.${name}\`, …)` ——
  // 那种写法缺 key 时静默回退英文原名，正是新工具一律露英文的根因。
  const displayName = React.useMemo(() => resolveToolDisplayName(name, t), [name, t])
  const headerSummary = React.useMemo(() => {
    if (name !== 'TodoTaskList' && name !== 'TaskList') return summary
    if (!outputText) return null

    const data = decodeStructuredToolResult(outputText)
    if (!data || Array.isArray(data) || !Array.isArray(data.tasks)) return null

    const completed = data.tasks.filter(
      (task) =>
        task && typeof task === 'object' && (task as { status?: unknown }).status === 'completed'
    ).length
    return t('todo.tasksDone', { completed, total: data.tasks.length })
  }, [name, outputText, summary, t])
  const outputIsErrorOnly = React.useMemo(() => isErrorOnlyOutput(outputText), [outputText])
  const outputError = React.useMemo(() => deriveOutputError(outputText), [outputText])
  const suppressErrorPanel = isCommandTool && isStructuredBashResult(outputText)
  const displayError = suppressErrorPanel
    ? null
    : error || (status === 'error' ? outputError : null)
  const shouldRenderOutputPanels = (!displayError || !outputIsErrorOnly) && (!isProcessing || isCommandTool)
  const hideLivePayload =
    isProcessing &&
    (name === 'Write' || name === 'Edit') &&
    input.content_hidden_until_complete === true
  const showSettledWriteContent =
    name === 'Write' &&
    status !== 'streaming' &&
    status !== 'running' &&
    !!(input.content || input.content_preview)
  const elapsed = (() => {
    if (!startedAt || !completedAt) return null
    // S-245：耗时的写法统一由 `formatDurationMs` 定义（秒档不带小数），别在这里另写一套。
    return formatDurationMs(completedAt - startedAt)
  })()
  // S-309 §4.3：执行中的工具要能自证「在等」还是「卡住」。此前 `elapsed` 必须等
  // `completedAt` 落地才算得出来，跑的过程中卡片上没有任何时间读数 —— 十六小时
  // 冻结那次，用户看到的就是一张永远停在「执行中」的卡。走表口径与纯文本档共用
  // 一份实现（`useLiveElapsed`），别在这里另写一套区间。
  const live = useLiveElapsed({ running: isProcessing, startedAt })
  const isStalled = live.stalled
  const stalledLabel = isStalled
    ? t('toolCall.stalledHint', { defaultValue: 'possibly stuck' })
    : null
  // Cache elapsed so it persists even after liveToolCall is cleaned up
  const elapsedCacheRef = React.useRef<string | null>(null)
  if (elapsed) {
    elapsedCacheRef.current = elapsed
  }
  // 三处显示点共用一份：定稿耗时优先，其次走表值，最后用缓存。
  const elapsedText = elapsed ?? live.elapsed ?? elapsedCacheRef.current
  const isMcpToolCall = isMcpTool(name)
  const useCompactToolHeader = COMPACT_BUILTIN_TOOL_NAMES.has(name)
  const compactHeader = React.useMemo(() => {
    const model = buildCompactToolHeaderModel({
      name,
      input,
      output,
      outputText,
      displayName,
      summary,
      t
    })
    return {
      ...model,
      toolLabel: displayName,
      namespace: getToolNamespace(name)
    }
  }, [displayName, input, name, output, outputText, summary, t])
  const compactStatus = compactStatusLabel(status, t)
  const compactHeaderError = Boolean(displayError) || (status === 'error' && !!outputError)
  const bashHasFocusedOutput =
    shouldRenderOutputPanels &&
    isCommandTool &&
    Boolean(
      status === 'running' ||
      status === 'streaming' ||
      outputText ||
      getBashInputTerminalId(input) ||
      getShellInputCommand(input)
    )
  const hasFocusedOutput =
    shouldRenderOutputPanels &&
    (hasFocusedExpandedOutput(name, output, outputText) || bashHasFocusedOutput)
  const suppressSkillOutput = name === 'Skill'
  const isMemoryTool = name.startsWith("memory_")
  const shouldShowStructuredInput = !(showSettledWriteContent || hasFocusedOutput) && !isMemoryTool
  const shouldShowResultHeader =
    !suppressSkillOutput && !isMemoryTool &&
    shouldRenderOutputPanels &&
    (Boolean(output) ||
      (isCommandTool &&
        Boolean(
          status === 'running' ||
          status === 'streaming' ||
          getBashInputTerminalId(input) ||
          getShellInputCommand(input)
        )))

  return (
    <div
      className={cn(
        useCompactToolHeader || isMcpToolCall
          ? 'my-1 min-w-0 overflow-hidden'
          : 'my-5 min-w-0 overflow-hidden'
      )}
    >
      <button
        onClick={toggleOpen}
        className={cn(
          useCompactToolHeader
            ? 'group w-full rounded-lg p-0 text-left transition-colors'
            : isMcpToolCall
              ? 'group flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px] text-foreground/92 transition-colors hover:bg-muted/35 hover:text-foreground dark:hover:bg-white/[0.035]'
              : 'flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground'
        )}
      >
        {useCompactToolHeader ? (
          <CompactToolCallHeader
            model={compactHeader}
            status={status}
            statusLabel={compactStatus}
            hasError={compactHeaderError}
            errorTitle={displayError ?? outputError ?? t('error.label')}
            elapsed={elapsedText}
            stalled={isStalled}
            stalledLabel={stalledLabel}
            open={open}
          />
        ) : isMcpToolCall ? (
          <>
            <span
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full border border-white/18 bg-transparent text-white/90',
                isProcessing && 'animate-pulse'
              )}
            >
              <McpToolIcon />
            </span>
            <span className={cn('min-w-0 shrink truncate font-medium', toolNamePulseClass)}>
              {displayName}
            </span>
            {status !== 'streaming' && headerSummary && !open ? (
              <span className="min-w-0 flex-1 truncate text-muted-foreground/62">
                {headerSummary}
              </span>
            ) : (
              <span className="min-w-0 flex-1" />
            )}
            {elapsedText && (
              <span
                className={cn(
                  'text-[10px] tabular-nums',
                  isStalled ? 'text-amber-500/85 dark:text-amber-300/80' : 'text-muted-foreground/55'
                )}
              >
                {elapsedText}
                {stalledLabel ? ` · ${stalledLabel}` : null}
              </span>
            )}
            <ChevronDown
              className={cn(
                'size-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 group-hover:text-foreground/80',
                !open && '-rotate-90'
              )}
            />
          </>
        ) : (
          <>
            <ToolStatusDot status={status} />
            <span className={cn('font-medium', toolNamePulseClass)}>{displayName}</span>
            {isProcessing && !error && (
              <>
                {name === 'Write' && (input.file_path || input.path) ? (
                  <span className="text-blue-500/80 text-[10px] animate-pulse dark:text-blue-400/70">
                    Write:{' '}
                    {String(input.file_path || input.path)
                      .split(/[\\/]/)
                      .slice(-2)
                      .join('/')}
                    {typeof input.content_lines === 'number'
                      ? ` (${t('toolCall.lineCount', { count: input.content_lines })})`
                      : ''}
                  </span>
                ) : name === 'Edit' && (input.file_path || input.path) ? (
                  <span className="text-amber-600/80 text-[10px] animate-pulse dark:text-amber-400/70">
                    Edit:{' '}
                    {String(input.file_path || input.path)
                      .split(/[\\/]/)
                      .slice(-2)
                      .join('/')}
                  </span>
                ) : (
                  <span className="text-violet-500/80 text-[10px] animate-pulse dark:text-violet-400/70">
                    {status === 'streaming'
                      ? t('toolCall.receivingArgs')
                      : headerSummary || t('toolCall.executing')}
                  </span>
                )}
              </>
            )}
            {error && status === 'streaming' && (
              <span className="text-red-500/80 text-[10px] animate-pulse dark:text-red-400/70">
                {t('error.label')}
              </span>
            )}
            {status !== 'streaming' && headerSummary && !open && (
              <span className="max-w-[300px] truncate text-muted-foreground/70">
                {headerSummary}
              </span>
            )}
            {elapsedText && (
              <span
                className={cn(
                  'text-[10px] tabular-nums',
                  isStalled ? 'text-amber-500/85 dark:text-amber-300/80' : 'text-muted-foreground/55'
                )}
              >
                {elapsedText}
                {stalledLabel ? ` · ${stalledLabel}` : null}
              </span>
            )}
            <ChevronDown
              className={cn(
                'size-3 text-muted-foreground/55 transition-transform duration-200',
                !open && '-rotate-90'
              )}
            />
          </>
        )}
      </button>

      <CollapsibleHeightPanel
        open={open}
        className={cn(
          'min-w-0 overflow-hidden',
          useCompactToolHeader
            ? 'ml-3 mt-1.5 border-l border-border/45 pl-5 dark:border-white/[0.08]'
            : 'mt-1.5 pl-5'
        )}
        contentClassName={cn(
          'space-y-2 pb-0.5',
          useCompactToolHeader &&
            'rounded-lg border border-border/55 bg-background/55 px-3 py-3 dark:border-white/[0.08] dark:bg-[#0d0d0e]'
        )}
      >
        {hideLivePayload ? (
          <div className="space-y-2">
            <StructuredInput name={name} input={input} />
            <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground/70">
              {t('toolCall.hiddenLivePayload')}
            </div>
          </div>
        ) : (
          <>
            {showSettledWriteContent &&
              name === 'Write' &&
              (() => {
                const writeContent = typeof input.content === 'string' ? input.content : null
                const writePreview =
                  typeof input.content_preview === 'string' ? input.content_preview : null
                const writePreviewTail =
                  typeof input.content_preview_tail === 'string' ? input.content_preview_tail : null
                const displayContent =
                  writeContent ??
                  (writePreviewTail ? `${writePreview}\n…\n${writePreviewTail}` : writePreview) ??
                  ''
                const isOmitted = !writeContent && !!input.content_omitted
                const totalLines =
                  typeof input.content_lines === 'number'
                    ? input.content_lines
                    : writeContent
                      ? writeContent.split('\n').length
                      : null
                return (
                  <div>
                    <div className="mb-1 flex items-center gap-1.5">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('toolCall.content')}
                      </p>
                      <span className="text-[9px] text-muted-foreground/55 font-mono">
                        {detectLang(String(input.file_path ?? input.path ?? ''))}
                        {totalLines !== null
                          ? ` · ${t('toolCall.lineCount', { count: totalLines })}`
                          : ''}
                      </span>
                      {isOmitted && (
                        <span className="rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground/60">
                          {t('toolCall.preview')}
                        </span>
                      )}
                      {writeContent && <CopyBtn text={writeContent} />}
                    </div>
                    <LazySyntaxHighlighter
                      language={detectLang(String(input.file_path ?? input.path ?? ''))}
                      wrapLongLines
                      customStyle={{
                        margin: 0,
                        padding: '0.5rem',
                        borderRadius: '0.375rem',
                        fontSize: '11px',
                        maxHeight: '200px',
                        overflow: 'auto',
                        fontFamily: MONO_FONT
                      }}
                      codeTagProps={{ style: { fontFamily: 'inherit' } }}
                    >
                      {displayContent}
                    </LazySyntaxHighlighter>
                  </div>
                )
              })()}
            {shouldShowStructuredInput && (
              <div className="space-y-2">
                <ToolDetailSectionHeader label={t('toolCall.parameters')} />
                <StructuredInput name={name} input={input} />
              </div>
            )}
            {shouldShowResultHeader && <ToolDetailSectionHeader label={t('toolCall.result')} />}
            {output && name === 'Read' && hasImageBlocks(output) && (
              toolImageEntries.length > 0 ? (
                <SlotOutlet name="tool.call.images" props={{ images: output, align: 'start' }} />
              ) : (
                <ImageOutputBlock output={output} />
              )
            )}
            {shouldRenderOutputPanels &&
              output &&
              name === 'Read' &&
              !hasImageBlocks(output) &&
              readTextOutputRevealed &&
              outputText && (
                <ReadOutputBlock
                  output={outputText}
                  filePath={String(input.file_path ?? input.path ?? '')}
                />
              )}
            {shouldRenderOutputPanels &&
              isCommandTool &&
              (status === 'running' ||
                status === 'streaming' ||
                outputText ||
                getBashInputTerminalId(input) ||
                getShellInputCommand(input)) && (
                <BashOutputBlock
                  name={name}
                  output={outputText ?? ''}
                  input={input}
                  toolUseId={toolUseId}
                  status={status}
                />
              )}
            {shouldRenderOutputPanels && output && name === 'Grep' && outputText && (
              <GrepOutputBlock output={outputText} pattern={String(input.pattern ?? '')} />
            )}
            {shouldRenderOutputPanels && output && name === 'Glob' && outputText && (
              <GlobOutputBlock output={outputText} />
            )}
            {shouldRenderOutputPanels && output && name === 'LS' && outputText && (
              <LSOutputBlock output={outputText} />
            )}
            {shouldRenderOutputPanels &&
              output &&
              ['Edit', 'Write', 'Delete'].includes(name) &&
              (() => {
                const s = outputText ?? ''
                const parsed = decodeStructuredToolResult(s)
                const success = !!(parsed && !Array.isArray(parsed) && parsed.success === true)
                return (
                  <div className="flex items-center gap-1.5 text-xs">
                    {success ? (
                      <>
                        <CheckCircle2 className="size-3 text-green-500" />
                        <span className="text-green-500/70">
                          {t('toolCall.appliedSuccessfully')}
                        </span>
                      </>
                    ) : (
                      <>
                        <XCircle className="size-3 text-destructive" />
                        <span className="text-destructive/70 font-mono truncate">
                          {s.slice(0, 100)}
                        </span>
                      </>
                    )}
                  </div>
                )
              })()}
            {shouldRenderOutputPanels && output && extensionToolResult && (
              <ExtensionToolResultCard output={output} />
            )}
            {shouldRenderOutputPanels &&
              output &&
              name.startsWith('memory_') &&
              !(status === 'streaming' || status === 'running') &&
              outputText && <MemoryOutputBlock name={name} input={input} output={outputText} />}
            {shouldRenderOutputPanels &&
              output &&
              !extensionToolResult &&
              !name.startsWith('memory_') &&
              ![
                'Read',
                'Bash',
                'Shell',
                'PowerShell',
                'Grep',
                'Glob',
                'LS',
                'TodoTaskCreate',
                'TodoTaskUpdate',
                'TodoTaskGet',
                'TodoTaskList',
                // Legacy names for old persisted transcripts.
                'TaskCreate',
                'TaskUpdate',
                'TaskGet',
                'TaskList',
                'Edit',
                'Write',
                'Delete',
                'AskUserQuestion',
                'Skill',
                'visualize_show_widget'
              ].includes(name) &&
              (hasImageBlocks(output) ? (
                toolImageEntries.length > 0 ? (
                  <SlotOutlet name="tool.call.images" props={{ images: output, align: 'start' }} />
                ) : (
                  <ImageOutputBlock output={output} />
                )
              ) : outputText ? (
                <OutputBlock output={outputText} />
              ) : null)}
            {displayError && (
              <div>
                <p className="mb-1 text-xs font-medium text-destructive">{t('error.label')}</p>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs text-destructive font-mono">
                  {displayError}
                </pre>
              </div>
            )}
          </>
        )}
      </CollapsibleHeightPanel>
    </div>
  )
}

export const ToolCallCard = React.memo(ToolCallCardInner, areToolCallCardPropsEqual)
ToolCallCard.displayName = 'ToolCallCard'

export { ToolStatusDot } from './shared'
export { WidgetOutputBlock } from './output-blocks/widget-output'
