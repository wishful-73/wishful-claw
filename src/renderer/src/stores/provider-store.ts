import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { AIProvider, AIModelConfig, ProviderType } from '../../../shared/types/provider'
import { aiProviderStorage } from '@renderer/lib/ipc/ai-provider-storage'
import {
  enrichDiscoveredModel,
  createCustomProvider,
  ensureBuiltinPresets,
  materializeRecord,
  resetProviderToPreset,
  STORAGE_KEY,
  type ProviderState
} from './provider-store-helpers'
import {
  toManagedModelConfig,
  cloneManagedModelConfig,
  sortManagedModels,
  collectBuiltinManagedModels,
  mergeManagedModelMissingFields,
  normalizeModelKey
} from './managed-models'
// T-260（旧实现 S-359）：挑选判据一律走 provider-materialization.ts 的纯函数。
// 该文件不 import 任何 store，所以这里不会形成环。
import { pickActiveProvider, pickDefaultModel } from './provider-materialization'
import { mergePluginProviders } from './provider-plugin-directory'

export const useProviderStore = create<ProviderState>()(
  persist(
    (set, get) => ({
      providers: [],
      activeProviderId: null,
      activeModelId: '',
      activeFastProviderId: null,
      activeFastModelId: '',
      defaultModel: null,

      // ── Managed models (global model library) ──
      managedModels: [],
      managedModelTombstones: [],

      getActiveProvider: () => {
        const { providers, activeProviderId } = get()
        if (!activeProviderId) return providers[0] ?? null
        const found = providers.find((p) => p.id === activeProviderId)
        if (found) return found
        // S-318：activeProviderId 可能指向已被剔除的记录（preset 在公开面移除）。
        // 直接返回 null 会让所有 inherit 会话连消息都发不出去，所以落一手。
        //
        // T-260（旧实现 S-359）：兜底必须走 `pickActiveProvider`（已启用 + 能认证 +
        // 有启用模型）。旧的 `requiresApiKey === false || !!apiKey` 不看 `enabled`，
        // 会把未启用的 ollama 当成兜底。返回 null 是可接受的 —— 输入框横幅会引导
        // 用户去配置，比「静默选中一家用不了的」好。
        return pickActiveProvider(providers)
      },

      getProviderById: (id) => get().providers.find((p) => p.id === id) ?? null,

      addCustomProvider: (name, type, baseUrl, apiKey, homepage) => {
        const provider = createCustomProvider(name, type, baseUrl, apiKey, homepage)
        set((state) => ({
          providers: [...state.providers, provider],
          activeProviderId: state.activeProviderId ?? provider.id
        }))
        return provider
      },

      updateProvider: (id, updates) => {
        set((state) => ({
          providers: state.providers.map((p) =>
            p.id === id ? materializeRecord({ ...p, ...updates }) : p
          )
        }))
      },

      deleteProvider: (id) => {
        set((state) => {
          // R-9.6: a builtin is never removed from the list. "Delete" on a builtin
          // restores its factory defaults — i.e. replaces it with a fresh projection
          // of its preset, so the entry stays visible with default settings.
          const target = state.providers.find((p) => p.id === id)
          if (target) {
            // R-9.C.8: the reset keeps the record's id, so sessions / plugins / cron
            // tasks pointing at it keep resolving.
            const reset = resetProviderToPreset(target)
            if (reset) {
              return { providers: state.providers.map((p) => (p.id === id ? reset : p)) }
            }
          }
          const providers = state.providers.filter((p) => p.id !== id)
          let activeProviderId =
            state.activeProviderId === id
              ? (providers[0]?.id ?? null)
              : state.activeProviderId
          // Bug fix: when the deleted provider was active, fall back to an
          // auth-ready provider first so the composer doesn't show a stale
          // "no API key" banner while a fully configured provider exists.
          //
          // T-260（旧实现 S-359）：判据收敛到 `pickActiveProvider` —— 已启用 + 能认证
          // + 有启用模型。旧的 `requiresApiKey === false || !!apiKey` 不看 `enabled`，
          // 删掉激活项后会落到一家用户根本没启用的服务商上。
          if (state.activeProviderId === id && providers.length > 0) {
            const usable = pickActiveProvider(providers)
            if (usable) activeProviderId = usable.id
          }
          // Keep activeModelId valid for the new active provider.
          let activeModelId = state.activeModelId
          const nextActive = providers.find((p) => p.id === activeProviderId)
          if (nextActive && !nextActive.models.some((m) => m.id === activeModelId && m.enabled)) {
            // T-260：同样只从已启用模型里挑，不再有 `models[0]` 兜底。
            activeModelId = pickDefaultModel(nextActive)?.id ?? ''
          }
          return { providers, activeProviderId, activeModelId }
        })
      },

      setActiveProvider: (id) => set({ activeProviderId: id }),

      setActiveModel: (modelId) => set({ activeModelId: modelId }),

      // T-498 刀 2c：插件投影整批重建。旧投影先摘掉再放新的，插件卸载/停用后
      // 目录里没有它，记录就该消失 —— 不能因为「上次见过」留一条点不动的死条目。
      syncPluginProviders: (directory) =>
        set((state) => ({ providers: mergePluginProviders(state.providers, directory) })),

      setActiveFastProvider: (id) => set({ activeFastProviderId: id }),

      setActiveFastModel: (modelId) => set({ activeFastModelId: modelId }),

      getFastProviderConfig: () => {
        const { activeFastProviderId, activeFastModelId, providers } = get()
        if (!activeFastProviderId) return null
        const provider = providers.find((p) => p.id === activeFastProviderId)
        if (!provider) return null
        return { providerId: activeFastProviderId, model: activeFastModelId || provider.defaultModel || '' }
      },
      activeSpeechProviderId: null,
      activeSpeechModelId: '',
      getProviderConfigById: (id: string, _modelId?: string) => get().providers.find((p) => p.id === id) ?? null,
      getActiveModelConfig: () => {
        const { providers, activeProviderId, activeModelId } = get()
        const provider = providers.find((p) => p.id === activeProviderId)
        if (!provider) return null
        const model = provider.models?.find((m) => m.id === activeModelId)
        return model ?? null
      },
      getEffectiveMaxTokens: (userDefault?: number | null, _modelId?: string) => {
        return userDefault ?? 4096
      },
      getCompressionProviderConfig: () => {
        const { activeFastProviderId, activeFastModelId } = get()
        if (!activeFastProviderId) return null
        return { providerId: activeFastProviderId, model: activeFastModelId }
      },
      getTranslationProviderConfig: () => {
        const { activeTranslationProviderId, activeTranslationModelId } = get()
        if (!activeTranslationProviderId) return null
        return { providerId: activeTranslationProviderId, model: activeTranslationModelId }
      },
      activeImageProviderId: null,
      activeImageModelId: '',
      activeTranslationProviderId: null,
      activeTranslationModelId: '',
      getSpeechProviderConfig: () => {
        const { activeSpeechProviderId, activeSpeechModelId } = get()
        if (!activeSpeechProviderId) return null
        return { providerId: activeSpeechProviderId, model: activeSpeechModelId }
      },

      setDefaultModel: (modelId) => set({ defaultModel: modelId }),

      addModel: (providerId, model) => {
        set((state) => ({
          providers: state.providers.map((p) =>
            p.id === providerId
              ? materializeRecord({ ...p, models: [...p.models, model] })
              : p
          )
        }))
      },

      updateModel: (providerId, modelId, updates) => {
        set((state) => ({
          providers: state.providers.map((p) =>
            p.id === providerId
              ? materializeRecord({
                  ...p,
                  models: p.models.map((m) =>
                    m.id === modelId ? { ...m, ...updates } : m
                  )
                })
              : p
          )
        }))
      },

      deleteModel: (providerId, modelId) => {
        set((state) => ({
          providers: state.providers.map((p) =>
            p.id === providerId
              ? materializeRecord({ ...p, models: p.models.filter((m) => m.id !== modelId) })
              : p
          )
        }))
      },

      setModels: (providerId, models) => {
        set((state) => ({
          providers: state.providers.map((p) => {
            if (p.id !== providerId) return p
            // Preserve user customizations for existing models (thinkingConfig, enabled, etc.)
            // while enriching newly discovered models with builtin metadata
            const existingById = new Map(p.models.map((m) => [m.id, m]))
            const merged = models.map((m) => {
              const existing = existingById.get(m.id)
              if (existing) {
                // Merge thinkingConfig: use the enriched/builtin config as the base
                // (so bodyParams/disabledBodyParams stay in sync with preset updates),
                // then fill in user-only fields (reasoningEffortLevels, defaultReasoningEffort)
                // that the enriched version may not carry.
                const mergedThinking = existing.thinkingConfig
                  ? { ...existing.thinkingConfig, ...m.thinkingConfig }
                  : m.thinkingConfig
                return { ...existing, ...m, thinkingConfig: mergedThinking }
              }
              // New model — enrich with builtin metadata
              return enrichDiscoveredModel(m)
            })
            return materializeRecord({ ...p, models: merged })
          })
        }))
      },

      testConnection: async (provider, modelId) => {
        return window.api.workerRequest('provider/test', {
          type: provider.type,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          builtinId: provider.builtinId,
          modelId
        })
      },

      fetchModels: async (provider) => {
        const result = await window.api.workerRequest<{ ok: boolean; models?: AIModelConfig[]; error?: string }>(
          'provider/fetch-models',
          {
            type: provider.type,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            builtinId: provider.builtinId
          }
        )
        if (!result.ok) {
          throw new Error(result.error ?? 'Failed to fetch models')
        }
        // Enrich discovered models with builtin metadata (thinkingConfig, icon, pricing, etc.)
        return (result.models ?? []).map(enrichDiscoveredModel)
      },

      // ── Managed model methods ──
      addManagedModel: (model) =>
        set((state) => {
          const nextModel = toManagedModelConfig(model)
          const managedModels = sortManagedModels([
            ...state.managedModels.filter((item) => item.normalizedKey !== nextModel.normalizedKey),
            nextModel
          ])
          return {
            managedModels,
            managedModelTombstones: state.managedModelTombstones.filter(
              (item) => item !== nextModel.normalizedKey
            )
          }
        }),

      updateManagedModel: (modelId, model) =>
        set((state) => {
          const previousKey = normalizeModelKey(modelId)
          const nextModel = toManagedModelConfig(model)
          const managedModels = sortManagedModels([
            ...state.managedModels.filter(
              (item) =>
                item.normalizedKey !== previousKey && item.normalizedKey !== nextModel.normalizedKey
            ),
            nextModel
          ])
          const tombstones = new Set(state.managedModelTombstones)
          tombstones.delete(nextModel.normalizedKey)
          if (previousKey !== nextModel.normalizedKey) {
            tombstones.add(previousKey)
          }
          return {
            managedModels,
            managedModelTombstones: Array.from(tombstones)
          }
        }),

      removeManagedModel: (modelId) =>
        set((state) => {
          const modelKey = normalizeModelKey(modelId)
          const managedModels = state.managedModels.filter(
            (model) => model.normalizedKey !== modelKey
          )
          if (managedModels.length === state.managedModels.length) {
            return state
          }
          const tombstones = new Set(state.managedModelTombstones)
          tombstones.add(modelKey)
          return {
            managedModels,
            managedModelTombstones: Array.from(tombstones)
          }
        }),

      resetModelConfigurationToDefaults: () =>
        set(() => ({
          managedModels: sortManagedModels(collectBuiltinManagedModels()),
          managedModelTombstones: []
        })),

      getManagedModelById: (modelId) => {
        const modelKey = normalizeModelKey(modelId)
        return get().managedModels.find((model) => model.normalizedKey === modelKey) ?? null
      }
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => aiProviderStorage),
      partialize: (state) => ({
        // R-9: virtual records are runtime projections of a preset — never persist them.
        providers: state.providers.filter((p) => !p.virtual),
        managedModels: state.managedModels,
        managedModelTombstones: state.managedModelTombstones,
        activeProviderId: state.activeProviderId,
        activeModelId: state.activeModelId,
        activeFastProviderId: state.activeFastProviderId,
        activeFastModelId: state.activeFastModelId,
        defaultModel: state.defaultModel
      }),
      onRehydrateStorage: () => (state) => {
        // After hydration, ensure all builtin presets exist
        if (state) {
          ensureBuiltinPresets()
          syncManagedModelsWithBuiltins()
        }
      }
    }
  )
)

// ── Sync managed models with builtin presets ──

function syncManagedModelsWithBuiltins(): void {
  const state = useProviderStore.getState()
  const builtinModels = collectBuiltinManagedModels()
  if (builtinModels.length === 0) return

  const tombstones = new Set(state.managedModelTombstones)
  const managedModels = state.managedModels.map((model) => cloneManagedModelConfig(model))
  const managedIndexes = new Map(
    managedModels.map((model, index) => [model.normalizedKey, index] as const)
  )
  let changed = false

  for (const builtinModel of builtinModels) {
    if (tombstones.has(builtinModel.normalizedKey)) {
      continue
    }

    const existingIndex = managedIndexes.get(builtinModel.normalizedKey)
    if (existingIndex === undefined) {
      managedIndexes.set(builtinModel.normalizedKey, managedModels.length)
      managedModels.push(cloneManagedModelConfig(builtinModel))
      changed = true
      continue
    }

    const result = mergeManagedModelMissingFields(managedModels[existingIndex], builtinModel)
    if (result.changed) {
      managedModels[existingIndex] = result.model
      changed = true
    }
  }

  if (changed) {
    useProviderStore.setState({ managedModels: sortManagedModels(managedModels) })
  }
}

// ── Helper functions (from WishfulClaw, simplified) ──

export function modelSupportsVision(
  model: AIModelConfig | null | undefined,
  providerType?: ProviderType
): boolean {
  if (!model) return providerType === 'openai-images'
  const requestType = model.type ?? providerType
  return Boolean(
    model.supportsVision || model.category === 'image' || requestType === 'openai-images'
  )
}

export function isProviderAuthReady(provider: AIProvider | null | undefined): boolean {
  if (!provider) return false
  const authMode = provider.authMode ?? 'apiKey'
  if (authMode === 'apiKey') {
    return provider.requiresApiKey === false || provider.apiKey.trim().length > 0
  }
  // S-229: 投影补上 `authMode` 之后，OAuth 服务商才会真的带着 `authMode: 'oauth'` 走这里。
  // 判据与授权页一致：有任一账号的 accessToken 即可用。
  // T-298：本仓恢复这条分支 —— T-213 曾跟随旧实现把它改成恒 `false`，那是公开面
  // 下线 OAuth 的配套；私有仓保留 OAuth，恒 `false` 会让登录过的服务商在模型选择器里消失。
  if (authMode === 'oauth') {
    return Boolean(provider.oauth?.accessToken) || (provider.oauthAccounts?.length ?? 0) > 0
  }
  // channel 走渠道凭据，不参与模型选择判定。
  return false
}

export function isProviderAvailableForModelSelection(
  provider: AIProvider | null | undefined
): boolean {
  if (!provider?.enabled) return false
  return isProviderAuthReady(provider)
}

export function modelSupportsBuiltinSearch(
  model: AIModelConfig | null | undefined,
  providerType?: ProviderType
): boolean {
  if (!model) return false
  const requestType = model.type ?? providerType
  return (
    (requestType === 'anthropic' || requestType === 'openai-responses') &&
    model.supportsBuiltinSearch === true
  )
}

export function modelSupportsResponsesWebsocket(
  model: AIModelConfig | null | undefined,
  providerType?: ProviderType
): boolean {
  if (!model) return false
  const requestType = model.type ?? providerType
  return requestType === 'openai-responses' && model.supportsWebsocket === true
}

export function modelSupportsResponsesImageGeneration(
  model: AIModelConfig | null | undefined,
  providerType?: ProviderType
): boolean {
  if (!model) return false
  const requestType = model.type ?? providerType
  return requestType === 'openai-responses' && model.supportsImageGeneration === true
}

/**
 * Initialize provider store — call once on app startup.
 * Ensures builtin presets exist even before hydration completes.
 */
export function initProviderStore(): void {
  // If store hasn't hydrated yet, ensure builtins after hydration
  if (!useProviderStore.persist.hasHydrated()) {
    useProviderStore.persist.onFinishHydration(() => {
      ensureBuiltinPresets()
    })
  } else {
    ensureBuiltinPresets()
  }
}
