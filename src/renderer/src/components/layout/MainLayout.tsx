import { useEffect, Suspense } from 'react'
import { PenTool, GitBranch } from 'lucide-react'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { dbLoadAll } from '@renderer/stores/chat-store/db-helpers'
import { WorkspaceSidebar } from './WorkspaceSidebar'
import { TitleBar } from './TitleBar'
import { RightPanel } from './RightPanel'
import { RuntimeStatusPanel } from './RuntimeStatusPanel'
import { CommandPalette } from './CommandPalette'
import { LocalImagePreviewDialog } from '@renderer/components/chat/LocalImagePreviewDialog'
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

// 鈹€鈹€鈹€ Content area 鈹€鈹€鈹€

function ContentArea(): React.JSX.Element {
  const chatView = useUIStore((s) => s.chatView)
  const settingsPageOpen = useUIStore((s) => s.settingsPageOpen)
  const drawPageOpen = useUIStore((s) => s.drawPageOpen)
  const tasksPageOpen = useUIStore((s) => s.tasksPageOpen)
  const taskBoardPageOpen = useUIStore((s) => s.taskBoardPageOpen)
  const freeChatPageOpen = useUIStore((s) => s.freeChatPageOpen)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const activeProject = useChatStore((s) =>
    s.projects.find((p) => p.id === s.activeProjectId)
  )

  // Settings page (inline overlay) 鈥斺€?鎸夐渶鍔犺浇锛岄灞忎笉涓嬭浇锛圱-026锛?
  if (settingsPageOpen) {
    return (
      <Suspense fallback={null}>
        <SettingsPage />
      </Suspense>
    )
  }

  // Feature page toggles (opened from within chat context)
  if (drawPageOpen) return <PlaceholderPage title="Draw" iterLabel="鍚庣画" icon={PenTool} />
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
      return (
        <PersonaPanel workingFolder={activeProject?.workingFolder} />
      )
    case 'archive':
      return <ProjectArchivePage />
    case 'git':
      return <PlaceholderPage title="Git" iterLabel="鍚庣画" icon={GitBranch} />
    default:
      return <ChatHomePage />
  }
}

// 鈹€鈹€鈹€ Title resolver 鈹€鈹€鈹€


// 鈹€鈹€鈹€ MainLayout 鈹€鈹€鈹€

export function MainLayout(): React.JSX.Element {

  const runtimeStatusPanelOpen = useUIStore((s) => s.runtimeStatusPanelOpen)
  const ensureDefaultProject = useChatStore((s) => s.ensureDefaultProject)

  // 瑙嗗彛鑷繁鍙樼獎鏃朵篃瑕佹敹渚э紙S-131 璺緞浜岋級銆?
  //
  // 鏀朵晶鍒ゅ畾鍙湪銆屽睍寮€ / 鎷栧鏌愪竴渚с€嶆椂璺戯紝绐楀彛琚嫋灏忔病鏈夊姩浣滃彲鎸傦細涓や晶闈㈡澘鍚屽紑
  // 锛堝乏 370 + 鍙?370锛夋椂鎶婄獥鍙ｆ嫋鍒?900锛岃亰澶╃獥鍙墿 160 鈥斺€?鐮翠簡 CHAT_MIN_WIDTH 鐨勫簳绾匡紝
  // 鑰屾墍鏈?width 鍊奸兘娌′汉璐ㄧ枒杩囥€傝繖閲岃ˉ涓€鎵嬶細鍙湪**鍙樼獎**鏃堕噸璺戝垽瀹氾紙鍙樺涓嶅姩锛?
  // 鏀舵帀鐨勯潰鏉夸笉浼氳嚜鍔ㄥ脊鍥?鈥斺€?涓庛€屾嫋瀹藉氨鎶婇潰鏉挎媺鍥炴潵銆嶆槸涓ゅ洖浜嬶紝闇€瑕佺敤鎴疯嚜宸辩偣寮€锛夈€?
  //
  // 浣嗐€屽彉绐勩€嶄笉绛変簬銆岀敤鎴锋妸绐楀彛鎷栧皬浜嗐€嶏細绐楀彛**鏈€灏忓寲 / 闅愯棌**鏃?WebView2 浼氭妸瑙嗗彛
  // 鎶ユ垚涓€涓崰浣嶅昂瀵革紙鏈満瀹炴祴 1680脳1072 鈫?**144脳18**锛夛紝鎭㈠鏃跺啀鎶ュ洖鏉ャ€傛寜杩欎釜璇绘暟
  // 璺戝垽瀹氾紝宸︿晶鏍忓繀鐒惰褰撴垚銆岃亰澶╃獥鍙墿 144px銆嶆敹鎺夛紱鑰屾仮澶嶅彧绠楀彉瀹姐€佸垽瀹氫笉璺戯紝
  // 浜庢槸宸︽爮鍐嶄篃鍥炰笉鏉?鈥斺€?澶栬灏辨槸銆屽垏璧颁竴娆″啀鍥炴潵锛岄潰鏉垮儚琚噸鏂板垵濮嬪寲杩囥€嶃€?
  // 澹崇殑绐楀彛涓嬮檺鏄?900锛坄src/main/index.ts:116` 鐨?`minWidth`锛夛紝
  // 浣庝簬涓€鍗婄殑瀹藉害涓嶅彲鑳芥槸鐢ㄦ埛鎷栧嚭鏉ョ殑鐪熷疄瑙嗗彛锛岀洿鎺ヨ烦杩囧垽瀹氥€?
  const MIN_REAL_VIEWPORT_WIDTH = 480
  useEffect(() => {
    let lastWidth = window.innerWidth
    const onResize = (): void => {
      const width = window.innerWidth
      if (width >= MIN_REAL_VIEWPORT_WIDTH && width < lastWidth) {
        useUIStore.getState().enforceViewportWidthGuard()
      }
      lastWidth = width
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Load projects + sessions from DB on startup, then ensure default project
  useEffect(() => {
    void (async () => {
      if (useChatStore.getState().sessions.length > 0) return
      const data = await dbLoadAll()
      if (data && data.projects.length > 0) {
        // Build project map for session hydration
        const projectMap = new Map(data.projects.map((p) => [p.id, p]))

        // Hydrate sessions: inherit workingFolder from project if session doesn't have one
        const sessions = data.sessions.map((session) => {
          if (session.projectId) {
            const project = projectMap.get(session.projectId)
            if (project) {
              if (!session.workingFolder && project.workingFolder) {
                session.workingFolder = project.workingFolder
              }
              if (!session.sshConnectionId && project.sshConnectionId) {
                session.sshConnectionId = project.sshConnectionId
              }
            }
          }
          // messageCount === 0 鈫?no messages to load, mark as loaded
          if (session.messageCount === 0) {
            session.messagesLoaded = true
            session.loadedRangeStart = 0
            session.loadedRangeEnd = 0
            session.lastKnownMessageCount = 0
          }
          return session
        })

        // Use set() so immer runs syncSessionsById and creates proper drafts
        let nextActiveSessionId: string | null = null
        let nextActiveProjectId: string | null = null

        useChatStore.setState((state) => {
          state.projects = data.projects
          state.sessions = sessions
          // Rebuild sessionsById index
          state.sessionsById = {}
          for (let i = 0; i < sessions.length; i++) {
            state.sessionsById[sessions[i].id] = i
          }

          nextActiveSessionId = sessions[0]?.id ?? null
          state.activeSessionId = null

          const firstSession = sessions[0]
          nextActiveProjectId = firstSession
            ? firstSession.scope === 'project' ? firstSession.projectId ?? null : null
            : data.projects[0]?.id ?? null
          state.activeProjectId = nextActiveProjectId
        })

        // Load messages for the active session (like WishfulClaw does)
        if (nextActiveSessionId) {
          await useChatStore.getState().setActiveSession(nextActiveSessionId)
          await useChatStore.getState().loadRecentSessionMessages(nextActiveSessionId)
          // Restore the active session's persisted agent Todo list.
          void import('@renderer/stores/task-store')
            .then(({ useTaskStore }) => {
              void useTaskStore.getState().loadTasksForSession(nextActiveSessionId!)
            })
            .catch((err) => {
              console.warn('[MainLayout] Failed to restore session tasks:', err)
            })
          // Navigate to session view so user sees the conversation directly
          useUIStore.getState().navigateToSession(nextActiveSessionId)
        }
      } else {
        // No projects in DB, ensure default
        void ensureDefaultProject()
      }
    })()
  }, [ensureDefaultProject])

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-screen overflow-hidden bg-background">
        {/* Left: NavRail + Sidebar */}
        <WorkspaceSidebar />

        {/* Center: Title bar + Content */}
        <div className="flex min-w-0 flex-1 flex-col">
          <TitleBar />

          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Main content */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <ContentArea />
            </div>

            {/* Right panel 鈥?always mounted so browser webview stays alive */}
            <RightPanel />
          </div>
        </div>

        {/* Runtime status panel (bottom or floating) */}
        {runtimeStatusPanelOpen && <RuntimeStatusPanel />}

        {/* Command palette overlay */}
        <CommandPalette />

        {/* Fullscreen preview for image paths clicked in agent replies */}
        <LocalImagePreviewDialog />
      </div>
    </TooltipProvider>
  )
}
