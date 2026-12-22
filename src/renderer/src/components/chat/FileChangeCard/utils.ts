// Pure utility functions and types extracted from FileChangeCard.tsx
//
// 4.B-1: the diff toolkit is implemented once in `../file-change-utils`.
// This module keeps the FileChangeCard-only helpers and re-exports the shared
// names so the old import surface keeps resolving.

import type { ToolResultContent } from '@renderer/lib/api/types'
import type { AgentRunFileChange } from '@renderer/stores/agent-store'
import type { ToolCallStatus } from '@renderer/lib/agent/types'
import {
  buildDiffCopyText,
  canRenderInlineSnapshot,
  computeDiff,
  computeLargeDiff,
  detectLang,
  diffDisplayLineNumber,
  fileName,
  foldContext,
  lineCount,
  normalizeLineEndings,
  shortPath,
  snapshotLineTotal,
  snapshotText,
  summarizeDiff,
  type DiffChunk,
  type DiffLine
} from '../file-change-utils'

export {
  buildDiffCopyText,
  canRenderInlineSnapshot,
  computeDiff,
  computeLargeDiff,
  detectLang,
  diffDisplayLineNumber,
  fileName,
  foldContext,
  lineCount,
  normalizeLineEndings,
  shortPath,
  snapshotLineTotal,
  snapshotText,
  summarizeDiff
}
export type { DiffChunk, DiffLine }

export interface FileChangeCardProps {
  /** Tool name: Write, Edit, Delete */
  name: string
  input: Record<string, unknown>
  output?: ToolResultContent
  status: ToolCallStatus | 'completed'
  error?: string
  startedAt?: number
  completedAt?: number
  trackedChange?: AgentRunFileChange
  forceOpen?: boolean
}

// ── Helpers ──────────────────────────────────────────────────────

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return new Intl.NumberFormat(undefined, {
    notation: value >= 10_000 ? 'compact' : 'standard',
    maximumFractionDigits: 1
  }).format(value)
}

export type FilePreviewTone = 'create' | 'edit'
export type CompactActionOp = 'create' | 'modify' | 'delete'

export function diffLineStyle(line: DiffLine | undefined): React.CSSProperties {
  if (line?.type === 'add') {
    return {
      display: 'block',
      backgroundColor: 'rgba(46, 160, 67, 0.17)',
      borderLeft: '2px solid rgb(46, 160, 67)',
      paddingLeft: '0.5rem'
    }
  }
  if (line?.type === 'del') {
    return {
      display: 'block',
      backgroundColor: 'rgba(248, 81, 73, 0.16)',
      borderLeft: '2px solid rgb(248, 81, 73)',
      paddingLeft: '0.5rem'
    }
  }
  // keep: transparent bar to preserve horizontal alignment with changed lines
  return {
    display: 'block',
    borderLeft: '2px solid transparent',
    paddingLeft: '0.5rem'
  }
}

export interface TrackedDiffContent {
  beforeText: string
  afterText: string
}

// ── Status Icon ──────────────────────────────────────────────────

export interface ResolvedEditPayload {
  oldText: string
  newText: string
  oldPreview: string
  newPreview: string
  oldChars: number
  newChars: number
  oldTruncated: boolean
  newTruncated: boolean
}

export interface ResolvedWritePayload {
  text: string
  preview: string
  lineTotal: number
}

export function resolveEditPayload(input: Record<string, unknown>): ResolvedEditPayload {
  const oldText = typeof input.old_string === 'string' ? input.old_string : ''
  const newText = typeof input.new_string === 'string' ? input.new_string : ''
  const oldPreview =
    typeof input.old_string_preview === 'string' ? input.old_string_preview : oldText
  const newPreview =
    typeof input.new_string_preview === 'string' ? input.new_string_preview : newText
  const oldChars =
    typeof input.old_string_chars === 'number' ? input.old_string_chars : oldText.length
  const newChars =
    typeof input.new_string_chars === 'number' ? input.new_string_chars : newText.length
  const oldTruncated = Boolean(input.old_string_truncated)
  const newTruncated = Boolean(input.new_string_truncated)

  return {
    oldText,
    newText,
    oldPreview,
    newPreview,
    oldChars,
    newChars,
    oldTruncated,
    newTruncated
  }
}

export function resolveWritePayload(input: Record<string, unknown>): ResolvedWritePayload {
  const text = typeof input.content === 'string' ? input.content : ''
  const preview = typeof input.content_preview === 'string' ? input.content_preview : text
  const lineTotal =
    typeof input.content_lines === 'number'
      ? input.content_lines
      : text
        ? lineCount(text)
        : preview
          ? lineCount(preview)
          : 0

  return { text, preview, lineTotal }
}

export function hasPendingEditPreviewContent(input: Record<string, unknown>): boolean {
  const filePath = String(input.file_path ?? input.path ?? '').trim()
  const explanation = typeof input.explanation === 'string' ? input.explanation.trim() : ''
  const oldStr = typeof input.old_string === 'string' ? input.old_string : ''
  const newStr = typeof input.new_string === 'string' ? input.new_string : ''
  const oldPreview =
    typeof input.old_string_preview === 'string' ? input.old_string_preview : oldStr
  const newPreview =
    typeof input.new_string_preview === 'string' ? input.new_string_preview : newStr
  const oldChars =
    typeof input.old_string_chars === 'number' ? input.old_string_chars : oldStr.length
  const newChars =
    typeof input.new_string_chars === 'number' ? input.new_string_chars : newStr.length

  return Boolean(
    filePath ||
    explanation ||
    oldPreview ||
    newPreview ||
    oldChars > 0 ||
    newChars > 0 ||
    input.old_string_truncated ||
    input.new_string_truncated
  )
}

export function resolveEditSummaryDiff(
  payload: ResolvedEditPayload,
  trackedChange?: AgentRunFileChange
): { added: number; deleted: number; oldStr: string; newStr: string } | null {
  if (
    trackedChange &&
    canRenderInlineSnapshot(trackedChange.before) &&
    canRenderInlineSnapshot(trackedChange.after)
  ) {
    const oldStr = snapshotText(trackedChange.before)
    const newStr = snapshotText(trackedChange.after)
    return {
      ...summarizeDiff(computeDiff(oldStr, newStr)),
      oldStr,
      newStr
    }
  }

  if (payload.oldTruncated || payload.newTruncated) return null

  const oldStr = payload.oldText || payload.oldPreview
  const newStr = payload.newText || payload.newPreview

  if (!oldStr && !newStr) return null

  return {
    ...summarizeDiff(computeDiff(oldStr, newStr)),
    oldStr,
    newStr
  }
}

export function trackedStatusLabelKey(change: AgentRunFileChange): string {
  if (change.status === 'reverted') return 'fileChange.status.reverted'
  return 'fileChange.status.pending'
}

export function trackedTransportLabelKey(change: AgentRunFileChange): string {
  return change.transport === 'ssh' ? 'fileChange.transport.ssh' : 'fileChange.transport.local'
}

export function trackedStatusTone(change: AgentRunFileChange): string {
  if (change.status === 'reverted')
    return 'bg-muted text-foreground/70 dark:bg-zinc-500/10 dark:text-zinc-300'
  return change.transport === 'ssh'
    ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400'
    : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
}

export function trackedStatusDotTone(change: AgentRunFileChange): string {
  if (change.status === 'reverted') return 'bg-zinc-500'
  return change.transport === 'ssh' ? 'bg-sky-400' : 'bg-zinc-400'
}
