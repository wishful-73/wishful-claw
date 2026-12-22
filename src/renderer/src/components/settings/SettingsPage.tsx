// 超标待拆分（2026-11-27，行数以实际为准）：17 个面板的「页签定义 + 懒加载映射 + 外壳」同在一文件，每加一个面板都要动这里。按边界拆成 `settings-panels.tsx`（页签表 + lazy 映射）与 `SettingsPage.tsx`（外壳 + 导航 + 窗口拖拽），两边通过类型接口对接。
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Server, Info, Settings, User, MessageCircle, Puzzle, Cable, Keyboard, Gauge, Brain, ScrollText, BarChart3, Bot, Globe, Activity, ChevronDown } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { WindowControls } from '@renderer/components/layout/WindowControls'
import { useUIStore, type SettingsTab } from '@renderer/stores/ui-store'
import { cn } from '@renderer/lib/utils'
import { APP_VERSION_LABEL } from '@renderer/lib/app-version'
import { openWebsite, WEBSITE_HOST } from '@renderer/lib/user-guide'
import { SectionAnchorNav, type SectionAnchor } from '@renderer/components/settings/section-anchor-nav'
import { SettingsSection } from '@renderer/components/settings/settings-primitives'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from 'sonner'
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useUpdateContext } from '@renderer/components/updater/update-context'
import { decideCheckOutcome } from '@renderer/components/settings/check-update-outcome'
import type { UpdateCheckResult } from '@shared/updater/types'
import { Server as ServerIcon } from 'lucide-react'
import { Suspense, lazy, useRef, useState } from 'react'

/**
 * T-505：18 个设置面板改成「按 tab 二次懒加载」。
 *
 * 以前它们全在本文件顶层静态 import —— 点一下设置，浏览器就得把整个设置全家桶
 * 下载、编译、求值完才肯出第一帧（dev 冷态实测 2.6 秒，看着像卡死）。
 * 现在外壳（标题栏 + 左侧导航）立刻出，面板各自成 chunk，点哪个 tab 才拉哪个。
 */
const ProviderPanel = lazy(() =>
  import('@renderer/components/settings/ProviderPanel').then((m) => ({ default: m.ProviderPanel }))
)
const ProviderCompletionSettingsPanel = lazy(() =>
  import('@renderer/components/settings/ProviderCompletionSettingsPanel').then((m) => ({
    default: m.ProviderCompletionSettingsPanel
  }))
)
const PluginPanel = lazy(() =>
  import('@renderer/components/settings/PluginPanel').then((m) => ({ default: m.PluginPanel }))
)
const ExtensionPanel = lazy(() =>
  import('@renderer/components/settings/ExtensionPanel').then((m) => ({ default: m.ExtensionPanel }))
)
const DiagnosticsPanel = lazy(() =>
  import('@renderer/components/settings/DiagnosticsPanel').then((m) => ({ default: m.DiagnosticsPanel }))
)
const AppPluginPanel = lazy(() =>
  import('@renderer/components/settings/AppPluginPanel').then((m) => ({ default: m.AppPluginPanel }))
)
const WebSearchPanel = lazy(() =>
  import('@renderer/components/settings/WebSearchPanel').then((m) => ({ default: m.WebSearchPanel }))
)
const GeneralPanel = lazy(() =>
  import('@renderer/components/settings/GeneralPanel').then((m) => ({ default: m.GeneralPanel }))
)
const RuntimePanel = lazy(() =>
  import('@renderer/components/settings/RuntimePanel').then((m) => ({ default: m.RuntimePanel }))
)
const MemorySettingsPanel = lazy(() =>
  import('@renderer/components/settings/MemorySettingsPanel').then((m) => ({ default: m.MemorySettingsPanel }))
)
const PersonaPanel = lazy(() =>
  import('@renderer/components/settings/PersonaPanel').then((m) => ({ default: m.PersonaPanel }))
)
const SshPanel = lazy(() =>
  import('@renderer/components/settings/SshPanel').then((m) => ({ default: m.SshPanel }))
)
const SkillPanel = lazy(() =>
  import('@renderer/components/settings/skill-panel').then((m) => ({ default: m.SkillPanel }))
)
const McpPanel = lazy(() =>
  import('@renderer/components/settings/mcp-panel').then((m) => ({ default: m.McpPanel }))
)
const LogsPanel = lazy(() =>
  import('@renderer/components/settings/LogsPanel').then((m) => ({ default: m.LogsPanel }))
)
const UsagePanel = lazy(() =>
  import('@renderer/components/settings/UsagePanel').then((m) => ({ default: m.UsagePanel }))
)
const ShortcutsPanel = lazy(() =>
  import('@renderer/components/settings/ShortcutsPanel').then((m) => ({ default: m.ShortcutsPanel }))
)

/** 面板 chunk 还在路上时占位，避免内容区塌成 0 高。 */
function PanelFallback(): React.JSX.Element {
  return (
    <div className="flex flex-1 items-center justify-center py-16">
      <Loader2 className="size-4 animate-spin text-muted-foreground" />
    </div>
  )
}

const GENERAL_ANCHORS: SectionAnchor[] = [
  { id: 'sec-general-language', label: 'anchorNav.language' },
  { id: 'sec-general-theme', label: 'anchorNav.theme' },
  { id: 'sec-general-preset', label: 'anchorNav.presets' },
  { id: 'sec-general-appearance', label: 'anchorNav.appearance' },
  { id: 'sec-general-render-density', label: 'anchorNav.renderDensity' },
  { id: 'sec-general-speech', label: 'anchorNav.speech' }
]

const RUNTIME_ANCHORS: SectionAnchor[] = [
  { id: 'sec-runtime-autostart', label: 'anchorNav.startup' },
  { id: 'sec-runtime-devmode', label: 'anchorNav.developer' },
  { id: 'sec-runtime-timeout', label: 'anchorNav.timeout' },
  { id: 'sec-runtime-retries', label: 'anchorNav.retries' },
  { id: 'sec-runtime-compression', label: 'anchorNav.compression' },
  { id: 'sec-runtime-resident-turns', label: 'anchorNav.residentTurns' },
  // T-648：聊天窗观感（预留高度 + 极简档过程盒限高）
  { id: 'sec-runtime-chat-view', label: 'anchorNav.chatView' },
  { id: 'sec-runtime-tools', label: 'anchorNav.toolExecution' },
  // T-532：运行时维护两段。顺序必须与页面实际渲染顺序一致（`RuntimePanel` 末尾）——
  // 锚点顺序靠前、页面却在最下面的话，高亮会上下来回跳。
  { id: 'sec-runtime-node', label: 'anchorNav.node' },
  { id: 'sec-runtime-pwsh', label: 'anchorNav.pwsh' },
  // T-650：Git 段在 T-617 就加进页面了，锚点表当时漏补。
  { id: 'sec-runtime-git', label: 'anchorNav.git' }
]

const MEMORY_ANCHORS: SectionAnchor[] = [
  { id: 'sec-memory-organization', label: 'anchorNav.memoryOrganization' },
  { id: 'sec-memory-tiers', label: 'anchorNav.memoryTiers' },
  { id: 'sec-memory-recall', label: 'anchorNav.memoryRecall' }
]

const WEB_SEARCH_ANCHORS: SectionAnchor[] = [
  { id: 'sec-web-search-routing', label: 'anchorNav.webSearchRouting' },
  { id: 'sec-web-search-engines', label: 'anchorNav.webSearchEngines' },
  { id: 'sec-web-search-intents', label: 'anchorNav.webSearchIntents' },
  { id: 'sec-web-search-custom', label: 'anchorNav.webSearchCustom' }
]

function SettingsPage(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const settingsTab = useUIStore((s) => s.settingsTab)
  const setSettingsTab = useUIStore((s) => s.setSettingsTab)
  const closeSettings = useUIStore((s) => s.closeSettings)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  /**
   * T-431：这里原来还有一层 `settings.general.item` 出口（插件设置行直接插在「主题外观」下面）。
   * 老大 11-20 裁定撤掉 —— 插件自己的设置已经有独立页签（`settings.section`，T-429），
   * 同一批开关出现在两处只会让人不知道该改哪个。右侧锚点导航随之只算我们自己的段落。
   */
  /**
   * T-429：插件声明的设置页（dsh `settings.section` 座）。
   *
   * dsh 的语义就是「一个 section 一个页签」—— 插件自己 `register({ name:'settings.section', label })`
   * 声明一整页，行则注册在它 `children` 声明的子座位里。以前我们的出口只在插件中心弹窗，
   * 设置页这边一个都看不到（550c 的「550C」页就是这么消失的）。
   */
  const pluginSectionEntries = useSlotEntries('settings.section')
  // T-626-8：dsh 的 `settings.header`（设置页标题文本位，single）。有插件条目时画座位，否则回落内置标题。
  const headerEntries = useSlotEntries('settings.header')

  const menuGroups: Array<{
    /* T-649：分组要有稳定 id —— 折叠状态按 id 记，不能拿翻译文案当 key（切语言会丢状态）。 */
    id: string
    label: string
    /* T-675：基础组常驻展开，不渲染折叠按钮、不可收起。 */
    alwaysOpen?: boolean
    items: { id: SettingsTab; icon: React.ReactNode; label: string }[]
  }> = [
    {
      id: 'general',
      label: t('tabs.groups.general'),
      alwaysOpen: true,
      items: [
        { id: 'general', icon: <Settings className="size-4" />, label: t('tabs.general.label') },
        { id: 'shortcuts', icon: <Keyboard className="size-4" />, label: t('tabs.shortcuts.label', { defaultValue: '快捷键' }) },
        { id: 'ssh', icon: <ServerIcon className="size-4" />, label: t('tabs.ssh.label', { defaultValue: '终端与SSH' }) }
      ]
    },
    {
      id: 'aiService',
      label: t('tabs.groups.aiService'),
      items: [
        { id: 'provider', icon: <Server className="size-4" />, label: t('tabs.provider.label') },
        { id: 'modelManagement', icon: <Bot className="size-4" />, label: t('tabs.modelManagement.label') },
        { id: 'runtime', icon: <Gauge className="size-4" />, label: t('tabs.runtime.label') },
        { id: 'memory', icon: <Brain className="size-4" />, label: t('tabs.memory.label', { defaultValue: '记忆' }) },
        // T-675：「人格管理」从「基础」挪到「AI 服务」，放在记忆之后、渠道配置之前。
        { id: 'persona', icon: <User className="size-4" />, label: t('tabs.persona.label', { defaultValue: '人格管理' }) },
        { id: 'usage', icon: <BarChart3 className="size-4" />, label: t('tabs.usage.label', { defaultValue: '用量统计' }) },
        // T-649：「渠道配置」原来自己占一个分组（组内就这一项），白多一层级；挪进本组末尾。
        { id: 'channel', icon: <MessageCircle className="size-4" />, label: t('tabs.channel.label', { defaultValue: '渠道配置' }) }
      ]
    },
    {
      id: 'extensions',
      label: t('tabs.groups.extensions', { defaultValue: '插件' }),
      items: [
        { id: 'plugin', icon: <Puzzle className="size-4" />, label: t('tabs.appPlugins.label', { defaultValue: '插件' }) },
        { id: 'webSearch', icon: <Globe className="size-4" />, label: t('tabs.webSearch.label', { defaultValue: '网络搜索' }) },
        { id: 'extension', icon: <Puzzle className="size-4" />, label: t('tabs.extensions.label', { defaultValue: '自定义扩展' }) },
        { id: 'skills', icon: <Puzzle className="size-4" />, label: t('tabs.skills.label', { defaultValue: 'Skills' }) },
        { id: 'mcp', icon: <Cable className="size-4" />, label: t('tabs.mcp.label', { defaultValue: 'MCP' }) },
        // T-429：插件声明的设置页接在后面。没有条目时这一段是空的（不出空页签）。
        ...pluginSectionEntries.map((entry) => ({
          id: `slot:${entry.id}` as SettingsTab,
          // T-497 #7 + T-696：dsh 的 settings.section.icon 按注册 id（entry.panelId）精确取一条；
          // 没有同 id 图标时回落设置齿轮（与上游 dsh 一致），不能把整座图标列表都画到每一行上。
          icon: (
            <SlotOutlet
              name="settings.section.icon"
              onlyId={entry.panelId}
              props={{ size: 16 }}
              fallback={<Settings className="size-4" />}
            />
          ),
          label: entry.title ?? entry.pluginName ?? entry.pluginId
        }))
      ]
    },
    {
      id: 'about',
      label: t('tabs.groups.about'),
      items: [
        { id: 'logs', icon: <ScrollText className="size-4" />, label: t('tabs.logs.label', { defaultValue: '日志' }) },
        { id: 'diagnostics', icon: <Activity className="size-4" />, label: t('tabs.diagnostics.label', { defaultValue: '资源与诊断' }) },
        { id: 'about', icon: <Info className="size-4" />, label: t('tabs.about.label') }
      ]
    }
  ]

  /* T-649：分组折叠状态只存内存（`useUIStore` 无 persist，本组件也不落盘）——
     默认**不全展开**：初始只展开当前活动页签所在的那一组，其余收起；
     此后完全听用户的，不随页签变化、不搞「活动组禁止收起」这类特例。
     2026-12-14 16:05 老大原话：「不用落盘，默认不用全展开，这个收起展开不搞特殊 就是正常的展开收起」。 */
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    const active = menuGroups.find((group) => group.items.some((item) => item.id === settingsTab))
    return active ? { [active.id]: true } : {}
  })

  return (
    <TooltipProvider>
      <div className="flex h-full min-h-0 w-full flex-col bg-muted/10">
        {/* Header with back button + window controls。
            T-651：与主界面顶栏（`TitleBar.tsx:69`）同款——挂 `titlebar-surface`、不再自己挂
            `bg-background/90`。后者在壁纸下只降成 76%（`main.css:880`），且 `backdrop-blur`
            会把身后壁纸糊成一条均匀白带（T-500 刀 3 实测），观感就是「一点都不透」。 */}
        <header className="titlebar-drag titlebar-surface relative flex h-10 shrink-0 items-center gap-3 border-b px-3 backdrop-blur">
          <Button
            variant="ghost"
            size="icon"
            className="titlebar-no-drag size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
            onClick={closeSettings}
            title={t('title')}
          >
            <ArrowLeft className="size-4" />
          </Button>
          <div className="min-w-0 flex-1">
            {headerEntries.length > 0 ? (
              <SlotOutlet name="settings.header" props={{}} />
            ) : (
              <div className="truncate text-sm font-semibold text-foreground/92">{t('title')}</div>
            )}
          </div>
          {/* T-626-7：dsh 的 `settings.action`（设置页头部动作，list）—— 窗口控制按钮之前。空座不渲染。 */}
          <SlotOutlet name="settings.action" props={{}} />
          <WindowControls />
        </header>

        {/* Body: sidebar + content */}
        <div className="flex min-h-0 flex-1">
          {/* Sidebar nav。T-651：与聊天窗左栏（`WorkspaceSidebar` 的 `aside.sidebar-surface`）
              同一块面、同一个固定透明度（`main.css` 的 `aside.sidebar-surface` = `--card` 30%），
              不跟着壁纸门与懒加载状态跳。 */}
          <aside className="sidebar-surface flex w-[236px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
            <nav className="flex-1 space-y-5 overflow-y-auto px-2.5 pb-2 pt-4">
              {menuGroups.map((group) => {
                const open = group.alwaysOpen === true || openGroups[group.id] === true
                return (
                  <div key={group.id} className="space-y-0.5">
                    {group.alwaysOpen === true ? (
                      <div className="mb-1 flex w-full items-center px-3 py-1 text-left text-[11px] font-medium text-muted-foreground/70">
                        <span className="min-w-0 truncate">{group.label}</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setOpenGroups((prev) => ({ ...prev, [group.id]: !open }))}
                        className="mb-1 flex w-full items-center justify-between rounded-md px-3 py-1 text-left text-[11px] font-medium text-muted-foreground/70 transition-colors hover:text-foreground"
                      >
                        <span className="min-w-0 truncate">{group.label}</span>
                        <ChevronDown
                          className={cn(
                            'size-3 shrink-0 transition-transform',
                            open ? 'rotate-0' : '-rotate-90'
                          )}
                        />
                      </button>
                    )}
                    {open
                      ? group.items.map((item) => {
                          const active = settingsTab === item.id
                          return (
                            <button
                              key={item.id}
                              onClick={() => setSettingsTab(item.id)}
                              className={cn(
                                'group relative flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors duration-150',
                                active
                                  ? 'font-medium text-sidebar-accent-foreground bg-sidebar-accent'
                                  : 'text-muted-foreground hover:bg-sidebar-accent/55 hover:text-foreground'
                              )}
                            >
                              <span
                                className={cn(
                                  'flex shrink-0 items-center justify-center transition-colors',
                                  active
                                    ? 'text-foreground'
                                    : 'text-muted-foreground group-hover:text-foreground'
                                )}
                              >
                                {item.icon}
                              </span>
                              <span className="min-w-0 flex-1 truncate">{item.label}</span>
                            </button>
                          )
                        })
                      : null}
                  </div>
                )
              })}
            </nav>

            <div className="border-t border-sidebar-border/60 px-4 py-3 text-[11px] text-muted-foreground/55">
              Wishful Claw {APP_VERSION_LABEL}
            </div>
          </aside>

          {/* Content area */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* T-505：外壳先出，面板按 tab 到货 */}
            <Suspense fallback={<PanelFallback />}>
              {settingsTab === 'provider' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <ProviderPanel />
                </div>
              ) : settingsTab === 'modelManagement' ? (
                <div className="flex-1 overflow-y-auto">
                  <div className="mx-auto max-w-4xl px-8 pb-16 pt-10">
                    <ProviderCompletionSettingsPanel />
                  </div>
                </div>
              ) : settingsTab === 'runtime' ? (
                <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
                  <div className="mx-auto flex max-w-5xl items-start gap-2 px-8">
                    <div className="min-w-0 flex-1">
                      <RuntimePanel />
                    </div>
                    <SectionAnchorNav containerRef={scrollContainerRef} anchors={RUNTIME_ANCHORS} />
                  </div>
                </div>
              ) : settingsTab === 'memory' ? (
                <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
                  <div className="mx-auto flex max-w-5xl items-start gap-2 px-8">
                    <div className="min-w-0 flex-1">
                      <MemorySettingsPanel />
                    </div>
                    <SectionAnchorNav containerRef={scrollContainerRef} anchors={MEMORY_ANCHORS} />
                  </div>
                </div>
              ) : settingsTab === 'shortcuts' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <ShortcutsPanel />
                </div>
              ) : settingsTab === 'general' ? (
                <div ref={scrollContainerRef} className="flex-1 overflow-y-auto pb-12">
                  {/* T-400：内容列 1024−64−112−8 = 840 落在「插件控件刚挤得下」的窄带里，
                      550C 的 `.dsh550c-row-text`（被插件自己把 min-width 归零）被压成 44px 竖排。
                      CDP 扫描：内容列 ≤776 时控件整行折下去、文字拿满宽；≥856 时怎么加宽都不足 220。
                      max-w-4xl(896) ⇒ 内容列 712，落在正常区间。 */}
                  <div className="mx-auto flex max-w-4xl items-start gap-2 px-8">
                    <div className="min-w-0 flex-1">
                      {/* T-403：GeneralPanel 自己带 `space-y-4`，只能管它内部的卡片；
                          插件卡片在它外面，所以这里再包一层同间距的容器，
                          并把插件卡片对到内置卡片的同一条边（GeneralPanel 内还有一层 `px-8`）。 */}
                      <div className="space-y-4">
                        <GeneralPanel />
                      </div>
                    </div>
                    <SectionAnchorNav containerRef={scrollContainerRef} anchors={GENERAL_ANCHORS} />
                  </div>
                </div>
              ) : settingsTab === 'persona' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <PersonaPanel />
                </div>
              ) : settingsTab === 'plugin' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <AppPluginPanel />
                </div>
              ) : settingsTab === 'webSearch' ? (
                <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
                  <div className="mx-auto flex max-w-5xl items-start gap-2 px-8">
                    <div className="min-w-0 flex-1">
                      <WebSearchPanel />
                    </div>
                    <SectionAnchorNav containerRef={scrollContainerRef} anchors={WEB_SEARCH_ANCHORS} />
                  </div>
                </div>
              ) : settingsTab === 'extension' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <ExtensionPanel />
                </div>
              ) : settingsTab === 'channel' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <PluginPanel />
                </div>
              ) : settingsTab === 'ssh' ? (
                <div className="flex-1 overflow-y-auto">
                  <SshPanel />
                </div>
              ) : settingsTab === 'skills' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <SkillPanel />
                </div>
              ) : settingsTab === 'mcp' ? (
                <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                  <McpPanel />
                </div>
              ) : settingsTab.startsWith('slot:') ? (
                /* T-429：插件自己画整页（550C 就是一页），宿主管容器与留白，内容全是它的。 */
                /* T-697：上游设置面板本身就是滚动列，插件整页坐在上面、自己的 sticky 页签/保存栏
                   也按「滚动容器上下留白」算偏移（top -28px / bottom -48px）。
                   之前外挂一层 p-4 卡片，它既不是滚动容器、横向又只有 16px，插件的 -20px 负外边距
                   直接怼出卡片外（底部保存栏凸出来）。这里让滚动容器**就是**宿主承载面：
                   28/24/48 留白对齐插件假设，壁纸下 bg-card/40 走 main.css 既有 68% 规则，
                   与内置 SettingsSection 同源；不再套第二层卡片。 */
                <div className="flex min-h-0 flex-1 justify-center overflow-hidden p-4">
                  <div className="h-full w-full max-w-4xl overflow-y-auto rounded-xl border border-border/60 bg-card/40 px-6 pb-12 pt-7">
                    <SlotOutlet
                      name="settings.section"
                      only={settingsTab.slice('slot:'.length)}
                    />
                  </div>
                </div>
              ) : settingsTab === 'logs' ? (
                <LogsPanel />
              ) : settingsTab === 'diagnostics' ? (
                <DiagnosticsPanel />
              ) : settingsTab === 'usage' ? (
                <UsagePanel />
              ) : (
                <div className="flex-1 overflow-y-auto">
                  <AboutPanel />
                </div>
              )}
            </Suspense>
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}

const ABOUT_FEATURE_KEYS = [
  'about.features.agentCoding',
  'about.features.multiModel',
  'about.features.memory',
  'about.features.persona',
  'about.features.extensions',
  'about.features.channels',
  'about.features.productivity'
] as const

function AboutPanel(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const settings = useSettingsStore()
  /**
   * 发现新版本时必须把弹窗打开 —— 这个面板只负责「问」，弹窗归 `App` 持有。
   * 拿不到 context（理论上不会：`SettingsPage` 总在 `UpdateProvider` 里）时下面有兜底。
   */
  const updateContext = useUpdateContext()
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  // T-626-54：dsh 的 `settings.general.group.updates.item`（通用设置更新子项，list 座）。
  const updatesItemEntries = useSlotEntries('settings.general.group.updates.item')

  const handleCheckForUpdates = async (): Promise<void> => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    try {
      const result = await window.api.invoke<UpdateCheckResult>('update:check', {})
      // 分支归纯函数管（需求 #13）：旧实现漏了「有更新」这一种，于是发现新版时一声不响。
      const outcome = decideCheckOutcome(result, updateContext !== null)
      switch (outcome.kind) {
        case 'error':
          toast.error(outcome.message)
          break
        case 'up-to-date':
          toast.success(t('about.updater.latest', { defaultValue: '当前已是最新版本。' }))
          break
        case 'open-dialog':
          // `showDetails` 自己会刷新快照、开窗，并经 `recheckLatest` 复位 `silentAnnounce`，
          // 所以这里不必再发一次 `update:check`。
          updateContext?.showDetails()
          break
        case 'announce':
          toast.success(
            t('about.updater.available', {
              version: outcome.version,
              defaultValue: '发现新版本 {{version}}，可在顶栏更新图标中查看。'
            })
          )
          break
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setCheckingUpdate(false)
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-8 pb-16 pt-10">
      <div>
        <h1 className="text-xl font-semibold">{t('about.title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{APP_VERSION_LABEL}</p>
      </div>

      <div className="space-y-3">
        <p className="text-sm leading-6 text-foreground/85">{t('about.description')}</p>
        <div>
          <h2 className="mb-2 text-xs font-semibold text-muted-foreground">
            {t('about.featuresTitle', { defaultValue: '核心能力' })}
          </h2>
          <ul className="ml-4 list-disc space-y-1.5 text-sm text-foreground/80">
            {ABOUT_FEATURE_KEYS.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ul>
        </div>
      </div>

      <SettingsSection
        id="sec-about-website"
        title={t('about.website.label', { defaultValue: '官网' })}
        description={t('about.website.desc', {
          defaultValue: '使用指引与更新日志都在官网上，安装包也从这里下'
        })}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{WEBSITE_HOST}</div>
            <p className="text-xs text-muted-foreground">
              {t('about.website.team', { defaultValue: '由心相团队开发与维护' })}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={openWebsite}>
            <ExternalLink className="size-4" />
            {t('about.website.open', { defaultValue: '访问官网' })}
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection
        id="sec-about-updates"
        title={t('about.updater.label', { defaultValue: '应用更新' })}
        description={t('about.updater.desc', { defaultValue: '检查并安装 Wishful Claw 的新版本' })}
        actions={
          <Switch
            checked={settings.autoUpdateEnabled}
            onCheckedChange={(checked) => settings.updateSettings({ autoUpdateEnabled: checked })}
            aria-label={t('about.updater.autoCheck', { defaultValue: '启动时自动检查更新' })}
          />
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">
              {t('about.updater.autoCheck', { defaultValue: '启动时自动检查更新' })}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('about.updater.autoCheckDesc', {
                defaultValue: '启动时检查一次，之后每 6 小时在后台巡检；下载和安装始终需要你确认。'
              })}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void handleCheckForUpdates()} disabled={checkingUpdate}>
            {checkingUpdate ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {t('about.updater.check', { defaultValue: '检查更新' })}
          </Button>
        </div>
      </SettingsSection>

      {/* T-626-54：dsh 的 `settings.general.group.updates.item`（通用 · 更新子项，list）—— 映射本仓 About 页「应用更新」卡片之后，
          空座不渲染；不改现有检查更新 / 版本号逻辑。 */}
      {updatesItemEntries.length > 0 && (
        <SlotOutlet name="settings.general.group.updates.item" props={{}} />
      )}
    </div>
  )
}

export { SettingsPage }
