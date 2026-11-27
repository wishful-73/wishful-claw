/*
 * T-498 刀 2a：插件模型进入我们的主会话 —— sidecar 侧的三条方法。
 *
 * ## 为什么是三条而不是一条
 *
 * C# 与 sidecar 之间只有 request/response，没有推送通道（`AgentRuntimeReverseRequests.cs`）。
 * 所以「流式」拆成：`start` 起一条流 → `pull` 带 cursor 反复拉 → `cancel` 主动收手。
 * chunk 由 adapter 真流出来，顺序按 `index`，不是先攒全量再假装流式。
 *
 * ## 找 provider 归属
 *
 * 插件注册的 adapter 只活在它自己的容器里（`extension-js-runtime.ts` 每个扩展一个
 * `new Context()`）。所以「这个 provider 是谁提供的」只能按扩展扫，不能问单一处。
 *
 * 宿主自己那批（`ai-provider` 目录）必须排除：它们不该走这条通道 —— 走 C# 自己的
 * HTTP 链路才是对的。误走这里会多一层转发、多一处失败点。
 */

import { loadVendorModule } from './dsh-platform'
import { runtimeStates } from './extension-js-runtime'
import { readHostProviders } from './host-llm-service'
import {
  buildGenerateOptions,
  createPluginLlmStream,
  type PluginLlmMessageFactories,
  type PluginLlmRequest,
  type PluginLlmStreamHandle,
  type PluginLlmWireMessage
} from './plugin-llm-stream'

/** 流结束后保留多久（给调用方补拉最后一批；过时即释放，别让队列一直挂着）。 */
const STREAM_TTL_MS = 60_000

/**
 * 一次 `pull` 最长挂多久（T-519）。
 *
 * 取 1000ms 而不是更长：新 chunk 一到就醒，等待本身不引入延迟；它只决定
 * 「一直没字可吐时」C# 最多多久转一圈。取消靠反向请求的 CancellationToken 打断。
 */
const PULL_WAIT_MS = 1_000

interface LiveStream {
  handle: PluginLlmStreamHandle
  timer: ReturnType<typeof setTimeout> | null
}

const liveStreams = new Map<string, LiveStream>()
let nextStreamId = 0

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** wire 消息的宽松校验：形状不对就整条请求失败，不拿空历史糊过去。 */
function readMessages(value: unknown): PluginLlmWireMessage[] {
  if (!Array.isArray(value)) return []
  const out: PluginLlmWireMessage[] = []
  for (const item of value) {
    const record = asRecord(item)
    const role = readString(record, 'role')
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') {
      throw new Error(`消息角色不认：${role || '(空)'}`)
    }
    const calls = Array.isArray(record.toolCalls)
      ? record.toolCalls.map((call) => {
          const entry = asRecord(call)
          return {
            id: readString(entry, 'id'),
            name: readString(entry, 'name'),
            arguments: typeof entry.arguments === 'string' ? entry.arguments : ''
          }
        })
      : undefined
    out.push({
      role,
      ...(typeof record.text === 'string' ? { text: record.text } : {}),
      ...(calls && calls.length > 0 ? { toolCalls: calls } : {}),
      ...(typeof record.toolCallId === 'string' ? { toolCallId: record.toolCallId } : {}),
      ...(record.isError === true ? { isError: true } : {})
    })
  }
  return out
}

function readTools(value: unknown): PluginLlmRequest['tools'] {
  if (!Array.isArray(value)) return undefined
  const out: NonNullable<PluginLlmRequest['tools']> = []
  for (const item of value) {
    const record = asRecord(item)
    const name = readString(record, 'name')
    if (!name) continue
    out.push({
      name,
      description: readString(record, 'description'),
      parameters: asRecord(record.parameters)
    })
  }
  return out.length > 0 ? out : undefined
}

/** 消息工厂从 vendor 取一次就够（它们是无状态的纯函数）。 */
let factories: PluginLlmMessageFactories | null = null
async function messageFactories(): Promise<PluginLlmMessageFactories> {
  if (factories) return factories
  const mod = (await loadVendorModule('@deepseek-ai/dsh-llm')) as Record<string, unknown> | null
  const user = mod?.createUserMessage
  const assistant = mod?.createAssistantMessage
  const tool = mod?.createToolResultMessage
  if (typeof user !== 'function' || typeof assistant !== 'function' || typeof tool !== 'function') {
    throw new Error('vendor 的 dsh-llm 没导出消息工厂（createUserMessage 等）')
  }
  factories = {
    createUserMessage: user as PluginLlmMessageFactories['createUserMessage'],
    createAssistantMessage: assistant as PluginLlmMessageFactories['createAssistantMessage'],
    createToolResultMessage: tool as PluginLlmMessageFactories['createToolResultMessage']
  }
  return factories
}

/**
 * 找「提供这个 provider 的插件」。
 *
 * 返回 null 有三种真实原因，调用方要分开说，不能合并成一句「不可用」：
 * 宿主自己的 provider（不该走这条）/ 没有任何插件提供它 / 那个插件的容器已经没了。
 */
function findProviderOwner(provider: string): { extensionId: string; llm: NonNullable<(typeof runtimeStates extends Map<string, infer S> ? S : never)['llm']> } | null {
  const host = new Set(readHostProviders().map((item) => item.id))
  if (host.has(provider)) return null
  for (const state of runtimeStates.values()) {
    const llm = state.llm
    if (!llm) continue
    try {
      const listed = llm.listProviders()
      if (Array.isArray(listed) && listed.some((entry) => {
        const record = asRecord(entry)
        return readString(record, 'id') === provider
      })) {
        return { extensionId: state.id, llm }
      }
    } catch {
      // 容器坏了不该让整张表停下 —— 继续看下一个扩展。
      continue
    }
  }
  return null
}

function scheduleRelease(streamId: string, entry: LiveStream): void {
  if (entry.timer) return
  entry.timer = setTimeout(() => {
    entry.handle.dispose()
    liveStreams.delete(streamId)
  }, STREAM_TTL_MS)
  entry.timer.unref?.()
}

export const pluginLlmHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  /** 起一条流。返回首批 chunk 与 cursor —— 一般一轮对话是 3~5 次 pull 拉完。 */
  'plugin-llm/start': async (params) => {
    const record = asRecord(params)
    const provider = readString(record, 'provider')
    const model = readString(record, 'model')
    if (!provider) return { success: false, error: '缺 provider' }
    if (!model) return { success: false, error: '缺 model' }

    const host = readHostProviders()
    if (host.some((item) => item.id === provider)) {
      return {
        success: false,
        error: `provider "${provider}" 是宿主自己的，不该走插件通道（应走 C# 的 provider 链路）`
      }
    }

    const owner = findProviderOwner(provider)
    if (!owner) {
      return { success: false, error: `没有插件在提供 provider "${provider}"（可能已卸载或停用）` }
    }
    if (typeof owner.llm.prepareCall !== 'function') {
      return { success: false, error: `扩展 ${owner.extensionId} 的 llm 容器没有 prepareCall` }
    }

    let request: PluginLlmRequest
    try {
      request = {
        provider,
        model,
        messages: readMessages(record.messages),
        ...(readString(record, 'system') ? { system: readString(record, 'system') } : {}),
        ...(readTools(record.tools) ? { tools: readTools(record.tools) } : {}),
        ...(typeof record.temperature === 'number' ? { temperature: record.temperature } : {}),
        ...(typeof record.maxTokens === 'number' ? { maxTokens: record.maxTokens } : {})
      }
    } catch (error) {
      return { success: false, error: message(error) }
    }

    try {
      const built = buildGenerateOptions(request, await messageFactories())
      const prepared = (await owner.llm.prepareCall({
        provider,
        model,
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature })
      })) as { config?: Record<string, unknown>; stream?: (options: unknown) => unknown } | null
      if (!prepared || typeof prepared.stream !== 'function') {
        return { success: false, error: '插件 adapter 的 prepareCall 没返回可用的 stream' }
      }

      // T-516：「控制字段」一律以 `prepared.config` 为准，请求侧不许再掺一手。
      //
      // dsh 官方 `prepareCall` 返回的 `config` 是 resolvedConfig（已经吃过 adapter 默认值），
      // 而 `prepared.stream(options)` 用 `callConfigEquals` 逐字段比这 6 个键：
      //   provider / model / reasoningEffort / temperature / maxTokens / stop
      // 任何一项不等就抛 `prepared LLM call config changed before adapter dispatch`。
      //
      // 坑在展开语义上：`{ ...built, ...prepared.config }` 看上去是 config 赢，但**只对 config
      // 里真的存在的键有效**。请求带了 temperature:0.7 而 prepareCall 没传 temperature 时，
      // resolvedConfig 里根本没有 `temperature` 这个键 → 展开不会抹掉 built 的 0.7 → 判不等。
      // （老大 2026-11-27 14:18 的报错，就是这个。）
      //
      // 两道保险：① prepareCall 把请求的 temperature 一并提报；
      // ② 拼 stream options 时先把这 6 个键从 built 里剔干净，再铺 config。
      const CONTROL_KEYS = ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop']
      const payload: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(built as Record<string, unknown>)) {
        if (!CONTROL_KEYS.includes(key)) payload[key] = value
      }
      const iterate = prepared.stream({ ...payload, ...prepared.config }) as AsyncIterable<unknown>
      if (!iterate || typeof (iterate as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') {
        return { success: false, error: '插件 adapter 的 stream 不是异步迭代器' }
      }

      const streamId = `pllm-${(nextStreamId += 1)}`
      const handle = createPluginLlmStream(iterate)
      const entry: LiveStream = { handle, timer: null }
      liveStreams.set(streamId, entry)
      // 首批不等：刚起流，有就取、没就空着，让 C# 那边立刻开始拉。
      const first = await handle.pull(0, 0)
      if (first.finished) scheduleRelease(streamId, entry)
      return { success: true, streamId, ...first }
    } catch (error) {
      return { success: false, error: message(error) }
    }
  },

  /** 按 cursor 拉后面的 chunk。`finished` 之后仍可再拉一次（幂等），过 TTL 才释放。 */
  'plugin-llm/pull': async (params) => {
    const record = asRecord(params)
    const streamId = readString(record, 'streamId')
    if (!streamId) return { success: false, error: '缺 streamId' }
    const entry = liveStreams.get(streamId)
    if (!entry) return { success: false, error: `流 ${streamId} 已释放（超时或已取消）` }
    const cursor = typeof record.cursor === 'number' ? record.cursor : 0
    // T-519：空转回家。cursor 已追上末尾时最多挂 PULL_WAIT_MS，有 chunk 立刻醒。
    const result = await entry.handle.pull(cursor, PULL_WAIT_MS)
    if (result.finished) scheduleRelease(streamId, entry)
    return { success: true, streamId, ...result }
  },

  /** 主动收手（用户中断 / 会话被切走）。释放队列并让 adapter 停止产出。 */
  'plugin-llm/cancel': async (params) => {
    const record = asRecord(params)
    const streamId = readString(record, 'streamId')
    if (!streamId) return { success: false, error: '缺 streamId' }
    const entry = liveStreams.get(streamId)
    if (!entry) return { success: true, streamId, released: false }
    if (entry.timer) clearTimeout(entry.timer)
    entry.handle.dispose()
    liveStreams.delete(streamId)
    return { success: true, streamId, released: true }
  }
}
