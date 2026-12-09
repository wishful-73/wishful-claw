import type { WebviewElement } from '@renderer/types/webview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronUp, Copy, Minus, RefreshCw, Settings, Square, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useUIStore } from '@renderer/stores/ui-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { cn } from '@renderer/lib/utils'
import { BUILTIN_BROWSER_PARTITION, toPlainChromeUserAgent } from '@shared/browser-plugin'
import { FreeChatSitesDialog } from './FreeChatSitesDialog'
import {
  closeFreeChatTab,
  openFreeChatTab,
  reconcileFreeChatTabs,
  restoreFreeChatTabs,
  type FreeChatTabs
} from './free-chat-tabs'

/**
 * Free Chat page (v2-iter-30 / S-27；多选项卡重做见 S-40).
 *
 * 顶部**一行**列出配置里的全部站点：没打开的显示成按钮，打开了的变成带 × 的选项卡。
 * 每个已打开的站点对应一个**常驻** webview —— 切换选项卡只改可见性，不销毁也不重载，
 * 所以页面状态与登录态都留在原地（这正是改成多选项卡的原因）。只有 × 掉才销毁。
 *
 * 分区**写死** `BUILTIN_BROWSER_PARTITION`，不再跟随「复用浏览器数据」设置：
 * 那个开关会让分区在默认 session 与独立分区之间摇摆，而两者是两套 cookie 存储，登录态会丢。
 * 登录由用户自己在页面内完成，应用只提供一个固定的浏览器目标。
 *
 * T-576（2026-12-03）：独立窗口**没有系统标题栏**了（`free_chat_window.rs` 改
 * `decorations(false)`）—— 老大：「顶部的图标和免费对话这个标题不要」。
 * 所以 `standalone` 时这排站点 tab 条要兼职窗口标题栏：
 * 条上挂 `.titlebar-drag`（拖动 / 双击最大化由 `api-shim.js` 接管），
 * 条内每个可点元素挂 `.titlebar-no-drag`，尾巴补「最小化 / 关闭」。
 */
export function FreeChatPage({ standalone = false }: { standalone?: boolean } = {}): React.JSX.Element {
  const { t } = useTranslation('layout')
  const closeFreeChatPage = useUIStore((s) => s.closeFreeChatPage)
  const sites = useSettingsStore((s) => s.freeChatSites)
  // T-406：选项卡栏可收起 —— 那排 tab 常驻占 36px，看着像系统栏而不像内容。
  const tabsCollapsed = useSettingsStore((s) => s.freeChatTabsCollapsed)
  // T-406 续：收起后指针一移上那条细线就展开；**移出不收回**（收只能靠点「收起」）。
  // 刻意不走 store —— 「我要收起」是这个偏好，展开是随手一看，不该改写它。
  const [tabsHoverExpanded, setTabsHoverExpanded] = useState(false)
  const showTabs = !tabsCollapsed || tabsHoverExpanded

  const [tabs, setTabs] = useState<FreeChatTabs>(() => {
    const availableIds = sites.map((site) => site.id)
    const restored = restoreFreeChatTabs(
      useSettingsStore.getState().freeChatOpenTabIds,
      useSettingsStore.getState().freeChatActiveTabId,
      availableIds
    )
    // 进页面时一个选项卡都没有就默认开第一个。
    // 只在挂载时判这一次 —— 用户手动全关掉之后，不该再被自动打开。
    if (restored.openIds.length > 0) return restored
    return availableIds[0] ? openFreeChatTab(restored, availableIds[0]) : restored
  })
  // UA 必须洗成普通桌面 Chrome，否则站点会判「使用环境异常」直接拦登录。
  // T-311：这里刻意用 toPlainChromeUserAgent 而非 stripElectronFromUserAgent ——
  // WebView2 的 UA 带 `Edg/`，后者不带 Electron token 时会原样放行（那是给浏览器面板留的真实身份）。
  const [userAgent] = useState<string>(() => toPlainChromeUserAgent(navigator.userAgent))
  // 站点清单的配置入口就在这一页：工具栏右侧的齿轮。
  const [sitesDialogOpen, setSitesDialogOpen] = useState(false)

  const webviewsRef = useRef(new Map<string, WebviewElement>())
  // ref 回调按站点缓存：内联箭头函数每次 render 都是新引用，会让 React 反复 detach/attach。
  const refCallbacksRef = useRef(new Map<string, (node: WebviewElement | null) => void>())

  const { openIds, activeId } = tabs
  const openIdSet = useMemo(() => new Set(openIds), [openIds])

  // 站点清单在设置里被改动：已失效的选项卡一并收掉（按关闭处理，就近顶替）。
  useEffect(() => {
    const availableIds = sites.map((site) => site.id)
    setTabs((current) => reconcileFreeChatTabs(current, availableIds))
  }, [sites])

  // 选项卡状态落盘，下次打开页面时恢复。
  useEffect(() => {
    useSettingsStore.getState().updateSettings({
      freeChatOpenTabIds: openIds,
      freeChatActiveTabId: activeId
    })
  }, [openIds, activeId])

  const handleOpenTab = useCallback((siteId: string): void => {
    setTabs((current) => openFreeChatTab(current, siteId))
  }, [])

  const handleCloseTab = useCallback((siteId: string): void => {
    setTabs((current) => closeFreeChatTab(current, siteId))
  }, [])

  // 收起状态直接落设置（与选项卡列表同一个写入口），重开窗时不用再收一次。
  const setTabsCollapsed = useCallback((collapsed: boolean): void => {
    useSettingsStore.getState().updateSettings({ freeChatTabsCollapsed: collapsed })
  }, [])

  const handleReload = useCallback((): void => {
    const view = webviewsRef.current.get(activeId)
    if (!view) return
    try {
      view.reload()
    } catch {
      // webview 还没 attach（首个文档仍在加载）时 reload 会抛，忽略即可。
    }
  }, [activeId])

  // T-576：本窗无系统标题栏，最小化 / 关闭只能自绘。
  // 两点都靠 `window:*` 通道，壳侧已改成「作用于调用者窗口」。
  const handleMinimize = useCallback((): void => {
    void window.api.invoke('window:minimize', {})
  }, [])

  // T-616：独立窗口自绘标题栏补一颗「全屏 / 还原」。
  //
  // 图标**不**由点击自己切 —— 双击拖动条也能最大化（shim 接管），
  // 窗口 `window:maximized` 事件才是唯一真相（`boot_window.rs` 发），
  // 否则「双击最大化后按钮还写着最大化」。
  const [windowMaximized, setWindowMaximized] = useState(false)

  useEffect(() => {
    if (!standalone) return
    void window.api.invoke<boolean>('window:isMaximized', {}).then(setWindowMaximized)
    return window.api.on<boolean>('window:maximized', setWindowMaximized)
  }, [standalone])

  const handleToggleMaximize = useCallback((): void => {
    // 壳侧 `window:maximize` 已经是 toggle（已最大化就还原），见 `bridge/local_channel.rs`。
    void window.api.invoke('window:maximize', {})
  }, [])

  const handleCloseWindow = useCallback((): void => {
    void window.api.invoke('window:close', {})
  }, [])

  const getRefCallback = (siteId: string): ((node: WebviewElement | null) => void) => {
    const cached = refCallbacksRef.current.get(siteId)
    if (cached) return cached
    const callback = (node: WebviewElement | null): void => {
      if (node) webviewsRef.current.set(siteId, node)
      else webviewsRef.current.delete(siteId)
    }
    refCallbacksRef.current.set(siteId, callback)
    return callback
  }

  // 写死的分区 + 洗过的 UA：这两个都必须在 src 之前落到元素上。
  const webviewProps = {
    partition: BUILTIN_BROWSER_PARTITION,
    allowpopups: true,
    ...(userAgent ? { useragent: userAgent } : {})
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 一行：全部站点。开着的显示成选项卡（带 ×），没开的显示成按钮。无地址栏，按设计。
          T-406：整条可收起，收起后只剩 4px 细线 —— **指针移进去就展开，移出不收回**；
          想收回去只能点右端那颗 ^。用户：「收起只能点击收起，移入直接展开」。 */}
      {!showTabs && (
        <button
          type="button"
          onClick={() => {
            setTabsCollapsed(false)
            setTabsHoverExpanded(false)
          }}
          onMouseEnter={() => setTabsHoverExpanded(true)}
          title={t('freeChat.tabsExpand', { defaultValue: '展开站点栏' })}
          aria-label={t('freeChat.tabsExpand', { defaultValue: '展开站点栏' })}
          className="group relative flex h-1 w-full shrink-0 items-center justify-center border-b bg-background"
        >
          <ChevronDown className="size-2 text-muted-foreground/40 transition-colors group-hover:text-muted-foreground" />
        </button>
      )}

      {showTabs && (
      <div
        className={cn(
          'flex h-9 shrink-0 items-center gap-1 border-b px-2',
          // T-576：独立窗口没有系统标题栏，这排 tab 就是拖动带。
          // `.titlebar-drag` / `.titlebar-no-drag` 是 shim 扫的类名，不是 CSS 行为
          // （WebView2 不支持 `-webkit-app-region`，见 `api-shim.js` 那段注释）。
          standalone && 'titlebar-drag'
        )}
      >
        {/* standalone（T-402 独立窗口）：「返回」在这里没有去处 ——
            它原本的语义是「回到聊天页」。 */}
        {!standalone && (
          <button
            type="button"
            onClick={closeFreeChatPage}
            title={t('freeChat.close', { defaultValue: '返回' })}
            aria-label={t('freeChat.close', { defaultValue: '返回' })}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-4" />
          </button>
        )}

        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sites.map((site) => {
            const isOpen = openIdSet.has(site.id)
            const isActive = isOpen && site.id === activeId

            if (!isOpen) {
              return (
                <button
                  key={site.id}
                  type="button"
                  onClick={() => handleOpenTab(site.id)}
                  title={site.url}
                  className="titlebar-no-drag h-6 shrink-0 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {site.name}
                </button>
              )
            }

            return (
              <div
                key={site.id}
                className={cn(
                  'titlebar-no-drag flex h-6 shrink-0 items-center rounded-md pl-2 pr-1 text-xs font-medium transition-colors',
                  isActive ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/50'
                )}
              >
                <button
                  type="button"
                  onClick={() => handleOpenTab(site.id)}
                  title={site.url}
                  className="titlebar-no-drag max-w-[10rem] truncate"
                >
                  {site.name}
                </button>
                <button
                  type="button"
                  onClick={() => handleCloseTab(site.id)}
                  title={t('freeChat.tabClose', { defaultValue: '关闭' })}
                  aria-label={`${t('freeChat.tabClose', { defaultValue: '关闭' })} ${site.name}`}
                  className="titlebar-no-drag ml-1 flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-background/60 hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            )
          })}
        </div>

        <button
          type="button"
          onClick={handleReload}
          disabled={!activeId}
          title={t('freeChat.reload', { defaultValue: '重新加载' })}
          aria-label={t('freeChat.reload', { defaultValue: '重新加载' })}
          className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <RefreshCw className="size-4" />
        </button>

        <button
          type="button"
          onClick={() => setSitesDialogOpen(true)}
          title={t('freeChat.sitesSettings', { defaultValue: '站点设置' })}
          aria-label={t('freeChat.sitesSettings', { defaultValue: '站点设置' })}
          className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Settings className="size-4" />
        </button>

        <button
          type="button"
          onClick={() => {
            setTabsCollapsed(true)
            setTabsHoverExpanded(false)
          }}
          title={t('freeChat.tabsCollapse', { defaultValue: '收起站点栏' })}
          aria-label={t('freeChat.tabsCollapse', { defaultValue: '收起站点栏' })}
          className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ChevronUp className="size-4" />
        </button>

        {/* T-576：本窗无系统标题栏，最小化 / 关闭只能自绘。
            只在这扇独立窗口里出现 —— 内嵌页（`standalone=false`）背后是主窗，
            主窗自己那条 TitleBar 已经有这两颗。 */}
        {standalone && (
          <>
            <button
              type="button"
              onClick={handleMinimize}
              title={t('freeChat.minimize', { defaultValue: '最小化' })}
              aria-label={t('freeChat.minimize', { defaultValue: '最小化' })}
              className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Minus className="size-4" />
            </button>
            {/* T-616：Windows 惯例 —— 最小化、全屏/还原、关闭（`— □ ×`）。 */}
            <button
              type="button"
              onClick={handleToggleMaximize}
              title={
                windowMaximized
                  ? t('freeChat.restore', { defaultValue: '还原' })
                  : t('freeChat.maximize', { defaultValue: '全屏' })
              }
              aria-label={
                windowMaximized
                  ? t('freeChat.restore', { defaultValue: '还原' })
                  : t('freeChat.maximize', { defaultValue: '全屏' })
              }
              className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {windowMaximized ? (
                <Copy className="size-3.5 -scale-x-100" />
              ) : (
                <Square className="size-3" />
              )}
            </button>
            <button
              type="button"
              onClick={handleCloseWindow}
              title={t('freeChat.closeWindow', { defaultValue: '关闭窗口' })}
              aria-label={t('freeChat.closeWindow', { defaultValue: '关闭窗口' })}
              className="titlebar-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive hover:text-white"
            >
              <X className="size-4" />
            </button>
          </>
        )}
      </div>
      )}

      <div className="relative min-h-0 flex-1 bg-background">
        {/* 每个已打开的站点一个常驻 webview；非当前的只是不绘制，不销毁。 */}
        {sites.map((site) => {
          if (!openIdSet.has(site.id)) return null
          return (
            <webview
              key={site.id}
              {...webviewProps}
              ref={getRefCallback(site.id) as React.Ref<WebviewElement>}
              src={site.url}
              className={cn('absolute inset-0 size-full', site.id !== activeId && 'invisible')}
            />
          )
        })}

        {openIds.length === 0 && (
          <div className="flex size-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {sites.length === 0
              ? t('freeChat.empty', {
                  defaultValue: '尚未配置免费对话站点，点右上角齿轮添加。'
                })
              : t('freeChat.noOpenTab', { defaultValue: '点击上方站点名称开始。' })}
          </div>
        )}
      </div>

      <FreeChatSitesDialog open={sitesDialogOpen} onOpenChange={setSitesDialogOpen} />
    </div>
  )
}
