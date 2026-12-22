/*
 * T-498 刀 2c：把「插件提供的模型」物化成我们自己的 provider 记录。
 *
 * 数据来源只有一个：宿主 `extension-js/llm-directory`（刀 1）。它对每个扩展容器里的
 * `ctx.llm` 调 `listProviders()` / `listModels()`，减掉宿主自己注册的那批之后原样吐出来。
 * 这里只做形状转换，**不改写、不补假字段**：
 *
 *   - 插件报了什么模型就有什么模型；`listModels()` 失败的 provider 照样出现，
 *     只是没有模型可选（`modelsError` 只留痕，见调用方）。
 *   - 凭据不在我们这边 —— 插件自己的设置页存 PAT，所以 `requiresApiKey: false`
 *     且 `apiKey` 恒空。强要一个 key 只会把配好的插件模型挡在选择器门外。
 *   - 记录恒为 `virtual`：它是运行时投影，不是用户资产。插件卸载 = 目录里没有它 =
 *     记录消失，不留在存储里冒充一家服务商。
 *
 * 不 import store，纯函数，可从 node 直接回归（见 `tests/provider-plugin-directory`）。
 */

import type { AIProvider, AIModelConfig } from '../../../shared/types/provider'

/** `extension-js/llm-directory` 的返回形状（sidecar 侧 `PluginLlmDirectory` 的镜像）。 */
export interface PluginLlmModelView {
  id: string
  name: string
  description?: string
  inputModalities?: string[]
  badge?: string
}

export interface PluginLlmProviderView {
  extensionId: string
  extensionName: string
  /** 路由名 —— 调用时原样交给 `plugin-llm/start` 的 `provider`。 */
  provider: string
  displayName: string
  models: PluginLlmModelView[]
  modelsError?: string
}

export interface PluginLlmDirectoryView {
  providers: PluginLlmProviderView[]
  failures?: { extensionId: string; error: string }[]
}

/** 插件 provider 记录的 id 前缀 —— 退出/卸载时按它整批摘掉，不必记住每一条。 */
export const PLUGIN_PROVIDER_ID_PREFIX = 'plugin-llm:'

/**
 * 按 id 判断某条引用是不是插件模型 provider。
 *
 * T-702：只看前缀、不要求当前 provider 目录里还有它 —— 插件投影是异步拉的，
 * 首屏暂缺不等于绑定失效，调用方据此选择「回显冗余 / 报暂不可用」而不是回落全局。
 */
export function isPluginLlmProviderId(providerId: string | null | undefined): providerId is string {
  return typeof providerId === 'string' && providerId.startsWith(PLUGIN_PROVIDER_ID_PREFIX)
}

/** 稳定 id：同一扩展的同一路由重建后仍是同一条记录，会话里选过的引用不会漂。 */
export function pluginProviderId(extensionId: string, provider: string): string {
  return `${PLUGIN_PROVIDER_ID_PREFIX}${extensionId}:${provider}`
}

/** 是不是插件投影。（`pluginProvider` 才是指路字段，`type` 只是给 C# 分发的。） */
export function isPluginProviderRecord(provider: AIProvider | null | undefined): boolean {
  return Boolean(provider?.pluginProvider)
}

/**
 * 插件模型 → 我们的模型档案。
 *
 * 只带真有的字段：`listModels()` 没给 `contextLength` 就不写（压缩窗口走 Worker 兜底），
 * 不拿一个猜出来的数冒充 —— 那会让压缩阈值看起来「配好了」，实际是假的。
 */
function toModelConfig(model: PluginLlmModelView): AIModelConfig {
  return {
    id: model.id,
    name: model.name || model.id,
    enabled: true,
    category: 'chat'
  }
}

/** 一个插件 provider → 一条 provider 记录。 */
export function createProviderFromPlugin(entry: PluginLlmProviderView): AIProvider {
  const models = entry.models.map(toModelConfig)
  const extensionName = entry.extensionName || entry.extensionId
  return {
    id: pluginProviderId(entry.extensionId, entry.provider),
    name: entry.displayName || entry.provider,
    type: 'plugin-llm',
    // 凭据在插件自己的设置里；这两个字段对 plugin-llm 没有意义，留空而不是编一个。
    apiKey: '',
    baseUrl: '',
    enabled: true,
    requiresApiKey: false,
    models,
    ...(models[0] ? { defaultModel: models[0].id } : {}),
    // 展示用副标题：让用户一眼看出「这家是哪个扩展给的」。
    tagline: extensionName,
    pluginProvider: entry.provider,
    pluginOwner: { extensionId: entry.extensionId, extensionName },
    createdAt: 0,
    virtual: true
  }
}

/** 整份目录 → provider 记录列表（顺序保持 sidecar 给的扩展顺序）。 */
export function materializePluginProviders(directory: PluginLlmDirectoryView): AIProvider[] {
  return directory.providers.map(createProviderFromPlugin)
}

/**
 * 把新目录并进现有 provider 列表。
 *
 * - 旧插件投影**整批摘掉**再放新的：插件卸载/停用后目录里没有它，就该消失，
 *   不能因为「上次见过」而留一条点不动、发不出的死条目。
 * - 其余记录（内置投影 / 用户自建）原样保留，顺序不变。
 */
export function mergePluginProviders(
  providers: AIProvider[],
  directory: PluginLlmDirectoryView
): AIProvider[] {
  const kept = providers.filter((provider) => !isPluginProviderRecord(provider))
  return [...kept, ...materializePluginProviders(directory)]
}
