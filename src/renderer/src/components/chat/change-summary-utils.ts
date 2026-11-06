/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import * as React from 'react'
import { IPC } from '@renderer/lib/ipc/channels'
import { invokeMessagePackBinary } from '@renderer/lib/ipc/messagepack-ipc-client'
import { toMessagePackChannel } from '../../../../shared/messagepack/binary-ipc'
import {
  canRenderInlineSnapshot,
  computeDiff,
  snapshotText,
  summarizeDiff,
  summarizeTrackedChange,
  type AggregatedFileChange
} from './file-change-utils'

export interface LoadedChangeContent {
  beforeText: string
  afterText: string
}

export interface DiffSummaryStats {
  added: number
  deleted: number
}

interface ErrorResult {
  error: string
}

interface LoadedSummaryEntry {
  token: string
  summary: DiffSummaryStats
}

/**
 * T-092：无界 Map 的容量上限。
 *
 * 这个缓存存的是**完整文件前后内容**（`beforeText` / `afterText`），
 * 改一个 5 MB 的源文件就是两条 5 MB 的字符串。原实现只写不淘汰，
 * 而且 Map 的 key 与 value 都是强引用 —— 会话里被改过的文件越多，
 * 进程只涨不落，GC 碰不到。
 *
 * 为什么可以安全淘汰：`useAggregatedChangeSummaries` 拿到结果后只在 state 里
 * 保留 `{added, deleted}` 两个数字，全量文本用完即弃；同一个 token 也只会
 * 请求一次（`pending` 已经按 token 过滤）。所以淘汰只影响「同一份改动隔了
 * 很久再次出现」，代价是一次 `agent/changes/diff-content` IPC。
 *
 * 上限取 64：够覆盖一次折叠摘要里同时可见的改动量，又不会攒成无界。
 */
const AGGREGATED_CHANGE_CACHE_LIMIT = 64

const aggregatedChangeContentCache = new Map<
  string,
  Promise<LoadedChangeContent | ErrorResult | null>
>()

/**
 * T-092：写入并维持在上限内（按插入顺序淘汰最旧的一条）。
 *
 * 命中时也要刷新顺序，否则「长期被反复看的改动」会被「一次性看过的改动」挤掉。
 */
function rememberAggregatedChangeContent(
  cacheKey: string,
  request: Promise<LoadedChangeContent | ErrorResult | null>
): void {
  aggregatedChangeContentCache.set(cacheKey, request)
  while (aggregatedChangeContentCache.size > AGGREGATED_CHANGE_CACHE_LIMIT) {
    const oldestKey = aggregatedChangeContentCache.keys().next()
    if (oldestKey.done) break
    aggregatedChangeContentCache.delete(oldestKey.value)
  }
}

export function isLoadedChangeContent(value: unknown): value is LoadedChangeContent {
  return (
    !!value &&
    typeof value === 'object' &&
    'beforeText' in value &&
    'afterText' in value &&
    typeof value.beforeText === 'string' &&
    typeof value.afterText === 'string'
  )
}

function isErrorResult(value: unknown): value is ErrorResult {
  return !!value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
}

async function loadSnapshotSidesViaIpc(
  change: AggregatedFileChange
): Promise<LoadedChangeContent | ErrorResult | null> {
  const firstSourceChange = change.sourceChanges[0]
  const lastSourceChange = change.sourceChanges[change.sourceChanges.length - 1]
  const sourceChange = lastSourceChange ?? firstSourceChange
  if (!sourceChange) return null

  const result = await invokeMessagePackBinary(
    toMessagePackChannel(IPC.AGENT_CHANGES_DIFF_CONTENT),
    {
      runId: sourceChange.runId,
      changeId: sourceChange.id
    }
  )

  if (isErrorResult(result)) return result
  if (
    result &&
    typeof result === 'object' &&
    'beforeText' in result &&
    'afterText' in result &&
    typeof result.beforeText === 'string' &&
    typeof result.afterText === 'string'
  ) {
    return {
      beforeText: result.beforeText,
      afterText: result.afterText
    }
  }
  return null
}

function aggregatedChangeCacheKey(change: AggregatedFileChange): string {
  return [
    change.id,
    change.op,
    change.before.hash ?? 'before:null',
    String(change.before.lineCount ?? ''),
    String(change.before.size),
    change.after.hash ?? 'after:null',
    String(change.after.lineCount ?? ''),
    String(change.after.size),
    change.firstChangeId,
    change.lastChangeId
  ].join('\u0000')
}

function shouldLoadAccurateSummary(change: AggregatedFileChange): boolean {
  if (change.op !== 'modify') return false
  return !canRenderInlineSnapshot(change.before) || !canRenderInlineSnapshot(change.after)
}

function summaryToken(change: AggregatedFileChange): string {
  return `${aggregatedChangeCacheKey(change)}\u0000${shouldLoadAccurateSummary(change) ? 'load' : 'sync'}`
}

export async function loadAggregatedChangeContent(
  change: AggregatedFileChange
): Promise<LoadedChangeContent | ErrorResult | null> {
  const cacheKey = aggregatedChangeCacheKey(change)
  const cached = aggregatedChangeContentCache.get(cacheKey)
  if (cached) {
    // T-092：命中时刷新 LRU 顺序（delete + set 会把 key 挪到队尾）
    aggregatedChangeContentCache.delete(cacheKey)
    aggregatedChangeContentCache.set(cacheKey, cached)
    return await cached
  }

  const request = (async (): Promise<LoadedChangeContent | ErrorResult | null> => {
    const firstSourceChange = change.sourceChanges[0]
    const lastSourceChange = change.sourceChanges[change.sourceChanges.length - 1]
    if (!firstSourceChange || !lastSourceChange) return null

    const beforeInline = !firstSourceChange.before.exists
      ? ''
      : canRenderInlineSnapshot(firstSourceChange.before)
        ? snapshotText(firstSourceChange.before)
        : null
    const afterInline = canRenderInlineSnapshot(lastSourceChange.after)
      ? snapshotText(lastSourceChange.after)
      : null

    if (beforeInline !== null && afterInline !== null) {
      return { beforeText: beforeInline, afterText: afterInline }
    }

    const fetched = await loadSnapshotSidesViaIpc(change)
    if (!fetched) return null
    if (isErrorResult(fetched)) return fetched
    return {
      beforeText: beforeInline ?? fetched.beforeText,
      afterText: afterInline ?? fetched.afterText
    }
  })()

  rememberAggregatedChangeContent(cacheKey, request)
  return await request
}

export function useAggregatedChangeSummaries(
  changes: AggregatedFileChange[]
): Record<string, DiffSummaryStats> {
  const fallbackSummaries = React.useMemo(
    () =>
      Object.fromEntries(
        changes.map((change) => [change.id, summarizeTrackedChange(change)])
      ) as Record<string, DiffSummaryStats>,
    [changes]
  )
  const descriptors = React.useMemo(
    () =>
      changes.map((change) => ({
        change,
        id: change.id,
        token: summaryToken(change),
        shouldLoad: shouldLoadAccurateSummary(change)
      })),
    [changes]
  )
  const [loadedSummaries, setLoadedSummaries] = React.useState<Record<string, LoadedSummaryEntry>>(
    {}
  )

  React.useEffect(() => {
    let cancelled = false
    const descriptorById = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]))

    setLoadedSummaries((current) => {
      let changed = false
      const next: Record<string, LoadedSummaryEntry> = {}

      for (const [id, entry] of Object.entries(current)) {
        const descriptor = descriptorById.get(id)
        if (descriptor && descriptor.token === entry.token) {
          next[id] = entry
          continue
        }
        changed = true
      }

      return changed ? next : current
    })

    const pending = descriptors.filter((descriptor) => {
      if (!descriptor.shouldLoad) return false
      const loaded = loadedSummaries[descriptor.id]
      return !loaded || loaded.token !== descriptor.token
    })

    if (pending.length === 0) {
      return () => {
        cancelled = true
      }
    }

    void (async () => {
      const results = await Promise.all(
        pending.map(async (descriptor) => {
          const content = await loadAggregatedChangeContent(descriptor.change)
          if (!isLoadedChangeContent(content)) return null

          return {
            id: descriptor.id,
            token: descriptor.token,
            summary: summarizeDiff(computeDiff(content.beforeText, content.afterText))
          }
        })
      )

      if (cancelled) return

      setLoadedSummaries((current) => {
        let changed = false
        const next = { ...current }

        for (const result of results) {
          if (!result) continue
          const existing = next[result.id]
          if (
            existing &&
            existing.token === result.token &&
            existing.summary.added === result.summary.added &&
            existing.summary.deleted === result.summary.deleted
          ) {
            continue
          }

          next[result.id] = {
            token: result.token,
            summary: result.summary
          }
          changed = true
        }

        return changed ? next : current
      })
    })()

    return () => {
      cancelled = true
    }
  }, [descriptors, loadedSummaries])

  return React.useMemo(() => {
    const summaries: Record<string, DiffSummaryStats> = {}

    for (const descriptor of descriptors) {
      const loaded = loadedSummaries[descriptor.id]
      summaries[descriptor.id] =
        loaded && loaded.token === descriptor.token
          ? loaded.summary
          : fallbackSummaries[descriptor.id]
    }

    return summaries
  }, [descriptors, fallbackSummaries, loadedSummaries])
}
