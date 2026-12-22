// 500 行豁免（2026-10-28，行数以实际为准）：全局设置的单一真源。类型接口、默认值、persist
// 白名单三区必须能在同一个文件里上下对着看 —— 新增一个设置项要同时落三处，拆开之后
// 「加了个键但漏了 persist」这类错误只能靠线上丢配置才发现。
// 依据 AGENTS.md §大文件拆分 第 5 条第 1 类（单一真源，拆开即失真）。
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { ProviderType, ReasoningEffortLevel } from '../lib/api/types'
import { ipcStorage } from '../lib/ipc/ipc-storage'
import {
  DEFAULT_APP_THEME_ACCENT,
  DEFAULT_APP_THEME_PRESET,
  DEFAULT_SSH_TERMINAL_THEME_PRESET,
  type AppThemeAccent,
  type AppThemePreset,
  type SshTerminalThemePreset
} from '../lib/theme-presets'
import {
  LEFT_SIDEBAR_DEFAULT_WIDTH,
  clampLeftSidebarWidth
} from '@renderer/components/layout/right-panel-defs'
import {
  DEFAULT_BROWSER_USER_DATA_SOURCE,
  normalizeBrowserUserDataSource,
  type BrowserUserDataSource
} from '../../../shared/browser-plugin'
import {
  detectSystemLanguage,
  type AppLanguage
} from '@renderer/lib/i18n-language'
import {
  DEFAULT_PERMISSION_POLICY,
  type PermissionPolicy
} from '../../../shared/permission-policy'
import { type ChatRenderDensity, type ModelBinding, type CodexConfig, type FreeChatSite, type MemoryOrganizationThinkingMode, type ClarifyPlanModeAutoSwitchTarget, type RecentWorkingTarget, type FileDiffViewMode, type LiveOutputAnimationStyle, type ShellExecutionEndpoint, type MainModelSelectionMode, type ProjectSessionDefaultCollaborationMode, type CoworkDefaultPermissionMode, type MemoryScopeMode, type MemoryOrganizationSchedule, type ProjectDefaultDirectoryMode, type BrowserSearchSettings, type LegacyWebSearchSettings, DEFAULT_THEME_MODE, DEFAULT_MAX_PARALLEL_TOOL_CALLS, DEFAULT_MAX_CONCURRENT_SUB_AGENTS, DEFAULT_MAX_TOOL_CALLS_PER_TURN, DEFAULT_MAX_RESIDENT_TURNS, DEFAULT_CHAT_BOTTOM_RESERVE_PX, DEFAULT_CHAT_PROCESS_BLOCK_MAX_VH, clampChatBottomReservePx, clampChatProcessBlockMaxVh, DEFAULT_GLOBAL_CONTEXT_CAP_TOKENS, DEFAULT_SHELL_EXECUTION_ENDPOINT, createDefaultProviderFallback, createDefaultCodexConfig, normalizeShellExecutionEndpoint, sanitizeRecentWorkingTargets, clampMaxConcurrentSubAgents, clampMaxParallelToolCalls, clampMaxToolCallsPerTurn, clampMaxResidentTurns, clampGlobalContextCapTokens, clampRequestMaxRetries, normalizeProviderFallback, createDefaultRequestRetryableStatusCodes, normalizeRequestRetryableStatusCodes } from './settings-store-types'
import type { ProviderFallbackConfig } from '../../../shared/types/provider'
import { DEFAULT_BROWSER_SEARCH_SETTINGS } from '@renderer/lib/tools/browser-search/engines'
import { DEFAULT_LOG_LEVEL, normalizeLogLevel, type LogLevel } from '../../../shared/logging'
import {
  DEFAULT_MEDIA_RETENTION_DAYS,
  clampMediaRetentionDays
} from '../../../shared/media-retention'

/** 出厂日志等级。
 *
 * dev 构建默认「全部（调试）」：壳侧 dev 无设置时也回落 debug（T-683），两边对齐 ——
 * 否则界面显示「仅错误」而实际一直在写 DEBUG，又要怀疑一回到底哪个在骗人。
 * 判定用壳注入的 `window.api.isDev`（T-683）：Tauri 前端是 `vite build`，
 * `import.meta.env?.DEV` 恒 false，不能再靠它判 dev。
 * 注意用 `typeof window !== 'undefined'`：ts 侧的测试用 esbuild 打成 cjs 跑，没有 window。 */
const INITIAL_LOG_LEVEL: LogLevel =
  typeof window !== 'undefined' && window.api?.isDev ? 'debug' : DEFAULT_LOG_LEVEL

/** Default free web-chat sites offered on the Free Chat page (iter-30 / S-27).
 *  Users can add/remove entries in 设置 → AI 服务 → 免费对话. */
export const DEFAULT_FREE_CHAT_SITES: FreeChatSite[] = [
  { id: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com/' },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.com/' },
  { id: 'chatglm', name: '智谱清言', url: 'https://chatglm.cn/' },
  { id: 'yuanbao', name: '腾讯元宝', url: 'https://yuanbao.tencent.com/' },
  { id: 'doubao', name: '豆包', url: 'https://www.doubao.com/chat/' }
]

// Re-export types for consumers
export type {
  ChatRenderDensity,
  ClarifyPlanModeAutoSwitchTarget,
  CodexConfig,
  FileDiffViewMode,
  LiveOutputAnimationStyle,
  MainModelSelectionMode,
  ProjectSessionDefaultCollaborationMode,
  CoworkDefaultPermissionMode,
  MemoryOrganizationSchedule,
  MemoryOrganizationThinkingMode,
  MemoryScopeMode,
  ModelBinding,
  OnboardingLanguage,
  ProjectDefaultDirectoryMode,
  RecentWorkingTarget,
  ShellExecutionEndpoint,
  ThemeMode,
} from './settings-store-types'
export type { ProviderFallbackConfig } from '../../../shared/types/provider'
import { normalizeWorkingFolderPath } from './settings-store-types'
import { migrateSettings } from './settings-store-migrate'

// API request deadline constants (seconds, 0 = no limit)
export const DEFAULT_API_REQUEST_TIMEOUT_SECONDS = 100
export const MIN_API_REQUEST_TIMEOUT_SECONDS = 0
export const MAX_API_REQUEST_TIMEOUT_SECONDS = 86_400

export function clampApiRequestTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_API_REQUEST_TIMEOUT_SECONDS
  return Math.min(
    MAX_API_REQUEST_TIMEOUT_SECONDS,
    Math.max(MIN_API_REQUEST_TIMEOUT_SECONDS, Math.floor(value))
  )
}

/**
 * git 可执行文件（T-617）：只做去空白，**不校验存在性**。
 *
 * 校验发生在真正用它的地方（worker 的 `GitLocator.IsUsable` 会真跑 `git --version`）：
 * 前端拿到了路径也判不出「这份跑不跑得起来」，替它拍板只会把「填对了却判错」变成新问题。
 * 填错时 worker 会在日志里说一句再回落到自动探测。
 */
export function normalizeGitExecutable(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

// Re-export constants and functions for consumers
export {
  DEFAULT_MAX_CONCURRENT_SUB_AGENTS,
  DEFAULT_REQUEST_MAX_RETRIES,
  MAX_REQUEST_MAX_RETRIES,
  clampRequestMaxRetries,
  DEFAULT_REQUEST_RETRYABLE_STATUS_CODES,
  MIN_REQUEST_RETRYABLE_STATUS_CODE,
  MAX_REQUEST_RETRYABLE_STATUS_CODE,
  createDefaultRequestRetryableStatusCodes,
  normalizeRequestRetryableStatusCodes,
  withFixedRequestRetryableStatusCodes,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  DEFAULT_GLOBAL_CONTEXT_CAP_TOKENS,
  DEFAULT_MAX_TOOL_CALLS_PER_TURN,
  DEFAULT_MAX_RESIDENT_TURNS,
  DEFAULT_CHAT_BOTTOM_RESERVE_PX,
  DEFAULT_CHAT_PROCESS_BLOCK_MAX_VH,
  MAX_CHAT_BOTTOM_RESERVE_PX,
  MAX_CHAT_PROCESS_BLOCK_MAX_VH,
  MIN_CHAT_BOTTOM_RESERVE_PX,
  MIN_CHAT_PROCESS_BLOCK_MAX_VH,
  clampChatBottomReservePx,
  clampChatProcessBlockMaxVh,
  DEFAULT_SHELL_EXECUTION_ENDPOINT,
  DEFAULT_THEME_MODE,
  MAX_MAX_CONCURRENT_SUB_AGENTS,
  MAX_MAX_PARALLEL_TOOL_CALLS,
  MAX_MAX_TOOL_CALLS_PER_TURN,
  MAX_MAX_RESIDENT_TURNS,
  MIN_MAX_CONCURRENT_SUB_AGENTS,
  MIN_MAX_PARALLEL_TOOL_CALLS,
  MIN_MAX_TOOL_CALLS_PER_TURN,
  MIN_MAX_RESIDENT_TURNS,
  GLOBAL_CONTEXT_CAP_STAGES,
  clampGlobalContextCapTokens,
  globalContextCapStageIndex,
  clampMaxConcurrentSubAgents,
  clampMaxParallelToolCalls,
  clampMaxToolCallsPerTurn,
  clampMaxResidentTurns,
  createDefaultCodexConfig,
  getReasoningEffortKey,
  getRecentWorkingTargetKey,
  normalizeShellExecutionEndpoint,
  resolveReasoningEffortForModel,
  resolveShellExecutable,
} from './settings-store-types'

interface SettingsStore {
  provider: ProviderType
  apiKey: string
  baseUrl: string
  model: string
  fastModel: string
  maxTokens: number
  temperature: number
  systemPrompt: string
  theme: 'light' | 'dark' | 'system'
  themePreset: AppThemePreset
  /** T-673：强调色 seed，独立于六套中性预设。 */
  themeAccent: AppThemeAccent
  sshTerminalThemePreset: SshTerminalThemePreset
  language: AppLanguage
  autoApprove: boolean
  permissionPolicy: PermissionPolicy
  autoUpdateEnabled: boolean
  clarifyAutoAcceptRecommended: boolean
  clarifyPlanModeAutoSwitchTarget: ClarifyPlanModeAutoSwitchTarget
  devMode: boolean
  thinkingEnabled: boolean
  fastModeEnabled: boolean
  reasoningEffort: ReasoningEffortLevel
  reasoningEffortByModel: Record<string, ReasoningEffortLevel>
  builtinBrowserEnabled: boolean
  hooksEnabled: boolean
  browserUserDataReuseEnabled: boolean
  browserUserDataSource: BrowserUserDataSource
  /** Free Chat page site list (iter-30 / S-27); user-editable in settings. */
  freeChatSites: FreeChatSite[]
  /** 免费对话页已打开的选项卡（iter-30 / S-40）：站点 id 列表 + 当前选项卡，用于页面重开时恢复。 */
  freeChatOpenTabIds: string[]
  freeChatActiveTabId: string
  /**
   * 站点选项卡栏是否收起（T-406）。
   *
   * 收起后那排 tab 压成一条 8px 细条，内容区多出 28px；点细条展开。
   * 与选项卡列表一起落盘，免得每次开窗都要再收一次。
   */
  freeChatTabsCollapsed: boolean
  contextCompressionEnabled: boolean
  /**
   * 沙箱模式（iter-32 / S-79）：开启后工具的路径参数必须落在允许的工作目录内 ——
   * 项目会话 = 该项目的工作目录，全局会话 = 所有已注册项目的工作目录。
   */
  sandboxEnabled: boolean
  /** Global trigger ratio shared by every chat model. */
  contextCompressionThreshold: number
  /**
   * S-107：全局「请求上下文上限」，绝对 token 数。0 = 不限制（跟随当前模型的窗口）。
   * 会话级覆盖优先级与压缩阈值同构，见 resolveEffectiveContextCapTokens。
   */
  contextCapTokens: number
  editorWorkspaceEnabled: boolean
  editorRemoteLanguageServiceEnabled: boolean
  maxParallelToolCalls: number
  maxToolCallsPerTurn: number
  maxConcurrentSubAgents: number
  /** T-3: 运行时驻留会话在内存里保留的最近轮数（轮 = 一条 user 消息及其后的回复）。 */
  maxResidentTurns: number
  /** T-648：流式期间聊天窗底部预留高度（px）。0 = 贴真底。 */
  chatBottomReservePx: number
  /** T-648：极简档「执行中」过程盒的限高（vh）。 */
  chatProcessBlockMaxVh: number
  toolResultFormat: 'toon' | 'json'
  fileDiffViewMode: FileDiffViewMode
  shellExecutionEndpoint: ShellExecutionEndpoint
  customShellExecutable: string
  shellEnvironmentVariablesText: string
  userName: string
  userAvatar: string
  onboardingCompleted: boolean
  onboardingCompletedAt: number | null
  onboardingInterests: string[]
  defaultSoulTemplateId: string
  defaultPersonaId: string
  conversationGuideSeen: boolean
  memoryUseMemories: boolean
  memoryScopeMode: MemoryScopeMode
  memoryMaxRolloutsPerStartup: number
  memoryMinRolloutIdleHours: number
  memoryMaxRawMemoriesForConsolidation: number
  memoryMaxUnusedDays: number
  memorySummaryBudgetTokens: number

  // Memory organization & recall settings
  memoryOrganizationEnabled: boolean
  memoryOrganizationSchedule: MemoryOrganizationSchedule
  memoryOrganizationNightlyTime: string
  memoryOrganizationModel: ModelBinding | null
  memoryOrganizationThinkingMode: MemoryOrganizationThinkingMode
  memoryOrganizationReasoningEffort: ReasoningEffortLevel | ''
  memoryWarmThresholdEphemeral: number
  memoryWarmThresholdStandard: number
  memoryWarmThresholdLasting: number
  memoryColdThresholdEphemeral: number
  memoryColdThresholdStandard: number
  memoryColdThresholdLasting: number
  memoryRecallMaxNotes: number
  memoryRecallMaxChars: number
  memoryRecallMinScore: number
  memoryRecallGlobalFallback: boolean
  memoryRecallVisibility: boolean

  // Appearance Settings
  backgroundColor: string
  fontFamily: string
  fontSize: number
  animationsEnabled: boolean
  liveOutputAnimationStyle: LiveOutputAnimationStyle
  /** 聊天窗时间轴渲染详细度（S-225）：只控过程层（工具 / 思考 / 子 Agent），正文消息恒显示。 */
  chatRenderDensity: ChatRenderDensity
  toolbarCollapsedByDefault: boolean
  /** 文件树「显示隐藏文件」勾选（T-610）：用户偏好，全局一个值，跨会话记住。默认 false（T-362 定的口径）。 */
  fileTreeShowHidden: boolean
  leftSidebarWidth: number
  /** Chat column fills the whole conversation panel instead of the 820px cap. */
  conversationPanelFullWidth: boolean

  // Speech (TTS) Settings (S-138) —— 朗读消息时使用的系统语音。
  /** 选中的语音 `voiceURI`；空串 = 按消息语言自动挑一个。 */
  speechVoice: string
  /** 语速倍率（0.5 ~ 2）。 */
  speechRate: number
  /** 音调（0 ~ 2）。 */
  speechPitch: number

  // Search (iter-29 S-23). The API-backed WebSearch chain was retired; the
  // multi-engine scraper is configured here instead.
  browserSearch: BrowserSearchSettings
  /** Pre-S-23 WebSearch config, kept so an existing provider/API key survives.
   *  Never read by the search code. */
  legacyWebSearch: LegacyWebSearchSettings | null

  // API Request Timeout (seconds, 0 = no limit)
  apiRequestTimeoutSeconds: number

  // Provider max retry attempts on 429/5xx (0 = unlimited, default 10)
  requestMaxRetries: number

  // T-674: retryable HTTP status codes (100-599, deduped ascending; 500-599 fixed always included)
  requestRetryableStatusCodes: number[]

  // Provider fallback (iter-29 / S-21): ordered failover candidates used when the
  // provider in use hits a quota / rate limit. Off unless the user opts in.
  providerFallback: ProviderFallbackConfig

  // Network Settings
  systemProxyUrl: string

  // Logging Settings (persisted by main into settings/general.json; error
  // entries are always written regardless of this level)
  logLevel: LogLevel

  // 媒体文件保留期（T-597）：壳侧启动后延迟跑一次清理，删掉
  // `images/` `screenshots/` `media/` `clipboard-images/` 下 mtime 早于
  // 「N 天前」的文件。默认 30 天，设置页可改。
  mediaRetentionDays: number

  // git 可执行文件（T-617）：留空 = 自动探测（PATH → Git for Windows 安装位 → scoop/choco）。
  // **不经过壳**：worker 的 GitLocator 每次调用都读这个键，改完下一次工具调用就认。
  gitExecutable: string

  // Session model selection
  mainModelSelectionMode: MainModelSelectionMode
  projectSessionDefaultCollaborationMode: ProjectSessionDefaultCollaborationMode
  coworkDefaultPermissionMode: CoworkDefaultPermissionMode
  codexConfigs: CodexConfig[]
  projectDefaultDirectoryMode: ProjectDefaultDirectoryMode
  projectDefaultDirectory: string
  lastProjectDirectory: string
  recentWorkingTargets: RecentWorkingTarget[]
  defaultShell: string
  launchAtLogin: boolean

  updateSettings: (patch: Partial<SettingsStoreData>) => void
  pushRecentWorkingTarget: (target: {
    workingFolder: string
    sshConnectionId?: string | null
  }) => void
  clearRecentWorkingTargets: () => void
}

type SettingsStoreData = Omit<
  SettingsStore,
  'updateSettings' | 'pushRecentWorkingTarget' | 'clearRecentWorkingTargets'
>

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set) => ({
      provider: 'anthropic',
      apiKey: '',
      baseUrl: '',
      model: 'claude-sonnet-4-20250514',
      fastModel: 'claude-3-5-haiku-20241022',
      maxTokens: 32000,
      temperature: 0.7,
      systemPrompt: '',
      theme: DEFAULT_THEME_MODE,
      themePreset: DEFAULT_APP_THEME_PRESET,
      themeAccent: DEFAULT_APP_THEME_ACCENT,
      sshTerminalThemePreset: DEFAULT_SSH_TERMINAL_THEME_PRESET,
      language: detectSystemLanguage(),
      autoApprove: false,
      permissionPolicy: { ...DEFAULT_PERMISSION_POLICY },
      autoUpdateEnabled: true,
      clarifyAutoAcceptRecommended: false,
      clarifyPlanModeAutoSwitchTarget: 'off',
      devMode: false,
      thinkingEnabled: false,
      fastModeEnabled: false,
      reasoningEffort: 'medium',
      reasoningEffortByModel: {},
      builtinBrowserEnabled: true,
      hooksEnabled: false,
      browserUserDataReuseEnabled: true,
      browserUserDataSource: DEFAULT_BROWSER_USER_DATA_SOURCE,
      freeChatSites: DEFAULT_FREE_CHAT_SITES,
      freeChatOpenTabIds: [],
      freeChatActiveTabId: '',
      freeChatTabsCollapsed: false,
      contextCompressionEnabled: true,
      contextCompressionThreshold: 0.8,
      contextCapTokens: DEFAULT_GLOBAL_CONTEXT_CAP_TOKENS,
      sandboxEnabled: true,
      editorWorkspaceEnabled: false,
      editorRemoteLanguageServiceEnabled: false,
      maxParallelToolCalls: DEFAULT_MAX_PARALLEL_TOOL_CALLS,
      maxToolCallsPerTurn: DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      maxConcurrentSubAgents: DEFAULT_MAX_CONCURRENT_SUB_AGENTS,
      maxResidentTurns: DEFAULT_MAX_RESIDENT_TURNS,
      chatBottomReservePx: DEFAULT_CHAT_BOTTOM_RESERVE_PX,
      chatProcessBlockMaxVh: DEFAULT_CHAT_PROCESS_BLOCK_MAX_VH,
      toolResultFormat: 'toon',
      fileDiffViewMode: 'split',
      shellExecutionEndpoint: DEFAULT_SHELL_EXECUTION_ENDPOINT,
      customShellExecutable: '',
      shellEnvironmentVariablesText: '',
      userName: '',
      userAvatar: '',
      onboardingCompleted: false,
      onboardingCompletedAt: null,
      onboardingInterests: [],
      defaultSoulTemplateId: '',
      defaultPersonaId: '',
      conversationGuideSeen: false,
      memoryUseMemories: true,
      memoryScopeMode: 'hybrid',
      memoryMaxRolloutsPerStartup: 8,
      memoryMinRolloutIdleHours: 0,
      memoryMaxRawMemoriesForConsolidation: 500,
      memoryMaxUnusedDays: 180,
      memorySummaryBudgetTokens: 12_000,

      // Memory organization & recall settings
      memoryOrganizationEnabled: true,
      memoryOrganizationSchedule: 'nightly',
      memoryOrganizationNightlyTime: '00:00',
      memoryOrganizationModel: null,
      memoryOrganizationThinkingMode: 'default',
      memoryOrganizationReasoningEffort: '',
      memoryWarmThresholdEphemeral: 7,
      memoryWarmThresholdStandard: 30,
      memoryWarmThresholdLasting: 90,
      memoryColdThresholdEphemeral: 21,
      memoryColdThresholdStandard: 90,
      memoryColdThresholdLasting: 180,
      memoryRecallMaxNotes: 5,
      memoryRecallMaxChars: 4000,
      memoryRecallMinScore: 0,
      memoryRecallGlobalFallback: true,
      memoryRecallVisibility: true,

      // Appearance Settings
      backgroundColor: '',
      fontFamily: '',
      fontSize: 16,
      animationsEnabled: true,
      liveOutputAnimationStyle: 'agile',
      chatRenderDensity: 'compact',
      toolbarCollapsedByDefault: false,
      fileTreeShowHidden: false,
      leftSidebarWidth: LEFT_SIDEBAR_DEFAULT_WIDTH,
      conversationPanelFullWidth: false,

      // Speech (TTS) Settings (S-138)
      speechVoice: '',
      speechRate: 1,
      speechPitch: 1,

      // Search (iter-29 S-23)
      browserSearch: { ...DEFAULT_BROWSER_SEARCH_SETTINGS },
      legacyWebSearch: null,

      // API Request Timeout (seconds, 0 = no limit, default 100s)
      apiRequestTimeoutSeconds: 100,

      // Provider max retry attempts on 429/5xx (0 = unlimited, default 10)
      requestMaxRetries: 10,

      // T-674: retryable HTTP status codes (default 429 + 500-599)
      requestRetryableStatusCodes: createDefaultRequestRetryableStatusCodes(),

      // Provider fallback (iter-29 / S-21)
      providerFallback: createDefaultProviderFallback(),

      // Network Settings
      systemProxyUrl: '',

      // Logging Settings（dev 全开，打包版仅错误；壳侧见 T-381）
      logLevel: INITIAL_LOG_LEVEL,

      // 媒体文件保留期（T-597，壳侧 `media_retention.rs` 读同一个键）
      mediaRetentionDays: DEFAULT_MEDIA_RETENTION_DAYS,

      // git 可执行文件（T-617）：空 = 自动探测
      gitExecutable: '',

      // Session model selection
      mainModelSelectionMode: 'auto',
      projectSessionDefaultCollaborationMode: 'cowork',
      coworkDefaultPermissionMode: 'fullAccess',
      codexConfigs: [createDefaultCodexConfig()],
      projectDefaultDirectoryMode: 'last-used',
      defaultShell: '',
      launchAtLogin: false,
      projectDefaultDirectory: '',
      lastProjectDirectory: '',
      recentWorkingTargets: [],

      updateSettings: (patch) =>
        set((state) => {
          const nextPatch = {
            ...patch,
            ...(patch.maxParallelToolCalls === undefined
              ? {}
              : { maxParallelToolCalls: clampMaxParallelToolCalls(patch.maxParallelToolCalls) }),
            ...(patch.maxToolCallsPerTurn === undefined
              ? {}
              : { maxToolCallsPerTurn: clampMaxToolCallsPerTurn(patch.maxToolCallsPerTurn) }),
            ...(patch.maxConcurrentSubAgents === undefined
              ? {}
              : {
                  maxConcurrentSubAgents: clampMaxConcurrentSubAgents(patch.maxConcurrentSubAgents)
                }),
            ...(patch.maxResidentTurns === undefined
              ? {}
              : { maxResidentTurns: clampMaxResidentTurns(patch.maxResidentTurns) }),
            ...(patch.chatBottomReservePx === undefined
              ? {}
              : { chatBottomReservePx: clampChatBottomReservePx(patch.chatBottomReservePx) }),
            ...(patch.chatProcessBlockMaxVh === undefined
              ? {}
              : { chatProcessBlockMaxVh: clampChatProcessBlockMaxVh(patch.chatProcessBlockMaxVh) }),
            ...(patch.contextCapTokens === undefined
              ? {}
              : { contextCapTokens: clampGlobalContextCapTokens(patch.contextCapTokens) }),
            ...(patch.mediaRetentionDays === undefined
              ? {}
              : { mediaRetentionDays: clampMediaRetentionDays(patch.mediaRetentionDays) }),
            ...(patch.requestRetryableStatusCodes === undefined
              ? {}
              : {
                  requestRetryableStatusCodes: normalizeRequestRetryableStatusCodes(
                    patch.requestRetryableStatusCodes
                  )
                })
          }

          const hasChanges = (Object.keys(nextPatch) as Array<keyof SettingsStoreData>).some(
            (key) => !Object.is(state[key], nextPatch[key])
          )
          return hasChanges ? nextPatch : state
        }),
      pushRecentWorkingTarget: (target) =>
        set((state) => ({
          recentWorkingTargets: sanitizeRecentWorkingTargets([
            {
              workingFolder: normalizeWorkingFolderPath(target.workingFolder),
              sshConnectionId: target.sshConnectionId ?? null,
              updatedAt: Date.now()
            },
            ...state.recentWorkingTargets
          ])
        })),
      clearRecentWorkingTargets: () => set({ recentWorkingTargets: [] })
    }),
    {
      name: 'wishfulclaw-settings',
      // 42：T-597 新增 `mediaRetentionDays`（缺失 ⇒ 30 天，见 migrate）
      // 43：T-648 新增 `chatBottomReservePx`(100) / `chatProcessBlockMaxVh`(28vh)，缺失 ⇒ 默认值
      // 44：T-673 新增 `themeAccent`（默认 blue），缺失 / 非法 ⇒ 默认值
      // 45：T-674 新增 `requestRetryableStatusCodes`（默认 429 + 500-599）
      // 46：T-674 口径调整：500-599 固定始终保留，设置页只编辑 500 以下额外码
      version: 46,
      storage: createJSONStorage(() => ipcStorage),
      migrate: (persisted: unknown, version: number) => {
        return migrateSettings(persisted, version) as unknown as SettingsStore
      },
      partialize: (state) => ({
        provider: state.provider,
        baseUrl: state.baseUrl,
        model: state.model,
        fastModel: state.fastModel,
        maxTokens: state.maxTokens,
        temperature: state.temperature,
        systemPrompt: state.systemPrompt,
        theme: state.theme,
        themePreset: state.themePreset,
        themeAccent: state.themeAccent,
        sshTerminalThemePreset: state.sshTerminalThemePreset,
        language: state.language,
        autoApprove: state.autoApprove,
        permissionPolicy: state.permissionPolicy,
        autoUpdateEnabled: state.autoUpdateEnabled,
        clarifyAutoAcceptRecommended: state.clarifyAutoAcceptRecommended,
        clarifyPlanModeAutoSwitchTarget: state.clarifyPlanModeAutoSwitchTarget,
        devMode: state.devMode,
        thinkingEnabled: state.thinkingEnabled,
        fastModeEnabled: state.fastModeEnabled,
        reasoningEffort: state.reasoningEffort,
        reasoningEffortByModel: state.reasoningEffortByModel,
        contextCompressionEnabled: state.contextCompressionEnabled,
        contextCompressionThreshold: state.contextCompressionThreshold,
        contextCapTokens: clampGlobalContextCapTokens(state.contextCapTokens),
        sandboxEnabled: state.sandboxEnabled,
        editorWorkspaceEnabled: state.editorWorkspaceEnabled,
        editorRemoteLanguageServiceEnabled: state.editorRemoteLanguageServiceEnabled,
        maxParallelToolCalls: clampMaxParallelToolCalls(state.maxParallelToolCalls),
        maxToolCallsPerTurn: clampMaxToolCallsPerTurn(state.maxToolCallsPerTurn),
        maxConcurrentSubAgents: clampMaxConcurrentSubAgents(state.maxConcurrentSubAgents),
        maxResidentTurns: clampMaxResidentTurns(state.maxResidentTurns),
        chatBottomReservePx: clampChatBottomReservePx(state.chatBottomReservePx),
        chatProcessBlockMaxVh: clampChatProcessBlockMaxVh(state.chatProcessBlockMaxVh),
        toolResultFormat: state.toolResultFormat,
        fileDiffViewMode: state.fileDiffViewMode,
        shellExecutionEndpoint: normalizeShellExecutionEndpoint(state.shellExecutionEndpoint),
        customShellExecutable: state.customShellExecutable,
        shellEnvironmentVariablesText: state.shellEnvironmentVariablesText,
        userName: state.userName,
        userAvatar: state.userAvatar,
        onboardingCompleted: state.onboardingCompleted,
        onboardingCompletedAt: state.onboardingCompletedAt,
        onboardingInterests: state.onboardingInterests,
        defaultSoulTemplateId: state.defaultSoulTemplateId,
        defaultPersonaId: state.defaultPersonaId,
        conversationGuideSeen: state.conversationGuideSeen,
        memoryUseMemories: state.memoryUseMemories,
        memoryScopeMode: 'hybrid' as const,
        memoryMaxRolloutsPerStartup: state.memoryMaxRolloutsPerStartup,
        memoryMinRolloutIdleHours: state.memoryMinRolloutIdleHours,
        memoryMaxRawMemoriesForConsolidation: state.memoryMaxRawMemoriesForConsolidation,
        memoryMaxUnusedDays: state.memoryMaxUnusedDays,
        memorySummaryBudgetTokens: state.memorySummaryBudgetTokens,
        memoryOrganizationEnabled: state.memoryOrganizationEnabled,
        memoryOrganizationSchedule: state.memoryOrganizationSchedule,
        memoryOrganizationNightlyTime: state.memoryOrganizationNightlyTime,
        memoryOrganizationModel: state.memoryOrganizationModel,
        memoryOrganizationThinkingMode: state.memoryOrganizationThinkingMode,
        memoryOrganizationReasoningEffort: state.memoryOrganizationReasoningEffort,
        memoryWarmThresholdEphemeral: state.memoryWarmThresholdEphemeral,
        memoryWarmThresholdStandard: state.memoryWarmThresholdStandard,
        memoryWarmThresholdLasting: state.memoryWarmThresholdLasting,
        memoryColdThresholdEphemeral: state.memoryColdThresholdEphemeral,
        memoryColdThresholdStandard: state.memoryColdThresholdStandard,
        memoryColdThresholdLasting: state.memoryColdThresholdLasting,
        memoryRecallMaxNotes: state.memoryRecallMaxNotes,
        memoryRecallMaxChars: state.memoryRecallMaxChars,
        memoryRecallMinScore: state.memoryRecallMinScore,
        memoryRecallGlobalFallback: state.memoryRecallGlobalFallback,
        memoryRecallVisibility: state.memoryRecallVisibility,
        // Appearance Settings
        backgroundColor: state.backgroundColor,
        fontFamily: state.fontFamily,
        fontSize: state.fontSize,
        animationsEnabled: state.animationsEnabled,
        liveOutputAnimationStyle: state.liveOutputAnimationStyle,
        chatRenderDensity: state.chatRenderDensity,
        toolbarCollapsedByDefault: state.toolbarCollapsedByDefault,
        fileTreeShowHidden: state.fileTreeShowHidden,
        leftSidebarWidth: clampLeftSidebarWidth(state.leftSidebarWidth),
        conversationPanelFullWidth: state.conversationPanelFullWidth,
        // Speech (TTS) Settings (S-138)
        speechVoice: state.speechVoice,
        speechRate: state.speechRate,
        speechPitch: state.speechPitch,
        // Search (iter-29 S-23)
        browserSearch: state.browserSearch,
        legacyWebSearch: state.legacyWebSearch,
        apiRequestTimeoutSeconds: clampApiRequestTimeoutSeconds(
          state.apiRequestTimeoutSeconds
        ),
        requestMaxRetries: clampRequestMaxRetries(state.requestMaxRetries),
        requestRetryableStatusCodes: normalizeRequestRetryableStatusCodes(
          state.requestRetryableStatusCodes
        ),
        providerFallback: normalizeProviderFallback(state.providerFallback),
        // Network Settings
        systemProxyUrl: state.systemProxyUrl,
        // Logging Settings
        logLevel: normalizeLogLevel(state.logLevel),
        // 媒体文件保留期（T-597）
        mediaRetentionDays: clampMediaRetentionDays(state.mediaRetentionDays),
        // git 可执行文件（T-617）
        gitExecutable: normalizeGitExecutable(state.gitExecutable),
        // Session model selection
        mainModelSelectionMode: state.mainModelSelectionMode,
        projectSessionDefaultCollaborationMode: state.projectSessionDefaultCollaborationMode,
        coworkDefaultPermissionMode: state.coworkDefaultPermissionMode,
        codexConfigs: state.codexConfigs,
        projectDefaultDirectoryMode: state.projectDefaultDirectoryMode,
        projectDefaultDirectory: state.projectDefaultDirectory,
        lastProjectDirectory: state.lastProjectDirectory,
        recentWorkingTargets: state.recentWorkingTargets,
        defaultShell: state.defaultShell,
        launchAtLogin: state.launchAtLogin,
        builtinBrowserEnabled: state.builtinBrowserEnabled,
        hooksEnabled: state.hooksEnabled,
        browserUserDataReuseEnabled: state.browserUserDataReuseEnabled,
        browserUserDataSource: normalizeBrowserUserDataSource(state.browserUserDataSource),
        freeChatSites: state.freeChatSites,
        freeChatOpenTabIds: state.freeChatOpenTabIds,
        freeChatActiveTabId: state.freeChatActiveTabId,
        freeChatTabsCollapsed: state.freeChatTabsCollapsed
        // NOTE: apiKey is intentionally excluded from localStorage persistence.
        // In production, it should be stored securely in the main process.
      })
    }
  )
)
