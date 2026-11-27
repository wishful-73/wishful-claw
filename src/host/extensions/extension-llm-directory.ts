/*
 * T-498 刀 1：把**插件自己注册进 `LlmRuntime` 的 provider** 读出来。
 *
 * 为什么不能只问一处：
 *   `extension-js-runtime.ts` 给每个扩展 `new Context()`，`provideHostLlm` 把 vendor 的
 *   `LlmRuntime` 装进各自的容器 —— 于是「插件 A 注册的 adapter」只有 A 的 ctx 看得见，
 *   宿主的 provider 面（`ai-provider` 目录）根本不知道有这回事。要出目录，只能按扩展汇总。
 *
 * 口径（用户 11-25 15:19「市场怎么读我们就怎么读」）：
 *   这里只做读取和摊平，不改写、不伪造。`listProviders()` 给的元数据原样带出去；
 *   `listModels()` 失败只记 `modelsError` —— provider 照旧算存在，列不出模型是它自己的事。
 *
 * 宿主自己注册的那批（`ai-provider` 目录 + `host-llm-service` 的 adapter）要减掉：
 * 它们在每个容器的 `listProviders()` 里都会出现，不减就会把同一批 provider 数出 N 份，
 * 界面上变成「同一个 provider 有九个扩展都在提供」。
 */

/** 一个扩展容器里我们真正会用到的面（vendor 的类不 import，只鸭子取用）。 */
export interface LlmDirectoryRuntime {
  listProviders: () => unknown
  listModels?: (provider: string) => unknown
  /**
   * T-498 刀 2：起一次模型调用。返回 `{ model, config?, stream(options) }` ——
   * `stream()` 收的就是 `GenerateOptions`（见 `plugin-llm-stream.ts`）。
   */
  prepareCall?: (input: { provider: string; model: string; maxTokens?: number }) => Promise<unknown>
}

/** 一个扩展的读取源：它的 id / 显示名 / 容器里的 `llm`。 */
export interface LlmDirectorySource {
  extensionId: string
  name: string
  llm: LlmDirectoryRuntime
}

/** 摊平后的一个模型（字段与 dsh 的 model 元数据对齐，缺的原样缺）。 */
export interface PluginLlmModel {
  id: string
  name: string
  description?: string
  inputModalities?: string[]
  badge?: string
}

/** 摊平后的一个 provider —— 带上是哪个扩展提供的。 */
export interface PluginLlmProvider {
  extensionId: string
  extensionName: string
  /** 路由名（`stream()` / `listModels()` 收的就是它）。 */
  provider: string
  displayName: string
  models: PluginLlmModel[]
  /** `listModels()` 失败的原因。有值不代表 provider 不可用，只代表模型目录没读出来。 */
  modelsError?: string
}

export interface PluginLlmDirectory {
  providers: PluginLlmProvider[]
  /** 整个容器读不出来的扩展（`listProviders()` 抛了）。 */
  failures: { extensionId: string; error: string }[]
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return out.length > 0 ? out : undefined
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把 `listProviders()` 的一项摊成 `{ provider, displayName }`；读不出 id 就丢。 */
function readProvider(entry: unknown): { provider: string; displayName: string } | null {
  const record = entry as { id?: unknown; provider?: unknown; name?: unknown; displayName?: unknown } | null
  if (!record) return null
  const provider = text(record.id) || text(record.provider)
  if (!provider) return null
  // vendor 存的是 `{ id, name }`（`prepareRoutes()` 拍出来的形状），`displayName` 只是兼容
  return { provider, displayName: text(record.name) || text(record.displayName) || provider }
}

/** 把 `listModels()` 的一项摊成模型；`id` / `name` 必须真是一串非空字串（与上游校验同口径）。 */
function readModel(entry: unknown): PluginLlmModel | null {
  const record = entry as {
    id?: unknown
    name?: unknown
    description?: unknown
    inputModalities?: unknown
    badge?: unknown
  } | null
  if (!record) return null
  const id = text(record.id)
  if (!id) return null
  const description = text(record.description)
  const modalities = strings(record.inputModalities)
  const badge = text(record.badge)
  return {
    id,
    name: text(record.name) || id,
    ...(description ? { description } : {}),
    ...(modalities ? { inputModalities: modalities } : {}),
    ...(badge ? { badge } : {})
  }
}

/**
 * 汇总所有扩展容器里的插件 provider。
 *
 * `hostProviders` 是宿主自己注册的那批 provider id —— 减掉它们，剩下的才是插件提供的。
 * 同名 provider 由先注册的那个占位（上游 `registerAdapter` 本来就按路由唯一），
 * 这里只按扩展顺序去重，不去猜谁该赢。
 */
export async function collectPluginLlmDirectory(
  sources: LlmDirectorySource[],
  hostProviders: Iterable<string>
): Promise<PluginLlmDirectory> {
  const host = new Set(hostProviders)
  const seen = new Set<string>()
  const providers: PluginLlmProvider[] = []
  const failures: { extensionId: string; error: string }[] = []

  for (const source of sources) {
    let listed: unknown
    try {
      listed = source.llm.listProviders()
    } catch (error) {
      failures.push({ extensionId: source.extensionId, error: message(error) })
      continue
    }
    if (!Array.isArray(listed)) continue

    for (const entry of listed) {
      const read = readProvider(entry)
      if (!read || host.has(read.provider) || seen.has(read.provider)) continue
      seen.add(read.provider)

      const provider: PluginLlmProvider = {
        extensionId: source.extensionId,
        extensionName: source.name,
        provider: read.provider,
        displayName: read.displayName,
        models: []
      }
      if (typeof source.llm.listModels === 'function') {
        try {
          const models = await source.llm.listModels(read.provider)
          if (Array.isArray(models)) {
            provider.models = models
              .map(readModel)
              .filter((model): model is PluginLlmModel => model !== null)
          }
        } catch (error) {
          provider.modelsError = message(error)
        }
      }
      providers.push(provider)
    }
  }

  return { providers, failures }
}
