/**
 * `<webview>` 元素类型契约。
 *
 * ## 为什么不再用 `Electron.WebviewTag`
 *
 * T-170 之后本仓没有 Electron 依赖，`Electron` 命名空间随 `electron` 包一起消失。
 * 但 `<webview>` 在 Tauri 壳里是**活的**：`src/tauri/src/bridge.rs`(T-102) 维护
 * 一组挂在主窗口里的原生子 WebView，JS 侧 `<webview>` 是它们的 polyfill，
 * 位置与可见性由渲染层驱动。所以元素本身存在，只是类型不该来自 Electron。
 *
 * ## 契约范围
 *
 * 只声明渲染层**实际调用**的成员，而不是照抄 Electron 的那 80 个。
 * 理由：多声明一个成员等于声称「polyfill 支持它」，而 polyfill 未必支持 ——
 * 类型系统不该撒谎。旧实现同步过来的新用法如果用到新成员，typecheck 会直接报错，
 * 那时按 polyfill 的真实能力补进来。
 *
 * 成员语义与 Electron `WebviewTag` 对齐（因为 polyfill 就是按它实现的），
 * 所以从旧实现同步代码时不需要改调用点。
 */

/** `capturePage()` 返回值。与 `browser-webview-helpers.ts` 的 `NativeImageLike` 同形。 */
export interface WebviewCapturedImage {
  isEmpty(): boolean
  toDataURL(): string
  toBitmap(): Uint8Array
  getSize(): { width: number; height: number }
}

/** 截图区域，CSS 像素。 */
export interface WebviewRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WebviewDidFailLoadEvent extends Event {
  errorCode: number
  errorDescription: string
  validatedURL: string
  isMainFrame: boolean
}

export interface WebviewDidNavigateEvent extends Event {
  url: string
}

export interface WebviewDidNavigateInPageEvent extends Event {
  isMainFrame: boolean
  url: string
}

export interface WebviewPageTitleUpdatedEvent extends Event {
  title: string
  explicitSet: boolean
}

export interface WebviewPageFaviconUpdatedEvent extends Event {
  favicons: string[]
}

export interface WebviewNewWindowEvent extends Event {
  url: string
  frameName: string
  disposition:
    | 'default'
    | 'foreground-tab'
    | 'background-tab'
    | 'new-window'
    | 'other'
}

export interface WebviewLoadCommitEvent extends Event {
  url: string
  isMainFrame: boolean
}

export interface WebviewConsoleMessageEvent extends Event {
  level: number
  message: string
  line: number
  sourceId: string
}

export interface WebviewWillNavigateEvent extends Event {
  url: string
}

export interface WebviewRenderProcessGoneEvent extends Event {
  details: {
    reason: string
    exitCode: number
  }
}

/**
 * 事件名 → 事件对象。只列渲染层会监听的。`Event` 表示该事件不带额外字段。
 */
export interface WebviewEventMap {
  'did-finish-load': Event
  'did-fail-load': WebviewDidFailLoadEvent
  'did-stop-loading': Event
  'did-start-loading': Event
  'dom-ready': Event
  'did-attach': Event
  'did-navigate': WebviewDidNavigateEvent
  'did-navigate-in-page': WebviewDidNavigateInPageEvent
  'page-title-updated': WebviewPageTitleUpdatedEvent
  'page-favicon-updated': WebviewPageFaviconUpdatedEvent
  'new-window': WebviewNewWindowEvent
  'will-navigate': WebviewWillNavigateEvent
  'render-process-gone': WebviewRenderProcessGoneEvent
  'load-commit': WebviewLoadCommitEvent
  'console-message': WebviewConsoleMessageEvent
}

export interface WebviewElement extends HTMLElement {
  /** 导航目标。赋值触发导航；读取拿到的是最后一次设置的值，不是实际 URL。 */
  src: string
  /** Electron 专有属性，polyfill 侧忽略。保留是为了同步旧实现时不必删。 */
  partition?: string
  useragent?: string
  allowpopups?: string
  preload?: string

  // ── 导航 ──
  loadURL(url: string): Promise<void>
  getURL(): string
  getTitle(): string
  reload(): void
  reloadIgnoringCache(): void
  stop(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  isLoading(): boolean
  isLoadingMainFrame(): boolean

  // ── 执行与截图 ──
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  capturePage(rect?: WebviewRect): Promise<WebviewCapturedImage>
  insertCSS(css: string): Promise<string>
  removeInsertedCSS(key: string): Promise<void>

  // ── 与 guest 通信 ──
  send(channel: string, ...args: unknown[]): void
  getWebContentsId(): number

  // ── UA / 缩放 / 音频 ──
  getUserAgent(): string
  setUserAgent(userAgent: string | null): void
  getZoomFactor(): number
  setZoomFactor(factor: number): void
  isAudioMuted(): boolean
  setAudioMuted(muted: boolean): void

  // ── 调试 ──
  openDevTools(): void
  closeDevTools(): void
  isDevToolsOpened(): boolean

  // ── 事件（精确重载，让 `webview.addEventListener('did-fail-load', e => e.errorCode)` 成立）──
  addEventListener<K extends keyof WebviewEventMap>(
    event: K,
    listener: (event: WebviewEventMap[K]) => void,
    useCapture?: boolean
  ): void
  removeEventListener<K extends keyof WebviewEventMap>(
    event: K,
    listener: (event: WebviewEventMap[K]) => void,
    useCapture?: boolean
  ): void
}
