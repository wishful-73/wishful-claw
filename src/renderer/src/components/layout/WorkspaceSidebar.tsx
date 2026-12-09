// 500 行豁免（2026-10-29，行数以实际为准，AGENTS.md §大文件拆分 第 5 条第 3 类）：
// 单组件同时承载「导航按钮 / 会话与项目树 / 插件视图入口 / 拖拽调宽 / 插件中心弹窗」五块，
// 全部共享同一组 store 派生值与本地展开态（展开集合、排序模式、悬停定时器）。拆出去要
// 跨文件传十几个 props 并新增中间层，反而更难追踪状态来源 —— 代价值得，收益不足。
import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { useTranslation } from 'react-i18next'
import { MessageSquare, Settings, Plus, Puzzle, ChevronRight, CalendarDays, ArrowDownAZ, ListFilter, SquareKanban, Plug, Clock3, Globe, RotateCw } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuLabel } from '@renderer/components/ui/dropdown-menu'
import { useUIStore } from '@renderer/stores/ui-store'
import { useChatStore, type Session } from '@renderer/stores/chat-store'
import { useExtensionStore } from '@renderer/stores/extension-store'
import { cn } from '@renderer/lib/utils'
import { APP_VERSION_LABEL } from '@renderer/lib/app-version'
import { toast } from 'sonner'
import { WorkingFolderSelectorDialog } from '@renderer/components/chat/WorkingFolderSelectorDialog'
import { WISHFUL_CLAW_DISPLAY_NAME, WISHFUL_CLAW_DEV_DISPLAY_NAME } from '@shared/data-dir'

// ─── Helpers ───
import { SessionItem, ProjectItem, sortProjects, sortSessions, readProjectSortMode, writeProjectSortMode, PROJECT_SORT_MODES, type ProjectSortMode } from './workspace-sidebar-items'
import { buildSidebarSessionsSignature } from './sidebar-sessions-signature'
import { ResizeHandle, renderNavItem, renderSplitNavItem, NavButtonItem } from './workspace-sidebar-nav'
import { SidebarPluginItems } from './sidebar-plugin-items'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { crashedSeats } from '@renderer/lib/slots/dsh-slot-names'
import { isOfficialMarketId } from '@renderer/lib/extensions/official-market'
import { PluginCenterDialog } from '@renderer/components/extension-center/plugin-center-dialog'
import { clampLeftSidebarWidth } from './right-panel-defs'
import * as React from 'react'

export function WorkspaceSidebar(): React.JSX.Element | null {
  const { t } = useTranslation('layout')
  const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen)
  const leftSidebarWidth = useUIStore((s) => s.leftSidebarWidth)
  const setActiveNavItem = useUIStore((s) => s.setActiveNavItem)
  const navigateToHome = useUIStore((s) => s.navigateToHome)
  const navigateToSession = useUIStore((s) => s.navigateToSession)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const [isDevelopment, setIsDevelopment] = useState(false)

  useEffect(() => {
    let mounted = true
    void ipcClient.invoke('app:is-development').then((value) => {
      if (mounted) setIsDevelopment(value === true)
    })
    return () => { mounted = false }
  }, [])

  // S-247：**不要直接订 `s.sessions` 数组。**
  // store 走 immer，`appendTextDelta` 一帧就会把 sessions / session / messages / message
  // 整条路径换成新引用 —— 直接订数组意味着每个流式帧侧栏 36 个会话全部重渲染，
  // 连同右键菜单 / 下拉 / Tooltip 一起重建。DOM 一个节点都不变，纯粹产垃圾，
  // 实测 0 卡片、0 DOM 变化下仍能涨到 3~4 MB/s。
  // 侧栏只关心元数据，订签名即可：签名不变就不换引用。
  // 签名只覆盖侧栏**真读**的 5 个字段（id / title / pinned / updatedAt / projectId），
  // 字段清单与「为什么别的字段不进」都在 sidebar-sessions-signature.ts 里，
  // 且有回归测试盯着 —— 加字段忘了分类会直接红。
  const sessionsSignature = useChatStore((s) => buildSidebarSessionsSignature(s.sessions))
  const sessions = useMemo(
    () => useChatStore.getState().sessions,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionsSignature]
  )

  const projects = useChatStore((s) => s.projects)
  const setActiveProjectHome = useChatStore((s) => s.setActiveProjectHome)
  const createProject = useChatStore((s) => s.createProject)
  const reloadProjects = useChatStore((s) => s.reloadProjects)

  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set())
  const [extensionsOpen, setExtensionsOpen] = useState(false)
  // Must be declared before the early return below — hook order must stay stable
  // across collapsed/expanded renders (React error #300 otherwise).
  const [pluginCenterOpen, setPluginCenterOpen] = useState(false)
  const extensionsHoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // T-464：市场插件自己会往 `sidebar.item` 注册「插件市场」（还配套 `layout.main` 的
  // `dsh-market` 面板）。它真画出来时，内置的「DSH市场」就是同一个市场的第二扇门。
  // 判据用**运行时座位**而不是清单：插件崩了、没起到、或没装，这一行就是 false，
  // 内置入口自己回来 —— 一键安装引导与兜底都还在。
  const sidebarSlotItems = useSlotEntries('sidebar.item')
  const marketOwnsSidebarEntry = sidebarSlotItems.some(
    (entry) =>
      (isOfficialMarketId(entry.pluginId) || isOfficialMarketId(entry.pluginName)) &&
      !crashedSeats.has('sidebar.item', entry.pluginId)
  )

  const openExtensions = useCallback(() => {
    if (extensionsHoverTimer.current) {
      clearTimeout(extensionsHoverTimer.current)
      extensionsHoverTimer.current = null
    }
    setExtensionsOpen(true)
  }, [])

  const closeExtensions = useCallback(() => {
    if (extensionsHoverTimer.current) {
      clearTimeout(extensionsHoverTimer.current)
    }
    extensionsHoverTimer.current = setTimeout(() => {
      setExtensionsOpen(false)
      extensionsHoverTimer.current = null
    }, 150)
  }, [])

  const openTasksPage = useUIStore((s) => s.openTasksPage)
  const openTaskBoardPage = useUIStore((s) => s.openTaskBoardPage)

  // Active project ID — used for highlighting only.
  // Expand/collapse is purely user-controlled via clicking the project title.
  // No auto-expand on active project change.

  // On initial mount: if there's an active session, expand its parent project
  // so the user can see which conversation is focused after restart.
  // This runs once — subsequent expand/collapse is purely user-controlled.
  const initialExpandDone = useRef(false)
  useEffect(() => {
    if (initialExpandDone.current) return
    if (!activeSessionId || sessions.length === 0) return
    const session = sessions.find((s) => s.id === activeSessionId)
    if (session?.projectId) {
      setExpandedProjects((prev) =>
        prev.has(session.projectId!) ? prev : new Set(prev).add(session.projectId!)
      )
    }
    initialExpandDone.current = true
  }, [activeSessionId, sessions])

  // Group sessions by project
  const { projectSessions, unassignedSessions } = useMemo(() => {
    const byProject: Record<string, Session[]> = {}
    const unassigned: Session[] = []

    for (const session of sessions) {
      if (session.projectId) {
        if (!byProject[session.projectId]) {
          byProject[session.projectId] = []
        }
        byProject[session.projectId].push(session)
      } else {
        unassigned.push(session)
      }
    }

    return { projectSessions: byProject, unassignedSessions: unassigned }
  }, [sessions])

  const [projectSortMode, setProjectSortMode] = useState<ProjectSortMode>(readProjectSortMode)
  const sortedProjects = useMemo(
    () => sortProjects(projects, projectSortMode),
    [projects, projectSortMode]
  )
  const handleProjectSortModeChange = useCallback((value: string) => {
    const mode = value as ProjectSortMode
    setProjectSortMode(mode)
    writeProjectSortMode(mode)
  }, [])
  const sortedUnassigned = useMemo(() => sortSessions(unassignedSessions), [unassignedSessions])

  // Global conversations section collapses like a project row; expanded by
  // default since it is the primary unscoped session list.
  const [conversationsExpanded, setConversationsExpanded] = useState(true)

  // T-620（2026-12-09 老大：「现在我希望项目本身也能收起，也就是把项目折叠起来」）：
  // 「Projects」整区收起（区头下面所有项目行一起收），与「对话」区同一个交互。
  // 默认展开、**不持丽化** —— 跟「对话」区现在一样，每次启动都是展开（待拍板 #1 若改成
  // 「盼重启记住」，就在这里换成一个 localStorage 键，做法与 `projectSortMode` 同形）。
  const [projectsExpanded, setProjectsExpanded] = useState(true)

  const toggleProjectExpand = useCallback((projectId: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) {
        next.delete(projectId)
      } else {
        next.add(projectId)
      }
      return next
    })
  }, [])
  // Unassigned session list: show the first N by default, "load more" reveals the rest.
  // Expand state is user-controlled only — resetting it on sessions-array changes
  // would collapse the list during streaming (array identity churns continuously).
  const UNASSIGNED_COLLAPSE_COUNT = 5
  const [showAllUnassigned, setShowAllUnassigned] = React.useState(false)
  const hasHiddenUnassigned =
    !showAllUnassigned && sortedUnassigned.length > UNASSIGNED_COLLAPSE_COUNT
  const visibleUnassigned = hasHiddenUnassigned
    ? sortedUnassigned.slice(0, UNASSIGNED_COLLAPSE_COUNT)
    : sortedUnassigned

  const handleNewChat = useCallback(() => {
    // Don't create a session yet — just navigate to home.
    // The session is created when the user actually sends a message.
    setActiveProjectHome(null)
    useUIStore.getState().setMode('chat')
    setActiveNavItem('chat')
    navigateToHome()
  }, [setActiveProjectHome, setActiveNavItem, navigateToHome])

  const handleOpenFreeChat = useCallback(() => {
    // T-402：开一扇自己的窗，不要把内容区顶掉。
    //
    // 旧路（`openFreeChatPage()` 把 `freeChatPageOpen` 置真 + 收左栏）留作回退：
    // 建窗失败（比如窗口 label 撞了、WebView2 起不来）时用户至少还能用全屏页，
    // 而不是点了没反应。这条回退只在本单真机验完之前有意义。
    void window.api
      .invoke('free-chat:open', null)
      .catch((err) => {
        console.error('[free-chat] 独立窗口打不开，回退全屏页', err)
        useUIStore.getState().openFreeChatPage()
      })
  }, [])

  const [createProjectDialogOpen, setCreateProjectDialogOpen] = useState(false)

  const handleNewProject = useCallback(() => {
    setCreateProjectDialogOpen(true)
  }, [])

  // The agent can create projects on its own, and nothing pushes that into the store, so the
  // sidebar needs a way to pull the authoritative list back in on demand.
  const handleRefreshProjects = useCallback(async () => {
    await reloadProjects()
    toast.success(t('sidebar.projectsRefreshed', { defaultValue: 'Projects refreshed' }))
  }, [reloadProjects, t])

  const handleCreateProjectWithDirectory = useCallback(
    async (folderPath: string, connectionId: string | null, projectName?: string) => {
      const name = projectName?.trim() || folderPath.split(/[\\/]/).pop() || 'New Project'
      const projectId = await createProject({ name, workingFolder: folderPath, sshConnectionId: connectionId ?? undefined })
      useChatStore.getState().setActiveProjectHome(projectId)
      useUIStore.getState().navigateToProject(projectId)
      toast.success(t('sidebar.projectCreated', { defaultValue: 'Project created' }))
      setCreateProjectDialogOpen(false)
    },
    [createProject, t]
  )

  // ─── Nav items (top buttons) ───
  const navItems: NavButtonItem[] = [
    {
      key: 'new-chat',
      label: t('sidebar.newChat', { defaultValue: 'New Chat' }),
      icon: <Plus className="size-4 shrink-0" />,
      active: false,
      onClick: handleNewChat
    },
    // T-464：市场插件在场时让位（它自己的「插件市场」入口就在下面 SidebarPluginItems 里）。
    ...(marketOwnsSidebarEntry
      ? []
      : [
          {
            key: 'plugins',
            // T-488：内置入口固定叫「插件市场(DSH)」—— 官方市场没就绪时就是我们这个名；
            // 它一装载，这一条就让位给插件自己那条（显示插件自己的名字）。
            label: t('sidebar.pluginsLabel', { defaultValue: '插件市场(DSH)' }),
            icon: <Puzzle className="size-4 shrink-0" />,
            active: false,
            onClick: () => setPluginCenterOpen(true)
          }
        ])
  ]

  // ─── Extension items ───
  const extensionItems = [
    { id: 'automation', icon: <Clock3 className="size-4" />, label: t('sidebar.automationLabel', { defaultValue: 'Automation' }), onClick: openTasksPage },
    { id: 'taskboard', icon: <SquareKanban className="size-4" />, label: t('sidebar.taskBoardLabel', { defaultValue: 'Task Board' }), onClick: openTaskBoardPage }
  ]

  // ─── 插件视图入口（S-240 入口 / S-241 真开窗）───
  // 硬编码三项保留原地不动（内置功能），manifest 声明的视图**追加**在下方，按 nav.order 排序。
  // 来源是 extension-store 里「已启用」插件的 manifest.views，停用即消失。
  //
  // 点击只传 id：标题、尺寸、加载哪个 html 全由主进程自己查清单。
  // 让渲染端把 entry 路径传上去看着少一次请求，但那等于让渲染端决定主进程加载哪个本地文件。
  const extensionInstances = useExtensionStore((s) => s.extensions)
  const openPluginView = useCallback(
    async (pluginId: string, viewId: string): Promise<void> => {
      const result = (await ipcClient.invoke(IPC.PLUGIN_VIEW_OPEN, {
        pluginId,
        viewId
      })) as { success: boolean; error?: string; crashLoop?: boolean } | null | undefined
      if (result?.success) return
      if (result?.crashLoop) {
        toast.error(t('sidebar.extensionViewCrashLoop', { defaultValue: '插件窗口反复崩溃，已停止重开' }))
        return
      }
      toast.error(
        t('sidebar.extensionViewOpenFailed', {
          defaultValue: '窗口打不开：{{reason}}',
          reason: result?.error ?? 'unknown error'
        })
      )
    },
    [t]
  )
  const manifestViewItems = useMemo(() => {
    const items: { id: string; icon: React.ReactNode; label: string; order: number; onClick: () => void }[] = []
    for (const extension of extensionInstances) {
      if (!extension.enabled) continue
      for (const view of extension.manifest.views ?? []) {
        items.push({
          id: `${extension.id}:${view.id}`,
          icon: <Plug className="size-4" />,
          label: view.nav?.label || view.title,
          order: view.nav?.order ?? 100,
          onClick: () => {
            void openPluginView(extension.id, view.id)
          }
        })
      }
    }
    // 同 order 时按 id 兜底，保证跨插件顺序稳定（不依赖 locale 比较）
    return items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }, [extensionInstances, openPluginView])

  // Collapsed state: completely hidden, use TitleBar button to expand
  //
  // ⚠️ 这句必须留在**所有 hook 调用之后**。它一度排在 extensionInstances /
  // manifestViewItems 两个 hook 前面（S-240 把插件入口追加到文件末尾，正好落在
  // 这句后面），于是侧栏一收起就少执行两个 hook ⇒ React 抛
  // "Rendered fewer hooks than expected"、整棵侧栏被 ErrorBoundary 兜走，
  // 页面直接白掉。新增 hook 时往上面放，不要往这里之后加。
  if (!leftSidebarOpen) {
    return null
  }

  const allExtensionItems = [
    ...extensionItems,
    ...manifestViewItems.map((item) => ({
      id: item.id,
      icon: item.icon,
      label: item.label,
      onClick: item.onClick
    }))
  ]

  // 按当前视口收窄：右栏 RightPanel 一直这么做，左栏此前是裸用存值，
  // 于是把窗口拖窄后聊天窗会被挤到 CHAT_MIN_WIDTH 以下。
  // 只收渲染值、不回写 store，窗口拉回来能自动恢复。
  const currentWidth = clampLeftSidebarWidth(leftSidebarWidth || 260)

  const freeChatNavItem: NavButtonItem = {
    key: 'free-chat',
    label: t('sidebar.freeChat', { defaultValue: '免费对话' }),
    icon: <Globe className="size-4 shrink-0" />,
    active: false,
    onClick: handleOpenFreeChat
  }

  return (
    <aside
      className="sidebar-surface relative flex h-full shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground"
      style={{ width: currentWidth }}
    >
      {/* Title bar area */}
      <div className="flex h-10 shrink-0 items-center gap-2 px-2">
        <div className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground/90">
          {isDevelopment ? WISHFUL_CLAW_DEV_DISPLAY_NAME : WISHFUL_CLAW_DISPLAY_NAME}
        </div>
      </div>

      {/* Nav items + search + extensions */}
      <div className="space-y-1 px-2 py-1.5">
        {navItems.map((item) =>
          item.key === 'new-chat' ? (
            <React.Fragment key={item.key}>{renderSplitNavItem(item, freeChatNavItem)}</React.Fragment>
          ) : (
            renderNavItem(item)
          )
        )}

        {/* T-441：插件面板入口（dsh 的 `sidebar.panellist`）—— 没插件时渲染 null，不留位移 */}
        <SidebarPluginItems />

        {/* Extensions dropdown (collapsible, hover-to-open) */}
        <DropdownMenu modal={false} open={extensionsOpen} onOpenChange={setExtensionsOpen}>
          {/* Wrapper extends past the sidebar edge to bridge the hover gap
              between trigger and content — prevents close/reopen flicker */}
          <div className="-mr-1.5 pr-1.5" onMouseEnter={openExtensions} onMouseLeave={closeExtensions}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  'flex h-8 w-full items-center gap-2 px-2 text-[13px] font-medium transition-colors rounded-md',
                  extensionsOpen
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                )}
              >
                <Plug className="size-4 shrink-0" />
                <span className="truncate">{t('sidebar.extensionsLabel', { defaultValue: 'Extensions' })}</span>
                <ChevronRight className="ml-auto size-3.5 shrink-0" />
              </button>
            </DropdownMenuTrigger>
          </div>
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={6}
            className="w-40"
            onMouseEnter={openExtensions}
            onMouseLeave={closeExtensions}
            onPointerDownOutside={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
          >
            {allExtensionItems.map((ext) => (
              <DropdownMenuItem
                key={ext.id}
                onSelect={() => {
                  ext.onClick?.()
                  setExtensionsOpen(false)
                }}
              >
                {ext.icon}
                <span>{ext.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Project section header
          T-620：整行可点（收起整个项目列表）。三个按钮在行尾，各自 `stopPropagation`，
          否则刷新 / 排序 / 新建每点一次都会顺手把列表收起来。 */}
      <div
        onClick={() => setProjectsExpanded((v) => !v)}
        className="group flex cursor-pointer select-none items-center gap-1 rounded-md px-2 pb-1 pt-2 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-muted-foreground/60 transition-transform',
            projectsExpanded && 'rotate-90'
          )}
        />
        <span className="text-[9px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">
          {t('sidebar.projects', { defaultValue: 'Projects' })}
        </span>

        <div className="ml-auto flex items-center gap-0.5">
          <button
            onClick={(event) => { event.stopPropagation(); void handleRefreshProjects() }}
            className="flex size-5 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
            title={t('sidebar.refreshProjects', { defaultValue: 'Refresh projects' })}
          >
            <RotateCw className="size-3.5" />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                onClick={(event) => event.stopPropagation()}
                className="flex size-5 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
                title={t('sidebar.projectSortTitle', { defaultValue: 'Sort projects' })}
              >
                <ListFilter className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="px-2 py-1 text-[11px] text-muted-foreground">
                {t('sidebar.projectSortBy', { defaultValue: 'Sort by' })}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={projectSortMode}
                onValueChange={handleProjectSortModeChange}
              >
                {PROJECT_SORT_MODES.map((mode) => {
                  const Icon = mode === 'name' ? ArrowDownAZ : mode === 'createdAt' ? CalendarDays : ListFilter
                  const labelKey = mode === 'name'
                    ? 'sidebar.projectSortName'
                    : mode === 'createdAt'
                      ? 'sidebar.projectSortCreatedAt'
                      : 'sidebar.projectSortRecentlyUpdated'
                  return (
                    <DropdownMenuRadioItem key={mode} value={mode}>
                      <Icon className="size-4" />
                      {t(labelKey, { defaultValue: mode })}
                    </DropdownMenuRadioItem>
                  )
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={(event) => { event.stopPropagation(); handleNewProject() }}
                className="flex size-5 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
                title={t('sidebar.newProject', { defaultValue: 'New Project' })}
              >
                <Plus className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('sidebar.newProject', { defaultValue: 'New Project' })}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Session list */}
      <div className="flex-1 overflow-y-auto px-1.5 pb-2">
        {/* Projects（T-620：整区收起时这一段不渲染，不留空白占位） */}
        {projectsExpanded && sortedProjects.map((project) => (
          <ProjectItem
            key={project.id}
            project={project}
            sessions={projectSessions[project.id] ?? []}
            isExpanded={expandedProjects.has(project.id)}
            onToggleExpand={() => toggleProjectExpand(project.id)}
          />
        ))}

        {/* Unassigned sessions — collapsible section row, same interaction as projects */}
        {sortedUnassigned.length > 0 && (
          <div className="mt-2 select-none">
            <div
              onClick={() => setConversationsExpanded((v) => !v)}
              className="group flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
            >
              <MessageSquare className="size-3.5 shrink-0 text-sky-500 dark:text-sky-400" />
              <span className="flex-1 truncate text-xs font-medium">
                {t('sidebar.conversations', { defaultValue: 'Conversations' })}
              </span>
              <ChevronRight
                className={cn(
                  'size-3.5 shrink-0 transition-transform',
                  conversationsExpanded && 'rotate-90'
                )}
              />
            </div>
            {conversationsExpanded && (
              <div className="ml-3 mt-0.5 flex flex-col gap-0.5 pl-2">
                {visibleUnassigned.map((session) => (
                  <SessionItem
                    key={session.id}
                    session={session}
                    isActive={activeSessionId === session.id}
                    onClick={() => navigateToSession(session.id)}
                  />
                ))}
                {hasHiddenUnassigned && (
                  <button
                    type="button"
                    onClick={() => setShowAllUnassigned(true)}
                    className="mt-0.5 rounded px-2 py-1 text-left text-[10px] text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {t('sidebar.loadMoreSessions', {
                      defaultValue: 'Load more ({{count}} hidden)',
                      count: sortedUnassigned.length - UNASSIGNED_COLLAPSE_COUNT
                    })}
                  </button>
                )}
                {showAllUnassigned && sortedUnassigned.length > UNASSIGNED_COLLAPSE_COUNT && (
                  <button
                    type="button"
                    onClick={() => setShowAllUnassigned(false)}
                    className="mt-0.5 rounded px-2 py-1 text-left text-[10px] text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {t('sidebar.collapseSessions', { defaultValue: 'Collapse sessions' })}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Empty state */}
        {sortedProjects.length === 0 && sortedUnassigned.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
            <MessageSquare className="size-8 text-muted-foreground/30" />
            <p className="text-xs text-muted-foreground/60">
              {t('sidebar.noSessionsYet', { defaultValue: 'No sessions yet. Click "New Chat" to start.' })}
            </p>
          </div>
        )}
      </div>

      {/* Bottom: Settings + version */}
      <div className="border-t px-2 py-1.5">
        {/* T-393 刀 3：dsh 的 `sidebar.footer.action` 就落在这里（空座渲染 null，不留位移）。
            `wide` 是官方 ui-sidebar 递给这个座位的上下文：宽行还是窄轨道 —— 我们是宽行。 */}
        <SlotOutlet name="sidebar.footer" props={{ wide: true }} />
        <button
          onClick={() => useUIStore.getState().openSettings('provider')}
          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Settings className="size-3.5" />
          {t('navRail.settings', { defaultValue: 'Settings' })}
          <span className="ml-auto text-[9px] text-muted-foreground/40 select-none">{APP_VERSION_LABEL}</span>
        </button>
      </div>

      <ResizeHandle />

      <WorkingFolderSelectorDialog
        open={createProjectDialogOpen}
        onOpenChange={setCreateProjectDialogOpen}
        createMode
        projectName={t('sidebar.newProject', { defaultValue: 'New Project' })}
        onSelectLocalFolder={(folderPath, projectName) => handleCreateProjectWithDirectory(folderPath, null, projectName)}
        onSelectSshFolder={(folderPath, connectionId, projectName) =>
          handleCreateProjectWithDirectory(folderPath, connectionId, projectName)
        }
      />

      <PluginCenterDialog open={pluginCenterOpen} onOpenChange={setPluginCenterOpen} />
    </aside>
  )
}
