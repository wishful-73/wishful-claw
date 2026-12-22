import { useEffect } from 'react'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { dbLoadAll } from '@renderer/stores/chat-store/db-helpers'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
// 内置界面走座位注册（T-386）：导入即注册，sidebar / chat.frame 的最低优先项。
import '@renderer/lib/slots/builtin-slots'
import { TitleBar } from './TitleBar'
import { RightPanel } from './RightPanel'
import { CommandPalette } from './CommandPalette'
import { PluginPanelDialog } from './plugin-panel-dialog'
import { LocalImagePreviewDialog } from '@renderer/components/chat/LocalImagePreviewDialog'

// ─── Title resolver ───


// ─── MainLayout ───

export function MainLayout(): React.JSX.Element {

  const ensureDefaultProject = useChatStore((s) => s.ensureDefaultProject)
  // T-626-26：dsh 的 `shell.bottom`（应用底部栏，single 座）—— 无条目时不渲染包裹层。
  const shellBottomEntries = useSlotEntries('shell.bottom')
  // T-626-79：dsh 的 `shell.leading`（壳层左侧，single 座）—— 左侧栏收起时才挂载（上游语义）。
  const shellLeadingEntries = useSlotEntries('shell.leading')
  const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen)

  // 视口自己变窄时也要收侧（S-131 路径二）。
  //
  // 收侧判定只在「展开 / 拖宽某一侧」时跑，窗口被拖小没有动作可挂：两侧面板同开
  // （左 370 + 右 370）时把窗口拖到 900，聊天窗只剩 160 —— 破了 CHAT_MIN_WIDTH 的底线，
  // 而所有 width 值都没人质疑过。这里补一手：只在**变窄**时重跑判定（变宽不动，
  // 收掉的面板不会自动弹回 —— 与「拖宽就把面板拉回来」是两回事，需要用户自己点开）。
  //
  // 但「变窄」不等于「用户把窗口拖小了」：窗口**最小化 / 隐藏**时 WebView2 会把视口
  // 报成一个占位尺寸（本机实测 1680×1072 → **144×18**），恢复时再报回来。按这个读数
  // 跑判定，左侧栏必然被当成「聊天窗只剩 144px」收掉；而恢复只算变宽、判定不跑，
  // 于是左栏再也回不来 —— 外观就是「切走一次再回来，面板像被重新初始化过」。
  // 壳的窗口下限是 900（`src/main/index.ts:116` 的 `minWidth`），
  // 低于一半的宽度不可能是用户拖出来的真实视口，直接跳过判定。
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
          // messageCount === 0 → no messages to load, mark as loaded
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
    <TooltipProvider>
      {/*
        T-494：底色读 dsh 的皮肤 token，不写死 `bg-background`。
        `tokens.css:16` 把这套 token 单向映射过来（`:root { --dsw-alias-bg-base: var(--background) }`），
        所以没有插件动它时，这里就是原来那个颜色、外观一字不差；
        而壁纸类插件会在 `body` 上把它改成 `transparent`（`dsh-boot-suite` 的 `html.dsh-cw-* body` 规则），
        这层跟着让开，`z-index:-2` 的壁纸层才透得出来。
        实测（T-494 §二.2）：`:root` = `#f4f7fb`、`body` = `transparent` —— 变量链本来是通的，
        只是这里没读它。
      */}
      <div className="relative flex h-screen flex-col overflow-hidden bg-[var(--dsw-alias-bg-base)]">
        {/* T-626-26：上方三栏一行（min-h-0 flex-1），底栏 `shell.bottom` 在根 flex-col 下独立成行 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left: NavRail + Sidebar（内置项 priority=0，插件可顶替） */}
          <SlotOutlet name="sidebar" />

          {/* Center: Title bar + Content */}
          <div className="flex min-w-0 flex-1 flex-col">
            <TitleBar />

            <div className="flex min-h-0 flex-1 overflow-hidden">
              {/* Main content */}
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <SlotOutlet name="chat.frame" />
              </div>

              {/* Right panel — always mounted so browser webview stays alive */}
              <RightPanel />
            </div>
          </div>
        </div>

        {/* T-626-26：dsh 的 `shell.bottom`（应用底部栏，single 座）—— 横跨全宽。
            无条目时不渲染包裹层（不留占位，界面/布局与改动前完全一致）；有条目时由上方
            `min-h-0 flex-1` 行让出高度，自身高度由插件内容决定。 */}
        {shellBottomEntries.length > 0 && (
          <div className="shrink-0">
            <SlotOutlet name="shell.bottom" props={{}} />
          </div>
        )}

        {/* T-626-79：dsh 的 `shell.leading`（壳层左侧，single 座）—— 左侧栏收起时挂到标题栏侧栏开关右侧；
            空座不渲染（不留占位、界面与改动前完全一致）。 */}
        {!leftSidebarOpen && shellLeadingEntries.length > 0 && (
          <div className="absolute left-11 top-1.5 z-[15] flex items-center">
            <SlotOutlet name="shell.leading" props={{}} />
          </div>
        )}

        {/* Command palette overlay */}
        <CommandPalette />

        {/* T-494：侧栏 `sidebar.item` 点开的插件面板 —— 大弹窗（非模态，不挡侧栏） */}
        <PluginPanelDialog />

        {/* Fullscreen preview for image paths clicked in agent replies */}
        <LocalImagePreviewDialog />

        {/* T-386：插件浮层座（空时什么都不渲染，不占位） */}
        <SlotOutlet name="shell.overlay" />
      </div>
    </TooltipProvider>
  )
}
