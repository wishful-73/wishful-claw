import type { AIProvider, AIModelConfig, BuiltinProviderPreset } from '../../../shared/types/provider'
import { builtinProviderPresets } from './providers'

/**
 * S-229: deep-copy a plain-data subtree so a projected record never shares a mutable
 * object with the shared preset module. `structuredClone` is deliberately avoided —
 * presets are imported by plain-node tests and may carry non-cloneable values.
 */
function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clonePlain(item)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = clonePlain(item)
    return out as T
  }
  return value
}

/**
 * S-229: protocol fields the projection used to drop.
 *
 * `userAgent` and `requestOverrides` carry the headers an endpoint rejects requests
 * without; `channelConfig` decides whether channel auth can run. Records written
 * before R-9 kept them because they were persisted whole; projections only started
 * dropping them when R-9 replaced the whole record with this function's return value.
 *
 * 这份清单是**唯一来源**：投影与「已物化记录补缺」都读它，免得两处手抄字段名漂移。
 */
/**
 * S-229: protocol fields the projection used to drop.
 *
 * They are what makes an account-based provider work at all: `authMode` + `oauthConfig`
 * decide whether the provider shows up in「授权 AI 服务商」and whether sign-in / token
 * refresh can run, while `userAgent` and `requestOverrides` carry the headers the
 * endpoint rejects requests without (WorkBuddy answers 10085). Records written before
 * R-9 kept them because they were persisted whole; projections only started dropping
 * them when R-9 replaced the whole record with this function's return value.
 *
 * 这份清单是**唯一来源**：投影与「已物化记录补缺」都读它，免得两处手抄字段名漂移。
 */
function protocolFieldsOf(preset: BuiltinProviderPreset): Partial<AIProvider> {
  return {
    ...(preset.authMode !== undefined ? { authMode: preset.authMode } : {}),
    // T-298：恢复。T-213 跟随主仓 S-318 把这一行删了 —— 删掉的后果不是「少的是一份端点
    // 配置」，而是 `ProviderAuthPanel` 的 `isServerPollProvider` 判 `oauthConfig.flowType`，
    // 投影不带 oauthConfig ⇒ 判据恒 false ⇒ **授权页永远空列表**（恢复 preset 注册也救不回来）。
    ...(preset.oauthConfig ? { oauthConfig: clonePlain(preset.oauthConfig) } : {}),
    ...(preset.channelConfig ? { channelConfig: clonePlain(preset.channelConfig) } : {}),
    ...(preset.userAgent !== undefined ? { userAgent: preset.userAgent } : {}),
    ...(preset.useSystemProxy !== undefined ? { useSystemProxy: preset.useSystemProxy } : {}),
    ...(preset.requestOverrides ? { requestOverrides: clonePlain(preset.requestOverrides) } : {}),
    ...(preset.instructionsPrompt !== undefined ? { instructionsPrompt: preset.instructionsPrompt } : {}),
    // T-298：恢复（同上，T-213 删）。
    ...(preset.ui ? { ui: clonePlain(preset.ui) } : {}),
    ...(preset.websocketUrl !== undefined ? { websocketUrl: preset.websocketUrl } : {}),
    ...(preset.websocketMode !== undefined ? { websocketMode: preset.websocketMode } : {})
  }
}

/**
 * R-9 builtin provider materialization.
 *
 * Builtin providers are projected from their preset at runtime and marked `virtual`.
 * A virtual record is never persisted; the moment the user changes something the flag
 * is dropped and it becomes a real record. The default is "real", so records written
 * before R-9 need no migration and no user data is ever rewritten.
 *
 * Kept free of store imports on purpose so the rules can be regression-tested
 * from plain node (see `tests/provider-presets`).
 */

export function createProviderFromPreset(preset: BuiltinProviderPreset): AIProvider {
  return {
    // R-9: builtin providers carry their stable preset id, so references survive
    // across devices and reinstalls. Only custom providers get a random nanoid.
    id: preset.builtinId,
    name: preset.name,
    type: preset.type,
    apiKey: '',
    baseUrl: preset.defaultBaseUrl,
    homepage: preset.homepage,
    enabled: preset.defaultEnabled ?? false,
    models: preset.defaultModels.map(m => ({ ...m })),
    builtinId: preset.builtinId,
    presetVersion: preset.version,
    createdAt: Date.now(),
    requiresApiKey: preset.requiresApiKey ?? true,
    defaultModel: preset.defaultModel,
    // S-229: 展示用副标题（国内版 / 国际版），与 homepage 同契约 —— 预设拥有、UI 只读
    ...(preset.tagline ? { tagline: preset.tagline } : {}),
    ...protocolFieldsOf(preset),
    // R-9: synthesized at runtime, therefore never persisted. The flag is dropped
    // the moment the user changes anything (see `materializeRecord`).
    virtual: true
  }
}

/**
 * S-229: fill protocol fields a persisted builtin record is missing.
 *
 * Only ever adds what is `undefined` — anything the user owns is never overwritten.
 * This is what repairs the records that were materialized from a projection and then
 * written to disk: they can be missing `userAgent` / `useSystemProxy` /
 * `requestOverrides` that the preset still carries.
 *
 * 字段清单来自 `protocolFieldsOf`，与投影共用同一份来源。
 */
export function fillMissingProtocolFields(
  provider: AIProvider,
  preset: BuiltinProviderPreset
): AIProvider {
  const filled = { ...provider } as Record<string, unknown>
  for (const [key, value] of Object.entries(protocolFieldsOf(preset))) {
    if (filled[key] === undefined) filled[key] = value
  }
  return filled as unknown as AIProvider
}

/**
 * R-9: turn a virtual projection into a real record by dropping the flag.
 * Anything without the flag (including every record written before R-9) is real
 * and persisted, which is why no migration is needed.
 */
export function materializeRecord<T extends AIProvider>(provider: T): T {
  if (!provider.virtual) return provider
  const { virtual: _dropped, ...rest } = provider
  return rest as T
}

/**
 * R-9: true when a real builtin record carries no user intent and can safely go back
 * to being a virtual projection. Deliberately conservative — keeping one costs a few
 * KB of stale JSON, dropping one wrongly loses a user's configuration forever.
 * The `requiresApiKey === false` guard covers presets that never carry a key
 * (lmstudio / ollama).
 */
export function isUnownedBuiltin(provider: AIProvider): boolean {
  if (!provider.builtinId || provider.virtual) return false
  const preset = builtinProviderPresets.find((p) => p.builtinId === provider.builtinId)
  if (!preset) return false
  if (provider.enabled) return false
  if (provider.apiKey) return false
  if (provider.typeOverridden) return false
  if (preset.requiresApiKey === false) return false
  if (provider.baseUrl && provider.baseUrl !== preset.defaultBaseUrl) return false
  return true
}

/** R-9: whether a record belongs in persisted storage. */
export function shouldPersist(provider: AIProvider): boolean {
  return !provider.virtual
}

/**
 * R-9.6: project a builtin back to its factory defaults.
 *
 * The id is deliberately preserved — sessions, plugins, cron tasks and channel bindings
 * all reference provider ids, and a "reset to factory" is not an invitation to break
 * every one of them. Returns null when the provider is not a known builtin.
 */
export function resetProviderToPreset(provider: AIProvider): AIProvider | null {
  if (!provider.builtinId) return null
  const preset = builtinProviderPresets.find((p) => p.builtinId === provider.builtinId)
  if (!preset) return null
  return { ...createProviderFromPreset(preset), id: provider.id }
}

export interface ProviderReconciliation {
  /** Full in-memory list: virtual projections + real records + custom providers. */
  providers: AIProvider[]
}

/**
 * R-9: build the in-memory provider list from whatever was persisted.
 *
 * Pure on purpose — this *is* the upgrade path, so it can be regression-tested from
 * plain node without booting the store (see `tests/provider-presets`).
 *
 * - Builtin presets with a persisted record keep that record untouched, id included
 *   (R-9.2: 已物化的用户自己管理) — **except `homepage`**, which for builtins is a
 *   read-only display field (the UI renders it as a link, never an input), so it is
 *   refreshed from the preset. `upgradeProviderFromPreset` is dead code, so without
 *   this line an official-site link change would never reach users who had already
 *   configured the provider.
 * - Builtin presets without one become virtual projections, so preset data is current.
 * - Records written before R-9 have no `virtual` flag, therefore count as real and
 *   survive as-is — no migration, no user data rewritten.
 */
/**
 * 已移除的内置服务商黑名单。
 *
 * **T-298：本仓清空。** 原由主仓 S-318 引入（`workbuddy` / `workbuddy-ai` /
 * `codex-oauth` / `copilot-oauth` / `moonshot-coding`），理由是公开分发时的
 * 「订阅额度 OAuth 冒充」合规风险。本仓 `wishful-work` 是私有自用仓库、
 * 不对外分发，兄弟明确要求把「授权 AI 服务商」这条链还原回来。
 *
 * 留着这份名单的后果不是「少几家服务商」，而是**授权页永远空列表**：
 * `ProviderAuthPanel` 的数据源就是这批 `authMode: 'oauth'` 的 preset。
 *
 * 机制本身保留 —— 以后真要再下架某家，把 builtinId 加进来即可（注释见下方原说明）。
 */
const REMOVED_BUILTIN_IDS = new Set<string>()

export function reconcileProviders(persisted: AIProvider[]): ProviderReconciliation {
  const persistedByBuiltinId = new Map<string, AIProvider>()
  const customProviders: AIProvider[] = []
  // R-9.C.7: a user may legitimately own several records for one preset (official +
  // relay). Only the first maps to the preset slot; the rest are kept verbatim so
  // nothing the user created is silently collapsed away.
  const extraBuiltinRecords: AIProvider[] = []
  for (const p of persisted) {
    // S-318：已移除的 preset，任何一条记录都不进列表（见 REMOVED_BUILTIN_IDS 注释）。
    if (p.builtinId && REMOVED_BUILTIN_IDS.has(p.builtinId)) continue
    if (!p.builtinId) {
      customProviders.push(p)
      continue
    }
    if (persistedByBuiltinId.has(p.builtinId)) {
      extraBuiltinRecords.push(p)
      continue
    }
    persistedByBuiltinId.set(p.builtinId, p)
  }

  const providers: AIProvider[] = []

  for (const preset of builtinProviderPresets) {
    const existing = persistedByBuiltinId.get(preset.builtinId)
    // R-9.C.8: NEVER re-key an existing record to `preset.builtinId`. Provider ids are
    // persisted outside this store — chat sessions in SQLite, app-plugin-store,
    // channel-store, settings-store org models, cron
    // agentId, channel bindings — and none of those can be remapped from here.
    // Re-keying would dangle all of them. Stable builtinId applies to records created
    // from R-9 on; legacy records keep the id they already have.
    // `homepage` 与 `tagline` 只读展示字段：内置 provider 在 UI 里不可编辑（是链接不是输入框），
    // 所以跟 preset 走、每次重投影都刷新，其余字段原样保留。
    // S-229：协议字段（authMode / userAgent / requestOverrides 等）只补缺失、
    // 不覆盖 —— 已物化记录里可能有用户自己的 token 或改动。
    providers.push(
      existing
        ? {
            ...fillMissingProtocolFields(existing, preset),
            homepage: preset.homepage,
            // 无条件写：preset 撤掉 tagline 时老记录的旧副标题也要跟着消失（`undefined` 会被
            // JSON.stringify 丢弃），与 homepage 保持同一契约。
            tagline: preset.tagline
          }
        : createProviderFromPreset(preset)
    )
  }
  // S-229：同一预设的第二条记录（官方 + 中转）同样可能是老投影落盘的产物，协议字段一并补缺；
  // homepage / tagline 保持原样 —— 用户可能正是拿它当中转条目在展示。
  for (const p of extraBuiltinRecords) {
    const preset = p.builtinId
      ? builtinProviderPresets.find((item) => item.builtinId === p.builtinId)
      : undefined
    providers.push(preset ? fillMissingProtocolFields(p, preset) : p)
  }
  for (const p of customProviders) providers.push(p)

  return { providers }
}

// ── T-260（主仓 S-359）：挑选服务商 / 模型必须已启用 ──────────────────────
//
// 病根是**判据分裂**：输入框横幅（`use-input-area-selectors`）本来就写着
// `enabled && (免 key || 有 key)`，而 store 侧五处全不看 `enabled`。
//
// 具体后果：内置投影默认 `enabled: false`（见 `createProviderFromPreset`），
// ollama / lmstudio 又带 `requiresApiKey: false` ⇒ 空配置启动必中它们；挑选结果
// 落盘后 `activeExists` 恒真 ⇒ 永久钉死，用户看到「选了服务商却没有模型」。
//
// 所以这里把判据收敛成**一份**纯函数，商店与 UI 都读它。

/**
 * T-260：服务商可用 = 用户已启用 + 能认证 + 至少有一个启用模型。
 *
 * `enabled` 是**硬闸不是排序权重**，两层都是。模型层同样必须判：服务商选对了
 * 但模型全关，症状一模一样 —— 「选了服务商，没有可用模型」。
 *
 * 与 `provider-store.ts` 的 `isProviderAuthReady` 保持一致（那边是 store 侧，
 * 本文件刻意不 import store 才能从纯 node 回归测试）。
 *
 * T-298：`authMode` 要按类型分派，不能一句话 `!== 'apiKey' → false`。
 * 原来那行是主仓 OAuth 已下架语境下的简化；本仓恢复 OAuth 后留着它，
 * 后果是**登录成功也选不到** —— `pickActiveProvider` / `resolveActiveProvider`
 * 从这道闸跳过所有 OAuth 服务商，用户看到「已连接」但模型选择器里没有它。
 */
export function isProviderUsable(provider: AIProvider | null | undefined): boolean {
  if (!provider || provider.enabled !== true) return false
  const authMode = provider.authMode ?? 'apiKey'
  if (authMode === 'apiKey') {
    if (!(provider.requiresApiKey === false || (provider.apiKey ?? '').trim().length > 0)) return false
  } else if (authMode === 'oauth') {
    const authed = Boolean(provider.oauth?.accessToken) || (provider.oauthAccounts?.length ?? 0) > 0
    if (!authed) return false
  } else {
    // channel 走渠道凭据，不参与模型选择判定。
    return false
  }
  return provider.models.some((m) => m.enabled)
}

/**
 * 挑一个合适的默认模型。
 *
 * T-260：只从**已启用**的模型里挑。`defaultModel` 只是 preset 的提示值，不是用户
 * 选择 —— 用户把那个模型关掉之后，不能每次启动又被拨回来。
 *
 * 刻意**不保留** `models[0]` 兜底：一个都没启用时返回 `undefined`，让调用方把
 * 选择留空，而不是指向一个用户明确关掉的模型。
 */
export function pickDefaultModel(provider: AIProvider): AIModelConfig | undefined {
  return (
    provider.models.find((m) => m.id === provider.defaultModel && m.enabled) ??
    provider.models.find((m) => m.enabled && (!m.category || m.category === 'chat')) ??
    provider.models.find((m) => m.enabled)
  )
}

/** 第一个「已启用 + 能认证 + 有启用模型」的服务商，没有就 null。 */
export function pickActiveProvider(providers: AIProvider[]): AIProvider | null {
  return providers.find((p) => isProviderUsable(p)) ?? null
}

export interface ActiveResolution {
  providerId: string | null
  /** 只在 `changed` 时有意义：新选中那家的默认模型。 */
  modelId?: string
  /** 原选择被换掉了（悬空 / 停用 / 不可用）。 */
  changed: boolean
}

/**
 * T-260：启动时解析 active provider。
 *
 * 原选择只在**仍然可用**时保留 —— 不存在（S-318 移除了 preset）、被用户停用、
 * 没有凭据，任一成立都要重挑。「拿列表第一个」正是把用户钉在停用 ollama 上的
 * 原因，所以兜底走 `pickActiveProvider`，并且允许返回空：一家都没启用时**不选**
 * 才是对的，输入框横幅会引导用户去配置。
 */
export function resolveActiveProvider(
  providers: AIProvider[],
  currentActiveId: string | null | undefined
): ActiveResolution {
  const current = currentActiveId
    ? providers.find((p) => p.id === currentActiveId)
    : undefined
  if (current && isProviderUsable(current)) {
    return { providerId: current.id, changed: false }
  }
  const picked = pickActiveProvider(providers)
  if (!picked) return { providerId: null, modelId: '', changed: true }
  return { providerId: picked.id, modelId: pickDefaultModel(picked)?.id ?? '', changed: true }
}
