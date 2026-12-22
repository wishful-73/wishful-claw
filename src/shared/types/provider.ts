// 500 行豁免（2026-10-28，行数以实际为准）：30 余个 `export type` / `export interface` 的纯类型声明表，
// 覆盖 provider 预设、OAuth 契约、渠道、模型配置、回退链，全是同质声明、无逻辑；
// 拆开只会让「某个字段属于哪个类型」变成翻文件。豁免依据：AGENTS.md §大文件拆分 第 5 条第 1 类（单一数据对象 / 同质数据）。

/**
 * Provider core type definitions.
 * Shared between renderer, preload, and main process.
 *
 * Aligned with WishfulClaw's type system — API Key mode only (no OAuth/channel).
 * All request-protocol, caching, compression, and tool-capability fields preserved.
 */

// ─── Provider Types ───

export type ProviderType =
  | 'anthropic'
  | 'openai-chat'
  | 'openai-responses'
  | 'openai-images'
  | 'seedance-video'
  | 'xai-video'
  | 'gemini'
  | 'vertex-ai'
  /**
   * T-498 刀 2c：模型由用户装的 dsh 插件提供（`ctx.llm.registerAdapter`）。
   * 这类请求不出网，走 `plugin-llm:*` 反向通道交给插件自己的 adapter ——
   * `apiKey` / `baseUrl` 在这里没有意义（凭据在插件自己的设置里）。
   */
  | 'plugin-llm'

export type ModelCategory = 'chat' | 'speech' | 'embedding' | 'image' | 'video'

export type ResponseSummary = 'auto' | 'concise' | 'detailed'

export type ServiceTier = 'auto' | 'default' | 'flex' | 'priority'

export type AuthMode = 'apiKey' | 'oauth' | 'channel'

export type ReasoningEffortLevel =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'

// ─── Responses Image Generation ───

export type ResponsesImageGenerationAction = 'auto' | 'generate' | 'edit'
export type ResponsesImageGenerationBackground = 'auto' | 'transparent' | 'opaque'
export type ResponsesImageGenerationInputFidelity = 'low' | 'high'
export type ResponsesImageGenerationModeration = 'auto' | 'low'
export type ResponsesImageGenerationOutputFormat = 'png' | 'webp' | 'jpeg'
export type ResponsesImageGenerationQuality = 'auto' | 'low' | 'medium' | 'high'
export type ResponsesImageGenerationSize = 'auto' | '1024x1024' | '1024x1536' | '1536x1024'

export interface ResponsesImageGenerationInputMask {
  fileId?: string
  imageUrl?: string
}

export interface ResponsesImageGenerationConfig {
  enabled?: boolean
  action?: ResponsesImageGenerationAction
  background?: ResponsesImageGenerationBackground
  inputFidelity?: ResponsesImageGenerationInputFidelity
  inputImageMask?: ResponsesImageGenerationInputMask
  moderation?: ResponsesImageGenerationModeration
  outputCompression?: number
  outputFormat?: ResponsesImageGenerationOutputFormat
  partialImages?: number
  quality?: ResponsesImageGenerationQuality
  size?: ResponsesImageGenerationSize
}

export interface ImageGenerationStreamConfig {
  enabled?: boolean
  partialImages?: number
}

// ─── Thinking Config ───

export interface ThinkingConfig {
  /** Extra key-value pairs merged into the request body when thinking is enabled */
  bodyParams: Record<string, unknown>
  /** Extra key-value pairs merged into the request body when thinking is explicitly disabled */
  disabledBodyParams?: Record<string, unknown>
  /** Force-override temperature when thinking is active (e.g. Anthropic requires 1) */
  forceTemperature?: number
  /**
   * Available reasoning effort levels for this model.
   * When set, the UI shows a level selector instead of a simple toggle.
   */
  reasoningEffortLevels?: ReasoningEffortLevel[]
  /** Default reasoning effort level when thinking is first enabled */
  defaultReasoningEffort?: ReasoningEffortLevel
}

// ─── Request Overrides ───

export interface RequestOverrides {
  /** Extra headers to include with API requests */
  headers?: Record<string, string>
  /** Body key-value overrides merged into the request body */
  body?: Record<string, unknown>
  /** Body keys to omit from the final payload */
  omitBodyKeys?: string[]
}

// ─── Provider UI Config ───

export interface ProviderUiConfig {
  /** Hide OAuth settings fields and related hints in the UI */
  hideOAuthSettings?: boolean
}

// ─── OAuth ───

export type OAuthFlowType = 'authorization_code' | 'device_code' | 'server_poll'
export type OAuthRequestMode = 'form' | 'json'

export interface OAuthConfig {
  /** authorization_code flow only; server_poll mints its URL via {@link stateUrl} */
  authorizeUrl?: string
  tokenUrl?: string
  /** authorization_code / device_code only; server_poll signs in without a client registration */
  clientId?: string
  clientIdLocked?: boolean
  scope?: string
  flowType?: OAuthFlowType
  /** Base GitHub / OAuth host, used to derive endpoints when individual URLs are not overridden */
  host?: string
  /** API host used for token exchange endpoints (e.g. https://api.github.com or GHE api/v3) */
  apiHost?: string
  /** Device code endpoint for OAuth device flow */
  deviceCodeUrl?: string
  /** Copilot / provider-specific token exchange endpoint used after OAuth login */
  tokenExchangeUrl?: string
  /** Use system proxy for OAuth token exchanges */
  useSystemProxy?: boolean
  includeScopeInTokenRequest?: boolean
  tokenRequestMode?: OAuthRequestMode
  tokenRequestHeaders?: Record<string, string>
  refreshRequestMode?: OAuthRequestMode
  refreshRequestHeaders?: Record<string, string>
  refreshScope?: string
  deviceCodeRequestMode?: OAuthRequestMode
  deviceCodeRequestHeaders?: Record<string, string>
  redirectPath?: string
  redirectPort?: number
  extraParams?: Record<string, string>
  usePkce?: boolean

  // ─── server_poll flow ───
  // The provider mints a state + sign-in URL server-side, the user signs in in a
  // browser, and we poll for a token and then for the account. No redirect URI,
  // no client registration, no PKCE.

  /** POST endpoint that answers `{ state, authUrl }` */
  stateUrl?: string
  /** Polled for the account once the token lands */
  accountUrl?: string
  /** Refresh endpoint for server_poll tokens; absent means the sign-in cannot be renewed */
  refreshUrl?: string
  /** Account list endpoint, used to pick the enterprise id for a non-personal account */
  accountsUrl?: string
  /** Platform value sent as the `platform` query of {@link stateUrl} */
  platform?: string
  /** Poll interval in ms; defaults to 1000 */
  pollIntervalMs?: number
  /** Overall sign-in timeout in ms; defaults to 300000 (5 min) */
  pollTimeoutMs?: number
  /** Extra query params appended to {@link stateUrl} */
  stateQuery?: Record<string, string>
  /** Headers sent with the `state` mint request (e.g. the provider's X-No-* suppressors) */
  stateRequestHeaders?: Record<string, string>
}

export interface OAuthToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  scope?: string
  tokenType?: string
  accountId?: string
  idToken?: string
  deviceId?: string
  copilotAccessToken?: string
  copilotTokenType?: string
  copilotExpiresAt?: number
  copilotRefreshAt?: number
  copilotApiUrl?: string
  copilotChatEnabled?: boolean
  copilotSku?: string
  copilotTelemetry?: string

  // ─── server_poll flow：账号身份头 ───
  // 这类接入把每个请求绑在账号身上（uid / domain / enterprise），凭据会在登录时
  // 一并回来，所以要跟着 token 一起落盘。

  /** Account uid, sent as `X-User-Id` */
  uid?: string
  /** Enterprise (team) id, sent as `X-Enterprise-Id` and `X-Tenant-Id`. Empty for a personal account. */
  enterpriseId?: string
  /** Account-bound API domain, sent as `X-Domain` */
  domain?: string
}

export interface AccountRateLimit {
  /** When the rate-limit was first observed (epoch ms) */
  limitedAt: number
  /** When the rate-limit window is expected to reset (epoch ms). Accounts auto-revive once now >= resetAt. */
  resetAt: number
  /** Origin of the rate-limit marker */
  reason: 'http-429' | 'codex-quota'
  /** For Codex quota markers, which window saturated */
  windowType?: 'primary' | 'secondary'
  /** Human-readable detail (shown in UI tooltip) */
  message?: string
}

export interface ProviderOAuthAccount {
  /** Stable UUID used as the account key */
  id: string
  /** Required — primary display label and dedup key on import */
  email: string
  /** Optional user-friendly nickname */
  label?: string
  oauth: OAuthToken
  /** Set when the account is temporarily rate-limited; cleared once resetAt elapses */
  rateLimit?: AccountRateLimit
  createdAt: number
  lastUsedAt?: number
}

// ─── Channel Auth ───

export interface ChannelConfig {
  vcodeUrl: string
  tokenUrl: string
  userUrl: string
  defaultChannelType?: 'sms' | 'email'
  requiresAppToken?: boolean
  defaultAppId?: string
  appIdLocked?: boolean
}

export interface ChannelAuth {
  appId: string
  appToken?: string
  accessToken?: string
  accessTokenExpiresAt?: number
  channelType?: 'sms' | 'email'
  userInfo?: Record<string, unknown>
}

// ─── AI Model Config ───

export interface AIModelConfig {
  id: string
  name: string
  enabled: boolean
  /** Optional protocol override for this model; falls back to provider.type when omitted */
  type?: ProviderType
  /** How this model should be used (chat, speech, embedding, image, video) */
  category?: ModelCategory
  /** Icon key for model-level icon (e.g. 'openai', 'claude', 'gemini', 'deepseek') */
  icon?: string
  contextLength?: number
  /** Allow context compression to use the model's full configured context length when it exceeds 200K */
  enableExtendedContextCompression?: boolean
  /** Full context compression trigger ratio, clamped to 0.3 ~ 0.9 */
  contextCompressionThreshold?: number
  maxOutputTokens?: number
  /** Price per million input tokens (USD) */
  inputPrice?: number
  /** Price per million output tokens (USD) */
  outputPrice?: number
  /** Price per million tokens for cache creation/write (USD) */
  cacheCreationPrice?: number
  /** Price per million tokens for cache hit/read (USD) */
  cacheHitPrice?: number
  /** GitHub Copilot premium request multiplier */
  premiumRequestMultiplier?: number
  /** Credits multiplier from upstream config (e.g. 'x0.03'); display metadata only */
  creditsMultiplier?: string
  /** Plans that commonly expose this model in Copilot */
  availablePlans?: string[]
  /** Whether the model supports image/vision input */
  supportsVision?: boolean
  /** Whether the model supports function/tool calling */
  supportsFunctionCall?: boolean
  /** Whether the model supports toggleable thinking/reasoning mode */
  supportsThinking?: boolean
  /** Whether the model supports audio input/output */
  audio?: boolean
  /** Whether the model supports OpenAI Computer Use via the Responses API */
  supportsComputerUse?: boolean
  /** Whether Computer Use is enabled for this model */
  enableComputerUse?: boolean
  /**
   * Whether this model supports the provider's built-in/native web search server tool
   * (Anthropic `web_search_20250305`, OpenAI Responses `web_search`). Defaults to false.
   */
  supportsBuiltinSearch?: boolean
  /**
   * Whether the provider's built-in/native web search tool is enabled for this model.
   * Only effective when `supportsBuiltinSearch` is true.
   */
  enableBuiltinSearch?: boolean
  /** Whether this model supports the OpenAI Responses WebSocket transport. Defaults to false. */
  supportsWebsocket?: boolean
  /**
   * Whether this model supports the OpenAI Responses `image_generation` server tool.
   * Defaults to false; the tool is only injected when this is true.
   */
  supportsImageGeneration?: boolean
  /** Configuration describing how to enable thinking for this model */
  thinkingConfig?: ThinkingConfig
  /** OpenAI Responses: summary of reasoning (auto/concise/detailed) */
  responseSummary?: ResponseSummary
  /** OpenAI Responses: image_generation tool configuration */
  responsesImageGeneration?: ResponsesImageGenerationConfig
  /** OpenAI-compatible endpoints: enable prompt caching with the app-global cache key */
  enablePromptCache?: boolean
  /** Anthropic: enable system prompt caching */
  enableSystemPromptCache?: boolean
  /** Anthropic: cache TTL duration — '5m' (default) or '1h' (requires extended-cache-ttl beta) */
  cacheTtl?: '5m' | '1h'
  /** Optional request overrides applied only to this model */
  requestOverrides?: RequestOverrides
  /** OpenAI-compatible service tier (e.g. priority). Effective when fast mode is enabled. */
  serviceTier?: ServiceTier
  /** OpenAI Responses WebSocket endpoint override for this model */
  websocketUrl?: string
  /** OpenAI Responses transport mode for this model */
  websocketMode?: 'auto' | 'disabled'
}

// ─── AI Provider ───

export interface AIProvider {
  id: string
  name: string
  type: ProviderType
  apiKey: string
  baseUrl: string
  /** Optional official website for this provider */
  homepage?: string
  /**
   * Optional one-line qualifier shown under the provider name (e.g. 国内版 / 国际版).
   * Preset-owned display text, same contract as `homepage`: refreshed from the preset
   * on every reconciliation, never edited in the UI.
   */
  tagline?: string
  enabled: boolean
  models: AIModelConfig[]
  builtinId?: string
  /**
   * Set when the user manually changed the protocol type in the UI. Preset
   * upgrades then keep the user's type instead of re-applying `preset.type`.
   */
  typeOverridden?: boolean
  /**
   * R-9: true when this record is a runtime projection of a builtin preset rather than
   * something the user owns. Virtual records are never persisted; the flag is dropped
   * the moment the user changes anything. Runtime only — never written to storage.
   */
  virtual?: boolean
  /** Built-in preset version most recently applied to this persisted provider. */
  presetVersion?: number
  /** T-663: source of the current model list — builtin preset (default) or live /v3/config */
  modelsSource?: 'preset' | 'live'
  /** T-663: epoch ms of the last successful live model refresh */
  modelsUpdatedAt?: number
  createdAt: number
  /** Whether this provider requires an API key. Defaults to true when omitted. */
  requiresApiKey?: boolean
  /** Whether to route API requests via the system proxy */
  useSystemProxy?: boolean
  /** Whether to skip TLS certificate validation for this provider's agent requests */
  allowInsecureTls?: boolean
  /** Whether requests include the temperature parameter. Defaults to true when omitted. */
  sendTemperature?: boolean
  /** Whether requests include the max output tokens parameter. Defaults to true when omitted. */
  sendMaxOutputTokens?: boolean
  /** Custom User-Agent header (e.g. Moonshot套餐 requires 'RooCode/3.48.0') */
  userAgent?: string
  /** Default model ID to use when this provider is first selected */
  defaultModel?: string
  /** Authentication mode for this provider */
  authMode?: AuthMode
  /** OAuth token payload (if authMode === 'oauth') */
  oauth?: OAuthToken
  /** Multi-account list. Priority order = array order. First entry is the default. */
  oauthAccounts?: ProviderOAuthAccount[]
  /** Currently selected account id. Falls back to the first usable entry in oauthAccounts. */
  activeAccountId?: string
  /** OAuth configuration for this provider */
  oauthConfig?: OAuthConfig
  /** Channel auth data (if authMode === 'channel') */
  channel?: ChannelAuth
  /** Channel auth configuration */
  channelConfig?: ChannelConfig
  /** Optional request overrides (headers/body) for this provider */
  requestOverrides?: RequestOverrides
  /** Optional prompt name to use for Responses instructions */
  instructionsPrompt?: string
  /** Optional UI configuration for this provider */
  ui?: ProviderUiConfig
  /** OpenAI Responses WebSocket endpoint override for this provider */
  websocketUrl?: string
  /** OpenAI Responses transport mode for this provider */
  websocketMode?: 'auto' | 'disabled'
  /** Anthropic: cache TTL duration — '5m' (default) or '1h'. Model-level overrides provider-level. */
  cacheTtl?: '5m' | '1h'
  /**
   * T-498：插件提供模型时，adapter 的**路由名**（dsh `LlmRuntime` 里的 provider id）。
   * 有值 ⇒ 这条记录是插件投影，请求走 `plugin-llm` 反向通道；C# 侧按它寻址 adapter。
   */
  pluginProvider?: string
  /**
   * T-498：提供模型的那个扩展。卸载后旧会话要能说清「是谁没了」，所以记下来。
   * 与 `pluginProvider` 同时存在，两者都是插件投影的标志。
   */
  pluginOwner?: { extensionId: string; extensionName: string }
}

// ─── Provider Fallback (iter-29 / S-21) ───

/**
 * One entry of the quota-failover chain: a provider plus the model to use on it.
 *
 * The model is explicit on purpose. Providers bill their models from a shared quota,
 * so what matters when handing over is "which provider, and which model on it" — it is
 * not something to infer from the model we happened to be using (same-name models
 * across providers are not the same model: protocol, context length and pricing differ).
 */
export interface ProviderFallbackCandidate {
  providerId: string
  /**
   * The preferred model on this provider. An empty string means "not chosen yet":
   * the runtime skips such a candidate rather than guessing, and the settings pane
   * marks it for the user to fill in.
   */
  modelId: string
}

/**
 * Automatic failover when the provider currently in use hits a quota or rate limit.
 *
 * Runtime contract (`provider-auto-fallback`):
 * - `candidates` is an ordered list; earlier entries are preferred.
 * - A provider appears at most once (its models share one quota, so a second entry
 *   would be a no-op).
 * - The walk skips the provider currently in use and continues past it; every
 *   candidate is tried at most once per chain, so it never cycles back.
 * - Only sessions whose `modelSelectionMode` is `auto` take over; a session with an
 *   explicitly chosen model still reports the quota error to the user.
 * - A session may override this list for itself (see the UI store); the override wins
 *   while it exists and lives only for the current run, like the rest of the
 *   per-session runtime state.
 * - A provider only hands over after **its own** retries are exhausted, so
 *   `requestMaxRetries` semantics are untouched: a provider configured with unlimited
 *   retries (0) never hands over at all.
 * - Candidates that no longer resolve to an enabled, usable provider are skipped.
 */
export interface ProviderFallbackConfig {
  enabled: boolean
  /** Ordered candidates, most preferred first. */
  candidates: ProviderFallbackCandidate[]
}

// ─── Builtin Provider Preset ───

export interface BuiltinProviderPreset {
  builtinId: string
  /** Monotonic preset version. Increment when built-in values should replace persisted config. */
  version: number
  name: string
  type: ProviderType
  defaultBaseUrl: string
  defaultModels: AIModelConfig[]
  deprecatedModelIds?: string[]
  defaultEnabled?: boolean
  requiresApiKey?: boolean
  homepage: string
  /** Optional one-line qualifier shown under the provider name in the UI (e.g. 国内版 / 国际版) */
  tagline?: string
  /** Link for users to create/manage API keys */
  apiKeyUrl?: string
  /** Whether to route API requests via the system proxy */
  useSystemProxy?: boolean
  /** Custom User-Agent header for providers that require platform identification */
  userAgent?: string
  /** Default model ID to use when this provider is first selected */
  defaultModel?: string
  /** Authentication mode for this provider */
  authMode?: AuthMode
  /** OAuth configuration (when authMode === 'oauth') */
  oauthConfig?: OAuthConfig
  /** Channel auth configuration (when authMode === 'channel') */
  channelConfig?: ChannelConfig
  /** Optional request overrides (headers/body) for this provider */
  requestOverrides?: RequestOverrides
  /** Optional prompt name to use for Responses instructions */
  instructionsPrompt?: string
  /** Optional UI configuration for this provider */
  ui?: ProviderUiConfig
  /** OpenAI Responses WebSocket endpoint override for this provider preset */
  websocketUrl?: string
  /** OpenAI Responses transport mode for this provider preset; unset means disabled (opt-in) */
  websocketMode?: 'auto' | 'disabled'
}

// ─── Provider Test / Fetch Results ───

export interface ProviderTestResult {
  ok: boolean
  statusCode?: number
  error?: string
}

export interface ProviderFetchModelsResult {
  ok: boolean
  models?: AIModelConfig[]
  error?: string
}
