// Pure utility functions, constants, and types extracted from memory-automation.ts

import {
  isProviderAvailableForModelSelection,
  useProviderStore
} from '@renderer/stores/provider-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import type { ProviderConfig } from '@renderer/lib/api/types'
import type { AIModelConfig } from '../../../../shared/types/provider'
import type { LayeredMemorySnapshot } from './memory-files'
import type {
  MemoryAutomationFilterReason,
  MemoryAutomationTarget,
  MemoryRootDescriptor,
  MemoryRootScope,
  MemoryStage1Output
} from '../../../../shared/memory-automation-types'

export const INVALID_MEMORY_JSON_ERROR = 'invalid_json'

export const GLOBAL_MEMORY_TEMPLATE = `# MEMORY.md

This file stores global durable memory shared across WishfulClaw sessions.

## Stable Preferences

## Workflow Habits

## Recurring Errors

## Durable Decisions
`

export const PROJECT_MEMORY_TEMPLATE = `# MEMORY.md

This file stores project-scoped durable memory.

## Decisions

## Workflow Habits

## Recurring Errors

## Context
`

export const GLOBAL_USER_TEMPLATE = `# USER.md

This file captures durable user preferences and collaboration style.

## Preferences
`

export const PROJECT_USER_TEMPLATE = `# USER.md

This file captures workspace-specific preferences for the human you are helping.

## Preferences
`

export const SUMMARY_TEMPLATE = `# Memory Summary

## Summary
`

export interface RunSessionOptions {
  sessionId: string
  assistantMessageId?: string | null
  memorySnapshot?: LayeredMemorySnapshot
  source?: string
  aborted?: boolean
  manual?: boolean
}

export interface ConsolidationOutput {
  userMarkdown?: string
  memoryMarkdown?: string
  summaryMarkdown?: string
  writtenItems?: string[]
}

/**
 * Pure-organization mode output: the reorganized MEMORY.md plus paragraphs
 * the model judged outdated and removed.
 */
export interface OrganizationOutput {
  memoryMarkdown?: string
  outdatedParagraphs?: string[]
  organizationSummary?: string
}

export interface TargetDescriptor {
  target: MemoryAutomationTarget
  path: string
  content: string
  missingFile: boolean
  sshConnectionId?: string | null
}

export function todayString(date = new Date()): string {
  return date.toISOString().slice(0, 10)
}

export function normalizeMemoryText(value: string): string {
  return value
    .replace(/^- \[\d{4}-\d{2}-\d{2}\]\s*/gm, '')
    .replace(/[`*_~#[\]()>-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function hasUsableProvider(provider: ProviderConfig | null): provider is ProviderConfig {
  return Boolean(
    provider &&
      (!provider.category || provider.category === 'chat') &&
      provider.type !== 'openai-images' &&
      provider.type !== 'seedance-video' &&
      provider.type !== 'xai-video' &&
      (provider.apiKey || provider.requiresApiKey === false)
  )
}

export function resolveAutomationProvider(): ProviderConfig | null {
  const settings = useSettingsStore.getState()
  const binding = settings.memoryOrganizationModel
  if (!binding?.providerId || !binding.modelId) return null

  const provider = useProviderStore.getState().getProviderById(binding.providerId)
  if (!provider || !isProviderAvailableForModelSelection(provider)) return null

  const model = provider.models.find((candidate: AIModelConfig) => {
    const requestType = candidate.type ?? provider.type
    return candidate.id === binding.modelId && candidate.enabled &&
      (!candidate.category || candidate.category === 'chat') &&
      requestType !== 'openai-images' && requestType !== 'seedance-video' && requestType !== 'xai-video'
  })
  if (!model) return null

  const thinkingEnabled = settings.memoryOrganizationThinkingMode === 'enabled'
  const thinkingDisabled = settings.memoryOrganizationThinkingMode === 'disabled'
  const effectiveThinkingEnabled = thinkingEnabled && Boolean(model.thinkingConfig)
  const temperature =
    provider.type === 'anthropic' && effectiveThinkingEnabled
      ? model.thinkingConfig?.forceTemperature ?? 1
      : settings.temperature
  const requestOverrides = model.requestOverrides ?? provider.requestOverrides
  return {
    type: model.type ?? provider.type,
    apiKey: provider.apiKey,
    baseUrl: provider.baseUrl,
    model: model.id,
    contextLength: model.contextLength,
    category: model.category,
    providerId: provider.id,
    providerBuiltinId: provider.builtinId,
    maxTokens: model.maxOutputTokens,
    requiresApiKey: provider.requiresApiKey,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(model.thinkingConfig ? { thinkingConfig: model.thinkingConfig } : {}),
    ...(thinkingEnabled || thinkingDisabled
      ? { thinkingEnabled: effectiveThinkingEnabled }
      : {}),
    ...(effectiveThinkingEnabled && settings.memoryOrganizationReasoningEffort
      ? { reasoningEffort: settings.memoryOrganizationReasoningEffort }
      : {}),
    requestOverrides,
    instructionsPrompt: provider.instructionsPrompt,
    cacheTtl: model.cacheTtl ?? provider.cacheTtl,
    websocketUrl: model.websocketUrl ?? provider.websocketUrl,
    websocketMode: model.websocketMode ?? provider.websocketMode,
    useSystemProxy: provider.useSystemProxy,
    allowInsecureTls: provider.allowInsecureTls,
    userAgent: provider.userAgent,
    requestTimeoutSeconds: settings.apiRequestTimeoutSeconds ?? 100,
    requestMaxRetries: settings.requestMaxRetries ?? 10,
    requestRetryableStatusCodes: settings.requestRetryableStatusCodes ?? undefined
  }
}

export function hasSecretLikeText(content: string): boolean {
  return (
    /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/i.test(content) ||
    /\bsk-[A-Za-z0-9_-]{20,}\b/.test(content) ||
    /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/.test(content) ||
    /\bAKIA[0-9A-Z]{16}\b/.test(content) ||
    /\bAIza[0-9A-Za-z_-]{20,}\b/.test(content) ||
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/.test(content) ||
    /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer|password|passwd|secret)\b\s*[:=]\s*\S+/i.test(
      content
    )
  )
}

export function redactSecretLikeText(content: string): string {
  return content
    .replace(/-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_OPENAI_KEY]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, '[REDACTED_SLACK_TOKEN]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|bearer|password|passwd|secret)\b\s*[:=]\s*\S+/gi,
      '$1=[REDACTED]'
    )
}

export function hasPrivateIdentityText(content: string): boolean {
  return (
    /\b(?:ssn|social security|passport|driver'?s license|credit card|bank account)\b/i.test(
      content
    ) || /(?:身份证|护照|银行卡|手机号|手机号码|家庭住址)/.test(content)
  )
}

export function isTemporaryChatter(content: string): boolean {
  const normalized = normalizeMemoryText(content)
  if (normalized.length < 8) return true
  return /^(thanks?|thank you|ok|okay|好的|谢谢|收到|明白)$/.test(normalized)
}

export function sanitizeMemoryPayload(content: string): {
  content: string
  reason?: MemoryAutomationFilterReason
} {
  const trimmed = content.replace(/\r\n/g, '\n').trim()
  if (!trimmed || isTemporaryChatter(trimmed)) return { content: '', reason: 'temporary_chatter' }
  if (hasPrivateIdentityText(trimmed)) return { content: '', reason: 'private_identity' }
  const redacted = hasSecretLikeText(trimmed) ? redactSecretLikeText(trimmed) : trimmed
  if (!redacted.trim() || /\[REDACTED/.test(redacted) !== hasSecretLikeText(trimmed)) {
    return { content: redacted.trim(), reason: hasSecretLikeText(trimmed) ? 'secret' : undefined }
  }
  return { content: redacted.trim(), reason: hasSecretLikeText(trimmed) ? 'secret' : undefined }
}


export { parseConsolidationJson, parseOrganizationJson, getErrorMessage } from './memory-json-parsers'


export function targetForRoot(root: MemoryRootDescriptor): MemoryAutomationTarget {
  return root.scope === 'project' ? 'project_memory' : 'global_memory'
}

export function userTargetForRoot(root: MemoryRootDescriptor): MemoryAutomationTarget {
  return root.scope === 'project' ? 'project_user' : 'global_user'
}

export function findRootForScope(
  roots: MemoryRootDescriptor[] | undefined,
  scope: MemoryRootScope
): MemoryRootDescriptor | null {
  return roots?.find((root) => root.scope === scope) ?? null
}

export function ensureMarkdownDocument(value: string, fallback: string): string {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return `${trimmed}\n`
}

export function markdownContainsMemory(markdown: string, content: string): boolean {
  const normalizedContent = normalizeMemoryText(content)
  if (!normalizedContent) return false
  return markdown.split(/\r?\n/).some((line) => normalizeMemoryText(line) === normalizedContent)
}

export function appendPipelineSection(markdown: string, outputs: MemoryStage1Output[]): string {
  let next = ensureMarkdownDocument(markdown, GLOBAL_MEMORY_TEMPLATE)
  if (!/^## Pipeline Consolidated Memories$/im.test(next)) {
    next = `${next.trimEnd()}\n\n## Pipeline Consolidated Memories\n`
  }
  const lines = outputs
    .slice()
    .reverse()
    .flatMap((output) =>
      output.rawMemory
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*]\s*/, '').trim())
        .filter(Boolean)
        .map((line) => `- [${todayString(new Date(output.createdAt))}] ${line}`)
    )
    .filter((line) => !markdownContainsMemory(next, line))
  if (lines.length === 0) return next
  return `${next.trimEnd()}\n${lines.join('\n')}\n`
}

export function buildRolloutSummaryMarkdown(root: MemoryRootDescriptor, output: MemoryStage1Output): string {
  return [
    `# ${output.rolloutSlug}`,
    '',
    `- scope: ${root.scope}`,
    `- memory_root_id: ${root.id}`,
    `- source_session_id: ${output.sourceSessionId}`,
    `- created_at: ${new Date(output.createdAt).toISOString()}`,
    '',
    output.rolloutSummary.trim(),
    ''
  ].join('\n')
}

export function buildSummaryFallback(memoryMarkdown: string): string {
  const lines = memoryMarkdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .slice(-80)
  return `# Memory Summary\n\n## Summary\n${lines.join('\n') || '- No durable memory yet.'}\n`
}

export function buildConsolidationPrompt(args: {
  root: MemoryRootDescriptor
  userMarkdown: string
  memoryMarkdown: string
  summaryMarkdown: string
  rawMemoriesMarkdown: string
}): string {
  return [
    'You are the WishfulClaw implementation of Codex memory Phase 2 consolidation.',
    'Consolidate raw memories into durable Markdown files for exactly one memory root.',
    `Root scope: ${args.root.scope}. Root id: ${args.root.id}.`,
    args.root.scope === 'project'
      ? 'This is project memory. Keep repository decisions, paths, commands, conventions, and project-specific recurring errors here.'
      : 'This is global memory. Keep only cross-project preferences, habits, and broadly recurring errors here.',
    'Return strict JSON only with keys: user_markdown, memory_markdown, summary_markdown, written_items.',
    'Do not include secrets, tokens, private keys, passwords, private identity details, or transient chatter.',
    'Deduplicate existing facts. Keep concise bullets. Do not invent details not present in raw memories.',
    '',
    '<current_USER_md>',
    args.userMarkdown,
    '</current_USER_md>',
    '',
    '<current_MEMORY_md>',
    args.memoryMarkdown,
    '</current_MEMORY_md>',
    '',
    '<current_memory_summary_md>',
    args.summaryMarkdown,
    '</current_memory_summary_md>',
    '',
    '<raw_memories>',
    args.rawMemoriesMarkdown.slice(0, 120_000),
    '</raw_memories>'
  ].join('\n')
}

export function buildOrganizationPrompt(args: {
  root: MemoryRootDescriptor
  memoryMarkdown: string
}): string {
  return [
    'You are the WishfulClaw daily memory organizer.',
    'Reorganize the existing MEMORY.md for exactly one memory root. Do not add new information.',
    `Root scope: ${args.root.scope}. Root id: ${args.root.id}.`,
    args.root.scope === 'project'
      ? 'This is project memory. Keep repository decisions, paths, commands, conventions, and project-specific recurring errors.'
      : 'This is global memory. Keep only cross-project preferences, habits, and broadly recurring errors.',
    'Tasks: deduplicate repeated facts, merge similar bullets, compress verbose wording, and keep the existing section structure.',
    'Identify outdated paragraphs: facts that are superseded, expired, or no longer useful. Remove them from memory_markdown and list their original text in outdated_paragraphs so they can be archived to a colder tier.',
    'Return strict JSON only with keys: memory_markdown (full reorganized Markdown document), outdated_paragraphs (array of removed paragraph texts, may be empty), organization_summary (one short sentence describing what changed).',
    'Do not invent details that are not present in the input. Never include secrets, tokens, private keys, passwords, or private identity details.',
    '',
    '<current_MEMORY_md>',
    args.memoryMarkdown.slice(0, 120_000),
    '</current_MEMORY_md>'
  ].join('\n')
}

