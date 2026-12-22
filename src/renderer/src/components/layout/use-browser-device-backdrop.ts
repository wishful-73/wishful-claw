/**
 * T-666：设备下拉面板打开时，让原生子 WebView 暂时让位。
 *
 * ## 为什么必须让位
 *
 * 浏览器主体是壳建的原生 WebView2 子窗口（T-402 的 `wv-*`）。原生子窗口永远画在
 * 同一个宿主窗口的 DOM 之上 —— 这不是 `z-index` 能解决的（T-417 已定性：两套坐标系）。
 * 所以 Radix `Popover` 只要压在页面上，就一定会被原生子窗口盖住。
 *
 * ## 做法
 *
 * 面板一打开，`BrowserPanel` 就在 webview 区域铺一张 DOM 遮罩（骨架占位）——
 * 它盖住了 `document.elementFromPoint(中心点)`，shim 的 `__isVisible` 判据下一 tick
 * 就会 `pane:set-visible false` 把原生窗口藏起来；面板关闭 ⇒ 遮罩移除 ⇒ 中心点不再
 * 被盖住 ⇒ pane 恢复显示。
 *
 * ## 为什么不再截图（T-666 首版被老大打回）
 *
 * 首版是「先 `capturePage()` 截一帧静态图再开面板」，截图往返 100–600ms（超时 600ms），
 * 每次点设备按钮都要等这一下，观感就是「卡慢」。老大 2026-12-17 09:20 验收：
 * 「不需要截图这些，点击后直接浏览器先隐藏都行，就一个默认骨架占位就行了」。
 * 所以这里只保留开关状态，图像由 `BrowserPanel` 的骨架占位渲染。
 */

import { useCallback, useRef, useState } from 'react'

export interface BrowserDeviceBackdropApi {
  /** 遮罩是否打开（面板展开 = true，立刻生效，没有异步等待） */
  open: boolean
  setOpen: (next: boolean) => void
}

export function useBrowserDeviceBackdrop(): BrowserDeviceBackdropApi {
  const [open, setOpenState] = useState(false)
  const openRef = useRef(false)

  const setOpen = useCallback((next: boolean): void => {
    if (next === openRef.current) return
    openRef.current = next
    setOpenState(next)
  }, [])

  return { open, setOpen }
}
