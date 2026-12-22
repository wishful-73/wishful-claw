import type { WebviewElement } from '@renderer/types/webview'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  resolveBrowserDeviceViewport,
  type BrowserDeviceMode
} from '@shared/browser-device-presets'
import {
  applyBrowserDevice,
  syncBrowserDeviceEmulation
} from '@renderer/lib/browser/apply-browser-device'

export interface UseBrowserDeviceEmulationOptions {
  webviewRef: React.MutableRefObject<WebviewElement | null>
  mode: BrowserDeviceMode
  customViewport: { width: number; height: number } | null
  desktopUserAgent: string
}

export interface BrowserDeviceEmulationApi {
  /** 挂到 handleWebviewRef 的 dom-ready：只补仿真，不 reload */
  syncOnReady: (webview: WebviewElement) => void
  /** 用户重复点同一设备时手动重放 */
  reapply: () => void
  /**
   * T-666：设备切换（改 UA → 补仿真 → 重载落定）进行中。
   * 期间 `BrowserPanel` 用骨架占位遮住旧页面 —— 不等截图、不等旧页面慢慢换完。
   */
  switching: boolean
}

export function useBrowserDeviceEmulation(
  options: UseBrowserDeviceEmulationOptions
): BrowserDeviceEmulationApi {
  const { webviewRef, mode, customViewport, desktopUserAgent } = options

  const [switching, setSwitching] = useState(false)
  /** 每次切换递增；只有最新一次落定才清 switching（连续点几个设备不会提前收骨架） */
  const switchSeqRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 每次渲染同步刷新，供 dom-ready 回调读最新值（回调本身引用稳定）
  const latestRef = useRef({ mode, customViewport, desktopUserAgent })
  latestRef.current = { mode, customViewport, desktopUserAgent }

  const previousRef = useRef<{
    mode: BrowserDeviceMode
    width: number | null
    height: number | null
  } | null>(null)

  /**
   * `dom-ready` 时要补的两件事：视口仿真 **和 UA**。
   *
   * 原来只补视口（`syncBrowserDeviceEmulation`），UA 靠 `<webview useragent>`
   * 属性带 —— 那是「新元素首次导航前」的身份，本该够用。
   *
   * 但 `BrowserSetDevice` 在**面板还没打开**时（`browser-device-native.ts:43-51`）
   * 只写 store 就返回，回执说「已记录设备设置，浏览器面板打开后自动生效」。
   * 面板真打开时，那个 `useragent` 属性确实会带上目标设备的值，可
   * **client hints 只由 `pane:set-user-agent`（`Emulation.setUserAgentOverride`）装**，
   * 属性本身不碰 hints ⇒ 实测「面板未开时切 iphone，打开后 UA 是 iPhone、
   * hints 还是 Windows 桌面」。回执里 `viewport: null` + 「已记录」那条
   * 也确实是半生效（T-270 ④）。
   *
   * 所以 `dom-ready` 除了补视口，还要把 UA 也按当前设备设一次。幂等：
   * 与属性同一个值时只是重装一遍 override，不会再导航。
   */
  const syncOnReady = useRef((webview: WebviewElement): void => {
    const latest = latestRef.current
    void syncBrowserDeviceEmulation({
      webview,
      mode: latest.mode,
      customViewport: latest.customViewport
    })

    const viewport = resolveBrowserDeviceViewport(latest.mode, latest.customViewport)
    const ua = viewport?.userAgent ?? latest.desktopUserAgent
    if (!ua) return
    try {
      // 已经是这个身份就不折腾：每次 `dom-ready` 都重装一次 override
      // 会让站点看到多余的 hints 变化，也没有收益。
      if (webview.getUserAgent() === ua) return
      webview.setUserAgent(ua)
    } catch {
      /* 面板正在销毁时读不到 UA，交给下一次 dom-ready */
    }
  }).current

  const reapply = useCallback((): void => {
    const webview = webviewRef.current
    if (!webview) return
    const latest = latestRef.current
    const seq = ++switchSeqRef.current
    setSwitching(true)
    void applyBrowserDevice({
      webview,
      mode: latest.mode,
      customViewport: latest.customViewport,
      desktopUserAgent: latest.desktopUserAgent
    })
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        if (!mountedRef.current) return
        if (switchSeqRef.current !== seq) return
        setSwitching(false)
      })
  }, [webviewRef])

  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = {
      mode,
      width: customViewport?.width ?? null,
      height: customViewport?.height ?? null
    }
    // 首帧只记基线，不触发（否则面板一挂载就白 reload 一次）
    if (!previous) return
    if (
      previous.mode === mode &&
      previous.width === (customViewport?.width ?? null) &&
      previous.height === (customViewport?.height ?? null)
    ) {
      return
    }
    reapply()
  }, [mode, customViewport, reapply])

  return { syncOnReady, reapply, switching }
}
