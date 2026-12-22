// 超标待拆分（2026-12-09，行数以实际为准）：本文件目前是「壳结构 + 拖拽/宽度 + 标签头 + 面板分发」四件事挤在一起。
// 拆法：把 `startResize` / 宽度 clamp / 拖拽期 body 光标那套抽成 `useRightPanelResize.ts`；
// 标签头与 +／… 菜单抽成 `RightPanelTabBar.tsx`；`tab id → 面板组件` 的映射抽成 `right-panel-content.tsx`。
// 现在不做：T-621 刚在同一块区域连改七轮（抓手裁剪层 / 拖拽期浏览器隐藏），趁热拆容易把刚稳定的结构再弄坏。
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, useCallback } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { useUIStore, type RightPanelTabInstance } from '@renderer/stores/ui-store'
import { Button } from '@renderer/components/ui/button'
import { useChatStore } from '@renderer/stores/chat-store'
import { useAppPluginStore } from '@renderer/stores/app-plugin-store'
import { BROWSER_PLUGIN_ID } from '@renderer/lib/app-plugin/types'
import { cn } from '@renderer/lib/utils'
import { RightPanelHeader } from './RightPanelHeader'
import { PluginRightPaneTab } from './PluginRightPaneTab'
import { resolveDshSidebarRightTitle, sharedDshSidebarRight } from '@renderer/lib/plugins/dsh-sidebar-right'
import { PaneResizeHandle } from './PaneResizeHandle'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { ActivityPanel } from '@renderer/components/activity/ActivityPanel'
import { MemoryPanel } from '@renderer/components/memory/MemoryPanel'
import { SubAgentsPanel } from '@renderer/components/layout/SubAgentsPanel'
import { SubAgentExecutionDetail } from '@renderer/components/layout/SubAgentExecutionDetail'
import { BrowserPanel } from '@renderer/components/layout/BrowserPanel'
import { PreviewPanel } from '@renderer/components/layout/PreviewPanel'
import { AgentFilesPanel } from '@renderer/components/layout/AgentFilesPanel'
import { SessionChangeReviewPanel } from '@renderer/components/layout/SessionChangeReviewPanel'
import { SessionSummaryPanel } from '@renderer/components/layout/SessionSummaryPanel'
import { GoalHistoryPanel } from '@renderer/components/goal/GoalHistoryPanel'
import { TimelinePanel } from '@renderer/components/timeline/TimelinePanel'
import { resolveRightPanelDefaultWidth, clampRightPanelWidth } from './right-panel-defs'
import {
  GLOBAL_TAB_SCOPE_ID,
  readActiveRightPanelTabId,
  rightPanelTabScope,
  rightPanelTabScopeId
} from '@renderer/stores/right-panel-scope'


export function RightPanel(): React.JSX.Element {
  const { t } = useTranslation('layout')
  const rightPanelOpen = useUIStore((state) => state.rightPanelOpen)
  const rightPanelWidth = useUIStore((state) => state.rightPanelWidth)
  const rightPanelTabs = useUIStore((state) => state.rightPanelTabs)
  const setRightPanelOpen = useUIStore((state) => state.setRightPanelOpen)
  const setRightPanelWidth = useUIStore((state) => state.setRightPanelWidth)
  const setRightPanelActiveTab = useUIStore((state) => state.setRightPanelActiveTab)
  const closeRightPanelTab = useUIStore((state) => state.closeRightPanelTab)
  const closeOtherRightPanelTabs = useUIStore((state) => state.closeOtherRightPanelTabs)
  const closeAllRightPanelTabs = useUIStore((state) => state.closeAllRightPanelTabs)
  const ensureActivityTab = useUIStore((state) => state.ensureActivityTab)
  const ensureBrowserTab = useUIStore((state) => state.ensureBrowserTab)
  const ensureFilesTab = useUIStore((state) => state.ensureFilesTab)
  const ensureBrowserKeepAlive = useUIStore((state) => state.ensureBrowserKeepAlive)
  const touchBrowserKeepAlive = useUIStore((state) => state.touchBrowserKeepAlive)
  const evictIdleBrowserKeepAlive = useUIStore((state) => state.evictIdleBrowserKeepAlive)
  const browserKeepAliveBySession = useUIStore((state) => state.browserKeepAliveBySession)
  const activeScopedSessionId = useUIStore((state) => state.activeScopedSessionId)

  const activeProjectId = useChatStore((state) => {
    const targetSessionId = activeScopedSessionId ?? state.activeSessionId
    const targetSession = targetSessionId
      ? state.sessions.find((item) => item.id === targetSessionId)
      : null
    return targetSession?.projectId ?? state.activeProjectId
  })
  const activeSessionId = useChatStore((state) => state.activeSessionId)
  const panelSessionId = activeScopedSessionId ?? activeSessionId ?? null
  // T-626-48：dsh 的 `rightbar.session`（single 座 / session）—— 右侧栏·会话内容；
  // 有插件条目时整个内容区由它接管，内置 tab 分发仅在空座时回退。
  const rightbarSessionEntries = useSlotEntries('rightbar.session')
  // T-626-81：dsh 的 `rightbar`（single 座 / root）—— 右侧栏整列；有插件条目时整列由它接管。
  const rightbarEntries = useSlotEntries('rightbar')
  const activeTabId = useUIStore((state) => readActiveRightPanelTabId(state, panelSessionId))
  // tab 条与激活项只认当前作用域的 tab；常驻层（browser / files）的挂载判据
  // 继续读未过滤的 rightPanelTabs，见下方 hasBrowserTab / hasFilesTab。
  const panelScopeId = rightPanelTabScopeId(panelSessionId)
  const scopedTabs = useMemo(
    () => rightPanelTabs.filter((tab) => rightPanelTabScope(tab) === panelScopeId),
    [rightPanelTabs, panelScopeId]
  )

  /**
   * T-478：插件注册的右侧栏 tab（`sidebarRightTabs`）。
   *
   * 它们不进 `useUIStore.rightPanelTabs` —— 那本账与会话作用域绑在一起，
   * 而插件 tab 是全局的（壁纸库不属于某个会话）。合成在下面 `tabs` 里一起画。
   */
  const sidebarRight = sharedDshSidebarRight()
  const pluginTabRevision = useSyncExternalStore(
    useCallback((listener: () => void) => sidebarRight.subscribe(listener), [sidebarRight]),
    useCallback(() => sidebarRight.version(), [sidebarRight]),
    useCallback(() => sidebarRight.version(), [sidebarRight])
  )
  const pluginTabSpecs = useMemo(
    () => sidebarRight.listTabs(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 版本号才是快照标量
    [sidebarRight, pluginTabRevision]
  )

  /** 当前聚焦的插件 tab（kind）；`null` = 显示内置 tab。 */
  const [pluginTabKind, setPluginTabKind] = useState<string | null>(null)
  const pluginTabKindRef = useRef<string | null>(null)
  useEffect(() => {
    pluginTabKindRef.current = pluginTabKind
  }, [pluginTabKind])
  /** tab 被摘掉（插件停用）时不能留着「激活一个不存在的 tab」。 */
  const activePluginSpec = useMemo(
    () => (pluginTabKind === null ? null : pluginTabSpecs.find((spec) => spec.kind === pluginTabKind) ?? null),
    [pluginTabKind, pluginTabSpecs]
  )

  /**
   * 把 UI 绑定给 `sidebarRight` 服务：插件 `openTab(kind)` 能真展开右侧栏，
   * 反过来用户收起面板时插件也能通过 `isExpanded()` 看到（否则壁纸吉祥物会一直以为自己展开着）。
   */
  useEffect(() => {
    return sidebarRight.bindAdapter({
      isExpanded: () => useUIStore.getState().rightPanelOpen,
      activeKind: () => pluginTabKindRef.current,
      openTab: (kind: string) => {
        pluginTabKindRef.current = kind
        setPluginTabKind(kind)
        useUIStore.getState().setRightPanelOpen(true)
      },
      toggleExpanded: () => {
        const state = useUIStore.getState()
        state.setRightPanelOpen(!state.rightPanelOpen)
      },
      subscribe: (listener: () => void) => useUIStore.subscribe(listener),
      // T-626-86：会话账的「当前会话」（屏幕上的那个会话）从 UI store 现读。
      currentSessionId: () => useUIStore.getState().activeScopedSessionId ?? null
    })
  }, [sidebarRight])
  const memoryProject = useChatStore((state) => {
    const targetSessionId = activeScopedSessionId ?? state.activeSessionId
    const targetSession = targetSessionId
      ? state.sessions.find((item) => item.id === targetSessionId)
      : null
    const projectId = targetSession?.projectId ?? state.activeProjectId
    return state.projects.find((project) => project.id === projectId) ?? null
  })
  const workingFolder = memoryProject?.workingFolder ?? null
  const memoryProjectId = memoryProject?.id ?? null
  const memorySshConnectionId = memoryProject?.sshConnectionId ?? null
  const browserPluginEnabled = useAppPluginStore((state) =>
    Boolean(state.getPlugin(BROWSER_PLUGIN_ID, activeProjectId)?.enabled)
  )

  const tabs = useMemo(() => {
    /** T-478：插件 tab 的伪条目（id 带 `plugin:` 前缀，与 store 的 id 不会撞）。 */
    const pluginTabs: RightPanelTabInstance[] = pluginTabSpecs.map(
      (spec) =>
        ({
          id: `plugin:${spec.kind}`,
          pluginTabId: spec.id,
          kind: 'plugin',
          title: resolveDshSidebarRightTitle(
            spec,
            sidebarRight.resourceForKind(spec.kind)?.address ?? ''
          ),
          closable: true,
          createdAt: 0
        }) as unknown as RightPanelTabInstance
    )
    if (!rightPanelOpen) return [...scopedTabs, ...pluginTabs]
    const builtin = scopedTabs.map((tab: any) => {
      if (tab.kind === 'activity') {
        return { ...tab, title: t('sectionExecution.title', { defaultValue: 'Activity' }) }
      }
      if (tab.kind === 'memory') {
        return { ...tab, title: t('memory.tabMemory', { defaultValue: 'Memory' }) }
      }
      if (tab.kind === 'files') {
        return { ...tab, title: t('rightPanel.files', { defaultValue: 'Files' }) }
      }
      if (tab.kind === 'timeline') {
        return { ...tab, title: t('rightPanel.timeline', { defaultValue: 'Timeline' }) }
      }
      if (tab.kind === 'browser') {
        return { ...tab, title: t('rightPanel.browser', { defaultValue: 'Browser' }) }
      }
      if (tab.kind === 'summary') {
        return {
          ...tab,
          title: t('rightPanel.contextProgress', { defaultValue: 'Context & progress' })
        }
      }
      if (tab.kind === 'subagent' && !tab.toolUseId) {
        return {
          ...tab,
          title: t('subAgentsPanel.title', { defaultValue: '子Agent' })
        }
      }
      // per-agent subagent tabs keep their own title (set from task description)
      return tab
    })
    return [...builtin, ...pluginTabs]
  }, [rightPanelOpen, scopedTabs, pluginTabSpecs, sidebarRight, t])

  /** T-478：插件 tab 的选中/关闭走服务，不写 store（它们不在那本账里）。 */
  const selectTab = useCallback(
    (tabId: string) => {
      if (tabId.startsWith('plugin:')) {
        const kind = tabId.slice('plugin:'.length)
        setPluginTabKind(kind)
        setRightPanelOpen(true)
        return
      }
      setPluginTabKind(null)
      setRightPanelActiveTab(tabId)
    },
    [setRightPanelActiveTab, setRightPanelOpen]
  )
  const closeTab = useCallback(
    (tabId: string) => {
      if (tabId.startsWith('plugin:')) {
        setPluginTabKind(null)
        return
      }
      closeRightPanelTab(tabId)
    },
    [closeRightPanelTab]
  )

  const selectedTab =
    activePluginSpec !== null
      ? tabs.find((tab: any) => tab.id === `plugin:${activePluginSpec.kind}`)
      : tabs.find((tab: any) => tab.id === activeTabId) ?? tabs[0]

  // The browser webview stays mounted whenever a browser tab exists and the plugin
  // is enabled — independent of whether the panel is open. This lets agent-driven
  // browser tools keep working in the background even while the panel is collapsed.
  //
  // S-260：挂载名单改由**保活池**决定，不再按 tab 全量 map。每个 webview 是独立
  // renderer 进程（80~150 MB），会话开得越多常驻越高 —— 所以池的上限是 2，
  // 淘汰顺序与「满了怎么告诉 agent」收口在 lib/browser/browser-keepalive.ts。
  const keepAliveScopeIds = useMemo(
    () => Object.keys(browserKeepAliveBySession ?? {}),
    [browserKeepAliveBySession]
  )
  const browserTabScopeIds = useMemo(
    () =>
      new Set(
        rightPanelTabs
          .filter((tab: any) => tab.kind === 'browser')
          .map((tab: any) => rightPanelTabScopeId(tab.sessionId ?? null))
      ),
    [rightPanelTabs]
  )
  const activeTab = rightPanelOpen ? selectedTab : undefined
  const browserVisible = rightPanelOpen && activeTab?.kind === 'browser'
  /** 当前作用域有 browser tab，但名额没拿到（池满且一个都不许动 / 被空闲回收过） */
  const browserScopeAttached = Boolean(browserKeepAliveBySession?.[panelScopeId])
  const browserScopeNeedsAttach = browserVisible && browserTabScopeIds.has(panelScopeId)
  const browserScopeBlocked = browserScopeNeedsAttach && !browserScopeAttached

  // 切到某个会话且它的 browser tab 是激活项时才申请名额 —— 不能一进会话就占位，
  // 那样「随便点几个会话」就把池挤满了。
  useEffect(() => {
    if (!browserScopeNeedsAttach || browserScopeAttached) return
    ensureBrowserKeepAlive(panelSessionId, { explicit: true, projectId: activeProjectId })
  }, [
    browserScopeNeedsAttach,
    browserScopeAttached,
    panelSessionId,
    activeProjectId,
    ensureBrowserKeepAlive
  ])

  // 空闲回收：不需要用户任何操作，也不需要面板打开 —— 挂着的 webview 一样占内存。
  useEffect(() => {
    const timer = window.setInterval(() => evictIdleBrowserKeepAlive(), 30_000)
    return () => window.clearInterval(timer)
  }, [evictIdleBrowserKeepAlive])

  // 用户真的在看这个浏览器 ⇒ 续期。只续期不入池：否则「点几下会话」就把名额占满了。
  // 依赖故意不含 keepAlive 本身 —— 那样每次续期都会再跑一遍，白转一圈。
  useEffect(() => {
    if (browserVisible) touchBrowserKeepAlive(panelSessionId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserVisible, panelSessionId])

  // Files panel stays mounted to preserve tree state (expanded folders, scroll)
  // across tab switches — same persistent-layer approach as the browser panel.
  const hasFilesTab = rightPanelTabs.some((tab: any) => tab.kind === 'files')
  const filesVisible = rightPanelOpen && activeTab?.kind === 'files'

  const draggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(rightPanelWidth)
  const [isDragging, setIsDragging] = useState(false)

  const targetPanelWidth = clampRightPanelWidth(rightPanelWidth)

  useEffect(() => {
    // T-618：宽度为 0 是「从没量过」的哨兵值，补算默认宽（不再是写死的 384）。
    if (rightPanelWidth === 0) setRightPanelWidth(resolveRightPanelDefaultWidth())
  }, [rightPanelWidth, setRightPanelWidth])

  useEffect(() => {
    if (!isDragging) return

    // T-621 定案 6：拖动期间**不再铺全屏遮罩**。
    //
    // 那颗 `fixed inset-0` 遮罩看着只在 DOM 里，但 shim 判断「面板是不是被浮层盖住」
    // 用的是 `document.elementFromPoint()`（`src/tauri/shim/api-shim.js:1418-1427`），
    // 一被盖住就 `pane:set-visible false` 把原生子 WebView `hide()` 掉 —— 于是右栏里的
    // 浏览器在按下拖动的瞬间整块消失，松手才回来。而拖宽度的目的恰恰是看页面响应式
    // （老大 2026-12-09 14:09：「希望边拖边看到样式的变化」）。
    //
    // 改用 body 光标 + 禁选，与左侧栏拖动同一套做法
    // （`workspace-sidebar-nav.tsx:35-37`）。原生子 WebView 是独立 HWND，本来也遮不住它。
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const handleMouseMove = (event: MouseEvent): void => {
      if (!draggingRef.current) return
      const delta = startXRef.current - event.clientX
      setRightPanelWidth(clampRightPanelWidth(startWidthRef.current + delta))
    }

    const handleMouseUp = (): void => {
      draggingRef.current = false
      setIsDragging(false)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [isDragging, setRightPanelWidth])

  const startResize = (event: React.MouseEvent): void => {
    if (!rightPanelOpen) return
    event.preventDefault()
    draggingRef.current = true
    startXRef.current = event.clientX
    startWidthRef.current = targetPanelWidth
    setIsDragging(true)
  }

  const renderActivePanel = (tab: RightPanelTabInstance | undefined): React.ReactNode => {
    if (!tab) return null
    // T-478：插件 tab 的身体在座位 `sidebar.right.pane.tab` 里，按 tab id 配对。
    if (tab.kind === 'plugin') {
      return activePluginSpec !== null ? <PluginRightPaneTab tabId={activePluginSpec.id} /> : null
    }
    if (tab.kind === 'activity') {
      return <ActivityPanel />
    }
    if (tab.kind === 'memory') {
      return (
        <MemoryPanel
          workingFolder={workingFolder}
          projectId={memoryProjectId}
          sshConnectionId={memorySshConnectionId}
        />
      )
    }
    if (tab.kind === 'subagent') {
      // Per-agent tabs (toolUseId set) render the execution detail directly;
      // the overview tab (no toolUseId) renders the agent list.
      if (tab.toolUseId) {
        return (
          <SubAgentExecutionDetail
            embedded
            toolUseId={tab.toolUseId}
            inlineText={tab.inlineText ?? undefined}
            sessionId={tab.sessionId ?? panelSessionId}
          />
        )
      }
      return <SubAgentsPanel sessionId={tab.sessionId ?? panelSessionId} />
    }
    if (tab.kind === 'browser') return null  // BrowserPanel is rendered as persistent layer
    if (tab.kind === 'preview') return <PreviewPanel embedded />
    if (tab.kind === 'files') return null  // AgentFilesPanel is rendered as persistent layer
    if (tab.kind === 'timeline') {
      return <TimelinePanel sessionId={tab.sessionId ?? panelSessionId} />
    }
    if (tab.kind === 'review') return <SessionChangeReviewPanel sessionId={tab.sessionId ?? panelSessionId} />
    if (tab.kind === 'summary') return <SessionSummaryPanel sessionId={tab.sessionId ?? panelSessionId} />
    if (tab.kind === 'goal') {
      return (
        <GoalHistoryPanel
          projectId={tab.projectId ?? activeProjectId}
          initialSessionId={tab.sessionId ?? null}
          initialGoalId={tab.goalId ?? null}
        />
      )
    }
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" />
        {t('thinking.thinkingEllipsis', { ns: 'chat', defaultValue: 'Loading...' })}
      </div>
    )
  }

  return (
    <div
      data-tour="right-panel"
      className={cn(
        'relative z-40 h-full shrink-0',
        // 拖拽中关掉 300ms 宽度过渡：过渡是给「开关面板」用的，拖拽时它让面板宽度
        // 永远慢光标一拍，浏览器的响应式断点反而看着不在自己手上（T-621 定案 6）。
        isDragging ? 'transition-none' : 'transition-[width] duration-300 ease-out'
      )}
      style={{ width: rightPanelOpen ? targetPanelWidth : 0 }}
    >
      {/* T-626-81：dsh 的 `rightbar`（single 座 / root）—— 右侧栏整列；有插件条目时整列由它接管，
          内置右栏（裁剪层 + aside）仅在空座时渲染；空座不渲染任何节点，行为与改动前一致。
          拖拽柄留在外层（不在接管区域内），保活层仍在内置 aside 里。 */}
      {rightbarEntries.length > 0 ? (
        <div className="h-full w-full overflow-hidden">
          <SlotOutlet name="rightbar" />
        </div>
      ) : (
      <div className="h-full w-full overflow-hidden">
        <aside
          className={cn(
            'relative flex h-full w-full flex-col border-l border-border/60 bg-background right-panel-surface shadow-[-18px_0_42px_rgba(0,0,0,0.16)] transition-[opacity,transform] duration-300 ease-out',
            rightPanelOpen
              ? 'translate-x-0 opacity-100'
              : 'pointer-events-none translate-x-full opacity-0'
          )}
        >
          {rightPanelOpen ? (
            <>
              <RightPanelHeader
                tabs={tabs}
                activeTabId={activePluginSpec !== null ? `plugin:${activePluginSpec.kind}` : activeTab?.id ?? ''}
                browserEnabled={browserPluginEnabled}
                onSelectTab={selectTab}
                onCloseTab={closeTab}
                onCloseOtherTabs={closeOtherRightPanelTabs}
                onCloseAllTabs={() => {
                  setPluginTabKind(null)
                  closeAllRightPanelTabs()
                }}
                onAddActivity={ensureActivityTab}
                onAddBrowser={() => ensureBrowserTab(undefined, panelSessionId)}
                onOpenFile={() => ensureFilesTab(panelSessionId)}
                onClosePanel={() => setRightPanelOpen(false)}
                t={t}
              />

              <div className="relative min-h-0 flex-1 overflow-hidden bg-background right-panel-flat">
                {/* T-626-48：dsh 的 `rightbar.session`（single 座）—— 有注册条目时整个内容区由它取代；
                    内置 tab 分发（AnimatePresence + renderActivePanel）仅在空座时回退。 */}
                {rightbarSessionEntries.length > 0 ? (
                  <SlotOutlet name="rightbar.session" props={{ width: targetPanelWidth }} />
                ) : (
                  <AnimatePresence mode="wait">
                    {activeTab?.kind !== 'browser' && activeTab?.kind !== 'files' ? (
                      <motion.div
                        key={activeTab?.id ?? 'empty'}
                        className="absolute inset-0 min-h-0"
                        initial={{ opacity: 0, x: 10 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: -6 }}
                        transition={{ duration: 0.16, ease: 'easeOut' }}
                      >
                        {renderActivePanel(activeTab)}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                )}
              </div>

            </>
          ) : null}

          {/* Persistent browser layer: only pool members are mounted (S-260, cap 2).
              A hidden member stays in the DOM (webview connected) but non-interactive
              and transparent, so agent tools keep working after the panel closes. */}
          {keepAliveScopeIds.map((scopeId) => {
            const entry = browserKeepAliveBySession?.[scopeId]
            const sessionId = scopeId === GLOBAL_TAB_SCOPE_ID ? null : scopeId
            const visible = browserVisible && scopeId === panelScopeId
            return (
              <div
                key={scopeId}
                className={cn(
                  'absolute inset-x-0 bottom-0 top-10',
                  visible ? 'z-10 opacity-100' : 'pointer-events-none -z-10 opacity-0'
                )}
              >
                <BrowserPanel sessionId={sessionId} projectId={entry?.projectId ?? null} />
              </div>
            )
          })}

          {/* 名额没拿到时不许留一片空白 —— 用户看不出来是「满了」还是「坏了」。 */}
          {browserScopeBlocked ? (
            <div className="absolute inset-x-0 bottom-0 top-10 z-10 flex items-center justify-center p-6">
              <div className="max-w-sm space-y-3 rounded-lg border border-border bg-card p-4 text-center">
                <p className="text-sm font-medium">{t('rightPanel.browserPoolFull.title')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('rightPanel.browserPoolFull.description')}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    ensureBrowserKeepAlive(panelSessionId, {
                      explicit: true,
                      projectId: activeProjectId
                    })
                  }
                >
                  {t('rightPanel.browserPoolFull.action')}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Persistent files layer: mounted whenever a files tab exists so the
              file tree state (expanded folders, scroll position) survives tab
              switches. When hidden it stays in the DOM but non-interactive. */}
          {hasFilesTab ? (
            <div
              className={cn(
                'absolute inset-x-0 bottom-0 top-10',
                filesVisible ? 'z-10 opacity-100' : 'pointer-events-none -z-10 opacity-0'
              )}
            >
              <AgentFilesPanel sessionId={panelSessionId} />
            </div>
          ) : null}
        </aside>
      </div>
      )}

      {rightPanelOpen ? (
        <PaneResizeHandle orientation="vertical" anchor="left" zIndex="z-[60]" onMouseDown={startResize} />
      ) : null}
    </div>
  )
}
