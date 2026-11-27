import {
  DEFAULT_CUSTOM_VIEWPORT,
  isBrowserDeviceMode,
  normalizeViewportSide
} from '@shared/browser-device-presets'
import { stripElectronFromUserAgent } from '@shared/browser-plugin'
import type { WebviewElement } from '@renderer/types/webview'
import { useUIStore } from '@renderer/stores/ui-store'
import { applyBrowserDevice } from '@renderer/lib/browser/apply-browser-device'
import { encodeStructuredToolResult } from './tool-result-format'
import { getWebview } from './browser-webview-helpers'
import type { ToolContext } from './tool-types'

/**
 * agent 侧的设备切换入口。
 *
 * 先写 store 意图，再尝试当场应用：面板没挂载时也不能丢请求 ——
 * 下次挂载的 dom-ready 会按 store 里的设备补仿真。
 */
export async function executeBrowserSetDevice(
  input: unknown,
  ctx: ToolContext
): Promise<string> {
  const args = (input ?? {}) as { device?: unknown; width?: unknown; height?: unknown }
  if (!isBrowserDeviceMode(args.device)) {
    return encodeStructuredToolResult({
      success: false,
      error: `未知设备：${String(args.device)}`
    })
  }

  const mode = args.device
  const customViewport =
    mode === 'custom'
      ? {
          width: normalizeViewportSide(args.width, DEFAULT_CUSTOM_VIEWPORT.width),
          height: normalizeViewportSide(args.height, DEFAULT_CUSTOM_VIEWPORT.height)
        }
      : null

  useUIStore.getState().setBrowserDevice({ mode, customViewport }, ctx.sessionId)

  const webview = getWebview(ctx)
  if (!webview) {
    return encodeStructuredToolResult({
      success: true,
      device: mode,
      viewport: null,
      note: '已记录设备设置，浏览器面板打开后自动生效'
    })
  }

  const applied = await applyBrowserDevice({
    webview,
    mode,
    customViewport,
    desktopUserAgent: stripElectronFromUserAgent(navigator.userAgent)
  })

  if (!applied.ok) {
    return encodeStructuredToolResult({ success: false, error: applied.error })
  }

  // T-263（BUG-7）：`viewport` 不能直接交壳侧回的那个值 —— 实测切 `pc`
  // 时它返回 `null`（那是「已取消仿真」的合法语义），但工具描述里
  // `pc / iphone / pixel / ipad / custom` 是并列的五个**设备**，agent 拿到
  // null 会以为没切成功、于是重试。
  //
  // 所以这里分两步：
  //   1. 视口宽高现量一次 `window.innerWidth/innerHeight`（真值，不是预设表）；
  //   2. `pc` 的 null 换成实量值，手机档把预设值对齐实量值。
  //      量不到（页面还没就绪）就沿用壳侧的那个值，别编造数字。
  const measured = await measureViewport(webview)
  const viewport = measured ?? applied.viewport

  return encodeStructuredToolResult({
    success: true,
    device: mode,
    viewport: viewport ?? null,
    ...(viewport ? {} : { note: '设备已切换，但页面尚未就绪，量不到视口尺寸' })
  })
}

/** 现量视口。量不到返回 null —— 调用方决定怎么兜底，这里不猜。 */
async function measureViewport(
  webview: WebviewElement
): Promise<{ width: number; height: number } | null> {
  try {
    const raw = await webview.executeJavaScript(
      'JSON.stringify({ width: window.innerWidth, height: window.innerHeight })'
    )
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    const width = Number(parsed?.width)
    const height = Number(parsed?.height)
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null
    if (width <= 0 || height <= 0) return null
    return { width, height }
  } catch {
    return null
  }
}
