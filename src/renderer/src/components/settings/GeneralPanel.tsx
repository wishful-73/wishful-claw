// 500 行豁免（2026-12-18，行数以实际为准）：通用设置页是单一表单组件 —— 主题 / 字体 / 渲染密度 / 朗读共用同一份 settings store 与 i18n，拆开需透传整包 settings 与一组分组挂点（T-626-49..54）。
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Monitor, MoonStar, Play, Square, SunMedium } from 'lucide-react'
import { useTheme } from 'next-themes'
import {
  APP_THEME_ACCENTS,
  APP_THEME_PRESETS,
  DEFAULT_APP_THEME_ACCENT,
  getAccentPalette,
  resolveAppThemeMode,
  type AppThemeAccent,
  type AppThemePreset
} from '@renderer/lib/theme-presets'
import { cn } from '@renderer/lib/utils'
import {
  useSettingsStore,
  type ThemeMode
} from '@renderer/stores/settings-store'
import { LANGUAGE_OPTIONS } from '@renderer/lib/i18n-language'
import { changeI18nLanguage } from '@renderer/locales'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@renderer/components/ui/select'
import { PresetCard } from './general-preset-card'
import { SettingsSection } from './settings-primitives'
import { Slider } from '@renderer/components/ui/slider'
import { isSpeechSupported, speakMessage, stopSpeaking } from '@renderer/lib/speech'
import { CHAT_RENDER_DENSITIES } from '@renderer/components/chat/render-density'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

const FONT_OPTIONS = [
  { label: '__default__', value: '__default__' },
  { label: 'Inter', value: "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" },
  { label: 'Segoe UI', value: "'Segoe UI', system-ui, -apple-system, sans-serif" },
  { label: 'Noto Sans', value: "'Noto Sans', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif" },
  { label: 'Source Sans 3', value: "'Source Sans 3', system-ui, sans-serif" },
  { label: 'Monospace', value: "ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace" }
]

function GeneralPanel(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const settings = useSettingsStore()
  const { resolvedTheme } = useTheme()
  const resolvedMode = resolveAppThemeMode(
    settings.theme === 'system' ? resolvedTheme : settings.theme
  )
  const themeAccent = settings.themeAccent ?? DEFAULT_APP_THEME_ACCENT

  const MODE_OPTIONS: Array<{ value: ThemeMode; icon: typeof SunMedium; label: string }> = [
    { value: 'light', icon: SunMedium, label: t('general.theme.light') },
    { value: 'dark', icon: MoonStar, label: t('general.theme.dark') },
    { value: 'system', icon: Monitor, label: t('general.theme.system') }
  ]

  const clampFontSize = (value: number): number => Math.min(20, Math.max(12, value))

  // S-138：朗读音色。本机语音列表要等 speechSynthesis 就绪才有值 —— 首次
  // getVoices() 通常返回空数组，必须再听一次 voiceschanged 才拿得到。
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return
    const loadVoices = (): void => setVoices(window.speechSynthesis.getVoices())
    loadVoices()
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', loadVoices)
  }, [])

  // 老配置里没有这两个键时兜底，避免渲染 undefined。
  const speechRate = settings.speechRate ?? 1
  const speechPitch = settings.speechPitch ?? 1

  // S-225：滑块刻度索引。来路不明的值（旧配置 / 手改 JSON）按「紧凑」落位。
  const renderDensityIndex = Math.max(
    0,
    CHAT_RENDER_DENSITIES.indexOf(settings.chatRenderDensity ?? 'compact')
  )

  // S-139：试听。念的是当前这一屏的值，改完立刻就能听效果，不必先存。
  const speechReady = isSpeechSupported()
  const [previewing, setPreviewing] = useState(false)
  // T-626-49：dsh 的 `settings.general.group`（通用设置分组，list 座）—— 每条各包一张带标题卡片。
  const generalGroupEntries = useSlotEntries('settings.general.group')
  // T-626-50：dsh 的 `settings.general.group.data.item`（通用设置数据子项，list 座）。
  const dataGroupItemEntries = useSlotEntries('settings.general.group.data.item')
  // T-626-51：dsh 的 `settings.general.group.display.item`（通用设置显示子项，list 座）。
  const displayGroupItemEntries = useSlotEntries('settings.general.group.display.item')
  // T-626-53：dsh 的 `settings.general.group.notifications.item`（通用设置通知子项，list 座）—— 空座不渲染分组卡片。
  const notificationsGroupItemEntries = useSlotEntries('settings.general.group.notifications.item')

  const handlePreview = (): void => {
    if (previewing) {
      stopSpeaking()
      setPreviewing(false)
      return
    }
    setPreviewing(true)
    speakMessage(
      t('general.speech.preview.sample'),
      {
        voice: settings.speechVoice ?? '',
        rate: speechRate,
        pitch: speechPitch
      },
      () => setPreviewing(false)
    )
  }

  const handleLanguageChange = (value: string): void => {
    settings.updateSettings({ language: value as typeof settings.language })
    changeI18nLanguage(value)
  }

  return (
    // T-403：`pb-16` → `pb-4`。底部大留白是给「滚动到这里就是尽头」的，现在底下接了
    // 插件卡片（`settings.general.item`），那 64px 会变成两道卡片中间一块秃地。
    // 留白改到外层滚动容器上（没装插件时底部依然不贴底）。
    <div className="mx-auto max-w-4xl space-y-4 px-8 pb-4 pt-10">
      {/* Title */}
      <div>
        <h2 className="text-lg font-semibold">{t('general.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('general.subtitle')}</p>
      </div>

      {/* Language */}
      <SettingsSection id="sec-general-language" title={t('general.language.label')} description={t('general.language.desc')}>
        <Select value={settings.language} onValueChange={handleLanguageChange}>
          <SelectTrigger className="w-60 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {LANGUAGE_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} className="text-xs">
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsSection>

      {/* Theme mode */}
      <SettingsSection id="sec-general-theme" title={t('general.theme.label')} description={t('general.theme.desc')}>
        <div className="grid grid-cols-3 gap-2">
          {MODE_OPTIONS.map((option) => {
            const active = settings.theme === option.value
            const Icon = option.icon
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => settings.updateSettings({ theme: option.value })}
                className={cn(
                  'flex items-center justify-center gap-2 rounded-[16px] border px-3 py-3 text-sm transition-all',
                  active
                    ? 'border-primary bg-primary text-primary-foreground shadow-[0_16px_32px_-24px_color-mix(in_srgb,var(--primary)_75%,transparent)]'
                    : 'border-border bg-card text-foreground hover:border-foreground/15 hover:bg-accent'
                )}
              >
                <Icon className="size-4" />
                <span>{option.label}</span>
              </button>
            )
          })}
        </div>
      </SettingsSection>

      {/* Theme preset */}
      <SettingsSection id="sec-general-preset" title={t('general.preset.label')} description={t('general.preset.desc')}>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {APP_THEME_PRESETS.map((preset) => (
            <PresetCard
              key={preset.id}
              preset={preset}
              accent={themeAccent}
              active={settings.themePreset === preset.id}
              mode={resolvedMode}
              onClick={() => settings.updateSettings({ themePreset: preset.id as AppThemePreset })}
              label={t(`general.preset.presets.${preset.id}.label`)}
              description={t(`general.preset.presets.${preset.id}.desc`)}
              currentLabel={t('general.preset.current')}
              globalLabel={t('general.preset.global')}
            />
          ))}
        </div>

        {/* T-673：强调色独立维度，只影响主色 / 焦点环 / 图表 / 侧栏主色 */}
        <div className="mt-4 space-y-3 border-t border-border/60 pt-4">
          <div>
            <label className="text-xs font-medium">{t('general.accent.label')}</label>
            <p className="text-xs text-muted-foreground">{t('general.accent.desc')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {APP_THEME_ACCENTS.map((accent) => {
              const active = themeAccent === accent.id
              const primary = getAccentPalette(accent.id, resolvedMode).primary
              return (
                <button
                  key={accent.id}
                  type="button"
                  title={t(accent.labelKey)}
                  aria-label={t(accent.labelKey)}
                  aria-pressed={active}
                  onClick={() =>
                    settings.updateSettings({ themeAccent: accent.id as AppThemeAccent })
                  }
                  className={cn(
                    'flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs transition-all',
                    active
                      ? 'border-primary bg-primary/10 font-semibold text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:border-foreground/15 hover:bg-accent/40 hover:text-foreground'
                  )}
                >
                  <span
                    className="size-3.5 rounded-full border border-black/10 shadow-sm dark:border-white/15"
                    style={{ background: primary }}
                  />
                  <span>{t(accent.labelKey)}</span>
                </button>
              )
            })}
          </div>
        </div>
      </SettingsSection>

      {/* Appearance */}
      <SettingsSection id="sec-general-appearance" title={t('general.appearance.label')} description={t('general.appearance.desc')}>
        {/* Font family */}
        <div className="space-y-2">
          <div>
            <label className="text-xs font-medium">{t('general.appearance.font.label')}</label>
            <p className="text-xs text-muted-foreground">{t('general.appearance.font.desc')}</p>
          </div>
          <Select
            value={settings.fontFamily || '__default__'}
            onValueChange={(value) =>
              settings.updateSettings({ fontFamily: value === '__default__' ? '' : value })
            }
          >
            <SelectTrigger className="w-80 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FONT_OPTIONS.map((option) => (
                <SelectItem key={option.label} value={option.value} className="text-xs">
                  {option.label === '__default__' ? t('general.appearance.fontOptions.default') : option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Font size */}
        <div className="space-y-2">
          <div className="flex items-center justify-between max-w-lg">
            <div>
              <label className="text-xs font-medium">{t('general.appearance.fontSize.label')}</label>
              <p className="text-xs text-muted-foreground">{t('general.appearance.fontSize.desc')}</p>
            </div>
            <span className="text-xs text-muted-foreground">{settings.fontSize}px</span>
          </div>
          <div className="flex items-center gap-3">
            <Slider
              min={12}
              max={20}
              step={1}
              value={[settings.fontSize]}
              onValueChange={([v]) => settings.updateSettings({ fontSize: clampFontSize(v) })}
              className="flex-1 max-w-lg"
            />
            <Input
              type="number"
              min={12}
              max={20}
              value={settings.fontSize}
              onChange={(e) => {
                const next = clampFontSize(parseInt(e.target.value, 10) || 14)
                settings.updateSettings({ fontSize: next })
              }}
              className="max-w-24 text-xs"
            />
          </div>
        </div>

        {/* Background color */}
        <div className="space-y-2">
          <div>
            <label className="text-xs font-medium">{t('general.appearance.backgroundColor.label')}</label>
            <p className="text-xs text-muted-foreground">{t('general.appearance.backgroundColor.desc')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="color"
              value={settings.backgroundColor || '#111111'}
              onChange={(e) => settings.updateSettings({ backgroundColor: e.target.value })}
              className="h-8 w-12 cursor-pointer p-1"
            />
            <Input
              type="text"
              value={settings.backgroundColor}
              onChange={(e) => settings.updateSettings({ backgroundColor: e.target.value.trim() })}
              placeholder=""
              className="max-w-40 text-xs"
            />
            <button
              type="button"
              className="h-8 rounded-md border px-3 text-xs text-muted-foreground transition-colors hover:bg-accent"
              onClick={() => settings.updateSettings({ backgroundColor: '' })}
            >
              {t('general.reset')}
            </button>
          </div>
        </div>

      </SettingsSection>

      {/* Chat render density (S-225) —— 三档，只控过程层，消息始终可见。
          2026-10-27 老大：塞在「外观」里找不到（还是问 dev 实例才知道），拆成独立卡片块。 */}
      <SettingsSection
        id="sec-general-render-density"
        title={t('general.renderDensity.label')}
        description={t('general.renderDensity.desc')}
      >
        <div className="space-y-2">
          <Slider
            min={0}
            max={CHAT_RENDER_DENSITIES.length - 1}
            step={1}
            value={[renderDensityIndex]}
            onValueChange={([value]) =>
              settings.updateSettings({
                chatRenderDensity:
                  CHAT_RENDER_DENSITIES[
                    Math.min(Math.max(Math.round(value), 0), CHAT_RENDER_DENSITIES.length - 1)
                  ]
              })
            }
            className="max-w-lg flex-1"
          />
          <div className="flex max-w-lg items-center justify-between">
            {CHAT_RENDER_DENSITIES.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => settings.updateSettings({ chatRenderDensity: item })}
                className={cn(
                  'text-[11px] transition-colors',
                  item === settings.chatRenderDensity
                    ? 'font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t(`general.renderDensity.options.${item}.name`)}
              </button>
            ))}
          </div>
          <p className="max-w-lg text-xs text-muted-foreground">
            {t(`general.renderDensity.options.${settings.chatRenderDensity}.desc`)}
          </p>
        </div>
      </SettingsSection>

      {/* T-626-51：dsh 的 `settings.general.group.display.item`（通用 · 显示子项，list）—— 独立显示卡片与相邻设置项一致，
          空座不渲染；不改现有外观/渲染密度控件。 */}
      {displayGroupItemEntries.length > 0 && (
        <SettingsSection
          id="sec-general-display-group"
          title={t('general.group.display.label')}
          description={t('general.group.display.desc')}
        >
          <SlotOutlet name="settings.general.group.display.item" props={{}} />
        </SettingsSection>
      )}

      {/* Speech (iter-34 S-138) */}
      <SettingsSection id="sec-general-speech" title={t('general.speech.label')} description={t('general.speech.desc')}>
        {/* Voice */}
        <div className="space-y-2">
          <div>
            <label className="text-xs font-medium">{t('general.speech.voice.label')}</label>
            <p className="text-xs text-muted-foreground">{t('general.speech.voice.desc')}</p>
          </div>
          <Select
            value={settings.speechVoice || '__auto__'}
            onValueChange={(value) =>
              settings.updateSettings({ speechVoice: value === '__auto__' ? '' : value })
            }
          >
            <SelectTrigger className="w-80 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__auto__" className="text-xs">
                {t('general.speech.voice.auto')}
              </SelectItem>
              {voices.map((voice) => (
                <SelectItem key={voice.voiceURI} value={voice.voiceURI} className="text-xs">
                  {voice.name} ({voice.lang})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {voices.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('general.speech.voice.empty')}</p>
          ) : null}
        </div>

        {/* Rate */}
        <div className="space-y-2">
          <div className="flex max-w-lg items-center justify-between">
            <div>
              <label className="text-xs font-medium">{t('general.speech.rate.label')}</label>
              <p className="text-xs text-muted-foreground">{t('general.speech.rate.desc')}</p>
            </div>
            <span className="text-xs text-muted-foreground">{speechRate.toFixed(1)}x</span>
          </div>
          <Slider
            min={0.5}
            max={2}
            step={0.1}
            value={[speechRate]}
            onValueChange={([v]) => settings.updateSettings({ speechRate: v })}
            className="max-w-lg flex-1"
          />
        </div>

        {/* Pitch */}
        <div className="space-y-2">
          <div className="flex max-w-lg items-center justify-between">
            <div>
              <label className="text-xs font-medium">{t('general.speech.pitch.label')}</label>
              <p className="text-xs text-muted-foreground">{t('general.speech.pitch.desc')}</p>
            </div>
            <span className="text-xs text-muted-foreground">{speechPitch.toFixed(1)}</span>
          </div>
          <Slider
            min={0}
            max={2}
            step={0.1}
            value={[speechPitch]}
            onValueChange={([v]) => settings.updateSettings({ speechPitch: v })}
            className="max-w-lg flex-1"
          />
        </div>

        {/* Preview (iter-34 S-139) */}
        <div className="space-y-2">
          <div>
            <label className="text-xs font-medium">{t('general.speech.preview.label')}</label>
            <p className="text-xs text-muted-foreground">{t('general.speech.preview.desc')}</p>
          </div>
          <button
            type="button"
            disabled={!speechReady}
            className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs text-muted-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            onClick={handlePreview}
          >
            {previewing ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {previewing ? t('general.speech.preview.stop') : t('general.speech.preview.play')}
          </button>
        </div>
      </SettingsSection>

      {/* T-626-50：dsh 的 `settings.general.group.data.item`（通用 · 数据子项，list）—— 沿用 49 的分组卡片形态，
          空座不渲染（无插件时界面不变）；不造假会话日志数据/服务，不改 LogsPanel 既有设置项。 */}
      {dataGroupItemEntries.length > 0 && (
        <SettingsSection
          id="sec-general-data-group"
          title={t('general.group.data.label')}
          description={t('general.group.data.desc')}
        >
          <SlotOutlet name="settings.general.group.data.item" props={{}} />
        </SettingsSection>
      )}

      {/* T-626-53：dsh 的 `settings.general.group.notifications.item`（通用 · 通知子项，list）——
          空座不渲染（无插件时界面一字不变）；本仓无通知偏好语义，不造假通知配置开关。 */}
      {notificationsGroupItemEntries.length > 0 && (
        <SettingsSection
          id="sec-general-notifications-group"
          title={t('general.group.notifications.label')}
          description={t('general.group.notifications.desc')}
        >
          <SlotOutlet name="settings.general.group.notifications.item" props={{}} />
        </SettingsSection>
      )}

      {/* T-626-49：dsh 的 `settings.general.group`（通用设置分组，list）—— 按 entry 逐条包一张带标题卡片，
          卡内用 only 选中该条；空座不渲染，没插件时界面与改动前一致。 */}
      {generalGroupEntries.map((entry) => (
        <SettingsSection
          key={entry.id}
          id={`sec-general-group-${entry.panelId ?? entry.seq}`}
          title={entry.title ?? entry.pluginName ?? entry.pluginId}
        >
          <SlotOutlet name="settings.general.group" only={entry.id} props={{}} />
        </SettingsSection>
      ))}

    </div>
  )
}

export { GeneralPanel }
