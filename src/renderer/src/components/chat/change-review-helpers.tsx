import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Copy, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { MONO_FONT } from '@renderer/lib/constants'
import { CodeDiffViewer } from './CodeDiffViewer'
import { type AggregatedFileChange, buildDiffCopyText, canRenderInlineSnapshot, computeDiff, detectLang, foldContext, lineCount, snapshotText } from './file-change-utils'
import { LoadedChangeContent, isLoadedChangeContent, loadAggregatedChangeContent } from './change-summary-utils'

function isErrorResult(value: unknown): value is { error: string } {
  return !!value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
}

export function CopyIconButton({ text }: { text: string }): React.JSX.Element {
  const { t } = useTranslation(['common'])
  const [copied, setCopied] = React.useState(false)

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="rounded-full text-muted-foreground hover:bg-muted hover:text-foreground dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
      onClick={() => {
        void navigator.clipboard.writeText(text)
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      }}
      title={t('action.copy', { ns: 'common' })}
      aria-label={t('action.copy', { ns: 'common' })}
    >
      {copied ? <Check className="size-3 text-emerald-300" /> : <Copy className="size-3" />}
    </Button>
  )
}

export function CodeFrame({
  content,
  maxHeight = 520
}: {
  content: string
  maxHeight?: number
}): React.JSX.Element {
  const lines = React.useMemo(() => content.split('\n'), [content])

  return (
    <div
      className="overflow-auto rounded-[18px] border border-white/8 bg-[#111214] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]"
      style={{ maxHeight, fontFamily: MONO_FONT }}
    >
      {lines.map((line, index) => (
        <div
          key={`${index}-${line.length}`}
          className="grid grid-cols-[56px_minmax(0,1fr)] border-b border-white/[0.04] text-[11px] leading-5 last:border-b-0"
        >
          <span className="select-none border-r border-white/[0.05] px-2 py-1 text-right text-zinc-600">
            {index + 1}
          </span>
          <span className="min-w-0 whitespace-pre-wrap break-all px-3 py-1 text-zinc-100">
            {line || ' '}
          </span>
        </div>
      ))}
    </div>
  )
}

export function ChangeDetail({ change }: { change: AggregatedFileChange }): React.JSX.Element {
  const { t } = useTranslation('chat')
  const [loadedContent, setLoadedContent] = React.useState<LoadedChangeContent | null>(null)
  const [isLoading, setIsLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const shouldLoadFullContent =
    change.op === 'create'
      ? !canRenderInlineSnapshot(change.after)
      : !canRenderInlineSnapshot(change.before) || !canRenderInlineSnapshot(change.after)

  React.useEffect(() => {
    if (!shouldLoadFullContent) {
      setLoadedContent(null)
      setLoadError(null)
      setIsLoading(false)
      return
    }

    let cancelled = false
    const load = async (): Promise<void> => {
      setIsLoading(true)
      setLoadError(null)
      try {
        const result = await loadAggregatedChangeContent(change)

        if (cancelled) return

        if (isLoadedChangeContent(result)) {
          setLoadedContent({
            beforeText: result.beforeText,
            afterText: result.afterText
          })
          return
        }

        if (isErrorResult(result)) {
          setLoadError(result.error)
          return
        }

        setLoadError(
          t('fileChange.loadDiffFailed', { defaultValue: 'Failed to load the full diff' })
        )
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : String(error))
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
        }
      }
    }

    void load()

    return () => {
      cancelled = true
    }
  }, [change, shouldLoadFullContent, t])

  const beforeText =
    loadedContent?.beforeText ?? (change.op === 'modify' ? snapshotText(change.before) : '')
  const afterText = loadedContent?.afterText ?? snapshotText(change.after)
  const diffLines = React.useMemo(
    () => (change.op === 'modify' ? computeDiff(beforeText, afterText) : []),
    [afterText, beforeText, change.op]
  )
  const diffChunks = React.useMemo(() => foldContext(diffLines), [diffLines])
  const diffCopyText = React.useMemo(() => buildDiffCopyText(diffLines), [diffLines])

  if (isLoading && !loadedContent && shouldLoadFullContent) {
    return (
      <div className="flex h-[320px] items-center justify-center rounded-[20px] border border-white/8 bg-[#111214] text-sm text-zinc-400">
        <Loader2 className="mr-2 size-4 animate-spin text-emerald-400" />
        {t('thinking.thinkingEllipsis')}
      </div>
    )
  }

  if (loadError && !loadedContent && shouldLoadFullContent) {
    return (
      <div className="rounded-[20px] border border-red-500/20 bg-red-500/10 px-4 py-4 text-sm text-red-200">
        {loadError}
      </div>
    )
  }

  if (change.op === 'create') {
    const copyText = afterText || change.after.previewText || ''
    const displayText = afterText || change.after.previewText || ''

    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
          <span className="text-[11px] text-emerald-300">{detectLang(change.filePath)}</span>
          <span>{t('fileChange.lineCount', { count: lineCount(displayText) })}</span>
          {copyText ? <CopyIconButton text={copyText} /> : null}
        </div>
        <CodeFrame content={displayText || change.after.previewText || ''} />
      </div>
    )
  }

  return (
    <CodeDiffViewer
      chunks={diffChunks}
      defaultMode="inline"
      toolbarEnd={diffCopyText ? <CopyIconButton text={diffCopyText} /> : null}
    />
  )
}


