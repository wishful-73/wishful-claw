/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import type { TokenUsage } from '../api/types'
type CacheRatioUsage = Partial<Pick<TokenUsage, 'inputTokens' | 'cacheReadTokens'>> | null | undefined

function readTokenCount(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export function calculateCacheReadRatio(usage: CacheRatioUsage): number | undefined {
  const inputTokens = readTokenCount(usage?.inputTokens)
  if (inputTokens <= 0) return undefined

  const cacheReadTokens = readTokenCount(usage?.cacheReadTokens)
  return Math.min(1, cacheReadTokens / inputTokens)
}

