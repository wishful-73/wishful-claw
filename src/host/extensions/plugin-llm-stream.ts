/*
 * T-498 刀 2a：把「插件提供的模型」真正跑起来的那一层纯逻辑。
 *
 * ## 为什么是「拉取式」
 *
 * C# 与 sidecar 之间只有 request/response（`agent/reverse-request` ⇄
 * `agent/reverse-response`），没有推送总线。要流式又不新造总线，就用「起一条流 → 带 cursor
 * 循环拉 → 拉到 finished」：chunk 仍然是 adapter 真流出来的顺序，只是消费节奏由 C# 决定。
 *
 * 这一层不碰 vendor、不碰 cordis：消息工厂由调用方注入（`PluginLlmMessageFactories`），
 * 单测能拿假工厂直接跑。
 *
 * ## 形状对照（唯一一份，改动请连着 C# 侧一起看）
 *
 * dsh `StreamChunk`（七种） → 我们的 chunk：`text-delta` / `reasoning-delta` /
 * `tool-call-delta` / `block-end` / `usage` / `finish` 原样带字段过去，`block-start` 只留
 * 类型与索引（C# 用它切块，不需要 blockType 之外的元数据）。
 */

/** 一条待发消息（C# 侧的会话历史拍平后的形状）。 */
export interface PluginLlmWireMessage {
  role: 'user' | 'assistant' | 'tool'
  text?: string
  /** assistant 消息里模型给出的工具调用（`arguments` 是模型产出的原始 JSON 字符串）。 */
  toolCalls?: { id: string; name: string; arguments: string }[]
  /** tool 消息回答的是哪一次调用。 */
  toolCallId?: string
  isError?: boolean
}

/** 一次 `plugin-llm` 起流请求。 */
export interface PluginLlmRequest {
  provider: string
  model: string
  system?: string
  messages: PluginLlmWireMessage[]
  tools?: { name: string; description: string; parameters: Record<string, unknown> }[]
  temperature?: number
  maxTokens?: number
}

/** 摊平后的一次流事件（`kind` 与原 chunk 同义，字段名保持下来）。 */
export type PluginLlmChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: unknown }
  | { type: 'usage'; usage: unknown }
  | { type: 'finish'; kind: string; error?: string }

/** vendor 那四个消息工厂（`createUserMessage` 等）。鸭子取用，测试可整条换掉。 */
export interface PluginLlmMessageFactories {
  createUserMessage: (input: { role?: 'user'; content: unknown[]; source: { kind: 'user' } }) => unknown
  createAssistantMessage: (input: {
    role?: 'assistant'
    content: unknown[]
    source: { provider: string; model: string }
  }) => unknown
  createToolResultMessage: (input: { callId: string; content: unknown[]; isError: boolean }) => unknown
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把一条 wire 消息转成 dsh 的 `RequestMessage`。认不出的角色直接抛，不静默丢历史。 */
function toRequestMessage(
  message: PluginLlmWireMessage,
  provider: string,
  model: string,
  factories: PluginLlmMessageFactories
): unknown {
  if (message.role === 'user') {
    const text = message.text ?? ''
    return factories.createUserMessage({
      content: text === '' ? [] : [{ type: 'text', text }],
      source: { kind: 'user' }
    })
  }
  if (message.role === 'assistant') {
    const content: unknown[] = []
    const text = message.text ?? ''
    if (text !== '') content.push({ type: 'text', text })
    for (const call of message.toolCalls ?? []) {
      content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
    }
    return factories.createAssistantMessage({ content, source: { provider, model } })
  }
  if (message.role === 'tool') {
    const callId = message.toolCallId ?? ''
    if (!callId) throw new Error('tool 消息缺 toolCallId（对不上是哪一次调用）')
    const text = message.text ?? ''
    return factories.createToolResultMessage({
      callId,
      content: text === '' ? [] : [{ type: 'text', text }],
      isError: message.isError === true
    })
  }
  throw new Error(`认不出的消息角色：${String((message as { role?: unknown }).role)}`)
}

/**
 * 组装 `GenerateOptions`。
 *
 * `system` 走请求级字段（与 dsh 的一次性调用同口径），不塞进 messages —— 会话历史里不该
 * 多出一条 system，那会让每一轮的前缀都变。
 */
export function buildGenerateOptions(
  input: PluginLlmRequest,
  factories: PluginLlmMessageFactories
): Record<string, unknown> {
  if (!input.provider) throw new Error('缺 provider')
  if (!input.model) throw new Error('缺 model')
  const options: Record<string, unknown> = {
    provider: input.provider,
    model: input.model,
    messages: input.messages.map((item) => toRequestMessage(item, input.provider, input.model, factories))
  }
  if (typeof input.system === 'string' && input.system !== '') options.system = input.system
  if (input.tools && input.tools.length > 0) {
    options.tools = input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }))
  }
  if (typeof input.temperature === 'number') options.temperature = input.temperature
  if (typeof input.maxTokens === 'number') options.maxTokens = input.maxTokens
  return options
}

/** 翻译一个 `StreamChunk`。认不出的类型返回 null（前向兼容，不炸整条流）。 */
export function translateChunk(raw: unknown): PluginLlmChunk | null {
  const chunk = raw as { type?: unknown } | null
  if (!chunk || typeof chunk.type !== 'string') return null
  const index = (raw as { index?: unknown }).index
  switch (chunk.type) {
    case 'block-start': {
      const blockType = (raw as { blockType?: unknown }).blockType
      return {
        type: 'block-start',
        index: typeof index === 'number' ? index : 0,
        blockType: typeof blockType === 'string' ? blockType : 'text'
      }
    }
    case 'text-delta': {
      const text = (raw as { text?: unknown }).text
      return typeof text === 'string'
        ? { type: 'text-delta', index: typeof index === 'number' ? index : 0, text }
        : null
    }
    case 'reasoning-delta': {
      const text = (raw as { text?: unknown }).text
      return typeof text === 'string'
        ? { type: 'reasoning-delta', index: typeof index === 'number' ? index : 0, text }
        : null
    }
    case 'tool-call-delta': {
      const record = raw as { id?: unknown; name?: unknown; argumentsDelta?: unknown }
      if (typeof record.id !== 'string') return null
      return {
        type: 'tool-call-delta',
        index: typeof index === 'number' ? index : 0,
        id: record.id,
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
        argumentsDelta: typeof record.argumentsDelta === 'string' ? record.argumentsDelta : ''
      }
    }
    case 'block-end': {
      return { type: 'block-end', index: typeof index === 'number' ? index : 0, block: (raw as { block?: unknown }).block }
    }
    case 'usage': {
      return { type: 'usage', usage: (raw as { usage?: unknown }).usage }
    }
    case 'finish': {
      const reason = (raw as { reason?: { kind?: unknown; error?: unknown } }).reason
      const kind = typeof reason?.kind === 'string' ? reason.kind : 'stop'
      const failure = reason?.error as { message?: unknown } | undefined
      const text = typeof failure?.message === 'string' ? failure.message : undefined
      return { type: 'finish', kind, ...(text ? { error: text } : {}) }
    }
    default:
      return null
  }
}

/** 一条可拉取的流。`cursor` 是「已经消费到第几个」，与数组下标同义。 */
export interface PluginLlmStreamHandle {
  /**
   * 读一批 chunk。
   *
   * T-519：`waitMs > 0` 时，若 `cursor` 已经追上末尾且流还没结束，**挂起到有新 chunk /
   * 流结束 / 超时**再返回。加入之前它是纯读，没数据立刻返回空 —— C# 侧的 `while(true)`
   * 于是一秒拉上百次（日志刷屏、空转吃 CPU）。等待放在这边，新 chunk 一到就醒，
   * 流式观感零损失（不是固定 1s 一跳）。
   */
  pull: (
    cursor: number,
    waitMs?: number
  ) => Promise<{
    chunks: PluginLlmChunk[]
    nextCursor: number
    finished: boolean
    /** 整条流的失败原因（流中途炸的那种；`finish` 里的 error 是模型侧报的）。 */
    error?: string
  }>
  dispose: () => void
}

/**
 * 起一条拉取式流。
 *
 * `iterate` 是 adapter 的 `stream()` 返回的异步迭代器（或任何 AsyncIterable）。构造函数
 * 立刻开始后台消费，`pull` 只读不推 —— 这样 C# 什么时候来拉都不会漏块。
 */
export function createPluginLlmStream(iterate: AsyncIterable<unknown>): PluginLlmStreamHandle {
  const chunks: PluginLlmChunk[] = []
  let finished = false
  let error: string | undefined
  let disposed = false
  /** 正在等新数据的 `pull`（T-519）。它们由 push / 结束 / dispose / 超时唤醒。 */
  const waiters = new Set<() => void>()

  const wakeAll = (): void => {
    if (waiters.size === 0) return
    for (const wake of [...waiters]) wake()
  }

  const consume = (async (): Promise<void> => {
    try {
      for await (const raw of iterate) {
        if (disposed) break
        const chunk = translateChunk(raw)
        if (chunk) {
          chunks.push(chunk)
          wakeAll()
        }
      }
    } catch (cause) {
      if (!disposed) error = message(cause)
    } finally {
      finished = true
      wakeAll()
    }
  })()

  return {
    pull: async (cursor, waitMs = 0) => {
      const from = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0
      if (waitMs > 0 && !finished && chunks.length <= from) {
        await new Promise<void>((resolve) => {
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const wake = (): void => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            waiters.delete(wake)
            resolve()
          }
          timer = setTimeout(wake, waitMs)
          timer.unref?.()
          waiters.add(wake)
        })
      }

      const at = Math.max(0, Math.min(from, chunks.length))
      return {
        chunks: chunks.slice(at),
        nextCursor: chunks.length,
        finished,
        ...(error === undefined ? {} : { error })
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      finished = true
      chunks.length = 0
      wakeAll()
      // 让 adapter 那边尽快收手：`return()` 会跑 `for await` 的 finally 分支。
      void consume.catch(() => undefined)
      const iterable = iterate as { return?: () => Promise<unknown> }
      void iterable.return?.().catch(() => undefined)
    }
  }
}
