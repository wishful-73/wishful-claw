/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { decode, encode } from '@toon-format/toon'
import type { ToolResultContent } from '@renderer/lib/api/types'
import { useSettingsStore } from '@renderer/stores/settings-store'

export type ToolResultFormat = 'toon' | 'json'

type StructuredToolResult = Record<string, unknown> | unknown[]

export function getCurrentToolResultFormat(): ToolResultFormat {
  return useSettingsStore.getState().toolResultFormat
}

export function encodeStructuredToolResult(
  value: StructuredToolResult,
  format: ToolResultFormat = getCurrentToolResultFormat()
): string {
  if (format === 'json') {
    return JSON.stringify(value)
  }
  return encode(value).trimEnd()
}

export function encodeToolError(
  message: string,
  format: ToolResultFormat = getCurrentToolResultFormat()
): string {
  return encodeStructuredToolResult({ error: message }, format)
}

export function decodeStructuredToolResult(text: string): StructuredToolResult | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (isStructuredToolResult(parsed)) return parsed
  } catch {
    // ignore JSON parse errors
  }

  try {
    const parsed = decode(trimmed) as unknown
    if (isStructuredToolResult(parsed)) return parsed
  } catch {
    // ignore TOON parse errors
  }

  return null
}

export function isStructuredToolResult(value: unknown): value is StructuredToolResult {
  return Array.isArray(value) || (!!value && typeof value === 'object')
}

export function isStructuredToolErrorText(text: string): boolean {
  const parsed = decodeStructuredToolResult(text)
  if (!parsed || Array.isArray(parsed)) return false
  const keys = Object.keys(parsed)
  return keys.length === 1 && typeof parsed.error === 'string'
}

// ── ToolResultContent text helpers ──────────────────────────────

export function outputAsString(output: ToolResultContent | undefined): string | undefined {
  if (output === undefined) return undefined
  if (typeof output === 'string') return output
  const texts = output
    .filter((block) => block.type === 'text')
    .map((block) => (block.type === 'text' ? block.text : ''))
  return texts.join('\n') || undefined
}

export function parseErrorMessage(output: ToolResultContent | undefined): string | null {
  if (typeof output !== 'string') return null
  const parsed = decodeStructuredToolResult(output)
  if (parsed && !Array.isArray(parsed) && typeof parsed.error === 'string' && parsed.error.trim()) {
    return parsed.error
  }
  // Only an explicit `error` field counts as a failure. The raw output is a
  // successful payload (structured JSON object) most of the time — treating it
  // as an error message marked every successful call as failed.
  return null
}
