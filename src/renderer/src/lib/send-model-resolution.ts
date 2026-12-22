/*
 * 发送轮次的模型解析 —— 唯一入口。
 *
 * 为什么单独成一个文件：这个函数原先长在 `hooks/use-chat-actions.ts` 里，而那个模块
 * 在顶层反向 import 了 `hooks/use-channel-auto-reply`（registerExternalChannelReply），
 * 于是「渠道自动回复」这条路径想复用统一解析就会形成模块环，只能自己再手写一遍兜底序。
 * S-167 的模型串台就是这么来的：投递轮跑全局模型，UI 显示的是会话绑定的模型，用户在
 * 项目会话下手切也切不回来（切回会话模型后，投递轮仍按全局模型 + 全局模型的思考档位
 * 发请求，个别上游直接报错）。
 *
 * 放到 lib 下之后，所有发送方（UI 发送 / cron / 外部投递 / 后台子 agent 唤醒 / 渠道
 * 自动回复）都能无环地走同一条解析。新增发送路径请复用这里，不要再自己拼兜底序。
 */

import { useProviderStore } from '@renderer/stores/provider-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useChannelStore } from '@renderer/stores/channel-store'
import { isPluginLlmProviderId } from '@renderer/stores/provider-plugin-directory'
import { resolveSessionModelSelection } from '@renderer/lib/session-model-resolution'

// Shared provider type used by the send paths (buildProviderPayload's input).
export type SendProvider = NonNullable<
  ReturnType<ReturnType<typeof useProviderStore.getState>['getActiveProvider']>
>

// Resolve the provider/model a send will actually use, mirroring exactly what
// the UI displays (ModelSwitcher / InputArea via resolveSessionModelSelection).
// Session-bound model switches used to update only the UI while sends kept
// reading the global provider store, so requests went out with the stale
// global model. Returns null when no usable provider/model exists.
//
// Two precedence details worth knowing before touching this (both verified
// against `session-model-resolution.ts`):
//
//   1. For a channel-bound session (`session.pluginId`) the real order is
//      **channel > session**, not the other way round —
//      `session-model-resolution.ts:89` is `channelProviderId ?? session.providerId`.
//      They only look equivalent because ModelSwitcher writes both when the
//      user picks a model (`ModelSwitcher/utils.ts:99-105`).
//   2. When a channel has a provider but no model, the old hand-rolled
//      fallbacks in the send paths fell through to the *global* active model.
//      This entry point instead takes that channel provider's default model
//      (`resolveProviderDefaultModelId`, :91) — the global active model may not
//      even exist in the channel provider's model list.
export function resolveSendModel(sessionId: string): { provider: SendProvider; modelId: string } | null {
  const resolution = resolveSendModelDetailed(sessionId)
  if (resolution.status !== 'ok') return null
  return { provider: resolution.provider, modelId: resolution.modelId }
}

export interface SendModelUnavailableInfo {
  providerId: string
  modelId: string
}

/**
 * T-702：会话绑定的插件 provider 目录里暂缺时，"没选模型"与"模型暂不可用"必须分开。
 * 复用 `resolveSendModel` 同一套解析逻辑，供 UI 在发送失败时提示用户。
 */
export function getSendModelUnavailableInfo(sessionId: string): SendModelUnavailableInfo | null {
  const resolution = resolveSendModelDetailed(sessionId)
  return resolution.status === 'plugin-unavailable' ? resolution.info : null
}

type SendModelResolution =
  | { status: 'ok'; provider: SendProvider; modelId: string }
  | { status: 'plugin-unavailable'; info: SendModelUnavailableInfo }
  | { status: 'none' }

function resolveSendModelDetailed(sessionId: string): SendModelResolution {
  const providerStore = useProviderStore.getState()
  const chatStore = useChatStore.getState()
  const settings = useSettingsStore.getState()
  const session = chatStore.sessions.find((s) => s.id === sessionId)
  const channel = session?.pluginId
    ? (useChannelStore.getState().channels.find((c) => c.id === session.pluginId) ?? null)
    : null
  const selection = resolveSessionModelSelection({
    session,
    providers: providerStore.providers,
    activeProviderId: providerStore.activeProviderId,
    activeModelId: providerStore.activeModelId,
    globalMode: settings.mainModelSelectionMode,
    channelProviderId: channel?.providerId,
    channelModelId: channel?.model
  })
  const resolvedProviderId = selection.providerId
  let resolvedModelId: string | null = selection.modelId
  let provider = resolvedProviderId
    ? (providerStore.providers.find((p) => p.id === resolvedProviderId) ?? null)
    : null
  if (!provider) {
    // T-702：会话绑定的是 `plugin-llm:` provider 而目录里暂缺时，绝不能静默换成
    // 全局激活 provider（那会让请求按另一家模型发出去）。直接判失败，由发送入口提示
    // 「模型暂不可用」；目录补刷后下一次解析自然恢复。其它 provider 保持原有回落。
    if (isPluginLlmProviderId(resolvedProviderId)) {
      return {
        status: 'plugin-unavailable',
        info: { providerId: resolvedProviderId, modelId: resolvedModelId ?? '' }
      }
    }
    provider = providerStore.getActiveProvider() ?? null
    // Fell back to the global provider — realign the model with it too
    resolvedModelId = null
  }
  if (!provider) return { status: 'none' }
  const modelId = resolvedModelId
    || providerStore.activeModelId
    || provider.defaultModel
    || provider.models.find((m) => m.enabled)?.id
  if (!modelId) return { status: 'none' }
  return { status: 'ok', provider, modelId }
}
