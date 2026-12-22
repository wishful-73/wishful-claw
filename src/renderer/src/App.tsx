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
import { useTerminalTaskWakeup } from '@renderer/hooks/use-terminal-task-wakeup'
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
import { installDshHostWiring } from '@renderer/lib/plugins/dsh-host-wiring'
import { refreshPluginProviders } from '@renderer/stores/provider-plugin-refresh'

// Initialize provider store — ensures builtin presets exist
initProviderStore()
// T-498 刀 2c：插件模型目录是异步的（要叫醒扩展容器），不阻塞首屏 —— 读到就并进去。
void refreshPluginProviders()

installDshHostWiring()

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
      .finally(() => {
        setPluginsSettled(true)
        // T-702：UI 插件装载结束 / 扩展容器就绪后再补拉一次模型目录；
        // 首屏那次读取可能早于容器就绪，目录缺插件模型时界面 / 发送侧会报暂不可用。
        void refreshPluginProviders()
      })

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

    // T-702：插件取到实时模型目录后由宿主转发的事件，补刷一次（不等手点选择器）。
    const unsubscribePluginLlmDirectory = ipcClient.on('extension:llm-directory-changed', () => {
      void refreshPluginProviders()
    })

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
      const { state, source } = (payload as { state?: string; source?: string } | undefined) ?? {}
      // `sidecar:lifecycle` 同时承载 sidecar 与 worker 两种断连（T-632）。
      // pty 是 worker 的子进程，sidecar 死不死与它无关；子 agent 也跑在 worker 里。
      // `source` 缺失按旧发出方处理（当时只有 worker 发），保守保留原行为。
      const fromWorker = source === undefined || source === 'worker'
      if (state === 'reconnected') {
        syncHydratedRuntimeSettings()
        // T-702：sidecar 重连后插件目录可能变了，补拉一次（refreshPluginProviders 自带 in-flight 去重）。
        void refreshPluginProviders()
        if (fromWorker) {
          // T-378 刀 2：worker 换了一条命，它认识哪些终端只有对一次账才知道。
          // 不对账的话，旧 tab 会永远停在 running（幽灵选项卡），直到用户去敲一个键。
          void useTerminalStore.getState().reconcileWithHost()
        }
      }
      // S-191: Worker 进程断了 ⇒ 它名下的子 agent 必然全停。把它们从「工作中」收敛为
      // aborted，否则不会有任何事件再来收敛，卡片（以及右侧面板计数）会一直挂着。
      if (state === 'disconnected' && fromWorker) {
        useAgentStore.getState().abortOrphanedSubAgents()
        // T-378 刀 1：pty 是 worker 的子进程，进程没了 pty 全没，而 `terminal:exit`
        // 是 worker 自己发的 —— 没人补发。这里直接标死，不等用户去敲一个键才变红。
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
      unsubscribePluginLlmDirectory()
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
  // T-656：终端长任务结束回执唤醒空闲主会话。
  useTerminalTaskWakeup()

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
        <TooltipProvider>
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
