/**
 * T-666：内置浏览器「让位遮罩」—— 骨架占位。
 *
 * 原生子 WebView（`wv-*`）永远画在 DOM 之上，设备下拉面板打开期间必须把它藏起来
 * （见 `use-browser-device-backdrop.ts` 头注释）。首版先 `capturePage()` 截一帧静态图
 * 铺上去，但截图往返让每次点击都等 100–600ms，老大 2026-12-17 09:20 验收打回：
 * 「不需要截图这些，点击后直接浏览器先隐藏都行，就一个默认骨架占位就行了」。
 *
 * 这里只铺一块纯 DOM 骨架：`data-slot="browser-device-backdrop"` 盖住 pane 中心点 ⇒
 * shim 下一 tick 就 `set-visible(false)`；遮罩移除 ⇒ pane 恢复。
 * 纯 DOM，不依赖 webview 是否就绪，挂上即生效。
 */
export function BrowserDeviceBackdropSkeleton(): React.JSX.Element {
  return (
    <div
      data-slot="browser-device-backdrop"
      aria-hidden="true"
      className="absolute inset-0 z-30 flex flex-col gap-3 bg-background p-4"
    >
      <div className="h-6 w-1/3 animate-pulse rounded-md bg-muted/50" />
      <div className="h-3 w-4/5 animate-pulse rounded-md bg-muted/40" />
      <div className="h-3 w-3/5 animate-pulse rounded-md bg-muted/40" />
      <div className="mt-2 flex flex-1 gap-3">
        <div className="w-1/3 animate-pulse rounded-md bg-muted/30" />
        <div className="flex-1 animate-pulse rounded-md bg-muted/30" />
      </div>
    </div>
  )
}
