/**
 * 主内容区 —— T-386 从 `MainLayout` 抽出来的。
 *
 * 抽出来只为一件事：`chat.frame` 座位要能注册它。`MainLayout` 里改由
 * `<SlotOutlet name="chat.frame" />` 渲染，内置项由 `builtin-slots` 注册（priority 0），
 * 插件项优先级更高时自然顶替。
 */

import { Suspense } from 'react'
import { PenTool, GitBranch } from 'lucide-react'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore } from '@renderer/stores/chat-store'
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
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const activeProject = useChatStore((s) => s.projects.find((p) => p.id === s.activeProjectId))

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
