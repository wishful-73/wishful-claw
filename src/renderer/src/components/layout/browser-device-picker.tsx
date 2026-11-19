import { useEffect, useState } from 'react'
import { Check, Monitor, Smartphone, Tablet, SlidersHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import {
  BROWSER_DEVICE_MODES,
  CUSTOM_VIEWPORT_MAX,
  CUSTOM_VIEWPORT_MIN,
  DEFAULT_CUSTOM_VIEWPORT,
  normalizeViewportSide,
  type BrowserDeviceMode
} from '@shared/browser-device-presets'

export interface BrowserDevicePickerProps {
  mode: BrowserDeviceMode
  customViewport: { width: number; height: number } | null
  onChange: (next: {
    mode: BrowserDeviceMode
    customViewport: { width: number; height: number } | null
  }) => void
  /**
   * T-417：展开状态由 `BrowserToolbar` 持有，因为展开后的内容**不是浮层**，
   * 而是工具栏的第二行（见 `BrowserDeviceBar`）。
   */
  open: boolean
  onOpenChange: (next: boolean) => void
}

const DEVICE_ICONS: Record<BrowserDeviceMode, typeof Monitor> = {
  pc: Monitor,
  iphone: Smartphone,
  pixel: Smartphone,
  ipad: Tablet,
  custom: SlidersHorizontal
}

/**
 * 设备模式入口按钮（只占工具栏第一行的一个按钮位）。
 *
 * T-417：**这里以前是 Radix `Popover`**（`PopulationContent` 带 `z-50`、portal 到 `body`）。
 * 而浏览器主体是壳建的**原生 WebView2 子窗口**（T-402 的 `wv-*`），原生子窗口永远画在
 * 同一个宿主窗口的 DOM 之上 —— 两套坐标系，调多少 `z-index` 都没用，面板一展开就被页面盖住，
 * 只剩一条边能点到。
 *
 * 现在的做法：展开内容渲染成工具栏的**第二行**（`BrowserDeviceBar`）。工具栏是
 * `flex h-full flex-col` 的第一项，展开后它自己变高 ⇒ 下面的 pane 容器被顶下去 ⇒
 * 壳同步 `set_bounds` ⇒ 内容天然落在原生窗口矩形**之外**，不需要任何层级技巧。
 * 这也守住了 T-410 的禁区：全程没有把 pane 缩成 0，只是「让出一行」。
 */
export function BrowserDevicePicker({
  mode,
  customViewport,
  open,
  onOpenChange
}: BrowserDevicePickerProps): React.JSX.Element {
  const { t } = useTranslation('layout')
  const CurrentIcon = DEVICE_ICONS[mode]
  const label = mode === 'custom' ? customViewportLabel(customViewport, t) : t(`browser.device.${mode}`)

  return (
    <Button
      variant={open ? 'secondary' : 'ghost'}
      size="icon"
      className="size-6 shrink-0"
      title={`${t('browser.device.title')}（${label}）`}
      aria-label={t('browser.device.title')}
      aria-expanded={open}
      onClick={() => onOpenChange(!open)}
    >
      <CurrentIcon className="size-3.5" />
    </Button>
  )
}

/**
 * 工具栏第二行：设备选择 + 自定义尺寸。**不是浮层**，是布局的一部分（T-417）。
 *
 * 横向排布而不是竖向菜单：第二行高 28px，横向能摆下 5 个模式 + 两个输入框，
 * 面板被拖到 300px 宽时仍然可用（地址栏在第一行，不受影响）。
 */
export function BrowserDeviceBar({
  mode,
  customViewport,
  onChange
}: Omit<BrowserDevicePickerProps, 'open' | 'onOpenChange'>): React.JSX.Element {
  const { t } = useTranslation('layout')
  const [draft, setDraft] = useState(() => ({
    width: String(customViewport?.width ?? DEFAULT_CUSTOM_VIEWPORT.width),
    height: String(customViewport?.height ?? DEFAULT_CUSTOM_VIEWPORT.height)
  }))

  // agent 也能改设备尺寸：每次展开按 store 最新值重来，
  // 否则用户会在输入框里看到上一次的陈旧数字并据此覆盖。
  useEffect(() => {
    setDraft({
      width: String(customViewport?.width ?? DEFAULT_CUSTOM_VIEWPORT.width),
      height: String(customViewport?.height ?? DEFAULT_CUSTOM_VIEWPORT.height)
    })
  }, [customViewport?.width, customViewport?.height])

  const selectMode = (next: BrowserDeviceMode): void => {
    if (next === 'custom') {
      const resolved = {
        width: normalizeViewportSide(draft.width, DEFAULT_CUSTOM_VIEWPORT.width),
        height: normalizeViewportSide(draft.height, DEFAULT_CUSTOM_VIEWPORT.height)
      }
      onChange({ mode: 'custom', customViewport: resolved })
      return
    }
    onChange({ mode: next, customViewport: null })
  }

  const commitCustom = (): void => {
    const resolved = {
      width: normalizeViewportSide(draft.width, DEFAULT_CUSTOM_VIEWPORT.width),
      height: normalizeViewportSide(draft.height, DEFAULT_CUSTOM_VIEWPORT.height)
    }
    // 输入值回写成夹取后的整数，避免「填 99999、框里还显示 99999」
    setDraft({ width: String(resolved.width), height: String(resolved.height) })
    if (mode === 'custom') onChange({ mode: 'custom', customViewport: resolved })
  }

  return (
    <div className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-border/50 bg-muted/20 px-2">
      {BROWSER_DEVICE_MODES.map((item) => {
        const Icon = DEVICE_ICONS[item]
        const active = item === mode
        return (
          <button
            key={item}
            type="button"
            onClick={() => selectMode(item)}
            title={t(`browser.device.${item}`)}
            className={
              'flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] transition-colors hover:bg-accent ' +
              (active ? 'bg-accent text-accent-foreground' : 'text-muted-foreground')
            }
          >
            <Icon className="size-3 shrink-0" />
            <span className="whitespace-nowrap">{t(`browser.device.${item}`)}</span>
            {active && <Check className="size-2.5 shrink-0" />}
          </button>
        )
      })}

      <div className="ml-1 flex shrink-0 items-center gap-1">
        <input
          className="h-5 w-11 rounded border border-border/60 bg-transparent px-1 text-[11px] outline-none"
          value={draft.width}
          inputMode="numeric"
          min={CUSTOM_VIEWPORT_MIN}
          max={CUSTOM_VIEWPORT_MAX}
          aria-label={t('browser.device.width')}
          onChange={(e) => setDraft((prev) => ({ ...prev, width: e.target.value }))}
          onBlur={commitCustom}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitCustom()
          }}
        />
        <span className="text-[11px] text-muted-foreground">×</span>
        <input
          className="h-5 w-11 rounded border border-border/60 bg-transparent px-1 text-[11px] outline-none"
          value={draft.height}
          inputMode="numeric"
          min={CUSTOM_VIEWPORT_MIN}
          max={CUSTOM_VIEWPORT_MAX}
          aria-label={t('browser.device.height')}
          onChange={(e) => setDraft((prev) => ({ ...prev, height: e.target.value }))}
          onBlur={commitCustom}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitCustom()
          }}
        />
      </div>
      <span className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground">
        {t('browser.device.customHint', { min: CUSTOM_VIEWPORT_MIN, max: CUSTOM_VIEWPORT_MAX })}
      </span>
    </div>
  )
}

function customViewportLabel(
  viewport: { width: number; height: number } | null,
  t: (key: string) => string
): string {
  if (!viewport) return t('browser.device.custom')
  return `${viewport.width}×${viewport.height}`
}
