import { useTranslation } from 'react-i18next'
import { ArrowLeft, Server, Info, Settings, User, MessageCircle, Puzzle, Cable, Keyboard, Gauge, Brain, ScrollText, BarChart3, Bot, Globe, UserCheck, Activity } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { WindowControls } from '@renderer/components/layout/WindowControls'
import { useUIStore, type SettingsTab } from '@renderer/stores/ui-store'
import { ProviderPanel } from '@renderer/components/settings/ProviderPanel'
import { ProviderAuthPanel } from '@renderer/components/settings/ProviderAuthPanel'
import { ProviderCompletionSettingsPanel } from '@renderer/components/settings/ProviderCompletionSettingsPanel'
import { PluginPanel } from '@renderer/components/settings/PluginPanel'
import { ExtensionPanel } from '@renderer/components/settings/ExtensionPanel'
import { DiagnosticsPanel } from '@renderer/components/settings/DiagnosticsPanel'
import { AppPluginPanel } from '@renderer/components/settings/AppPluginPanel'
import { WebSearchPanel } from '@renderer/components/settings/WebSearchPanel'
import { GeneralPanel } from '@renderer/components/settings/GeneralPanel'
import { RuntimePanel } from '@renderer/components/settings/RuntimePanel'
import { MemorySettingsPanel } from '@renderer/components/settings/MemorySettingsPanel'
import { PersonaPanel } from '@renderer/components/settings/PersonaPanel'
import { cn } from '@renderer/lib/utils'
import { APP_VERSION_LABEL } from '@renderer/lib/app-version'
import { openWebsite, WEBSITE_HOST } from '@renderer/lib/user-guide'
import { SshPanel } from '@renderer/components/settings/SshPanel'
import { SkillPanel } from '@renderer/components/settings/skill-panel'
import { McpPanel } from '@renderer/components/settings/mcp-panel'
import { LogsPanel } from '@renderer/components/settings/LogsPanel'
import { UsagePanel } from '@renderer/components/settings/UsagePanel'
import { ShortcutsPanel } from '@renderer/components/settings/ShortcutsPanel'
import { SectionAnchorNav, type SectionAnchor } from '@renderer/components/settings/section-anchor-nav'
import { SettingsSection } from '@renderer/components/settings/settings-primitives'
import { SlotOutlet, useSlotAnchors, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from 'sonner'
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import { useSettingsStore } from '@renderer/stores/settings-store'
import type { UpdateCheckResult } from '@shared/updater/types'
import { Server as ServerIcon } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'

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
  { id: 'sec-runtime-tools', label: 'anchorNav.toolExecution' }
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
   * T-401：插件往「主题外观」插的行也算目录项 —— 但只有它们自己报了名字才算。
   * 导航项的文字不走 i18n（`label` 已由插件写定），所以 SectionAnchorNav 那边对
   * 找不到 key 的 label 直接原样输出（见 `t(anchor.label, { defaultValue })`）。
   */
  const generalSlotAnchors = useSlotAnchors('settings.general.item')
  // 新数组每次 render 都是新引用，会把 SectionAnchorNav 的滚动监听反复重绑，所以稳一下。
  const generalAnchors = useMemo(
    () => [...GENERAL_ANCHORS, ...generalSlotAnchors],
    [generalSlotAnchors]
  )
  /**
   * T-429：插件声明的设置页（dsh `settings.section` 座）。
   *
   * dsh 的语义就是「一个 section 一个页签」—— 插件自己 `register({ name:'settings.section', label })`
   * 声明一整页，行则注册在它 `children` 声明的子座位里。以前我们的出口只在插件中心弹窗，
   * 设置页这边一个都看不到（550c 的「550C」页就是这么消失的）。
   */
  const pluginSectionEntries = useSlotEntries('settings.section')

  const menuGroups: Array<{
    label: string
    items: { id: SettingsTab; icon: React.ReactNode; label: string }[]
  }> = [
    {
      label: t('tabs.groups.general'),
      items: [
        { id: 'general', icon: <Settings className="size-4" />, label: t('tabs.general.label') },
        { id: 'shortcuts', icon: <Keyboard className="size-4" />, label: t('tabs.shortcuts.label', { defaultValue: '快捷键' }) },
        { id: 'persona', icon: <User className="size-4" />, label: t('tabs.persona.label', { defaultValue: '人格管理' }) },
        { id: 'ssh', icon: <ServerIcon className="size-4" />, label: t('tabs.ssh.label', { defaultValue: '终端与SSH' }) }
      ]
    },
    {
      label: t('tabs.groups.aiService'),
      items: [
        { id: 'provider', icon: <Server className="size-4" />, label: t('tabs.provider.label') },
        { id: 'providerAuth', icon: <UserCheck className="size-4" />, label: t('tabs.providerAuth.label', { defaultValue: '三方授权' }) },
        { id: 'modelManagement', icon: <Bot className="size-4" />, label: t('tabs.modelManagement.label') },
        { id: 'runtime', icon: <Gauge className="size-4" />, label: t('tabs.runtime.label') },
        { id: 'memory', icon: <Brain className="size-4" />, label: t('tabs.memory.label', { defaultValue: '记忆' }) },
        { id: 'usage', icon: <BarChart3 className="size-4" />, label: t('tabs.usage.label', { defaultValue: '用量统计' }) }
      ]
    },
    {
      label: t('tabs.groups.channels', { defaultValue: '渠道' }),
      items: [
        { id: 'channel', icon: <MessageCircle className="size-4" />, label: t('tabs.channel.label', { defaultValue: '渠道配置' }) }
      ]
    },
    {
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
          icon: <Puzzle className="size-4" />,
          label: entry.title ?? entry.pluginName ?? entry.pluginId
        }))
      ]
    },
    {
      label: t('tabs.groups.about'),
      items: [
        { id: 'logs', icon: <ScrollText className="size-4" />, label: t('tabs.logs.label', { defaultValue: '日志' }) },
        { id: 'diagnostics', icon: <Activity className="size-4" />, label: t('tabs.diagnostics.label', { defaultValue: '资源与诊断' }) },
        { id: 'about', icon: <Info className="size-4" />, label: t('tabs.about.label') }
      ]
    }
  ]

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-full min-h-0 w-full flex-col bg-muted/10">
        {/* Header with back button + window controls */}
        <header className="relative flex h-10 shrink-0 items-center gap-3 border-b bg-background/90 px-3 backdrop-blur">
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
            onClick={closeSettings}
            title={t('title')}
          >
            <ArrowLeft className="size-4" />
          </Button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-foreground/92">{t('title')}</div>
          </div>
          <WindowControls />
        </header>

        {/* Body: sidebar + content */}
        <div className="flex min-h-0 flex-1">
          {/* Sidebar nav */}
          <div className="flex w-[236px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
            <nav className="flex-1 space-y-5 overflow-y-auto px-2.5 pb-2 pt-4">
              {menuGroups.map((group) => (
                <div key={group.label} className="space-y-0.5">
                  <p className="mb-1 px-3 text-[11px] font-medium text-muted-foreground/70">
                    {group.label}
                  </p>
                  {group.items.map((item) => {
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
                  })}
                </div>
              ))}
            </nav>

            <div className="border-t border-sidebar-border/60 px-4 py-3 text-[11px] text-muted-foreground/55">
              Wishful Work {APP_VERSION_LABEL}
            </div>
          </div>

          {/* Content area */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {settingsTab === 'provider' ? (
              <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                <ProviderPanel />
              </div>
            ) : settingsTab === 'providerAuth' ? (
              <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                <ProviderAuthPanel />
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
                      {/* T-396：dsh 的 `settings.general.item` 座 —— 插件自己画设置行（如「便捷输入框」）。
                          T-401：这一页右侧有锚点导航，所以开启 `anchorEntries`。
                          T-403：插件条目也进卡片（与内置 SettingsSection 同款壳），宽度吃满内容列。 */}
                      <div className="space-y-4 px-8">
                        <SlotOutlet name="settings.general.item" anchorEntries cardEntries />
                      </div>
                    </div>
                  </div>
                  <SectionAnchorNav containerRef={scrollContainerRef} anchors={generalAnchors} />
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
              <div className="flex-1 overflow-y-auto">
                <div className="mx-auto max-w-4xl px-8 py-8">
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
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  const handleCheckForUpdates = async (): Promise<void> => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    try {
      const result = await window.api.invoke<UpdateCheckResult>('update:check', {})
      if (!result.success) {
        toast.error(result.error)
      } else if (!result.available) {
        toast.success(t('about.updater.latest', { defaultValue: '当前已是最新版本。' }))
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
        description={t('about.updater.desc', { defaultValue: '检查并安装 Wishful Work 的新版本' })}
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
              {t('about.updater.autoCheckDesc', { defaultValue: '只在启动时检查，下载和安装始终需要你确认。' })}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void handleCheckForUpdates()} disabled={checkingUpdate}>
            {checkingUpdate ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {t('about.updater.check', { defaultValue: '检查更新' })}
          </Button>
        </div>
      </SettingsSection>
    </div>
  )
}

export { SettingsPage }
