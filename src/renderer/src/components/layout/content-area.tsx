/**
 * 主内容区 —— T-386 从 `MainLayout` 抽出来的。
 *
 * 抽出来只为一件事：`chat.frame` 座位要能注册它。`MainLayout` 里改由
 * `<SlotOutlet name="chat.frame" />` 渲染，内置项由 `builtin-slots` 注册（priority 0），
 * 插件项优先级更高时自然顶替。
 *
 * T-441：最前面插了一层「插件主区面板」判定 —— 侧栏 `sidebar.panellist` 的图标被点中时，
 * 主区换成插件在 `layout.main` 里注册的那一块（dsh 的 `main` 座）。没有选中时下面的
 * 逻辑一行不变，也就是「没插件时界面与以前一字不差」。
 */

import { Suspense } from 'react'
import { PenTool, GitBranch } from 'lucide-react'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { useMainPanelStore } from '@renderer/stores/main-panel-store'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { SessionConversationPane } from './SessionConversationPane'
import { PlaceholderPage } from './PlaceholderPage'
import { AutomationPage } from '@renderer/components/automation/AutomationPage'
import { TaskBoardPage } from '@renderer/components/taskboard/TaskBoardPage'
import { FreeChatPage } from '@renderer/components/free-chat/FreeChatPage'
import { ChatHomePage } from '@renderer/components/chat/ChatHomePage'
import { ProjectHomePage } from '@renderer/components/chat/ProjectHomePage'
import { ProjectArchivePage } from '@renderer/components/chat/ProjectArchivePage'
import { LazySettingsPage as SettingsPage } from '@renderer/components/settings/settings-page-lazy'
import { PersonaPanel } from '@renderer/components/settings/PersonaPanel'

export function ContentArea(): React.JSX.Element {
  const chatView = useUIStore((s) => s.chatView)
  const settingsPageOpen = useUIStore((s) => s.settingsPageOpen)
  const drawPageOpen = useUIStore((s) => s.drawPageOpen)
  const tasksPageOpen = useUIStore((s) => s.tasksPageOpen)
  const taskBoardPageOpen = useUIStore((s) => s.taskBoardPageOpen)
  const freeChatPageOpen = useUIStore((s) => s.freeChatPageOpen)
  const activeMainKey = useMainPanelStore((s) => s.activeKey)
  const mainEntries = useSlotEntries('layout.main')
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const activeProject = useChatStore((s) => s.projects.find((p) => p.id === s.activeProjectId))

  /**
   * T-441：插件面板优先于一切内置页面。
   *
   * `key` 只在这里读一次：找不到（插件刚被卸 / 还没加载完）就当作没选，往下走内置分支。
   * 不在这里清 `activeKey` —— 插件重新启用后用户希望回到同一个面板。
   */
  const activeMainEntry =
    activeMainKey === null
      ? undefined
      : mainEntries.find((e) => e.key === activeMainKey || e.panelId === activeMainKey)
  if (activeMainEntry !== undefined) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
        <SlotOutlet name="layout.main" only={activeMainEntry.id} />
      </div>
    )
  }

  // Settings page (inline overlay) —— 按需加载，首屏不下载（T-026）
  if (settingsPageOpen) {
    return (
      <Suspense fallback={null}>
        <SettingsPage />
      </Suspense>
    )
  }

  // Feature page toggles (opened from within chat context)
  if (drawPageOpen) return <PlaceholderPage title="Draw" iterLabel="后续" icon={PenTool} />
  if (tasksPageOpen) return <AutomationPage />
  if (taskBoardPageOpen) return <TaskBoardPage />
  if (freeChatPageOpen) return <FreeChatPage />

  // Chat views
  switch (chatView) {
    case 'home':
      return <ChatHomePage />
    case 'project':
      return <ProjectHomePage />
    case 'session':
      return <SessionConversationPane sessionId={activeSessionId} />
    case 'persona':
      return <PersonaPanel workingFolder={activeProject?.workingFolder} />
    case 'archive':
      return <ProjectArchivePage />
    case 'git':
      return <PlaceholderPage title="Git" iterLabel="后续" icon={GitBranch} />
    default:
      return <ChatHomePage />
  }
}
