import i18n from 'i18next'
import type {
  CompactBoundaryMeta,
  ProviderConfig,
  UnifiedMessage
} from '../api/types'
import { runSidecarContextCompression } from '../ipc/agent-bridge-streaming'

// Config, constants, and simple helpers extracted to context-compression-config.ts
export type {
  CompressionConfig,
  CompressionResult,
} from './context-compression-config'

export {
  DEFAULT_CONTEXT_COMPRESSION_LIMIT,
  DEFAULT_CONTEXT_COMPRESSION_THRESHOLD,
  MIN_CONTEXT_COMPRESSION_THRESHOLD,
  MAX_CONTEXT_COMPRESSION_THRESHOLD,
  DEFAULT_CONTEXT_COMPRESSION_RESERVED_OUTPUT_TOKENS,
  CONTEXT_COMPRESSION_AUTO_BUFFER_TOKENS,
  CONTEXT_COMPRESSION_PRE_BUFFER_TOKENS,
  CONTEXT_COMPRESSION_PRE_GAP_TOKENS,
  MIN_SESSION_CONTEXT_CAP_TOKENS,
  CONTEXT_CAP_STEP_TOKENS,
  resetCompressionFailures,
  clampCompressionThreshold,
  resolveCompressionThreshold,
  SESSION_COMPRESSION_THRESHOLD_STEP,
  clampSessionCompressionThreshold,
  resolveSessionCompressionThreshold,
  resolveCompressionContextLength,
  resolveCompressionReservedOutputBudget,
  resolveSessionContextCapTokens,
  resolveEffectiveContextCapTokens,
  resolveSessionContextCapRange,
  applySessionContextCap,
  getEffectiveContextWindow,
  getCompressionTriggerTokens,
  getPreCompressionTriggerTokens,
  shouldCompress,
  shouldPreCompress,
} from './context-compression-config'
import { CompressionResult } from './context-compression-config'
import {
  getCompactSummaryDisplayTextWith,
  isCompactArtifactMessage,
  isCompactBoundaryMessage,
  isCompactSummaryLikeMessage,
  isCompactSummaryMessage,
} from './context-compression-display'

// 摘要消息的识别与展示链路住在 context-compression-display.ts：那边是纯函数，
// 不 import IPC，能被 node 侧单测直接覆盖（本文件顶层依赖 agent-bridge-streaming）。
export {
  extractUnifiedMessageText,
  isCompactArtifactMessage,
  isCompactBoundaryMessage,
  isCompactSummaryLikeMessage,
  isCompactSummaryMessage,
  isLegacyCompactSummaryMessage,
  isRealUserTurn,
} from './context-compression-display'

export interface ActiveCompactArtifacts {
  boundaryId: string | null
  boundaryIndex: number
  summaryId: string | null
  summaryIndex: number
}

function findCompactSummaryIndexAfterBoundary(
  messages: UnifiedMessage[],
  boundaryIndex: number
): number {
  for (let index = boundaryIndex + 1; index < messages.length; index += 1) {
    if (isCompactBoundaryMessage(messages[index])) return -1
    if (isCompactSummaryLikeMessage(messages[index])) return index
  }
  return -1
}

export function resolveActiveCompactArtifacts(
  messages: readonly UnifiedMessage[]
): ActiveCompactArtifacts | null {
  const items = [...messages]
  let active: ActiveCompactArtifacts | null = null
  let activeScore = Number.NEGATIVE_INFINITY

  for (let boundaryIndex = 0; boundaryIndex < items.length; boundaryIndex += 1) {
    const boundary = items[boundaryIndex]
    if (!isCompactBoundaryMessage(boundary)) continue

    const summaryIndex = findCompactSummaryIndexAfterBoundary(items, boundaryIndex)
    if (summaryIndex < 0) continue

    const summary = items[summaryIndex]
    const score = Math.max(boundary.createdAt, summary.createdAt)
    if (score < activeScore) continue

    activeScore = score
    active = {
      boundaryId: boundary.id,
      boundaryIndex,
      summaryId: summary.id,
      summaryIndex
    }
  }

  if (active) return active

  for (let summaryIndex = 0; summaryIndex < items.length; summaryIndex += 1) {
    const summary = items[summaryIndex]
    if (!isCompactSummaryLikeMessage(summary)) continue
    if (summary.createdAt < activeScore) continue
    activeScore = summary.createdAt
    active = {
      boundaryId: null,
      boundaryIndex: -1,
      summaryId: summary.id,
      summaryIndex
    }
  }

  return active
}

export function getCompactSummaryDisplayText(message: UnifiedMessage): string {
  return getCompactSummaryDisplayTextWith(message, (key, options) => i18n.t(key, options))
}

/**
 * Insert the compression artifacts into the existing transcript without dropping
 * the older messages. The agent loop continues to send the compressed history to
 * the LLM, but the UI keeps the full transcript visible — the boundary + summary
 * pair just acts as an inline divider that says "from this point on the model only
 * sees the summary".
 *
 * By default this inserts at the compact boundary used by the request view.
 * Callers may pass an explicit display insertion point so the UI can show the
 * summary at the chronological moment compression happened while the request
 * builder still reconstructs the reduced model view from compact metadata.
 */
export function mergeCompressedMessagesKeepHistory(
  currentMessages: UnifiedMessage[],
  compressedMessages?: UnifiedMessage[] | null,
  options: {
    insertAtEnd?: boolean
    insertBeforeIds?: readonly string[]
    fallbackInsertBeforeIds?: readonly string[]
  } = {}
): UnifiedMessage[] | null {
  if (!compressedMessages || compressedMessages.length === 0) {
    return null
  }

  const boundaryMessage = compressedMessages.find((message) => isCompactBoundaryMessage(message))
  // Prefer the meta-tagged summary so a legacy `[Context Memory Compressed Summary]`
  // user message that happened to live inside the preserved tail can't shadow the
  // freshly-emitted summary at the head.
  const summaryMessage =
    compressedMessages.find((message) => isCompactSummaryMessage(message)) ??
    compressedMessages.find((message) => isCompactSummaryLikeMessage(message))
  if (!boundaryMessage || !summaryMessage) {
    return null
  }

  const currentMessagesWithoutCompactArtifacts = currentMessages.filter(
    (message) => !isCompactArtifactMessage(message)
  )
  const currentIds = new Set(currentMessagesWithoutCompactArtifacts.map((message) => message.id))

  // Skip the merge entirely if the boundary is already wired into the transcript
  // (e.g. resume of a previously-compressed conversation). Return a shallow copy
  // so the caller can safely mutate the result without poking at frozen state.
  if (
    currentMessages.some((message) => message.id === boundaryMessage.id) &&
    currentMessages.some((message) => message.id === summaryMessage.id)
  ) {
    return currentMessages.filter(
      (message) =>
        !isCompactArtifactMessage(message) ||
        message.id === boundaryMessage.id ||
        message.id === summaryMessage.id
    )
  }

  const preservedHeadId = boundaryMessage.meta?.compactBoundary?.preservedSegment?.headId ?? null

  // Prefer an explicit UI insertion point when supplied. Otherwise fall back to
  // the preserved tail's head so any current user message kept outside the
  // summary stays after the compact boundary in both UI and request order.
  let insertIndex = -1
  if (options.insertAtEnd) {
    insertIndex = currentMessagesWithoutCompactArtifacts.length
  }
  if (insertIndex < 0) {
    for (const insertBeforeId of options.insertBeforeIds ?? []) {
      if (!insertBeforeId) continue
      insertIndex = currentMessagesWithoutCompactArtifacts.findIndex(
        (message) => message.id === insertBeforeId
      )
      if (insertIndex >= 0) break
    }
  }
  // Locate the preserved tail's head inside the current transcript. When the
  // boundary's preservedSegment is missing or stale, fall back to the first
  // message after the boundary/summary pair in the compressed payload that the
  // current transcript still knows about. As a last resort (no preserved tail at
  // all — e.g. manual /compress that summarized everything), append at the very
  // end so the boundary still renders, rather than dropping the merge.
  if (insertIndex < 0) {
    if (preservedHeadId && currentIds.has(preservedHeadId)) {
      insertIndex = currentMessagesWithoutCompactArtifacts.findIndex(
        (message) => message.id === preservedHeadId
      )
    }
    if (insertIndex < 0) {
      const summaryIndex = compressedMessages.indexOf(summaryMessage)
      for (let index = summaryIndex + 1; index < compressedMessages.length; index += 1) {
        const candidateId = compressedMessages[index]?.id
        if (candidateId && currentIds.has(candidateId)) {
          insertIndex = currentMessagesWithoutCompactArtifacts.findIndex(
            (message) => message.id === candidateId
          )
          if (insertIndex >= 0) break
        }
      }
    }
  }
  if (insertIndex < 0) {
    for (const fallbackId of options.fallbackInsertBeforeIds ?? []) {
      if (!fallbackId) continue
      insertIndex = currentMessagesWithoutCompactArtifacts.findIndex(
        (message) => message.id === fallbackId
      )
      if (insertIndex >= 0) break
    }
  }
  if (insertIndex < 0) {
    insertIndex = currentMessagesWithoutCompactArtifacts.length
  }

  return [
    ...currentMessagesWithoutCompactArtifacts.slice(0, insertIndex),
    boundaryMessage,
    summaryMessage,
    ...currentMessagesWithoutCompactArtifacts.slice(insertIndex)
  ]
}

export async function compressMessages(
  messages: UnifiedMessage[],
  providerConfig: ProviderConfig,
  signal?: AbortSignal,
  preserveCount = 0,
  focusPrompt?: string,
  pinnedContext?: string,
  trigger: CompactBoundaryMeta['trigger'] = 'manual',
  preTokens = 0,
  sessionId?: string,
  contextCompressionThreshold?: number
): Promise<{
  messages: UnifiedMessage[]
  result: CompressionResult
  compactArtifacts?: UnifiedMessage[]
}> {
  if (signal?.aborted) {
    throw new Error('aborted')
  }

  const result = await runSidecarContextCompression({
    messages,
    provider: providerConfig,
    signal,
    ...(focusPrompt ? { focusPrompt } : {}),
    ...(typeof preserveCount === 'number' && Number.isFinite(preserveCount)
      ? { preserveCount }
      : {}),
    ...(trigger ? { trigger } : {}),
    ...(typeof preTokens === 'number' && Number.isFinite(preTokens) ? { preTokens } : {}),
    ...(pinnedContext?.trim() ? { pinnedContext: pinnedContext.trim() } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(typeof contextCompressionThreshold === 'number' &&
    Number.isFinite(contextCompressionThreshold)
      ? { contextCompressionThreshold }
      : {})
  })

  if (signal?.aborted) {
    throw new Error('aborted')
  }

  return result
}
