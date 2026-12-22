import { useTranslation } from 'react-i18next'
import { FolderOpen, Globe, HelpCircle, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, SquareTerminal } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore } from '@renderer/stores/chat-store'
import { UpdateIndicator } from '@renderer/components/updater/UpdateIndicator'
import { useUpdateContext } from '@renderer/components/updater/update-context'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { WindowControls } from './WindowControls'

interface TitleBarProps {
  title?: string
  subtitle?: string | null
  tooltip?: string | null
  showSidebarToggle?: boolean
}

export function TitleBar({
  showSidebarToggle = true
}: TitleBarProps): React.JSX.Element {
  const { t } = useTranslation('layout')
  const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen)
  const toggleLeftSidebar = useUIStore((s) => s.toggleLeftSidebar)
  const rightPanelOpen = useUIStore((s) => s.rightPanelOpen)
  const toggleRightPanel = useUIStore((s) => s.toggleRightPanel)
  const ensureFilesTab = useUIStore((s) => s.ensureFilesTab)
  const ensureBrowserTab = useUIStore((s) => s.ensureBrowserTab)
  const toggleBottomTerminalDock = useUIStore((s) => s.toggleBottomTerminalDock)
  const openSettings = useUIStore((s) => s.openSettings)
  // 更新图标的状态归 App 所有，中间隔着 MainLayout，所以走 context 而不是逐层透传 props。
  const update = useUpdateContext()

  // Get current session ID and terminal dock state
  const currentSessionId = useChatStore((s) => s.activeSessionId)
  const bottomTerminalDockOpen = useUIStore((s) =>
    currentSessionId ? Boolean(s.bottomTerminalDockOpenBySessionId[currentSessionId]) : false
  )

  // Session title is only shown when the content area actually renders the
  // session conversation pane (mirrors MainLayout ContentArea conditions).
  const isSessionPage = useUIStore(
    (s) =>
      !s.settingsPageOpen &&
      s.activeNavItem === 'chat' &&
      !s.tasksPageOpen &&
      !s.taskBoardPageOpen &&
      !s.freeChatPageOpen &&
      s.chatView === 'session'
  )
  const sessionTitle = useChatStore(
    (s) => s.sessions.find((item) => item.id === s.activeSessionId)?.title ?? ''
  )

  // Only show file/terminal buttons in project-level sessions (has workingFolder)
  const hasProject = useChatStore((s) => {
    const session = s.sessions.find((item) => item.id === s.activeSessionId)
    if (session?.workingFolder) return true
    // Inherit from project if session doesn't have its own workingFolder
    if (session?.projectId) {
      const project = s.projects.find((p) => p.id === session.projectId)
      return Boolean(project?.workingFolder) || Boolean(project?.sshConnectionId)
    }
    return false
  })

  // T-626-27：dsh 的 `conversation.header`（会话视图顶部整条，single / session-maybe）。
  // 只包左侧导航 / 会话标题段；窗口控制区与拖拽外壳保留在外（§六），空座走原结构。
  const headerEntries = useSlotEntries('conversation.header')
  // T-626-15：dsh 的 `conversation.header.leading`（single / root）。空座不渲染任何节点。
  const leadingEntries = useSlotEntries('conversation.header.leading')
  // T-626-28：dsh 的 `conversation.session.header.lineage`（single / session）。
  const lineageEntries = useSlotEntries('conversation.session.header.lineage')

  // T-500：底色读 dsh 的 `--dsw-alias-bg-base`（规则在 main.css 的 `.titlebar-surface`）。
  // 原卡写死 `bg-background/90`：聊天背景插件把 body 上的该 token 改成 transparent 后，
  // 只有这个 40px 顶栏还是 93% 白，背景图在顶部被切出一条。
  return (
    <header className="titlebar-drag titlebar-surface flex h-10 shrink-0 items-center justify-between backdrop-blur">
      {/* Left: sidebar toggle (always visible) + session title (session page only) */}
      {headerEntries.length > 0 ? (
        <SlotOutlet name="conversation.header" props={{}} />
      ) : (
        <div className="flex min-w-0 items-center gap-1 px-2">
          {showSidebarToggle && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  onClick={toggleLeftSidebar}
                  className="titlebar-no-drag flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {leftSidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('topbar.toggleSidebar', { defaultValue: 'Toggle sidebar' })}</TooltipContent>
            </Tooltip>
          )}

          {leadingEntries.length > 0 && (
            <SlotOutlet name="conversation.header.leading" props={{}} />
          )}

          {isSessionPage &&
            (lineageEntries.length > 0 ? (
              <SlotOutlet
                name="conversation.session.header.lineage"
                props={{ lineageSessionId: currentSessionId ?? '', displayTitle: sessionTitle }}
              />
            ) : (
              sessionTitle && (
                <span
                  title={sessionTitle}
                  className="max-w-[40vw] truncate text-sm font-medium text-foreground/85"
                >
                  {sessionTitle}
                </span>
              )
            ))}
        </div>
      )}

      {/* Right: update indicator, about, files, browser, terminal, right panel toggle, window controls */}
      <div className="flex items-center gap-1 px-2">
        {update ? (
          <UpdateIndicator state={update.state} onClick={update.showDetails} />
        ) : null}

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => openSettings('about')}
              className="titlebar-no-drag flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <HelpCircle className="size-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('topbar.about', { defaultValue: '关于' })}</TooltipContent>
        </Tooltip>

        {hasProject && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={() => ensureFilesTab()}
                className="titlebar-no-drag flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <FolderOpen className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('topbar.files', { defaultValue: 'Files' })}</TooltipContent>
          </Tooltip>
        )}

        {/* The browser needs no working folder, so unlike files/terminal it stays available
            in global sessions too — same reach as the right panel's own 「add → browser」. */}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => ensureBrowserTab(undefined, currentSessionId)}
              className="titlebar-no-drag flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Globe className="size-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('topbar.browser', { defaultValue: '浏览器' })}</TooltipContent>
        </Tooltip>

        {hasProject && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={() => currentSessionId && toggleBottomTerminalDock(currentSessionId)}
                className={`titlebar-no-drag flex size-7 items-center justify-center rounded-md transition-colors ${bottomTerminalDockOpen ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
              >
                <SquareTerminal className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('topbar.terminal', { defaultValue: 'Terminal' })}</TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={toggleRightPanel}
              className={`titlebar-no-drag flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-foreground ${
                rightPanelOpen ? 'text-foreground bg-accent' : 'text-muted-foreground'
              }`}
            >
              {rightPanelOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('topbar.toggleRightPanel', { defaultValue: 'Toggle right panel' })}</TooltipContent>
        </Tooltip>

        <WindowControls />
      </div>
    </header>
  )
}
