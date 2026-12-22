// ─── Types ───

export type AppMode = 'chat' | 'clarify' | 'cowork' | 'code' | 'acp'

export type NavItem =
  | 'chat'
  | 'channels'
  | 'resources'
  | 'skills'
  | 'souls'
  | 'sync'
  | 'translate'
  | 'tasks'

export type ChatView = 'home' | 'project' | 'archive' | 'git' | 'session' | 'persona'

export type RightPanelSection = 'execution' | 'resources' | 'collaboration' | 'monitoring'
export type AgentFilesTab = 'files' | 'changes'
export type AgentFilesChangeSource = 'all' | 'agent' | 'git'
export type RightPanelTabKind =
  | 'activity'
  | 'memory'
  | 'context'
  | 'review'
  | 'files'
  | 'preview'
  | 'browser'
  | 'subagent'
  | 'terminal'
  | 'goal'
  | 'summary'
  | 'timeline'
  /**
   * T-478：插件注册的右侧栏 tab（`sidebarRightTabs`）。
   *
   * 只作为**渲染层合成条目**的 kind：真身不在 `rightPanelTabs` 里，
   * 内容由座位 `sidebar.right.pane.tab` 按 tab id 取。
   */
  | 'plugin'

export interface RightPanelTabInstance {
  id: string
  /** T-626-73：插件 tab 对应的 tab 类型定义 id（标题座 `key`）。 */
  pluginTabId?: string
  kind: RightPanelTabKind
  title: string
  closable: boolean
  sessionId?: string | null
  toolUseId?: string | null
  inlineText?: string | null
  processId?: string
  terminalSource?: 'local' | 'ssh'
  localTabId?: string
  sshTabId?: string
  previewTabId?: string
  projectId?: string | null
  goalId?: string | null
  initialChangeId?: string | null
  selectionRequestId?: number
  modified?: boolean
  createdAt: number
}

/**
 * T-429：插件声明的设置页（dsh `settings.section` 座）。
 *
 * id 形如 `slot:<SlotEntry.id>`：条目的诞生/消失是运行期的，不可能进静态枚举，
 * 但也**不能直接用裸 string** —— 那样 `settingsTab === 'provder'` 这类拼写错误就不会报错。
 */
export type SlotSettingsTab = `slot:${string}`

export type SettingsTab =
  | 'provider'
  | 'modelManagement'
  | 'runtime'
  | 'memory'
  | 'shortcuts'
  | 'general'
  | 'persona'
  | 'about'
  | 'logs'
  | 'diagnostics'
  | 'usage'
  | 'permission'
  | 'channel'
  | 'plugin'
  | 'webSearch'
  | 'extension'
  | 'mcp'

  | 'ssh'
  | 'skills'
  | SlotSettingsTab

const SETTINGS_TABS: ReadonlySet<string> = new Set<SettingsTab>([
  'provider',
  'modelManagement',
  'runtime',
  'memory',
  'shortcuts',
  'general',
  'persona',
  'about',
  'logs',
  'diagnostics',
  'usage',
  'permission',
  'channel',
  'plugin',
  'webSearch',
  'extension',
  'mcp',
  'ssh',
  'skills'
])

export function normalizeSettingsTab(raw: unknown): SettingsTab {
  if (typeof raw !== 'string') return 'provider'
  if (SETTINGS_TABS.has(raw)) return raw as SettingsTab
  // T-429：插件声明的设置页（`slot:<entryId>`）也必须能恢复 ——
  // 否则从插件页刷新一次就被弹回「服务商」。
  if (raw.startsWith('slot:')) return raw as SlotSettingsTab
  return 'provider'
}

export type PreviewSource = 'file' | 'dev-server' | 'markdown' | 'diff'
export type DiffSource = 'git' | 'agent'
export type GitChangeSection = 'staged' | 'unstaged' | 'untracked' | 'conflicted'

export type DetailPanelContent =
  | { type: 'subagent'; toolUseId?: string; text?: string }
  | { type: 'terminal'; processId: string }
  | { type: 'change-review'; runId: string; initialChangeId?: string | null }
  | { type: 'document'; title: string; content: string }
  | { type: 'report'; title: string; data: unknown }

export interface MessageListViewState {
  scrollOffset: number
  messageCount: number
  loadedRangeStart: number
  loadedRangeEnd: number
}
