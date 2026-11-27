import { useState, useEffect, useCallback, useMemo, Suspense } from 'react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { Toaster } from '@renderer/components/ui/sonner'
import { ThemeProvider } from '@renderer/components/theme-provider'
import { ThemeRuntimeSync } from '@renderer/components/ThemeRuntimeSync'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ConfirmDialogProvider } from '@renderer/components/ui/confirm-dialog'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useUIStore } from '@renderer/stores/ui-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { initProviderStore } from '@renderer/stores/provider-store'
import { initializeI18n, changeI18nLanguage } from '@renderer/locales'
import { SplashPage } from '@renderer/components/SplashPage'
import { BootCurtain } from '@renderer/components/layout/BootCurtain'
import { MainLayout } from '@renderer/components/layout/MainLayout'
// T-026：设置页按需加载（两个入口共用同一个 lazy 实例，见 settings-page-lazy.tsx）
import { LazySettingsPage as SettingsPage, preloadSettingsPage } from '@renderer/components/settings/settings-page-lazy'
import { attachRendererToolBridge } from '@renderer/lib/ipc/renderer-tool-bridge'
import { registerAllTools, refreshDynamicToolCatalog } from '@renderer/lib/tools'
import { initAppPluginStore, useAppPluginStore } from '@renderer/stores/app-plugin-store'
import { updateAppPluginToolRegistration } from '@renderer/lib/app-plugin'
import { initExtensionStore } from '@renderer/stores/extension-store'
import { refreshExtensionTools } from '@renderer/lib/extensions/extension-tools'
import { startClientPluginLoading } from '@renderer/lib/extensions/client-plugin-boot'
import { fetchToolDefinitions } from '@renderer/lib/tools/tool-cache'
import { useMcpStore } from '@renderer/stores/mcp-store'
import { useTerminalStore } from '@renderer/stores/terminal-store'
import { registerAllViewers } from '@renderer/lib/preview/register-viewers'
import { useChannelAutoReply } from '@renderer/hooks/use-channel-auto-reply'
import { useBackgroundSubAgentWakeup } from '@renderer/hooks/use-background-subagent-wakeup'
import { useAppUpdater } from '@renderer/hooks/use-app-updater'
import { UpdateDialog } from '@renderer/components/updater/UpdateDialog'
import { UpdateProvider } from '@renderer/components/updater/update-context'
import type { UpdateShowDetailsPayload } from '@shared/updater/types'
import { initializeCronRuntime } from '@renderer/lib/tools/cron-runtime'
import { initializeSessionFollowUpRuntime } from '@renderer/lib/tools/session-follow-up-runtime'
import {
  initializeMemoryOrganizationRuntime,
  notifyMemoryOrganizationSettingsChanged
} from '@renderer/lib/agent/memory-organization'
import { agentBridge } from '@renderer/lib/ipc/agent-bridge'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { getAgentStreamReceiver } from '@renderer/lib/ipc/agent-stream-receiver'
import { useActivityStore } from '@renderer/stores/activity-store'
import { useAgentStore } from '@renderer/stores/agent-store'
import { useChatStore, type ChatMessage } from '@renderer/stores/chat-store'
import { installDshRemoteHandlers, provideDshSessions } from '@renderer/lib/plugins/dsh-client-runtime'
import { provideDshProjections } from '@renderer/lib/plugins/dsh-projections'
import { refreshPluginProviders } from '@renderer/stores/provider-plugin-refresh'

// Initialize provider store — ensures builtin presets exist
initProviderStore()
// T-498 刀 2c：插件模型目录是异步的（要叫醒扩展容器），不阻塞首屏 —— 读到就并进去。
void refreshPluginProviders()

/**
 * T-393 刀 3：把「会话列表从哪读」交给 dsh 插件服务层。
 *
 * 放在模块顶层而不是某个 effect 里：插件的座位会在**首屏**就挂上来，
 * 晚一步注入就是「插件判自己缺服务」再也不会重判。
 * 注入的是 thin bridge —— 服务层自己去防抖（按签名去重），不把 store 引进来。
 */
provideDshSessions({
  read: () => {
    const state = useChatStore.getState()
    return { sessions: state.sessions, activeSessionId: state.activeSessionId }
  },
  subscribe: (listener) => useChatStore.subscribe(listener)
})

/**
 * 当前会话的消息（聊天 store 把消息挂在 session 上，不是 store 顶层）。
 *
 * 投影和 resume 都要用它，所以抽一个局部函数 —— 两处各写一遍就会有一天不一样。
 */
function activeSessionMessages(): readonly ChatMessage[] {
  const state = useChatStore.getState()
  const session = state.sessions.find((item) => item.id === state.activeSessionId)
  return session?.messages ?? []
}

/**
 * T-394 刀 B：`resumeButton` 会话投影 —— dsh 里「上一轮被中断」在我们这的真身。
 *
 * dsh 的 host 半把「这一轮怎么结束的」折成 `{ pending: { kind } }` 给插件看；
 * 我们同样有这个事实（worker 的 `loop_end`），只是名字不同，所以这里只做一层如实映射：
 *
 * - `user_cancelled` → `aborted`（用户按了停止）
 * - `aborted` → `interrupted`（链路自己断的）
 * - `error` → `error`
 *
 * 其他结束原因（`completed` / `max_iterations`）**不给投影**：那一轮没有可续的东西，
 * 编一个出来就是骗插件把按钮亮着。
 *
 * ## 为什么读 `lastRunEnds` 而不是 `message.meta.runEnd`
 *
 * `loop_end` 那一侧写的是 `session.messages.find(m => m.id === envelope.runId)`；真机上
 * 常常碰不到那条消息（runId 与落进 store 的 id 对不上），runEnd 就静默丢了，于是投影
 * 永远空、按钮永远 `data-visible="false"`。`lastRunEnds` 按会话盖一笔，与消息命中无关。
 */
provideDshProjections({
  read: () => {
    const state = useChatStore.getState()
    const sessionId = state.activeSessionId
    if (!sessionId) return {}
    // 这一轮还在跑就没有「可续的东西」—— 也遮住上一次的旧戳。
    if (state.streamingMessages[sessionId]) return {}
    const reason = state.lastRunEnds[sessionId]?.reason
    if (reason === 'user_cancelled') return { resumeButton: { pending: { kind: 'aborted' } } }
    if (reason === 'aborted') return { resumeButton: { pending: { kind: 'interrupted' } } }
    if (reason === 'error') return { resumeButton: { pending: { kind: 'error' } } }
    return {}
  },
  subscribe: (listener) => useChatStore.subscribe(listener)
})

/**
 * T-394 刀 C：第一个真实宿主能力 `resumeButton/resume` —— 成对插件靠它验完整链路。
 *
 * ## 语义差异（写下来，别当一样）
 *
 * dsh 的 resume 是「让被中止的**同一轮**继续跑」（host 半说话）。我们做不到 ——
 * 那一轮的 agent loop 已经结束了，壳里也没有可续的 loop 句柄。我们能做到的是
 * **把上一句再发一遍**（新建一轮），聊天里会多一条「继续」。它看得见，不是静静续上的。
 *
 * 所以这个 handler 只保证一件事：点了真会有东西发生，不行就报错。
 *
 * ## 刀 F：为什么点了没反应（而不是没报错）
 *
 * 以前这里调 `dispatchNextQueuedMessageForSession`：它返回 `true` 只是「已受理排期」，
 * 真正的出队发生在 50ms 定时器里。而「停止一轮」会连着送来两个收尾事件，把刚解冻的队列
 * 又冻回去 —— 于是排期落空、handler 已经返回成功、界面上什么也没有。
 *
 * `dispatchQueuedMessageWithReplay` 就是 S-202 为这个竞态写的（重放几次盖过收尾事件），
 * 这里改用它，并把结果翻成**看得见的回执**：成了就 toast，没成就抛，插件/用户都能看见。
 */
installDshRemoteHandlers({
  'resumeButton/resume': async ([sessionId]) => {
    const target =
      typeof sessionId === 'string' && sessionId.trim()
        ? sessionId.trim()
        : useChatStore.getState().activeSessionId
    if (!target) throw new Error('resume 需要一个会话 id，插件没给、当前也没选中会话')

    // 动态 import：这层跑在应用模块顶层，静态引 use-chat-actions 会把聊天图的初始化提前。
    const { enqueuePendingSessionMessage, dispatchQueuedMessageWithReplay } = await import(
      '@renderer/hooks/use-chat-actions'
    )
    enqueuePendingSessionMessage({ text: '继续', sessionId: target }, target)
    const outcome = await dispatchQueuedMessageWithReplay(target)
    if (outcome !== 'dispatched') {
      toast.error(
        outcome === 'paused'
          ? '继续没发出去：这一轮的收尾把队列冻住了（再点一次通常就好了）'
          : '继续没发出去：这一轮还在跑，或者还没有可用的模型'
      )
      throw new Error(
        outcome === 'paused'
          ? '待派发的「继续」被收尾事件冻住了，重放额度用完'
          : '这一轮还在跑，或者还没有可用的模型'
      )
    }
    // 回执：dsh 的 resume 是静静续上，我们是真的多一轮，那就说清楚。
    toast.success('继续：已把上一句接着往下发')

    const messages = activeSessionMessages()
    const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
    return {
      // 插件把 `resumedTurn` 当「继续到了第几轮」展示；我们给上一轮的实际轮数（不知道就是 1）。
      resumedTurn: lastAssistant?.meta?.runEnd?.iterations ?? 1,
      kind: 'continue'
    }
  }
})

/**
 * 设置页崩掉时的兜底（T-167）。
 *
 * 原来一个 tab 里的取值异常会把整个应用换成一张堆栈图 —— 聊天窗口、
 * 侧边栏全没了，只能重启。这里至少给两条出路：原地重试、回主界面。
 */
function SettingsCrashFallback({
  error,
  onRetry,
  onBack
}: {
  error: Error | null
  onRetry: () => void
  onBack: () => void
}): React.JSX.Element {
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-background p-8">
      <div className="w-full max-w-xl space-y-3 rounded-xl border border-border/60 bg-card/40 p-6">
        <h2 className="text-sm font-semibold">这个设置页出错了</h2>
        <p className="text-xs text-muted-foreground">
          其他页面不受影响。可以重试一次，或者先返回主界面。
        </p>
        <pre className="max-h-40 overflow-auto rounded-md bg-muted/50 p-3 text-[11px] whitespace-pre-wrap text-muted-foreground">
          {error?.message}
        </pre>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onRetry}
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
          >
            重试
          </button>
          <button
            type="button"
            onClick={onBack}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium"
          >
            返回主界面
          </button>
        </div>
      </div>
    </div>
  )
}

function App(): React.JSX.Element | null {
  const { t } = useTranslation('settings')
  const view = useUIStore((s) => s.view)
  const settingsTab = useUIStore((s) => s.settingsTab)
  const closeSettings = useUIStore((s) => s.closeSettings)
  const language = useSettingsStore((s) => s.language)
  const [i18nReady, setI18nReady] = useState(false)
  /** T-399：UI 插件这一轮装载结束了 —— 门帘据此撒。 */
  const [pluginsSettled, setPluginsSettled] = useState(false)
  const [i18nError, setI18nError] = useState<Error | null>(null)
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false)
  const updater = useAppUpdater()

  const updatePhase = updater.state.phase

  useEffect(() => {
    // 后台巡检发现的更新只点亮顶栏图标，不弹窗 —— 巡检时用户多半不在跟前，抢焦点比不提示还烦。
    // downloaded / error 仍然直接弹：前者是用户已经开始的下载有结果了，后者是检查或下载失败了。
    if (updatePhase === 'available' && updater.silentAnnounce) return
    if (updatePhase === 'downloaded') {
      // 必须主动说一声：左下角那块常驻浮块已经砍掉，下载完成不再有任何自来的提示。
      toast.success(
        t('updater.toast.downloaded', {
          version: updater.state.downloadedVersion ?? '',
          defaultValue: '更新 {{version}} 已下载，可以重启安装了'
        })
      )
    }
    if (updatePhase === 'error') {
      toast.error(t('updater.toast.error', { defaultValue: '更新失败，点击顶栏图标查看详情。' }))
    }
    if (updatePhase === 'available' || updatePhase === 'downloaded' || updatePhase === 'error') {
      setUpdateDialogOpen(true)
    }
  }, [updatePhase, updater.silentAnnounce, updater.state.downloadedVersion, t])

  // Refresh before opening: a tray click can arrive long after the renderer last heard from Main,
  // and showing a stale phase would be worse than showing nothing.
  const showUpdateDetails = useCallback(async (): Promise<void> => {
    await updater.refreshStatus()
    setUpdateDialogOpen(true)
    // 重查排在开窗之后且不等它：这样「发现有更新却一直没处理」的人这一次能直接跳到最新版，
    // 而不是先盯着一屏旧快照等一次网络往返。
    void updater.recheckLatest()
  }, [updater.refreshStatus, updater.recheckLatest])

  useEffect(() => {
    return window.api.on<UpdateShowDetailsPayload>('update:show-details', () => {
      void showUpdateDetails()
    })
  }, [showUpdateDetails])

  // TitleBar 里的更新图标从 context 取状态：中间隔着 MainLayout，props 透传会把布局组件拖进业务字段。
  const updateContextValue = useMemo(
    () => ({ state: updater.state, showDetails: () => void showUpdateDetails() }),
    [updater.state, showUpdateDetails]
  )

  const handleDownload = useCallback(async (): Promise<void> => {
    // 收起要等用户自己点「后台下载」，不能替他做主：下载在 Main 里本来就继续跑，但点完
    // 「开始下载」直接把窗关掉，等于把「后台下载」那个按钮整个跳过了，也看不到进度。
    await updater.downloadUpdate()
  }, [updater.downloadUpdate])

  // Initialize i18n on mount
  useEffect(() => {
    initializeI18n()
      .then(() => setI18nReady(true))
      .catch((err) => {
        console.error('i18n init failed:', err)
        setI18nError(err)
      })

    // Register renderer bridge and synchronize built-in app plugins after persistence hydration.
    attachRendererToolBridge()
    initAppPluginStore()
    const syncAppPlugins = (): void => updateAppPluginToolRegistration()
    const unsubscribeAppPluginHydration = useAppPluginStore.persist.hasHydrated()
      ? undefined
      : useAppPluginStore.persist.onFinishHydration(syncAppPlugins)
    if (useAppPluginStore.persist.hasHydrated()) syncAppPlugins()
    const unsubscribeAppPluginChanges = useAppPluginStore.subscribe(syncAppPlugins)
    void initExtensionStore().then(() => refreshExtensionTools())
    // 已启用的 UI 插件在这里上线：皮肤/座位要在打开插件中心之前就生效。
    // 失败不挡启动 —— 一个插件写坏了，应用还能用。
    // T-399：门帘要等到「结束」而不是「成功」—— 失败也得把帘子掀开。
    void startClientPluginLoading()
      .catch((err) => {
        console.warn('[Extensions] client plugin loading failed:', err)
      })
      .finally(() => setPluginsSettled(true))

    // Register preview viewers (image, markdown, code, etc.)
    registerAllViewers()

    // Register all tools (fs, search, bash, memory, etc.) for the frontend tool registry
    registerAllTools().catch((err) => {
      console.warn('registerAllTools failed (some tools may not be available):', err)
    })
    // Initialize MCP servers at startup, then refresh the tool catalog
    // so MCP tools (mcp__*__*) get registered in the tool registry.
    // registerAllTools() runs refreshMcpTools() too early — servers aren't
    // connected yet at that point. This chain fills the gap.
    useMcpStore.getState().ensureConversationReady(null)
      .then(() => refreshDynamicToolCatalog())
      .catch((err) => {
        console.warn('MCP initialization failed:', err)
      })
    // Initialize terminal store early — registers SSH exec output listener
    // so Agent SSH commands show in terminal even before user opens the panel
    useTerminalStore.getState().init()

    const receiver = getAgentStreamReceiver()
    receiver.start((envelope) => {
      useActivityStore.getState().handleEnvelope(envelope)
    })
    const disposeCronRuntime = initializeCronRuntime()
    const disposeSessionFollowUpRuntime = initializeSessionFollowUpRuntime()
    const disposeMemoryOrganizationRuntime = initializeMemoryOrganizationRuntime()

    const syncRuntimeSettings = (maxConcurrentSubAgents: number): void => {
      void agentBridge.request('agent/configure-runtime', { maxConcurrentSubAgents }).catch((error) => {
        console.warn('runtime settings sync failed:', error)
      })
    }
    const syncHydratedRuntimeSettings = (): void => {
      syncRuntimeSettings(useSettingsStore.getState().maxConcurrentSubAgents)
    }
    const unsubscribeSettingsHydration = useSettingsStore.persist.hasHydrated()
      ? undefined
      : useSettingsStore.persist.onFinishHydration(syncHydratedRuntimeSettings)
    if (useSettingsStore.persist.hasHydrated()) syncHydratedRuntimeSettings()
    const unsubscribeRuntimeSettings = useSettingsStore.subscribe(
      (state, previous) => {
        if (state.maxConcurrentSubAgents !== previous.maxConcurrentSubAgents) {
          syncRuntimeSettings(state.maxConcurrentSubAgents)
        }
      }
    )
    const unsubscribeOrganizationSettings = useSettingsStore.subscribe(
      (state, previous) => {
        if (
          state.memoryOrganizationEnabled !== previous.memoryOrganizationEnabled ||
          state.memoryOrganizationSchedule !== previous.memoryOrganizationSchedule ||
          state.memoryOrganizationNightlyTime !== previous.memoryOrganizationNightlyTime
        ) {
          notifyMemoryOrganizationSettingsChanged()
        }
      }
    )
    const unsubscribeRuntimeLifecycle = ipcClient.on('sidecar:lifecycle', (payload) => {
      const state = (payload as { state?: string } | undefined)?.state
      if (state === 'reconnected') {
        syncHydratedRuntimeSettings()
        // T-378 刀 2：sidecar 换了一条命，它认识哪些终端只有对一次账才知道。
        // 不对账的话，旧 tab 会永远停在 running（幽灵选项卡），直到用户去敲一个键。
        void useTerminalStore.getState().reconcileWithHost()
      }
      // S-191: Worker 进程断了 ⇒ 它名下的子 agent 必然全停。把它们从「工作中」收敛为
      // aborted，否则不会有任何事件再来收敛，卡片（以及右侧面板计数）会一直挂着。
      if (state === 'disconnected') {
        useAgentStore.getState().abortOrphanedSubAgents()
        // T-378 刀 1：sidecar 名下的 pty 是它的子进程，进程没了 pty 全没，
        // 而 `terminal:exit` 是 sidecar 自己发的 —— 没人补发。这里直接标死，
        // 不等用户去敲一个键才变红。
        useTerminalStore.getState().markAllDead()
      }
    })

    // Pre-fetch tool definitions in background so first message doesn't wait
    fetchToolDefinitions()

    return () => {
      unsubscribeAppPluginChanges()
      unsubscribeAppPluginHydration?.()
      unsubscribeSettingsHydration?.()
      unsubscribeRuntimeSettings()
      unsubscribeOrganizationSettings()
      unsubscribeRuntimeLifecycle()
      disposeCronRuntime()
      disposeSessionFollowUpRuntime()
      disposeMemoryOrganizationRuntime()
    }
  }, [])

  // Mount channel auto-reply listener (plugin:session-task → Agent Loop → reply)
  useChannelAutoReply()

  // Wake an idle main session when a background sub-agent completes, so its
  // report is processed instead of being dropped after the run finalized.
  useBackgroundSubAgentWakeup()

  // T-505：主界面就绪后趁空闲把设置页外壳 + 默认面板先拉下来。
  // 只是预热（requestIdleCallback，不抢首屏）；真出错时点开设置依旧走正常加载。
  useEffect(() => {
    preloadSettingsPage()
  }, [])

  // Sync language changes
  useEffect(() => {
    if (i18nReady) {
      changeI18nLanguage(language)
    }
  }, [language, i18nReady])

  if (i18nError) {
    return (
      <div style={{ padding: 32, fontFamily: 'monospace', fontSize: 14, color: '#f00', whiteSpace: 'pre-wrap' }}>
        <h2>i18n Initialization Error</h2>
        <div>{i18nError.message}</div>
        <div style={{ marginTop: 16, color: '#666' }}>{i18nError.stack}</div>
      </div>
    )
  }

  if (!i18nReady) {
    return null
  }

  return (
    <ThemeProvider defaultTheme="system">
      <ThemeRuntimeSync />
      {/* T-399：插件装载完之前先拿底色挡住像素 —— 片头（插件自带的 overlay，z 远高于此）才能先于主页出现。 */}
      <BootCurtain settled={pluginsSettled} />
      <ErrorBoundary>
        <TooltipProvider delayDuration={0}>
          <UpdateProvider value={updateContextValue}>
            {view === 'splash' && <SplashPage />}
            {view === 'main' && <MainLayout />}
            {view === 'settings' && (
              // 无 fallback 闪一下比转圈更不刺眼：chunk 走本地自定义协议，解码是毫秒级。
              <Suspense fallback={null}>
                {/*
                  T-167：设置页单独一层边界，resetKey 用 settingsTab。
                  某一次 tab 抛异常只毁这一屏，换个 tab 或返回主界面就复位，
                  不再把整个应用拖进 ErrorBoundary 只能重启。
                */}
                <ErrorBoundary
                  resetKey={settingsTab}
                  fallback={(error, retry) => (
                    <SettingsCrashFallback error={error} onRetry={retry} onBack={closeSettings} />
                  )}
                >
                  <SettingsPage />
                </ErrorBoundary>
              </Suspense>
            )}
            {/* 浮块没了，toast 重新独占左下角 —— 那个给它让位的 offset 随浮块一起撤掉。 */}
            <Toaster position="bottom-left" theme="system" richColors />
            <UpdateDialog
              state={updater.state}
              open={updateDialogOpen}
              onOpenChange={setUpdateDialogOpen}
              onDownload={handleDownload}
              onInstall={updater.installUpdate}
              onCheck={updater.checkForUpdates}
              onOpenReleasePage={updater.openReleasePage}
            />
            <ConfirmDialogProvider />
          </UpdateProvider>
        </TooltipProvider>
      </ErrorBoundary>
    </ThemeProvider>
  )
}

export default App
