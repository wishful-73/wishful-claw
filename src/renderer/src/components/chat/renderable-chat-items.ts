// 500 行豁免（2026-10-28，行数以实际为准）：同质纯函数集合：把 messages 归一化为渲染项，全部是同一类无状态映射函数。
// 豁免依据：AGENTS.md 大文件拆分 第 5 条第 1 类（单一数据对象）。

import type {
  CompactBoundaryMeta,
  ContentBlock,
  UnifiedMessage
} from '@renderer/lib/api/types'
import {
  isCompactArtifactMessage,
  isCompactBoundaryMessage,
  isCompactSummaryLikeMessage,
  isCompactSummaryMessage
} from '@renderer/lib/agent/context-compression'
import type { LiveCompressionState } from '@renderer/stores/live-compression-store'

export type MessageFragmentPosition = 'before' | 'after' | 'insert-before' | 'insert-after'

/** 切分前的片段（压缩上方的 before / 插入消息上方的 insert-before）：这一块已跑完，不按活跃段渲染。 */
export function isPrecedingFragmentPosition(position: MessageFragmentPosition | undefined): boolean {
  return position === 'before' || position === 'insert-before'
}

export interface RenderableMessageItem {
  kind: 'message'
  message: UnifiedMessage
  displayId: string
  messageId: string
  originMessageId: string
  fragment?: {
    position: MessageFragmentPosition
    operationId: string
    /**
     * 整轮总耗时（ms）。只挂在压缩切分的最后一段上：分段后每段只报自己那一截的时长，
     * 整个回复花了多久会看不到。无压缩的消息不产生片段，走原路径，不受影响。
     */
    totalElapsedMs?: number
  }
  isLastUserMessage: boolean
  isLastAssistantMessage: boolean
}

export interface RenderableContextCompressionItem {
  kind: 'context-compression'
  id: string
  messageId: string
  summary: UnifiedMessage
  boundary: CompactBoundaryMeta
  operationId: string
  trigger: 'auto' | 'manual'
  isLastUserMessage: false
  isLastAssistantMessage: false
}

export interface RenderableLiveCompressionItem {
  kind: 'live-compression'
  id: string
  messageId: string
  sessionId: string
  operationId?: string
  trigger: 'auto' | 'manual'
  draft: string
  startedAt: number
  attempt: number
  maxAttempts: number
  isLastUserMessage: false
  isLastAssistantMessage: false
}

export type RenderableChatItem =
  | RenderableMessageItem
  | RenderableContextCompressionItem
  | RenderableLiveCompressionItem

interface CompactArtifactPair {
  boundary: UnifiedMessage
  summary: UnifiedMessage
  boundaryIndex: number
  summaryIndex: number
}

interface InsertedRunEntry {
  message: UnifiedMessage
  anchor: NonNullable<NonNullable<UnifiedMessage['meta']>['insertedIntoRun']>
  displayIndex: number
}

interface ContentCutPoint {
  blockIndex: number
  offset: number
}

const CONTENT_START: ContentCutPoint = { blockIndex: 0, offset: 0 }

function compareCutPoints(a: ContentCutPoint, b: ContentCutPoint): number {
  if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex
  return a.offset - b.offset
}

type AssistantCut =
  | { kind: 'compression'; point: ContentCutPoint; order: number; pair: CompactArtifactPair }
  | { kind: 'insert'; point: ContentCutPoint; order: number; entry: InsertedRunEntry }

function findSummaryAfterBoundary(
  messages: readonly UnifiedMessage[],
  boundaryIndex: number
): { message: UnifiedMessage; index: number } | null {
  for (let index = boundaryIndex + 1; index < messages.length; index += 1) {
    const candidate = messages[index]
    if (isCompactBoundaryMessage(candidate)) return null
    if (isCompactSummaryLikeMessage(candidate)) return { message: candidate, index }
  }
  return null
}

function collectCompactArtifactPairs(messages: readonly UnifiedMessage[]): CompactArtifactPair[] {
  const pairs: CompactArtifactPair[] = []
  const usedSummaryIds = new Set<string>()

  for (let index = 0; index < messages.length; index += 1) {
    const boundary = messages[index]
    if (!isCompactBoundaryMessage(boundary)) continue
    // Canonical pairing: the summary sits after its boundary. Reload orders rows
    // by (created_at, sort_order), so an inverted worker stamp (summary 1ms
    // before its boundary — existing DB rows already do) makes the summary sit
    // immediately BEFORE the boundary instead. Accept that too so the divider
    // survives reload; only a tagged compactSummary matches here, never a legacy
    // plain-text summary.
    const result = findSummaryAfterBoundary(messages, index)
    if (result && !usedSummaryIds.has(result.message.id)) {
      usedSummaryIds.add(result.message.id)
      pairs.push({
        boundary,
        summary: result.message,
        boundaryIndex: index,
        summaryIndex: result.index
      })
      continue
    }
    const previous = index > 0 ? messages[index - 1] : null
    if (
      previous &&
      isCompactSummaryMessage(previous) &&
      !usedSummaryIds.has(previous.id)
    ) {
      usedSummaryIds.add(previous.id)
      pairs.push({
        boundary,
        summary: previous,
        boundaryIndex: index,
        summaryIndex: index - 1
      })
    }
  }

  // Legacy/imported transcripts may contain a summary without its boundary.
  // Keep it renderable only when it carries its own display anchor.
  for (let index = 0; index < messages.length; index += 1) {
    const summary = messages[index]
    if (!isCompactSummaryLikeMessage(summary) || usedSummaryIds.has(summary.id)) continue
    if (!summary.meta?.compactSummary?.displayAnchor) continue
    usedSummaryIds.add(summary.id)
    pairs.push({
      boundary: {
        id: `${summary.id}:boundary`,
        role: 'system',
        content: '',
        createdAt: summary.createdAt,
        meta: {
          compactBoundary: {
            trigger: 'manual',
            preTokens: 0,
            messagesSummarized: summary.meta.compactSummary.messagesSummarized
          }
        }
      },
      summary,
      boundaryIndex: index,
      summaryIndex: index
    })
  }

  return pairs.sort((a, b) => {
    const aScore = Math.max(a.boundary.createdAt, a.summary.createdAt)
    const bScore = Math.max(b.boundary.createdAt, b.summary.createdAt)
    if (aScore !== bScore) return aScore - bScore
    return a.summaryIndex - b.summaryIndex
  })
}

function getOperationId(boundary: UnifiedMessage, summary: UnifiedMessage): string {
  return (
    summary.meta?.compactSummary?.operationId ??
    boundary.meta?.compressionStatus?.operationId ??
    summary.meta?.compressionStatus?.operationId ??
    `${boundary.id}:${summary.id}`
  )
}

function getContentEndPoint(message: UnifiedMessage): ContentCutPoint {
  if (typeof message.content === 'string') return { blockIndex: 1, offset: 0 }
  return {
    blockIndex: Array.isArray(message.content) ? message.content.length : 0,
    offset: 0
  }
}

/**
 * 一刀（压缩工件对）落下的时刻。取边界与摘要里更晚的那个 —— 与 context-compression.ts
 * 判定「哪个压缩是活的」用的是同一口径。
 *
 * 优先读 meta 里另存的 `cutAt`（真实落刀时刻）：工件的 `createdAt` 写进转写时已被
 * `adjustCompactArtifactTimestamps` 重定位到「归属位置」，拿它当段起点会把区间拽回
 * 几十天前（`481h56m` 就是这么来的）。老数据没有 `cutAt`，回落 `createdAt`，
 * 再由 `clampCutTime` 兜底。
 */
function resolveCutTime(pair: CompactArtifactPair): number | null {
  const cutAt =
    pair.summary.meta?.compactSummary?.cutAt ?? pair.boundary.meta?.compactBoundary?.cutAt
  if (typeof cutAt === 'number' && cutAt > 0) return cutAt
  const score = Math.max(pair.boundary.createdAt, pair.summary.createdAt)
  return score > 0 ? score : null
}

/**
 * 兜底（历史数据没有 `cutAt`）：把切点夹进这条消息自己的时间区间。
 * 夹过之后被重定位过的切点会塌到消息起点、各段时间戳趋同 —— 这是已知代价，
 * 但它保证**任何情况下耗时都不会超出本轮跨度**，比显示 `481h56m` 强。
 */
function clampCutTime(cutTime: number | null, message: UnifiedMessage): number | null {
  if (cutTime === null) return null
  const lower = message.createdAt
  const upper = message.updatedAt
  if (upper == null || upper <= lower) return cutTime < lower ? lower : cutTime
  if (cutTime < lower) return lower
  return cutTime > upper ? upper : cutTime
}

function sliceContentBlock(block: ContentBlock, lower: number, upper: number): ContentBlock | null {
  if (block.type === 'text') {
    const text = block.text.slice(lower, upper)
    return text.length > 0 ? { ...block, text } : null
  }
  if (block.type === 'thinking') {
    const thinking = block.thinking.slice(lower, upper)
    return thinking.length > 0 ? { ...block, thinking } : null
  }
  // 字符切点只落在 text/thinking 末块；其他块只在完整边界上切。
  return lower === 0 && (upper === Infinity || upper > 0) ? block : null
}

function extractContentBetween(
  content: UnifiedMessage['content'],
  start: ContentCutPoint,
  end: ContentCutPoint
): ContentBlock[] | string | null {
  if (compareCutPoints(start, end) >= 0) return null
  if (typeof content === 'string') {
    if (start.blockIndex > 0) return null
    const endOffset = end.blockIndex === 0 ? end.offset : content.length
    const value = content.slice(start.offset, endOffset)
    return value.length > 0 ? value : null
  }
  if (!Array.isArray(content)) return null

  const result: ContentBlock[] = []
  for (let index = start.blockIndex; index <= end.blockIndex; index += 1) {
    if (index === end.blockIndex && end.offset === 0) break
    const block = content[index]
    if (!block) continue
    const lower = index === start.blockIndex ? start.offset : 0
    const upper = index === end.blockIndex ? end.offset : Infinity
    if (upper <= lower) continue
    const piece = sliceContentBlock(block, lower, upper)
    if (piece) result.push(piece)
  }
  return result.length > 0 ? result : null
}

function createAssistantFragment(
  message: UnifiedMessage,
  start: ContentCutPoint,
  end: ContentCutPoint,
  id: string,
  position: MessageFragmentPosition,
  operationId: string,
  createdAt: number | undefined,
  updatedAt: number | undefined
): RenderableMessageItem | null {
  if (message.role !== 'assistant') return null
  const content = extractContentBetween(message.content, start, end)
  if (content === null) return null

  return {
    kind: 'message',
    // 片段是渲染层切出来的，不是真实消息边界，原本没有自己的时间戳；不覆盖的话每段都会
    // 显示整条消息的结束时间，看着像同一个耗时重复了好几遍。
    message: { ...message, id, content, createdAt: createdAt ?? message.createdAt, updatedAt },
    displayId: id,
    messageId: id,
    originMessageId: message.id,
    fragment: { position, operationId },
    isLastUserMessage: false,
    isLastAssistantMessage: false
  }
}

function getAnchor(summary: UnifiedMessage, boundary: UnifiedMessage) {
  return summary.meta?.compactSummary?.displayAnchor ?? boundary.meta?.compressionStatus?.displayAnchor
}

function resolveSplitPoint(
  message: UnifiedMessage,
  anchor:
    | {
        afterContentBlockCount?: number
        afterToolUseId?: string
        afterTextLength?: number
      }
    | undefined
): ContentCutPoint {
  if (typeof message.content === 'string') {
    if ((anchor?.afterContentBlockCount ?? 0) <= 0) return CONTENT_START
    if (typeof anchor?.afterTextLength === 'number' && Number.isFinite(anchor.afterTextLength)) {
      return { blockIndex: 0, offset: Math.max(0, Math.floor(anchor.afterTextLength)) }
    }
    return { blockIndex: 1, offset: 0 }
  }
  if (!Array.isArray(message.content)) return CONTENT_START

  if (anchor?.afterToolUseId) {
    const toolIndex = message.content.findIndex(
      (block) => block.type === 'tool_use' && block.id === anchor.afterToolUseId
    )
    if (toolIndex >= 0) {
      // Keep an inline tool_result with the tool_use it belongs to.
      const following = message.content[toolIndex + 1]
      const includesResult =
        following?.type === 'tool_result' && following.toolUseId === anchor.afterToolUseId
      return { blockIndex: toolIndex + 1 + (includesResult ? 1 : 0), offset: 0 }
    }
  }

  const rawCount = anchor?.afterContentBlockCount
  const count = Number.isFinite(rawCount)
    ? Math.max(0, Math.min(message.content.length, Math.floor(rawCount ?? 0)))
    : 0
  if (count <= 0) return CONTENT_START
  if (typeof anchor?.afterTextLength === 'number' && Number.isFinite(anchor.afterTextLength)) {
    const lastIndex = count - 1
    const lastBlock = message.content[lastIndex]
    if (lastBlock && (lastBlock.type === 'text' || lastBlock.type === 'thinking')) {
      return { blockIndex: lastIndex, offset: Math.max(0, Math.floor(anchor.afterTextLength)) }
    }
  }
  return { blockIndex: count, offset: 0 }
}

function getBetweenMessageInsertionIndex(
  messages: readonly UnifiedMessage[],
  displayMessages: readonly UnifiedMessage[],
  pair: CompactArtifactPair
): number {
  const preservedHeadId = pair.boundary.meta?.compactBoundary?.preservedSegment?.headId
  if (preservedHeadId) {
    const index = displayMessages.findIndex((message) => message.id === preservedHeadId)
    if (index >= 0) return index
  }

  for (let index = pair.summaryIndex + 1; index < messages.length; index += 1) {
    const candidate = messages[index]
    if (isCompactArtifactMessage(candidate) || candidate.meta?.compressionStatus) continue
    const displayIndex = displayMessages.findIndex((message) => message.id === candidate.id)
    if (displayIndex >= 0) return displayIndex
  }
  return displayMessages.length
}

export function buildRenderableChatItems(
  messages: readonly UnifiedMessage[],
  visibleMessageIds?: readonly string[],
  liveState?: LiveCompressionState
): RenderableChatItem[] {
  const pairs = collectCompactArtifactPairs(messages)
  const artifactIds = new Set<string>()
  for (const message of messages) {
    if (isCompactArtifactMessage(message) || message.meta?.compressionStatus) artifactIds.add(message.id)
  }

  const visibleIds = visibleMessageIds ? new Set(visibleMessageIds) : null
  const displayMessages = messages.filter((message) => {
    if (artifactIds.has(message.id)) return false
    return !visibleIds || visibleIds.has(message.id)
  })
  const lastUserId = [...displayMessages].reverse().find((message) => message.role === 'user')?.id ?? null
  const lastAssistantId = [...displayMessages].reverse().find((message) => message.role === 'assistant')?.id ?? null
  const items: RenderableChatItem[] = []
  const insertedPairIds = new Set<string>()
  const insertedAt = new Map<number, CompactArtifactPair[]>()
  const anchoredPairsByAssistantId = new Map<string, CompactArtifactPair[]>()
  const insertedAnchorsByAssistantId = new Map<string, InsertedRunEntry[]>()
  const insertedMessageIds = new Set<string>()

  for (const pair of pairs) {
    const anchor = getAnchor(pair.summary, pair.boundary)
    if (anchor?.assistantMessageId && displayMessages.some((message) => message.id === anchor.assistantMessageId)) {
      const anchoredPairs = anchoredPairsByAssistantId.get(anchor.assistantMessageId) ?? []
      anchoredPairs.push(pair)
      anchoredPairsByAssistantId.set(anchor.assistantMessageId, anchoredPairs)
      continue
    }
    const insertionIndex = getBetweenMessageInsertionIndex(messages, displayMessages, pair)
    const list = insertedAt.get(insertionIndex) ?? []
    list.push(pair)
    insertedAt.set(insertionIndex, list)
  }

  // T-681：执行中插入的用户消息带着流式 assistant 的锚点；落定（下一个 iteration 起点读到，
  // 或本轮结束兑底）后才记下切点，渲染时插到被锚定 assistant 的对应片段之后。
  // 还没落定的（没有 afterContentBlockCount）或找不到目标 assistant 的不建锚，按普通顺序落位。
  for (let index = 0; index < displayMessages.length; index += 1) {
    const candidate = displayMessages[index]
    const anchor = candidate.meta?.insertedIntoRun
    if (candidate.role !== 'user' || !anchor?.assistantMessageId) continue
    if (anchor.afterContentBlockCount === undefined) continue
    const hasTarget = displayMessages.some(
      (message) => message.id === anchor.assistantMessageId && message.role === 'assistant'
    )
    if (!hasTarget) continue
    const list = insertedAnchorsByAssistantId.get(anchor.assistantMessageId) ?? []
    list.push({ message: candidate, anchor, displayIndex: index })
    insertedAnchorsByAssistantId.set(anchor.assistantMessageId, list)
    insertedMessageIds.add(candidate.id)
  }

  const appendCompression = (pair: CompactArtifactPair): void => {
    const operationId = getOperationId(pair.boundary, pair.summary)
    const boundary = pair.boundary.meta?.compactBoundary
    if (!boundary || insertedPairIds.has(pair.summary.id)) return
    insertedPairIds.add(pair.summary.id)
    items.push({
      kind: 'context-compression',
      id: `${pair.summary.id}:context-compression:${operationId}`,
      messageId: `${pair.summary.id}:context-compression:${operationId}`,
      summary: pair.summary,
      boundary,
      operationId,
      trigger: boundary.trigger,
      isLastUserMessage: false,
      isLastAssistantMessage: false
    })
  }

  const appendMessage = (message: UnifiedMessage): void => {
    const item: RenderableMessageItem = {
      kind: 'message',
      message,
      displayId: message.id,
      messageId: message.id,
      originMessageId: message.id,
      isLastUserMessage: message.id === lastUserId,
      isLastAssistantMessage: message.id === lastAssistantId
    }
    items.push(item)
  }

  const makeLiveItem = (): RenderableLiveCompressionItem => ({
    kind: 'live-compression',
    id: `${liveState!.sessionId}:live-compression:${liveState!.operationId ?? liveState!.startedAt}`,
    messageId: `${liveState!.sessionId}:live-compression:${liveState!.operationId ?? liveState!.startedAt}`,
    sessionId: liveState!.sessionId,
    operationId: liveState!.operationId,
    trigger: liveState!.trigger,
    draft: liveState!.draft,
    startedAt: liveState!.startedAt,
    attempt: liveState!.attempt,
    maxAttempts: liveState!.maxAttempts,
    isLastUserMessage: false,
    isLastAssistantMessage: false
  })

  for (let index = 0; index <= displayMessages.length; index += 1) {
    for (const pair of insertedAt.get(index) ?? []) appendCompression(pair)
    const message = displayMessages[index]
    if (!message) continue
    if (insertedMessageIds.has(message.id)) continue

    const anchoredPairs = anchoredPairsByAssistantId.get(message.id)
    const insertedEntries = insertedAnchorsByAssistantId.get(message.id)
    if (message.role === 'assistant' && (anchoredPairs?.length || insertedEntries?.length)) {
      // Only completed artifact pairs cut the assistant. While compression is
      // still running the live card stays at the transcript tail, so the
      // message renders whole and its process block stays active. T-681 的插入
      // 切点复用同一套片段机制：刀可以是压缩卡，也可以是插到这里的用户消息。
      const cuts: AssistantCut[] = []
      for (const pair of anchoredPairs ?? []) {
        cuts.push({
          kind: 'compression',
          point: resolveSplitPoint(message, getAnchor(pair.summary, pair.boundary)),
          order: pair.summaryIndex,
          pair
        })
      }
      for (const entry of insertedEntries ?? []) {
        cuts.push({
          kind: 'insert',
          point: resolveSplitPoint(message, entry.anchor),
          order: entry.displayIndex,
          entry
        })
      }
      cuts.sort((a, b) => {
        const pointOrder = compareCutPoints(a.point, b.point)
        if (pointOrder !== 0) return pointOrder
        if (a.kind !== b.kind) return a.kind === 'compression' ? -1 : 1
        return a.order - b.order
      })

      const assistantItemIndexes: number[] = []
      let cursor: ContentCutPoint = CONTENT_START
      // 首尾相接：每段的起点时间是上一刀的时间（第一段是消息创建时间），
      // 终点时间就是这一刀的时间，相邻段不重不漏。
      let cursorTime = message.createdAt
      let previousOperationId: string | null = null
      let lastCut: AssistantCut | null = null

      for (const cut of cuts) {
        if (cut.kind === 'compression') {
          const cutTime = clampCutTime(resolveCutTime(cut.pair), message)
          const operationId = getOperationId(cut.pair.boundary, cut.pair.summary)
          const fragment = createAssistantFragment(
            message,
            cursor,
            cut.point,
            `${message.id}:compression-before:${operationId}`,
            'before',
            operationId,
            cursorTime,
            cutTime ?? undefined
          )
          if (fragment) {
            assistantItemIndexes.push(items.length)
            items.push(fragment)
          }
          appendCompression(cut.pair)
          cursor = cut.point
          if (cutTime !== null) cursorTime = cutTime
          previousOperationId = operationId
          lastCut = cut
          continue
        }

        const entry = cut.entry
        const cutTime = clampCutTime(entry.anchor.cutAt ?? entry.message.createdAt, message)
        const operationId = `insert:${entry.message.id}`
        const fragment = createAssistantFragment(
          message,
          cursor,
          cut.point,
          `${message.id}:insert-before:${entry.message.id}`,
          'insert-before',
          operationId,
          cursorTime,
          cutTime ?? undefined
        )
        if (fragment) {
          assistantItemIndexes.push(items.length)
          items.push(fragment)
        }
        appendMessage(entry.message)
        cursor = cut.point
        if (cutTime !== null) cursorTime = cutTime
        previousOperationId = operationId
        lastCut = cut
      }

      if (previousOperationId) {
        // 「共 X」只有在真的切出过前面那段时才有意义：切点落在消息开头时前面那段会被
        // createAssistantFragment 丢弃（end <= start），只剩一段还报总量就成了重复显示
        // （`15:58 · 7m40s · 共 7m40s`）。
        const wasSplit = assistantItemIndexes.length > 0
        const afterId =
          lastCut?.kind === 'insert'
            ? `${message.id}:insert-after:${lastCut.entry.message.id}`
            : `${message.id}:compression-after:${previousOperationId}`
        const afterPosition: MessageFragmentPosition =
          lastCut?.kind === 'insert' ? 'insert-after' : 'after'
        const fragment = createAssistantFragment(
          message,
          cursor,
          getContentEndPoint(message),
          afterId,
          afterPosition,
          previousOperationId,
          cursorTime,
          message.updatedAt
        )
        if (fragment) {
          // 末段额外带上整轮总耗时：分段后每段只报自己那一截，看不出总共花了多久。
          const totalElapsedMs =
            wasSplit && message.updatedAt != null && message.updatedAt > message.createdAt
              ? message.updatedAt - message.createdAt
              : undefined
          assistantItemIndexes.push(items.length)
          const fragmentMeta = fragment.fragment
          items.push(
            totalElapsedMs == null || !fragmentMeta
              ? fragment
              : { ...fragment, fragment: { ...fragmentMeta, totalElapsedMs } }
          )
        }
      }

      const lastAssistantItemIndex = assistantItemIndexes.at(-1)
      if (lastAssistantItemIndex !== undefined && message.id === lastAssistantId) {
        const lastAssistantItem = items[lastAssistantItemIndex]
        if (lastAssistantItem.kind === 'message') {
          items[lastAssistantItemIndex] = { ...lastAssistantItem, isLastAssistantMessage: true }
        }
      }
      continue
    }

    appendMessage(message)
  }

  // While compression is still running, the live card always sits at the
  // transcript tail. A completed artifact pair (boundary + summary) cuts at its
  // persisted anchor; only then does the completed divider replace the card.
  if (liveState) {
    items.push(makeLiveItem())
  }

  return items
}
