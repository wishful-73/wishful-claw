/*
 * T-468：把宿主自己的模型面桥成 dsh 的 `llm` 服务（外加 `agentDefaultModel`）。
 *
 * ## 为什么要有这一刀
 *
 * `dsh-media-desk` 的助手模型选择器读的是 **Harness 的 llm 服务**：
 *
 *   - `host.js` 的 `models` 路由：`ctx.get('llm').listProviders()` + `listModels(id)`
 *   - `ai.js` 的 `callModel`：`ctx.get('agentDefaultModel').currentSelection()` 定路由，
 *     `ctx.get('llm').prepareCall(...)` 拿 `call.config`，再 `call.stream(...)` 吃 `text-delta`
 *
 * 我们之前一个都没给（`extension-service-stubs.ts` 的服务名单里没有 `llm`），于是工作台
 * 的模型选择器永远空着 —— 老大看到的那条「拿不到我们的模型列表」。
 *
 * ## 为什么不是「让插件直接调我们的 provider/complete」
 *
 * 插件是别人的包，改不了；它的写法就是 dsh 的正经契约（`ctx.llm`）。我们能改的只有宿主。
 *
 * ## 做法：挂 vendor 的 LlmRuntime，注册一个「宿主 adapter」
 *
 * `LlmRuntime` 是 `@deepseek-ai/dsh-llm` 导出的 Service，`ctx.plugin(LlmRuntime)` 一挂
 * `ctx.llm` 就有了（`registerAdapter` / `listProviders` / `listModels` / `prepareCall` /
 * `stream` 全是它实现）。缺的那一段只有「provider 的 HTTP 那一跳」—— 那是 adapter 的活：
 *
 *   - `providerInfo` / `listModels` / `resolveModel` ← 我们 `ai-provider` 目录里的真账
 *   - `stream` ← 宿主 Worker 的 `provider/complete`（一条 HTTP、原生 tool calling、无 loop），
 *     把回来的整段文本包成 `block-start` / `text-delta` / `block-end` / `finish`
 *
 * 探针实测（`.wishful-claw/notes/probe-t468-llm-runtime.mjs`）：vendor 的 `LlmRuntime` 在裸
 * cordis 里能挂起来，鸭子类型 adapter（不 `extends` vendor 的抽象类）够用，
 * `ctx.get('llm')` 拿得到实例、`listProviders()` 通。
 *
 * ## 边界（写清楚，免得下一轮扩张）
 *
 * 这不是「把 dsh 的 agent loop 接到我们这儿」：
 *   - 不吃 `tools`（插件这一轮根本不带工具）
 *   - 不吃图片（拍平成 `[图片]` 文字，绝不假装多模态）
 *   - 不流式：`provider/complete` 是一次性返回，我们把它**当成一段 delta** 发出去。
 *     观感上是「一次出现」，不是逐字打字 —— 但协议正确，插件拿到的就是完整文本。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataPath } from '../lib/data-dir'
import { getNativeWorker } from '../lib/native-worker'

/** 宿主 provider 的一个模型（只取选择器要的两列）。 */
export interface HostLlmModel {
  id: string
  name: string
}

/** 宿主 provider 的只读视图（真源 `<dataDir>/ai-provider/provider-*.json`）。 */
export interface HostLlmProviderView {
  id: string
  name: string
  models: HostLlmModel[]
}

/** 默认路由。插件按 `{ provider, model }` 读，跟 dsh 的 `agentDefaultModel` 同形。 */
export interface HostLlmSelection {
  provider: string
  model: string
}

/** 一次单发补全的入参（宿主 Worker `provider/complete` 的投影）。 */
export interface HostCompletionInput {
  provider: string
  model: string
  system?: string
  prompt: string
  maxTokens?: number
}

export interface HostCompletionOutput {
  ok: boolean
  text?: string | null
  error?: string | null
}

/** 桥的两条腿，测试里可以整条换掉（不碰磁盘、不碰 Worker）。 */
export interface HostLlmDeps {
  providers: () => HostLlmProviderView[]
  complete: (input: HostCompletionInput) => Promise<HostCompletionOutput>
}

/** 我们只用到 ctx 的 `provide` / `plugin` / `get`（与 fs / skills 挂载同口径）。 */

/** 走线用：`options.messages` 的块数组（只认 text / image / tool-call，其余跳过）。 */
interface HostLlmMessage {
  role?: string
  content?: unknown
}

interface HostLlmStreamOptions {
  provider: string
  model: string
  system?: string
  messages?: HostLlmMessage[]
  maxTokens?: number
}

/** 一次补全要发出去的 `GenerateOptions` 最少面的形状。 */
type HostStreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'block-end'; index: number; block: { type: 'text'; text: string } }
  | { type: 'finish'; reason: { kind: 'stop' } | { kind: 'error'; failure: { message: string; code: string } } }

const PROVIDER_DIRECTORY = 'ai-provider'
const INDEX_FILE = 'index.json'
const PROVIDER_FILE_PREFIX = 'provider-'
const COMPLETION_TIMEOUT_MS = 300_000
/** 快照缓存：模型选择器打开时会连着问 provider + 每个 provider 的模型。 */
const SNAPSHOT_TTL_MS = 3_000

let snapshot: { at: number; providers: HostLlmProviderView[] } | null = null

/**
 * 读宿主的 provider 快照。
 *
 * 索引只给 id 列表，真账在 `provider-<id>.json`（与 `ProviderStore.cs` 同一份文件、同一套常量）。
 * 过滤口径跟 Worker 的 `ProviderCompletionResolver.TryResolveStored` 对齐：
 * 停用的 provider / 停用的模型 / 缺 type / 缺 baseUrl / 需要密钥却没有 —— 都不进目录，
 * 免得插件的选择器列出一条「选了也调不通」的模型。
 */
export function readHostProviders(): HostLlmProviderView[] {
  const now = Date.now()
  if (snapshot && now - snapshot.at < SNAPSHOT_TTL_MS) return snapshot.providers
  const providers = loadProvidersFrom(resolveDataPath(PROVIDER_DIRECTORY))
  snapshot = { at: now, providers }
  return providers
}

/** 测试与「换数据目录」用：把缓存丢掉。 */
export function resetHostProviderSnapshot(): void {
  snapshot = null
}

function loadProviders(directory: string): HostLlmProviderView[] {
  const ids = readProviderIds(join(directory, INDEX_FILE))
  const views: HostLlmProviderView[] = []
  for (const id of ids) {
    const view = readProviderView(join(directory, `${PROVIDER_FILE_PREFIX}${id}.json`))
    if (view) views.push(view)
  }
  return views
}

/** 直接从给定目录读快照（测试走这条，不碰真实数据目录，也不进缓存）。 */
export function loadProvidersFrom(directory: string): HostLlmProviderView[] {
  return loadProviders(directory)
}

function readProviderIds(file: string): string[] {
  const parsed = readJson(file)
  if (!parsed || typeof parsed !== 'object') return []
  const record = parsed as { providerIds?: unknown; providers?: unknown }
  const candidates = Array.isArray(record.providerIds) ? record.providerIds : record.providers
  if (!Array.isArray(candidates)) return []
  const ids: string[] = []
  for (const entry of candidates) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
          ? (entry as { id: string }).id
          : ''
    if (id.trim() && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function readProviderView(file: string): HostLlmProviderView | null {
  if (!existsSync(file)) return null
  const parsed = readJson(file)
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as {
    id?: unknown
    name?: unknown
    type?: unknown
    baseUrl?: unknown
    apiKey?: unknown
    enabled?: unknown
    requiresApiKey?: unknown
    models?: unknown
  }
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) return null
  if (record.enabled === false) return null
  if (typeof record.type !== 'string' || !record.type.trim()) return null
  if (typeof record.baseUrl !== 'string' || !record.baseUrl.trim()) return null
  if (record.requiresApiKey !== false && typeof record.apiKey !== 'string') return null

  const models: HostLlmModel[] = []
  if (Array.isArray(record.models)) {
    for (const entry of record.models) {
      if (!entry || typeof entry !== 'object') continue
      const model = entry as { id?: unknown; name?: unknown; enabled?: unknown }
      if (typeof model.id !== 'string' || !model.id.trim()) continue
      if (model.enabled === false) continue
      const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id.trim()
      if (!models.some((known) => known.id === model.id)) models.push({ id: model.id.trim(), name })
    }
  }
  if (models.length === 0) return null

  const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id
  return { id, name, models }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    return null
  }
}

/** 默认路由：第一个可用 provider 的第一个模型（与侧栏「当前模型」的兜底同序）。 */
export function hostDefaultSelection(providers: HostLlmProviderView[]): HostLlmSelection | null {
  const provider = providers[0]
  const model = provider?.models[0]
  return provider && model ? { provider: provider.id, model: model.id } : null
}

/**
 * 宿主侧真实现：读快照 + 走 Worker 的单发补全。
 *
 * `providerRole: 'global'` **不传** —— 那会让宿主的辅助路由设置（fallback / promptOptimizer）
 * 插队，插件点名要哪个模型就得是哪个。走显式分支时 Worker 自己从 `ProviderStore` 补齐
 * type / baseUrl / apiKey（我们不把密钥搬进插件进程，也不必自己拼 header）。
 */
export function createHostLlmDeps(): HostLlmDeps {
  return {
    providers: readHostProviders,
    complete: async (input) => {
      try {
        const result = await getNativeWorker().request<HostCompletionOutput>(
          'provider/complete',
          {
            provider: { providerId: input.provider, id: input.provider, model: input.model },
            model: input.model,
            requestKind: 'extension',
            systemPrompt: input.system,
            message: input.prompt,
            maxTokens: input.maxTokens
          },
          COMPLETION_TIMEOUT_MS
        )
        return result ?? { ok: false, error: 'worker 返回空结果' }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  }
}

/** adapter 上我们额外记的一笔：它当前持有哪几条路由（用于对账）。 */
export interface HostAdapterRegistration {
  routes: string[]
}

/**
 * 宿主 adapter：目录从快照读，HTTP 那一跳交给 `deps.complete`。
 * 鸭子类型不 `extends` vendor 的 `LlmAdapter`：那需要把 vendor 包当依赖 import 进宿主源码，
 * 而 vendor 是运行期才解析的（`dsh-platform` 的 resolve hook）。`LlmRuntime` 只按形状用
 * 这几个方法，探针已验证。
 */
export function createHostLlmAdapter(deps: HostLlmDeps): HostLlmRegistration {
  const registration: HostLlmRegistration = {
    routes: [],
    providerInfo: (provider: string) => ({
      id: provider,
      name: deps.providers().find((entry) => entry.id === provider)?.name ?? provider
    }),
    providerRetryPolicy: () => undefined,
    listModels: async (provider: string) =>
      (deps.providers().find((entry) => entry.id === provider)?.models ?? []).map((model) => ({
        provider,
        id: model.id,
        name: model.name
      })),
    resolveModel: async (provider: string, model: string) => resolveView(deps, provider, model),
    prepareCall: async (provider: string, model: string) => ({
      model: resolveView(deps, provider, model),
      stream: (options: HostLlmStreamOptions) => streamOnce(deps, options)
    }),
    stream: (options: HostLlmStreamOptions) => streamOnce(deps, options)
  }
  return registration
}

export type HostLlmRegistration = HostAdapterRegistration & {
  providerInfo: (provider: string) => { id: string; name: string }
  providerRetryPolicy: (provider: string) => undefined
  listModels: (provider: string) => Promise<{ provider: string; id: string; name: string }[]>
  resolveModel: (provider: string, model: string) => Promise<{ provider: string; id: string; name: string }>
  prepareCall: (
    provider: string,
    model: string,
    signal?: AbortSignal
  ) => Promise<{
    model: { provider: string; id: string; name: string }
    stream: (options: HostLlmStreamOptions) => AsyncIterable<HostStreamChunk>
  }>
  stream: (options: HostLlmStreamOptions) => AsyncIterable<HostStreamChunk>
}

function resolveView(deps: HostLlmDeps, provider: string, model: string): { provider: string; id: string; name: string } {
  const entry = deps.providers().find((candidate) => candidate.id === provider)
  const known = entry?.models.find((candidate) => candidate.id === model)
  return { provider, id: model, name: known?.name ?? model }
}

/** 把 dsh 的 messages 拍成一段纯文本。工具调用与图片都不假装，只留可读痕迹。 */
export function flattenMessages(messages: HostLlmMessage[] | undefined): string {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const parts: string[] = []
  for (const message of messages) {
    const body = flattenContent(message?.content)
    if (!body) continue
    const role = typeof message?.role === 'string' ? message.role : ''
    parts.push(role === 'assistant' ? `【助手】${body}` : body)
  }
  if (parts.length === 1) return parts[0]
  return parts.join('\n\n')
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as { type?: unknown; text?: unknown; name?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    else if (record.type === 'image') parts.push('[图片]')
    else if (record.type === 'file') parts.push('[附件]')
    else if (record.type === 'tool-call' && typeof record.name === 'string') parts.push(`[调用工具 ${record.name}]`)
  }
  return parts.join('\n').trim()
}

/**
 * 一次补全摊成 dsh 的 chunk 序列。
 *
 * `provider/complete` 是一次性返回的，所以这里只有「一个 text 块」：`block-start` →
 * 一整段 `text-delta` → `block-end` → `finish`。协议上完全合法（delta 的次数不承
 * 诺是逐字的），插件拼出来的文本与它自己流式收到的完全一致。
 */
async function* streamOnce(deps: HostLlmDeps, options: HostLlmStreamOptions): AsyncIterable<HostStreamChunk> {
  const index = 0
  const prompt = flattenMessages(options.messages)
  if (!prompt.trim()) {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: '空请求：没有可发送的文本', code: 'INVALID_REQUEST' } } }
    return
  }
  yield { type: 'block-start', index, blockType: 'text' }
  const result = await deps.complete({
    provider: options.provider,
    model: options.model,
    system: options.system,
    prompt,
    maxTokens: options.maxTokens
  })
  if (!result.ok || typeof result.text !== 'string') {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: result.error?.trim() || '模型调用失败', code: 'UNKNOWN' }
      }
    }
    return
  }
  yield { type: 'text-delta', index, text: result.text }
  yield { type: 'block-end', index, block: { type: 'text', text: result.text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
