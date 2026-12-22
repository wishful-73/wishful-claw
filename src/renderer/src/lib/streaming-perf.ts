/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

type SampleBucket =
  | 'toolArgs'
  | 'foregroundFlush'
  | 'reactCommit'
  | 'renderPool'
  | 'rafGap'
  | 'longTask'

interface DurationSample {
  durationMs: number
  at: number
  detail?: Record<string, unknown>
}

const MAX_SAMPLES = 800

const enabled =
  typeof window !== 'undefined' &&
  Boolean(import.meta.env?.DEV) &&
  !window.location.hash.startsWith('#notify')

const samples: Record<SampleBucket, DurationSample[]> = {
  toolArgs: [],
  foregroundFlush: [],
  reactCommit: [],
  renderPool: [],
  rafGap: [],
  longTask: []
}

function pushSample(
  bucket: SampleBucket,
  durationMs: number,
  detail?: Record<string, unknown>
): void {
  if (!enabled || !Number.isFinite(durationMs)) return
  const list = samples[bucket]
  list.push({
    durationMs,
    at: Date.now(),
    ...(detail ? { detail } : {})
  })
  if (list.length > MAX_SAMPLES) {
    list.splice(0, list.length - MAX_SAMPLES)
  }
}

export function isStreamingPerfEnabled(): boolean {
  return enabled
}

export function recordStreamingToolArgsDuration(
  durationMs: number,
  detail?: Record<string, unknown>
): void {
  pushSample('toolArgs', durationMs, detail)
}

export function recordStreamingForegroundFlush(
  durationMs: number,
  detail?: Record<string, unknown>
): void {
  pushSample('foregroundFlush', durationMs, detail)
}

export function recordStreamingReactCommit(
  durationMs: number,
  detail?: Record<string, unknown>
): void {
  pushSample('reactCommit', durationMs, detail)
}

export function recordStreamingRenderPoolFlush(
  durationMs: number,
  detail?: Record<string, unknown>
): void {
  pushSample('renderPool', durationMs, detail)
}



