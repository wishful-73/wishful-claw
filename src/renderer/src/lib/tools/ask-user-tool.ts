/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import i18n from '@renderer/locales'
import { useChatStore } from '@renderer/stores/chat-store'
import { useBackgroundSessionStore } from '@renderer/stores/background-session-store'
import { isSessionForeground } from '@renderer/lib/agent/session-runtime-router'

export interface AskUserOption {
  label: string
  description?: string
  preview?: string
}

export interface AskUserQuestionItem {
  question: string
  header?: string
  options?: AskUserOption[]
  multiSelect?: boolean
}

export interface AskUserAnswers {
  [questionIndex: string]: string | string[]
}

export interface AskUserAnnotation {
  preview?: string
  notes?: string
}

export interface AskUserResolvedPayload {
  answers: AskUserAnswers
  annotations?: Record<string, AskUserAnnotation>
}

export interface AskUserStructuredResult {
  questions: AskUserQuestionItem[]
  answers: Record<string, string>
  annotations?: Record<string, AskUserAnnotation>
  summary: string
  source?: string
  autoAnswered?: boolean
}

const MAX_CHIP_WIDTH = 12

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function coerceStringField(
  value: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const raw = value[key]
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  }
  return undefined
}

function coerceBooleanField(value: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    const raw = value[key]
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
    }
  }
  return false
}

function coerceArrayInput(value: unknown): unknown[] {
  if (Array.isArray(value)) return value

  if (typeof value === 'string') {
    const parsed = tryParseJson(value)
    return parsed === undefined ? [] : coerceArrayInput(parsed)
  }

  if (!isRecord(value)) return []

  if ('items' in value) {
    const nested = coerceArrayInput(value.items)
    if (nested.length > 0) return nested
  }

  if (
    coerceStringField(value, ['question', 'text', 'prompt', 'query', 'message', 'content']) ||
    'options' in value ||
    'choices' in value
  ) {
    return [value]
  }

  return Object.entries(value)
    .filter(([key]) => /^\d+$/.test(key))
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, item]) => item)
}

function coerceQuestionOption(value: unknown): AskUserOption | null {
  if (typeof value === 'string') {
    return { label: value.trim() }
  }

  if (!isRecord(value)) return null

  const label = coerceStringField(value, ['label', 'text', 'value', 'title', 'name'])
  const description = coerceStringField(value, [
    'description',
    'desc',
    'detail',
    'details',
    'impact',
    'rationale'
  ])
  const preview = coerceStringField(value, ['preview', 'example', 'snippet'])

  return {
    label: label ?? '',
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {})
  }
}

function coerceQuestionOptions(value: unknown): AskUserOption[] | undefined {
  if (value === undefined) return undefined

  return coerceArrayInput(value)
    .map((option) => coerceQuestionOption(option))
    .filter((option): option is AskUserOption => option !== null)
}

export function coerceAskUserQuestions(value: unknown): AskUserQuestionItem[] {
  return coerceArrayInput(value)
    .map((item) => {
      const normalized = typeof item === 'string' ? tryParseJson(item) : item
      if (!isRecord(normalized)) return null
      const question = coerceStringField(normalized, [
        'question',
        'text',
        'prompt',
        'query',
        'message',
        'content'
      ])
      const header = coerceStringField(normalized, ['header', 'label', 'title', 'name', 'id'])
      const optionsInput =
        normalized.options ?? normalized.choices ?? normalized.answers ?? normalized.items
      const fallbackQuestion =
        question ??
        coerceStringField(normalized, ['description', 'desc', 'summary']) ??
        (header ? `${header}?` : undefined)

      return {
        question: fallbackQuestion ?? '',
        ...(header ? { header } : {}),
        ...(optionsInput !== undefined ? { options: coerceQuestionOptions(optionsInput) } : {}),
        ...(coerceBooleanField(normalized, ['multiSelect', 'multi_select', 'multiple'])
          ? { multiSelect: true }
          : {})
      }
    })
    .filter((question): question is AskUserQuestionItem => question !== null)
}

function deriveHeader(question: string, index: number): string {
  const compact = question
    .replace(/[?\uFF1F]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
  if (!compact) return `Q${index + 1}`
  return Array.from(compact).slice(0, MAX_CHIP_WIDTH).join('')
}

function normalizeQuestions(questions: AskUserQuestionItem[]): AskUserQuestionItem[] {
  return questions.map((question, index) => ({
    question: question.question.trim(),
    header: question.header?.trim() || deriveHeader(question.question, index),
    multiSelect: question.multiSelect === true,
    options: question.options?.map((option) => ({
      label: option.label.trim(),
      ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      ...(option.preview?.trim() ? { preview: option.preview.trim() } : {})
    }))
  }))
}

function isResolvedPayload(payload: unknown): payload is AskUserResolvedPayload {
  return (
    !!payload &&
    typeof payload === 'object' &&
    'answers' in payload &&
    !!(payload as { answers?: unknown }).answers &&
    typeof (payload as { answers?: unknown }).answers === 'object' &&
    !Array.isArray((payload as { answers?: unknown }).answers)
  )
}

function normalizeResolvedPayload(
  payload: AskUserAnswers | AskUserResolvedPayload
): AskUserResolvedPayload {
  if (isResolvedPayload(payload)) {
    return payload
  }
  return { answers: payload }
}

const answerResolvers = new Map<string, (payload: AskUserResolvedPayload) => void>()

export function resolveAskUserAnswers(
  toolUseId: string,
  payload: AskUserAnswers | AskUserResolvedPayload
): void {
  const resolve = answerResolvers.get(toolUseId)
  if (resolve) {
    resolve(normalizeResolvedPayload(payload))
    answerResolvers.delete(toolUseId)
  }
  useBackgroundSessionStore.getState().resolveInboxItemByToolUseId(toolUseId)
}

export function clearPendingQuestions(): void {
  for (const [, resolve] of answerResolvers) {
    resolve({ answers: {} })
  }
  answerResolvers.clear()
}

export async function handleNativeAskUserRequest(params: unknown): Promise<AskUserResolvedPayload> {
  const record = isRecord(params) ? params : {}
  const toolUseId = typeof record.toolUseId === 'string' ? record.toolUseId.trim() : ''
  if (!toolUseId) {
    return { answers: {} }
  }

  const questions = normalizeQuestions(coerceAskUserQuestions(record.questions))
  if (questions.length === 0) {
    return { answers: {} }
  }

  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
  if (sessionId && !isSessionForeground(sessionId)) {
    const sessionTitle =
      useChatStore.getState().sessions.find((item) => item.id === sessionId)?.title ??
      i18n.t('askUser.backgroundSessionFallback', {
        ns: 'chat',
        defaultValue: 'Background session'
      })
    useBackgroundSessionStore.getState().addInboxItem({
      sessionId,
      type: 'ask_user',
      title:
        questions[0]?.header ||
        i18n.t('askUser.backgroundInboxTitle', {
          ns: 'chat',
          defaultValue: 'Input needed'
        }),
      description: i18n.t('askUser.backgroundInboxDescription', {
        ns: 'chat',
        defaultValue: '{{title}} is waiting for your choice',
        title: sessionTitle
      }),
      toolUseId
    })
  }

  return await new Promise<AskUserResolvedPayload>((resolve) => {
    const previous = answerResolvers.get(toolUseId)
    if (previous) previous({ answers: {} })
    answerResolvers.set(toolUseId, resolve)
  })
}
