/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import type { AIModelConfig, AIProvider } from '@renderer/lib/api/types'
import type { Session, SessionModelSelectionMode } from '@renderer/stores/chat-store'
import type { MainModelSelectionMode } from '@renderer/stores/settings-store'
import { isPluginLlmProviderId } from '@renderer/stores/provider-plugin-directory'

export type ResolvedSessionModelSource = 'plugin' | 'session' | 'global'

export interface ResolvedSessionModelSelection {
  mode: SessionModelSelectionMode
  effectiveMode: 'auto' | 'manual'
  source: ResolvedSessionModelSource
  providerId: string | null
  modelId: string | null
  provider: AIProvider | null
  model: AIModelConfig | null
  isAutoModeActive: boolean
  isSessionBound: boolean
}

export function normalizeSessionModelSelectionMode(
  value?: string | null,
  providerId?: string | null,
  modelId?: string | null
): SessionModelSelectionMode {
  if (providerId && modelId && value !== 'auto') return 'manual'
  if (value === 'inherit' || value === 'auto' || value === 'manual') return value
  return 'inherit'
}

export function resolveProviderDefaultModelId(
  providers: AIProvider[],
  providerId: string | null | undefined
): string | null {
  if (!providerId) return null
  const provider = providers.find((item) => item.id === providerId)
  if (!provider) return null
  if (provider.defaultModel) {
    const model = provider.models.find((item) => item.id === provider.defaultModel)
    if (model) return model.id
  }
  const enabledChatModels = provider.models.filter(
    (model) => model.enabled && (!model.category || model.category === 'chat')
  )
  if (enabledChatModels.length > 0) return enabledChatModels[0].id
  const enabledModels = provider.models.filter((model) => model.enabled)
  return enabledModels[0]?.id ?? provider.models[0]?.id ?? null
}

function resolveProviderAndModel(
  providers: AIProvider[],
  providerId: string | null,
  modelId: string | null
): Pick<ResolvedSessionModelSelection, 'provider' | 'model'> {
  const provider = providerId ? (providers.find((item) => item.id === providerId) ?? null) : null
  const model =
    provider && modelId ? (provider.models.find((item) => item.id === modelId) ?? null) : null
  return { provider, model }
}

export function resolveSessionModelSelection({
  session,
  providers,
  activeProviderId,
  activeModelId,
  globalMode,
  channelProviderId,
  channelModelId
}: {
  session?: Pick<Session, 'pluginId' | 'providerId' | 'modelId' | 'modelSelectionMode'> | null
  providers: AIProvider[]
  activeProviderId: string | null
  activeModelId: string
  globalMode: MainModelSelectionMode
  channelProviderId?: string | null
  channelModelId?: string | null
}): ResolvedSessionModelSelection {
  const mode = normalizeSessionModelSelectionMode(
    session?.modelSelectionMode,
    session?.providerId,
    session?.modelId
  )

  const pluginProviderId = channelProviderId ?? session?.providerId ?? null
  const pluginModelId =
    channelModelId ?? session?.modelId ?? resolveProviderDefaultModelId(providers, pluginProviderId)
  if (session?.pluginId && pluginProviderId && pluginModelId) {
    const { provider, model } = resolveProviderAndModel(providers, pluginProviderId, pluginModelId)
    return {
      mode: 'manual',
      effectiveMode: 'manual',
      source: 'plugin',
      providerId: pluginProviderId,
      modelId: pluginModelId,
      provider,
      model,
      isAutoModeActive: false,
      isSessionBound: true
    }
  }

  if (!session?.pluginId && mode === 'manual' && session?.providerId && session.modelId) {
    const { provider, model } = resolveProviderAndModel(
      providers,
      session.providerId,
      session.modelId
    )
    // T-145（旧实现 S-318 刀 3）：会话绑定的服务商可能已被移除（公开面剔除 preset 的记录不进列表）。
    // 不回落的话这条会话每次发消息都拿不到 provider，模型选择器也只显示空名。
    if (provider && model) {
      return {
        mode,
        effectiveMode: 'manual',
        source: 'session',
        providerId: session.providerId,
        modelId: session.modelId,
        provider,
        model,
        isAutoModeActive: false,
        isSessionBound: true
      }
    }
    // T-702：会话绑定的是插件 provider（`plugin-llm:`）时，插件目录是异步拉的 ——
    // 首屏目录未到不等于绑定失效。照原样返回会话绑定（provider/model 暂缺），
    // 让界面继续显示会话选中的模型 id，而不是回落全局激活模型（串台）。
    // 非插件 provider 保持 T-145 的回落全局行为。
    if (isPluginLlmProviderId(session.providerId)) {
      return {
        mode,
        effectiveMode: 'manual',
        source: 'session',
        providerId: session.providerId,
        modelId: session.modelId,
        provider: null,
        model: null,
        isAutoModeActive: false,
        isSessionBound: true
      }
    }
    const fallback = resolveProviderAndModel(providers, activeProviderId, activeModelId)
    return {
      mode,
      effectiveMode: 'manual',
      source: 'global',
      providerId: activeProviderId,
      modelId: activeModelId || null,
      provider: fallback.provider,
      model: fallback.model,
      isAutoModeActive: false,
      isSessionBound: false
    }
  }

  if (!session?.pluginId && mode === 'auto') {
    // `auto` means "let a quota failure hand this session over to another provider",
    // not "follow the global selection all the time". So a usable session binding wins:
    // it is either what the user picked before switching to auto, or what a previous
    // handover wrote. Only a session with no binding yet — a fresh one switched straight
    // to auto — falls back to the global selection.
    //
    // This is also what makes a handover stick: writing the target onto the session is
    // enough for the next ordinary message to use it. It used to be carried in a
    // separate per-session table that auto mode consulted first, which is why writing
    // the session alone looked like it did nothing.
    const boundProviderId = session?.providerId ?? null
    const boundModelId = session?.modelId ?? null
    if (boundProviderId && boundModelId) {
      const bound = resolveProviderAndModel(providers, boundProviderId, boundModelId)
      if (bound.provider && bound.model) {
        return {
          mode,
          effectiveMode: 'auto',
          source: 'session',
          providerId: boundProviderId,
          modelId: boundModelId,
          provider: bound.provider,
          model: bound.model,
          isAutoModeActive: true,
          isSessionBound: true
        }
      }
      // T-702：同 manual 分支 —— 插件 provider 目录暂缺时保留会话绑定回显，不回落全局。
      if (isPluginLlmProviderId(boundProviderId)) {
        return {
          mode,
          effectiveMode: 'auto',
          source: 'session',
          providerId: boundProviderId,
          modelId: boundModelId,
          provider: null,
          model: null,
          isAutoModeActive: true,
          isSessionBound: true
        }
      }
    }

    const { provider, model } = resolveProviderAndModel(providers, activeProviderId, activeModelId)
    return {
      mode,
      effectiveMode: 'auto',
      source: 'session',
      providerId: activeProviderId,
      modelId: activeModelId || null,
      provider,
      model,
      isAutoModeActive: true,
      isSessionBound: false
    }
  }

  const inheritedAuto = globalMode === 'auto'
  const { provider, model } = resolveProviderAndModel(providers, activeProviderId, activeModelId)
  return {
    mode: 'inherit',
    effectiveMode: inheritedAuto ? 'auto' : 'manual',
    source: 'global',
    providerId: activeProviderId,
    modelId: activeModelId || null,
    provider,
    model,
    isAutoModeActive: inheritedAuto,
    isSessionBound: false
  }
}
