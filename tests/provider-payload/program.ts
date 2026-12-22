/*
 * iter-29 review (F-8): the payload handed to `agent/run` used to be hand-written as
 * an object literal at every send site, so fields the Worker reads were silently
 * dropped on the chat path — custom request headers, the per-provider User-Agent and
 * the session id behind `{{sessionId}}` only ever reached the sidecar path. These
 * checks pin the single builder that replaced them.
 *
 * The key list below is the set of properties read off `parameters.provider` under
 * src/runtime/WishfulClaw.Agent (grep `provider, "`). If the runtime starts reading a
 * new one, add it here and to the builder — that is the point of the test.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  buildProviderPayload,
  type ProviderPayloadSettings
} from '../../src/renderer/src/lib/agent/provider-payload'
import { getDefaultApiUserAgent } from '../../src/renderer/src/lib/api/api-user-agent'
import {
  formatEditableRetryableStatusCodes,
  parseEditableRetryableStatusCodesText
} from '../../src/renderer/src/lib/retryable-status-codes'
import {
  DEFAULT_REQUEST_RETRYABLE_STATUS_CODES,
  FIXED_REQUEST_RETRYABLE_STATUS_CODES,
  normalizeRequestRetryableStatusCodes,
  withFixedRequestRetryableStatusCodes
} from '../../src/renderer/src/stores/settings-store-types'
import { openaiPreset } from '../../src/renderer/src/stores/providers/openai'
import type { AIModelConfig, AIProvider } from '../../src/shared/types/provider'

let checks = 0

// buildProviderPayload 现在会在 contextLength 缺失时告警（S-108），而下面绝大多数用例用的都是
// 没填 contextLength 的合成模型 —— 不静音的话，预期内的告警会把真正的失败淹掉。S-108 那一节
// 自己接管 console.warn 来断言，用完再交还这个静音版。
console.warn = (): void => {}

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.deepStrictEqual(actual, expected, `${message} (got ${JSON.stringify(actual)})`)
}

function makeSettings(overrides: Record<string, unknown> = {}): ProviderPayloadSettings {
  return {
    temperature: 0.7,
    maxTokens: 4096,
    thinkingEnabled: false,
    reasoningEffort: 'medium',
    reasoningEffortByModel: {},
    apiRequestTimeoutSeconds: 100,
    requestMaxRetries: 10,
    requestRetryableStatusCodes: [429, 500, 502],
    ...overrides
  } as unknown as ProviderPayloadSettings
}

function makeModel(overrides: Record<string, unknown> = {}): AIModelConfig {
  return {
    id: 'model-1',
    name: 'Model One',
    enabled: true,
    ...overrides
  } as unknown as AIModelConfig
}

function makeProvider(overrides: Record<string, unknown> = {}): AIProvider {
  return {
    id: 'prov-1',
    name: 'Test Provider',
    type: 'openai-chat',
    apiKey: 'sk-test',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [],
    createdAt: 0,
    ...overrides
  } as unknown as AIProvider
}

const thinkingConfig = { bodyParams: { thinking: { type: 'enabled' } }, reasoningEffortLevels: ['low', 'high'] }

// ── Contract: every property the Worker reads off `parameters.provider` ────────
const WORKER_READ_KEYS = [
  'type',
  'apiKey',
  'baseUrl',
  'model',
  'contextLength',
  'providerId',
  'providerBuiltinId',
  'userAgent',
  'cacheTtl',
  'responseSummary',
  'reasoningEffort',
  'thinkingEnabled',
  'thinkingConfig',
  'requestOverrides',
  'temperature',
  'maxTokens'
]

{
  const payload = buildProviderPayload(
    makeProvider({ models: [makeModel()], requestOverrides: { headers: { 'x-a': '1' } } }),
    'model-1',
    makeSettings()
  )
  for (const key of WORKER_READ_KEYS) {
    check(key in payload, `payload carries the runtime-read key "${key}"`)
  }

  // Deliberate exclusions, pinned so nobody "fixes" one by accident:
  // sessionId is stamped by the chat store; organization/project have no renderer
  // source (AIProvider has no such fields); serviceTier is unwired (fast mode);
  // systemPrompt is built by the Worker.
  for (const key of ['sessionId', 'organization', 'project', 'serviceTier', 'systemPrompt']) {
    check(!(key in payload), `payload does not claim to own "${key}"`)
  }
}

// ── Identity: providerId is the id the Worker logs against ─────────────────────
{
  const payload = buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-1', makeSettings())
  eq(payload.providerId, 'prov-1', 'providerId mirrors the provider record id')
  eq(payload.id, 'prov-1', 'id is kept for the usage-log fallback path')
  eq(payload.model, 'model-1', 'model is the resolved model id')
}

// ── F-8 core: request overrides, model-level first ────────────────────────────
{
  const providerOverrides = { headers: { 'x-provider': 'p' } }
  const modelOverrides = { headers: { 'x-model': 'm' }, omitBodyKeys: ['temperature'] }

  const fromModel = buildProviderPayload(
    makeProvider({ models: [makeModel({ requestOverrides: modelOverrides })], requestOverrides: providerOverrides }),
    'model-1',
    makeSettings()
  )
  eq(fromModel.requestOverrides, modelOverrides, 'a model-level override wins over the provider-level one')

  const fromProvider = buildProviderPayload(
    makeProvider({ models: [makeModel()], requestOverrides: providerOverrides }),
    'model-1',
    makeSettings()
  )
  eq(fromProvider.requestOverrides, providerOverrides, 'the provider-level override is used when the model has none')

  const fromNeither = buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-1', makeSettings())
  eq(fromNeither.requestOverrides, undefined, 'no override config stays undefined')
}

// ── F-8 sibling: the custom User-Agent ────────────────────────────────────────
{
  const custom = buildProviderPayload(
    makeProvider({ models: [makeModel()], userAgent: 'GitHubCopilotChat/0.26.7' }),
    'model-1',
    makeSettings()
  )
  eq(custom.userAgent, 'GitHubCopilotChat/0.26.7', 'a configured User-Agent is passed through')

  // The placeholder values presets carry mean "use the app default", not "send this".
  const placeholder = buildProviderPayload(
    makeProvider({ models: [makeModel()], userAgent: 'WishfulClaw' }),
    'model-1',
    makeSettings()
  )
  eq(placeholder.userAgent, getDefaultApiUserAgent(), 'the placeholder User-Agent resolves to the app default')

  const unset = buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-1', makeSettings())
  eq(unset.userAgent, getDefaultApiUserAgent(), 'an absent User-Agent resolves to the app default')
}

// ── Anthropic cache TTL: model-level first, same as the other builders ─────────
{
  const payload = buildProviderPayload(
    makeProvider({ models: [makeModel({ cacheTtl: '1h' })], cacheTtl: '5m' }),
    'model-1',
    makeSettings()
  )
  eq(payload.cacheTtl, '1h', 'a model-level cache TTL wins')
}

// ── Reasoning summary is model-level and reaches the request ──────────────────
{
  const payload = buildProviderPayload(
    makeProvider({ models: [makeModel({ responseSummary: 'concise' })] }),
    'model-1',
    makeSettings()
  )
  eq(payload.responseSummary, 'concise', 'the model-level response summary is forwarded')
}

// ── Thinking flags: derived from settings, overridable per call site ──────────
{
  const model = makeModel({ thinkingConfig })

  const offByDefault = buildProviderPayload(makeProvider({ models: [model] }), 'model-1', makeSettings())
  eq(offByDefault.thinkingEnabled, false, 'thinking stays off when the setting is off')
  check(offByDefault.thinkingConfig === thinkingConfig, 'the model thinking config is still forwarded')

  const onBySetting = buildProviderPayload(
    makeProvider({ models: [model] }),
    'model-1',
    makeSettings({ thinkingEnabled: true })
  )
  eq(onBySetting.thinkingEnabled, true, 'thinking follows the setting when the model supports it')

  const unsupported = buildProviderPayload(
    makeProvider({ models: [makeModel()] }),
    'model-1',
    makeSettings({ thinkingEnabled: true })
  )
  eq(unsupported.thinkingEnabled, false, 'a model without thinking config never reports thinking on')

  // S-167: the project dispatch path used to force this off. It no longer does —
  // every send path now takes the default resolution right above (see
  // docs/archive/main-repo/plans/iter-v2-37/requirements/S-167.md). The explicit override stays
  // supported for genuinely per-run cases (quota downgrade and the like).
  const forced = buildProviderPayload(
    makeProvider({ models: [model] }),
    'model-1',
    makeSettings({ thinkingEnabled: true }),
    { thinkingEnabled: false }
  )
  eq(forced.thinkingEnabled, false, 'an explicit override beats the setting')
}

// ── Reasoning effort resolution ──────────────────────────────────────────────
{
  const model = makeModel({ thinkingConfig })

  const defaulted = buildProviderPayload(makeProvider({ models: [model] }), 'model-1', makeSettings())
  eq(defaulted.reasoningEffort, 'medium', 'with no saved level the global effort is used')

  const saved = buildProviderPayload(
    makeProvider({ models: [model] }),
    'model-1',
    makeSettings({ reasoningEffortByModel: { 'prov-1:model-1': 'high' } })
  )
  eq(saved.reasoningEffort, 'high', 'a saved per-model level wins')

  const rejected = buildProviderPayload(
    makeProvider({ models: [model] }),
    'model-1',
    makeSettings({ reasoningEffortByModel: { 'prov-1:model-1': 'medium' } })
  )
  eq(rejected.reasoningEffort, 'medium', 'a saved level the model does not list falls back')

  const noConfig = buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-1', makeSettings())
  eq(noConfig.reasoningEffort, undefined, 'no thinking config means no reasoning effort')
}

// ── Protocol: a model-level `type` overrides the provider's ───────────────────
// `AIModelConfig.type` is documented as "Optional protocol override for this model;
// falls back to provider.type when omitted", and every other consumer in the app
// reads it that way. The chat path used to send the provider type unconditionally,
// so the same model ran on one protocol in chat and another under cron.
{
  const followsProvider = buildProviderPayload(
    makeProvider({ type: 'openai-chat', models: [makeModel()] }),
    'model-1',
    makeSettings()
  )
  eq(followsProvider.type, 'openai-chat', 'a model that sets no type follows its provider')

  const overridden = buildProviderPayload(
    makeProvider({ type: 'openai-chat', models: [makeModel({ type: 'openai-responses' })] }),
    'model-1',
    makeSettings()
  )
  eq(overridden.type, 'openai-responses', 'a model-level type wins over the provider type')

  const anthropicOverride = buildProviderPayload(
    makeProvider({ type: 'anthropic', models: [makeModel({ type: 'openai-chat' })] }),
    'model-1',
    makeSettings()
  )
  eq(anthropicOverride.type, 'openai-chat', 'the override works in both directions')
}

// ── The real-world case: preset data, not a synthetic model ───────────────────
// The openai preset declares `openai-chat` at the provider but `openai-responses`
// on its gpt-5/gpt-6 models — exactly where the two readings disagreed.
{
  const presetProvider = {
    id: 'openai',
    name: openaiPreset.name,
    type: openaiPreset.type,
    apiKey: 'sk-test',
    baseUrl: openaiPreset.defaultBaseUrl,
    enabled: true,
    models: openaiPreset.defaultModels,
    createdAt: 0
  } as unknown as AIProvider

  const payload = buildProviderPayload(presetProvider, 'gpt-5.2', makeSettings())
  eq(payload.type, 'openai-responses', 'the openai preset gpt-5.2 resolves to the responses protocol')

  const codex = buildProviderPayload(presetProvider, 'gpt-5.3-codex', makeSettings())
  eq(codex.type, 'openai-responses', 'the openai preset codex model resolves to the responses protocol')
}

// ── Structural guard: send sites go through the builder ───────────────────────
// The bug this whole change fixes was four object literals drifting apart. If a
// fifth appears, fail here rather than discovering it in a bug report.
{
  const repoRoot = path.resolve(__dirname, '../../..')
  const sendSites = [
    'src/renderer/src/hooks/use-chat-actions.ts',
    'src/renderer/src/hooks/use-channel-auto-reply.ts',
    'src/renderer/src/hooks/session-wake.ts',
    'src/renderer/src/components/goal/goal-session-views.tsx',
    'src/renderer/src/lib/tools/project-send-message.ts',
    'src/renderer/src/lib/agent/provider-auto-fallback.ts'
  ]

  for (const relative of sendSites) {
    const source = fs.readFileSync(path.join(repoRoot, relative), 'utf8')
    check(
      source.includes('buildProviderPayload('),
      `${relative} builds the agent/run payload through the shared builder`
    )
    check(
      !source.includes('apiKey:'),
      `${relative} does not hand-write a provider payload literal`
    )
  }

  // Wake hooks delegate to the shared `prepareSessionWake` (T-656) instead of building
  // their own payload; the builder check jumps one hop to `session-wake.ts` above.
  for (const relative of [
    'src/renderer/src/hooks/use-background-subagent-wakeup.ts',
    'src/renderer/src/hooks/use-terminal-task-wakeup.ts'
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, relative), 'utf8')
    check(
      source.includes('prepareSessionWake('),
      `${relative} wakes the session through the shared wake helper`
    )
    check(
      !source.includes('apiKey:'),
      `${relative} does not hand-write a provider payload literal`
    )
  }

  // cron-runtime.ts is deliberately exempt from the "no hand-written apiKey"
  // half: its `buildProviderConfig` produces a ProviderConfig (the sidecar / bot
  // shape, which carries apiKey by design), not an agent/run payload. The
  // "goes through the shared builder" half still applies — it uses
  // buildProviderPayload for the in-session path and buildProviderConfig for
  // the sidecar path.
  {
    const relative = 'src/renderer/src/lib/tools/cron-runtime.ts'
    const source = fs.readFileSync(path.join(repoRoot, relative), 'utf8')
    check(
      source.includes('buildProviderPayload('),
      `${relative} builds the in-session payload through the shared builder`
    )
    check(
      source.includes('buildProviderConfig('),
      `${relative} keeps its sidecar payload on the cron-only builder`
    )
  }
}

// ── S-108: contextLength 缺失必须留痕，不能静默 undefined ─────────────────────
// Worker 读不到 `provider.contextLength` 就兜底 200K 压缩窗口（DefaultContextCompressionLimit），
// 前端看着一切正常 —— 用户报「上下文上限 384K 却按 200K 压缩」时，链路上得有一句能指的告警。
// 两种缺法要能分开：模型不在 provider 的列表里，还是模型档案没填这个字段。
{
  const warnings: string[] = []
  console.warn = (...args: unknown[]): void => {
    warnings.push(args.map((arg) => String(arg)).join(' '))
  }

  // 情形一：模型不在 provider 的 models 列表里
  const missingModel = buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-x', makeSettings())
  eq(missingModel.contextLength, undefined, '找不到的模型不凭空造 contextLength')
  check(
    warnings.some((line) => line.includes('contextLength') && line.includes('model-x')),
    '模型不在列表里时告警，并带上模型 id'
  )

  // 情形二：模型在列表里，但档案没填 contextLength
  warnings.length = 0
  buildProviderPayload(makeProvider({ models: [makeModel()] }), 'model-1', makeSettings())
  check(
    warnings.some((line) => line.includes('model-1') && line.includes('没有填')),
    '模型档案没填 contextLength 时告警'
  )

  // 情形三：填了就闭嘴，值原样带出去
  warnings.length = 0
  const withLength = buildProviderPayload(
    makeProvider({ models: [makeModel({ contextLength: 384000 })] }),
    'model-1',
    makeSettings()
  )
  eq(withLength.contextLength, 384000, '填了 contextLength 就原样带出去')
  eq(warnings.length, 0, 'contextLength 齐全时不产生噪音告警')

  console.warn = (): void => {}
}

// ── T-674: retryable HTTP status codes reach the provider payload ─────────────
{
  const codes = [429, 500, 502]
  const payload = buildProviderPayload(
    makeProvider({ models: [makeModel()] }),
    'model-1',
    makeSettings({ requestRetryableStatusCodes: codes })
  )
  eq(payload.requestRetryableStatusCodes, codes, 'retryable HTTP status codes are passed through')

  // 空数组原样透传（不能被当成假值丢掉）。
  const empty = buildProviderPayload(
    makeProvider({ models: [makeModel()] }),
    'model-1',
    makeSettings({ requestRetryableStatusCodes: [] })
  )
  eq(empty.requestRetryableStatusCodes, [], 'an empty retryable status list is forwarded as []')

  const absent = buildProviderPayload(
    makeProvider({ models: [makeModel()] }),
    'model-1',
    makeSettings({ requestRetryableStatusCodes: undefined })
  )
  eq(absent.requestRetryableStatusCodes, undefined, 'a missing retryable status list stays undefined')
}

// ── T-674: 5xx 固定保留 + 额外码（100-499）normalize / text ⇄ list ───────────
{
  const defaults = [...DEFAULT_REQUEST_RETRYABLE_STATUS_CODES]
  const fixed = [...FIXED_REQUEST_RETRYABLE_STATUS_CODES]
  eq(defaults.length, 101, 'default retryable list is 429 + 500-599 (101 codes)')
  eq(fixed.length, 100, 'fixed 5xx range is exactly 500-599 (100 codes)')
  eq(normalizeRequestRetryableStatusCodes(undefined), defaults, 'missing value falls back to default')
  eq(normalizeRequestRetryableStatusCodes([503, 429, 429, 500]), defaults, 'array is normalized to fixed 5xx + extras')
  eq(normalizeRequestRetryableStatusCodes([408, 429]), withFixedRequestRetryableStatusCodes([408, 429]), 'extra codes are deduped and sorted before merging fixed 5xx')
  eq(normalizeRequestRetryableStatusCodes([]), fixed, 'empty array still keeps fixed 500-599')
  eq(
    normalizeRequestRetryableStatusCodes([99, 600, '429', 429.5]),
    defaults,
    'non-empty all-invalid array falls back to default (same as worker)'
  )
  eq(normalizeRequestRetryableStatusCodes([99, 429]), defaults, 'mixed invalid + valid keeps valid + fixed 5xx')
  eq(withFixedRequestRetryableStatusCodes([429]), defaults, 'merging extra codes adds fixed 5xx')
  eq(withFixedRequestRetryableStatusCodes([]), fixed, 'no extra codes keeps fixed 5xx')
  eq(
    formatEditableRetryableStatusCodes([429, 500, 501, 502, 599]),
    '429',
    'editable format hides fixed 5xx codes'
  )
  eq(formatEditableRetryableStatusCodes([408, 409, 410, 429, 430]), '408-410,429-430', 'editable format compresses runs')
  eq(formatEditableRetryableStatusCodes([]), '', 'empty extra list formats to empty text')
  eq(parseEditableRetryableStatusCodesText('429,408-409'), [408, 409, 429], 'text parses extra codes')
  eq(parseEditableRetryableStatusCodesText(''), [], 'empty text parses to no extra codes')
  eq(parseEditableRetryableStatusCodesText('429， 408 - 409'), [408, 409, 429], 'Chinese comma and spaces are tolerated')
  eq(parseEditableRetryableStatusCodesText('429,abc'), null, 'an invalid segment rejects the whole input')
  eq(parseEditableRetryableStatusCodesText('409-408'), null, 'a reversed range is rejected')
  eq(parseEditableRetryableStatusCodesText('500'), null, 'a fixed 5xx code is rejected in the editable input')
  eq(parseEditableRetryableStatusCodesText('99'), null, 'out-of-range code is rejected')
}

console.log(`provider payload checks passed: ${checks}`)
