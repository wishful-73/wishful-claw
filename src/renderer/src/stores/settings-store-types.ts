// 超标待拆分（2026-12-18，行数以实际为准）：本文件是设置项「类型 + 默认值常量 + 归一化函数」的堆放处，T-674 新增可重试 HTTP 状态码后越过 500 行。按设置分组拆成 `settings-store-defaults.ts`（默认值/常量）与 `settings-store-normalizers.ts`（归一化/校验函数），本文件只留类型，出口保持再导出。
import type { ReasoningEffortLevel, ThinkingConfig } from '../lib/api/types'
import type { ProviderFallbackCandidate, ProviderFallbackConfig } from '../../../shared/types/provider'
import type { CollaborationMode, PermissionMode } from './chat-store/types'
import { type AppThemePreset, type SshTerminalThemePreset } from '../lib/theme-presets'
import { type AppLanguage } from '@renderer/lib/i18n-language'

export interface ModelBinding {
  providerId: string
  modelId: string
}

export interface CodexConfig {
  id: string
  name: string
  providerId: string
  modelId: string
}

export type MainModelSelectionMode = 'auto' | 'manual'
export type ProjectSessionDefaultCollaborationMode = CollaborationMode
export type CoworkDefaultPermissionMode = PermissionMode
export type MemoryScopeMode = 'hybrid'
export type MemoryOrganizationSchedule = 'nightly' | 'startup'
export type MemoryOrganizationThinkingMode = 'default' | 'enabled' | 'disabled'
export type ClarifyPlanModeAutoSwitchTarget = 'off' | 'code' | 'acp'
export type ProjectDefaultDirectoryMode = 'last-used' | 'custom'
export type FileDiffViewMode = 'split' | 'inline' | 'code' | 'preview'

/** A user-configurable free web-chat site shown on the Free Chat page. */
export interface FreeChatSite {
  id: string
  name: string
  url: string
}
export type ThemeMode = 'light' | 'dark' | 'system'
export type LiveOutputAnimationStyle = 'agile' | 'elegant'

/**
 * 聊天窗时间轴渲染详细度（S-225）。
 *
 * - `text`    纯文本：只看消息，过程层（工具 / 思考 / 子 Agent）执行中也折叠
 * - `compact` 紧凑（默认）：执行中展开、结束折叠 —— 与 1.0.1 线上行为等价
 * - `detail`  详情：过程层全展开，跑完也不收
 *
 * 三档都只控「过程层」，正文消息始终显示；错误与待审批项恒展开。
 * 矩阵本体在 `components/chat/render-density.ts`，这里只放类型。
 */
export type ChatRenderDensity = 'text' | 'compact' | 'detail'
export type OnboardingLanguage = AppLanguage
export type ShellExecutionEndpoint =
  | 'auto'
  | 'zsh'
  | 'bash'
  | 'sh'
  | 'powershell'
  | 'pwsh'
  | 'cmd'
  | 'custom'
export const DEFAULT_THEME_MODE = 'system' as const
export const DEFAULT_SHELL_EXECUTION_ENDPOINT: ShellExecutionEndpoint = 'auto'
export const LEGACY_DEFAULT_THEME_MODE = 'system' as const
export const LEGACY_DEFAULT_APP_THEME_PRESET: AppThemePreset = 'studio'
export const LEGACY_DEFAULT_SSH_TERMINAL_THEME_PRESET: SshTerminalThemePreset = 'graphite'
export const V17_DEFAULT_THEME_MODE = 'dark' as const
export const V17_DEFAULT_APP_THEME_PRESET: AppThemePreset = 'mulberry'
export const V17_DEFAULT_SSH_TERMINAL_THEME_PRESET: SshTerminalThemePreset = 'mulberry'
export const V18_DEFAULT_THEME_MODE = 'dark' as const
export const V18_DEFAULT_APP_THEME_PRESET: AppThemePreset = 'graphite'
export const V18_DEFAULT_SSH_TERMINAL_THEME_PRESET: SshTerminalThemePreset = 'graphite'

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 3
export const MIN_MAX_PARALLEL_TOOL_CALLS = 1
export const MAX_MAX_PARALLEL_TOOL_CALLS = 16

// Provider retry constants (attempts, 0 = unlimited)
export const DEFAULT_REQUEST_MAX_RETRIES = 10
export const MAX_REQUEST_MAX_RETRIES = 100

export function clampRequestMaxRetries(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REQUEST_MAX_RETRIES
  return Math.min(MAX_REQUEST_MAX_RETRIES, Math.max(0, Math.floor(value)))
}

// T-674：可重试 HTTP 状态码（100-599 整数，去重升序）。
// 500-599 固定始终重试、设置页只读展示；设置页只编辑 500 以下的额外码（100-499）。
export const MIN_REQUEST_RETRYABLE_STATUS_CODE = 100
export const MAX_REQUEST_RETRYABLE_STATUS_CODE = 599
export const MAX_EDITABLE_REQUEST_RETRYABLE_STATUS_CODE = 499
export const FIXED_REQUEST_RETRYABLE_STATUS_CODES: readonly number[] = Object.freeze(Array.from({ length: 100 }, (_, i) => 500 + i))
export const DEFAULT_REQUEST_RETRYABLE_STATUS_CODES: readonly number[] = Object.freeze([429, ...FIXED_REQUEST_RETRYABLE_STATUS_CODES])
export function createDefaultRequestRetryableStatusCodes(): number[] {
  return [...DEFAULT_REQUEST_RETRYABLE_STATUS_CODES]
}
export function withFixedRequestRetryableStatusCodes(codes: readonly number[]): number[] {
  const merged = new Set<number>(FIXED_REQUEST_RETRYABLE_STATUS_CODES)
  for (const item of codes) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= MIN_REQUEST_RETRYABLE_STATUS_CODE && item <= MAX_REQUEST_RETRYABLE_STATUS_CODE) merged.add(item)
  }
  return Array.from(merged).sort((a, b) => a - b)
}
export function normalizeRequestRetryableStatusCodes(value: unknown): number[] {
  if (!Array.isArray(value)) return createDefaultRequestRetryableStatusCodes()
  const codes = new Set<number>()
  for (const item of value) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= MIN_REQUEST_RETRYABLE_STATUS_CODE && item <= MAX_REQUEST_RETRYABLE_STATUS_CODE) codes.add(item)
  }
  // 非空但全是无效元素视为配置写坏，回落默认；空数组 = 不追加额外码（500-599 仍固定保留）。
  if (codes.size === 0 && value.length > 0) return createDefaultRequestRetryableStatusCodes()
  return withFixedRequestRetryableStatusCodes(Array.from(codes))
}

// Provider fallback (iter-29 / S-21): ordered failover candidates, used when the
// provider in use hits a quota / rate limit. Off by default — opt-in per install.
export const DEFAULT_PROVIDER_FALLBACK: ProviderFallbackConfig = {
  enabled: false,
  candidates: []
}

/**
 * Fresh copy of the default. Callers mutate the config they are handed, so the
 * arrays must never be shared with the module-level constant.
 */
export function createDefaultProviderFallback(): ProviderFallbackConfig {
  return { enabled: DEFAULT_PROVIDER_FALLBACK.enabled, candidates: [] }
}

/**
 * Keeps the persisted fallback config well-formed: a boolean flag and a list of
 * candidates that is duplicate-free per provider and keeps the user's order.
 *
 * Migrates the pre-`candidates` shape too. That shape was a bare list of provider
 * ids with no model, so the provider is carried over with an **empty** modelId: the
 * runtime skips an empty model rather than guessing one, and the settings pane shows
 * it as "pick a model". Silently substituting a default model would quietly change
 * where a handover lands, which is exactly what the explicit model is here to prevent.
 *
 * Unknown ids are *not* pruned — a provider may be temporarily absent (e.g. the store
 * has not hydrated yet); the runtime skips whatever does not resolve.
 */
export function normalizeProviderFallback(value: unknown): ProviderFallbackConfig {
  if (!value || typeof value !== 'object') return createDefaultProviderFallback()
  const raw = value as { enabled?: unknown; candidates?: unknown; priority?: unknown }
  return { enabled: raw.enabled === true, candidates: readCandidates(raw) }
}

function readCandidates(raw: { candidates?: unknown; priority?: unknown }): ProviderFallbackCandidate[] {
  const source = Array.isArray(raw.candidates)
    ? raw.candidates
    : Array.isArray(raw.priority)
      // Pre-candidates shape: ids only, so the model is left for the user to choose.
      ? raw.priority.map((providerId) => ({ providerId, modelId: '' }))
      : []

  const seen = new Set<string>()
  const candidates: ProviderFallbackCandidate[] = []
  for (const entry of source) {
    const candidate = readCandidate(entry)
    // One entry per provider: its models share a single quota, so a repeat is a no-op.
    if (!candidate || seen.has(candidate.providerId)) continue
    seen.add(candidate.providerId)
    candidates.push(candidate)
  }
  return candidates
}

function readCandidate(entry: unknown): ProviderFallbackCandidate | null {
  if (!entry || typeof entry !== 'object') return null
  const raw = entry as { providerId?: unknown; modelId?: unknown }
  const providerId = typeof raw.providerId === 'string' ? raw.providerId.trim() : ''
  if (!providerId) return null
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : ''
  return { providerId, modelId }
}

export const DEFAULT_MAX_CONCURRENT_SUB_AGENTS = 2
export const MIN_MAX_CONCURRENT_SUB_AGENTS = 1
export const MAX_MAX_CONCURRENT_SUB_AGENTS = 8
export const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 15
export const MIN_MAX_TOOL_CALLS_PER_TURN = 1
export const MAX_MAX_TOOL_CALLS_PER_TURN = 50
// T-3: 运行时驻留会话在内存里保留的最近轮数（轮 = 一条 user 消息及其后的回复）。
export const DEFAULT_MAX_RESIDENT_TURNS = 15
export const MIN_MAX_RESIDENT_TURNS = 5
export const MAX_MAX_RESIDENT_TURNS = 50
// T-648：聊天窗两项观感数值（老大 2026-12-14 15:06：「把聊天窗中执行者预留的视觉压力高度值
// 搞成可以设置的，在设置-》ai服务-》运行与性能 下自定义高度，默认值100px 之类的」）。
//
// 贴底预留高度：流式期间内容区底部那块空白。**0 是合法值**（= 贴真底），不是「禁用」。
export const DEFAULT_CHAT_BOTTOM_RESERVE_PX = 100
export const MIN_CHAT_BOTTOM_RESERVE_PX = 0
export const MAX_CHAT_BOTTOM_RESERVE_PX = 400
// 极简档「执行中」过程盒的限高（vh）。默认 28 = T-605 落地时的现行值，改这个数只改观感。
export const DEFAULT_CHAT_PROCESS_BLOCK_MAX_VH = 28
export const MIN_CHAT_PROCESS_BLOCK_MAX_VH = 10
export const MAX_CHAT_PROCESS_BLOCK_MAX_VH = 60
// S-107: 全局「请求上下文上限」，绝对 token 数。
//
// 没有「不限制」这一档 —— 全局上限永远是个具体数字（老大 2026-09-22：档位里不要 0）。
// 默认取最高档 1M：它顶替的就是原来那个 0，对当前所有模型（窗口 ≤1M）等价于旧行为，
// 老配置里的 0 也顺着这里迁过来，不会被静默压到最低档。
export const DEFAULT_GLOBAL_CONTEXT_CAP_TOKENS = 1_000_000
/**
 * 全局上限的固定档位。只给档位、不给手输 —— 手输出来的数字没法横向比较，
 * 而且上一轮那个「前后端两套分母」的悬案就是从手输的 384000 冒出来的。
 */
export const GLOBAL_CONTEXT_CAP_STAGES: readonly number[] = [200_000, 400_000, 800_000, 1_000_000]

export interface RecentWorkingTarget {
  workingFolder: string
  sshConnectionId: string | null
  updatedAt: number
}

const MAX_RECENT_WORKING_TARGETS = 8
const DEFAULT_AI_CODING_CONFIG_ID = 'default'

export function readStringField(item: Record<string, unknown>, key: string): string {
  const value = item[key]
  return typeof value === 'string' ? value : ''
}

export function createDefaultCodexConfig(): CodexConfig {
  return {
    id: DEFAULT_AI_CODING_CONFIG_ID,
    name: '默认 1',
    providerId: '',
    modelId: ''
  }
}

export function sanitizeCodexConfigs(configs: unknown): CodexConfig[] {
  if (!Array.isArray(configs)) return [createDefaultCodexConfig()]

  const usedIds = new Set<string>()
  const sanitized = configs
    .map((item, index): CodexConfig | null => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const record = item as Record<string, unknown>
      const rawId = readStringField(record, 'id').trim() || `codex-${index + 1}`
      const id = usedIds.has(rawId) ? `${rawId}-${index + 1}` : rawId
      usedIds.add(id)
      return {
        id,
        name: readStringField(record, 'name').trim() || `默认 ${index + 1}`,
        providerId: readStringField(record, 'providerId'),
        modelId: readStringField(record, 'modelId')
      }
    })
    .filter((item): item is CodexConfig => Boolean(item))

  return sanitized.length > 0 ? sanitized : [createDefaultCodexConfig()]
}

export function normalizeWorkingFolderPath(folderPath: string): string {
  const trimmed = folderPath.trim()
  if (!trimmed) return ''
  if (trimmed === '/') return '/'
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`
  }
  return trimmed.replace(/[\\/]+$/, '')
}

export function getRecentWorkingTargetKey(target: {
  workingFolder?: string | null
  sshConnectionId?: string | null
}): string {
  return `${target.sshConnectionId ?? 'local'}::${normalizeWorkingFolderPath(target.workingFolder ?? '').toLowerCase()}`
}

export function sanitizeRecentWorkingTargets(targets: unknown): RecentWorkingTarget[] {
  if (!Array.isArray(targets)) return []

  const deduped = new Map<string, RecentWorkingTarget>()

  for (const item of targets) {
    if (!item || typeof item !== 'object') continue

    const workingFolder = normalizeWorkingFolderPath(
      'workingFolder' in item && typeof item.workingFolder === 'string' ? item.workingFolder : ''
    )
    if (!workingFolder) continue

    const sshConnectionId =
      'sshConnectionId' in item && typeof item.sshConnectionId === 'string'
        ? item.sshConnectionId
        : null
    const updatedAt =
      'updatedAt' in item && typeof item.updatedAt === 'number' ? item.updatedAt : Date.now()

    deduped.set(getRecentWorkingTargetKey({ workingFolder, sshConnectionId }), {
      workingFolder,
      sshConnectionId,
      updatedAt
    })
  }

  return Array.from(deduped.values())
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, MAX_RECENT_WORKING_TARGETS)
}

export function isThemeSetting(value: unknown): value is 'light' | 'dark' | 'system' {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function clampMaxParallelToolCalls(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_PARALLEL_TOOL_CALLS
  return Math.min(
    MAX_MAX_PARALLEL_TOOL_CALLS,
    Math.max(MIN_MAX_PARALLEL_TOOL_CALLS, Math.floor(value))
  )
}

export function clampMaxConcurrentSubAgents(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_SUB_AGENTS
  return Math.min(
    MAX_MAX_CONCURRENT_SUB_AGENTS,
    Math.max(MIN_MAX_CONCURRENT_SUB_AGENTS, Math.floor(value))
  )
}


export function clampMaxToolCallsPerTurn(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_TOOL_CALLS_PER_TURN
  return Math.min(
    MAX_MAX_TOOL_CALLS_PER_TURN,
    Math.max(MIN_MAX_TOOL_CALLS_PER_TURN, Math.floor(value))
  )
}
export function clampMaxResidentTurns(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_RESIDENT_TURNS
  return Math.min(
    MAX_MAX_RESIDENT_TURNS,
    Math.max(MIN_MAX_RESIDENT_TURNS, Math.floor(value))
  )
}
/** T-648：贴底预留高度（px）。越界夹到 0–400；0 合法，不回落默认值。 */
export function clampChatBottomReservePx(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CHAT_BOTTOM_RESERVE_PX
  return Math.min(
    MAX_CHAT_BOTTOM_RESERVE_PX,
    Math.max(MIN_CHAT_BOTTOM_RESERVE_PX, Math.round(value))
  )
}
/** T-648：极简档过程盒限高（vh）。越界夹到 10–60 的整数，不回落到默认值 ——
 *  用户把 5 填进去，想要的是「尽量小」，而不是「忽然变成 28」。 */
export function clampChatProcessBlockMaxVh(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CHAT_PROCESS_BLOCK_MAX_VH
  return Math.min(
    MAX_CHAT_PROCESS_BLOCK_MAX_VH,
    Math.max(MIN_CHAT_PROCESS_BLOCK_MAX_VH, Math.round(value))
  )
}
/**
 * S-107 全局「请求上下文上限」的收口：一律吸附到固定档位。
 *
 * 档位是白名单、不是量程，所以这里不能像上面几个 clamp 那样「夹一下」了事：
 * 老配置里的手输值（比如 384000）会被吸附到最近的档（400K），顺手把历史值迁到档位上。
 * 非正数（含老配置里那个「不限制」哨兵 0）和非法值全部回落默认档，**不是**吸附到最低档 ——
 * 吸附到 200K 等于把老用户的窗口静默砍一半。
 */
export function clampGlobalContextCapTokens(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_GLOBAL_CONTEXT_CAP_TOKENS
  const target = Math.floor(value)
  let best = GLOBAL_CONTEXT_CAP_STAGES[0]
  for (const stage of GLOBAL_CONTEXT_CAP_STAGES) {
    if (Math.abs(stage - target) < Math.abs(best - target)) best = stage
  }
  return best
}

/** 档位下标，滑杆的值用它；取不到档位就退到第一档。 */
export function globalContextCapStageIndex(value: number): number {
  const index = GLOBAL_CONTEXT_CAP_STAGES.indexOf(clampGlobalContextCapTokens(value))
  return index < 0 ? 0 : index
}
export function normalizeShellExecutionEndpoint(value: unknown): ShellExecutionEndpoint {
  if (
    value === 'auto' ||
    value === 'zsh' ||
    value === 'bash' ||
    value === 'sh' ||
    value === 'powershell' ||
    value === 'pwsh' ||
    value === 'cmd' ||
    value === 'custom'
  ) {
    return value
  }
  return DEFAULT_SHELL_EXECUTION_ENDPOINT
}

export function resolveShellExecutable({
  endpoint,
  customShellExecutable,
  platform
}: {
  endpoint: ShellExecutionEndpoint
  customShellExecutable?: string | null
  platform?: string | null
}): string | undefined {
  const normalizedEndpoint = normalizeShellExecutionEndpoint(endpoint)
  if (normalizedEndpoint === 'auto') return undefined
  if (normalizedEndpoint === 'custom') {
    const custom = customShellExecutable?.trim()
    return custom || undefined
  }

  const normalizedPlatform = platform?.trim().toLowerCase()
  if (normalizedPlatform === 'win32') {
    if (normalizedEndpoint === 'powershell') return 'powershell.exe'
    if (normalizedEndpoint === 'pwsh') return 'pwsh.exe'
    if (normalizedEndpoint === 'cmd') return 'cmd.exe'
    return undefined
  }

  if (normalizedEndpoint === 'zsh') return '/bin/zsh'
  if (normalizedEndpoint === 'bash') return '/bin/bash'
  if (normalizedEndpoint === 'sh') return '/bin/sh'
  return undefined
}

export function getReasoningEffortKey(
  providerId?: string | null,
  modelId?: string | null
): string | null {
  if (!providerId || !modelId) return null
  return `${providerId}:${modelId}`
}

export function resolveReasoningEffortForModel({
  reasoningEffort,
  reasoningEffortByModel,
  providerId,
  modelId,
  thinkingConfig
}: {
  reasoningEffort: ReasoningEffortLevel
  reasoningEffortByModel?: Record<string, ReasoningEffortLevel>
  providerId?: string | null
  modelId?: string | null
  thinkingConfig?: ThinkingConfig
}): ReasoningEffortLevel {
  const key = getReasoningEffortKey(providerId, modelId)
  const levels = thinkingConfig?.reasoningEffortLevels
  const savedEffort = key ? reasoningEffortByModel?.[key] : undefined

  if (savedEffort && (!levels || levels.includes(savedEffort))) {
    return savedEffort
  }

  return thinkingConfig?.defaultReasoningEffort ?? reasoningEffort
}

// ── BrowserSearch (S-23) ──

/**
 * A user-defined search engine.
 *
 * `basic` is a URL template parsed with the generic h2/h3 heuristic, and its hits
 * are marked low confidence. `selector` adds a render mode and CSS selectors for
 * precise parsing. Feeding the fetched HTML to a model to parse is deliberately
 * *not* a tier: it is slow, costly and unstable, so it is not a main path.
 */
export interface CustomSearchEngine {
  id: string
  name: string
  enabled: boolean
  /** Intent this engine joins (general / tech / academic / finance / social / knowledge). */
  intent: string
  tier: 'basic' | 'selector'
  /** Must contain the `{query}` placeholder. */
  urlTemplate: string
  renderMode: 'http' | 'rendered'
  selectors: {
    item: string
    title: string
    url: string
    snippet: string
  }
}

export interface BrowserSearchSettings {
  /** Built-in engine ids the user enabled. */
  enabledEngineIds: string[]
  /** Per-intent engine overrides. An intent with no entry uses the built-in routing. */
  intentEngines: Record<string, string[]>
  /** When false, every enabled engine is queried and intent detection is skipped. */
  autoRoute: boolean
  /** Maximum results after deduplication. */
  maxResults: number
  customEngines: CustomSearchEngine[]
}

/**
 * Pre-S-23 WebSearch configuration, preserved verbatim.
 *
 * The API-search chain it configured is gone, but the values are kept so an
 * existing provider choice and API key are not silently dropped — the old fields
 * would otherwise disappear the first time the user opened settings.
 */
export interface LegacyWebSearchSettings {
  enabled: boolean
  provider: string
  apiKey: string
  engine: string
  maxResults: number
  timeout: number
}


