import type { WebviewElement } from '@renderer/types/webview'
import {
  isPromiseLike,
  isWebviewConnected,
  type MaybePromise
} from '../browser/webview-helpers'
import { useUIStore } from '../../stores/ui-store'
import type { ToolContext } from './tool-types'

type BrowserWebview = WebviewElement

/** Minimal type for Electron nativeImage returned by webview.capturePage() */
export interface NativeImageLike {
  isEmpty(): boolean
  toDataURL(): string
  /** BGRA 像素，每像素 4 字节。缺陷 A 的「白图检测」只靠它，不解 PNG。 */
  toBitmap(): Uint8Array
  getSize(): { width: number; height: number }
}

function getWebview(ctx?: ToolContext): BrowserWebview | null {
  const ref = useUIStore.getState().getBrowserWebviewRef(ctx?.sessionId)
  const webview = ref?.current ?? null
  return isWebviewConnected(webview) ? webview : null
}

function requireWebview(ctx?: ToolContext): BrowserWebview {
  const webview = getWebview(ctx)
  if (!webview) {
    throw new Error('No attached browser view is available. Use BrowserNavigate first.')
  }
  return webview
}

async function runWebviewCommand<T>(
  webview: BrowserWebview,
  action: string,
  command: (webview: BrowserWebview) => MaybePromise<T>
): Promise<T> {
  if (!isWebviewConnected(webview)) {
    throw new Error(`Browser view is not attached while trying to ${action}.`)
  }

  const result = command(webview)
  return isPromiseLike<T>(result) ? await result : result
}

/**
 * 等到这次导航真正落定（T-263，修 BUG-2 / BUG-3 的根因）。
 *
 * ## 原来的写法为什么会让页面「漂移」
 *
 * 老实现只做一件事：挂上 `did-stop-loading` 监听，谁先来就 resolve。
 * 但 `waitForLoad` 是在**发起导航之前**挂的，而此刻可能还残留着
 * **上一次**加载的 `did-stop-loading`（尤其是刚 goto 完、页面还在跑子资源
 * 的时候）。那一发一到就立刻放行 ⇒ 后续脚本跑在**旧页面**上 ⇒
 * 实测出现过「回执说在 github、脚本实际跑在 example.com」。
 *
 * ## 现在怎么判
 *
 * 两个条件**同时**成立才算落定：
 *   1. 收到 `did-start-loading`（确认这次导航真的启动了，旧事件被跳过）；
 *   2. 之后收到 `did-stop-loading` / `did-fail-load`。
 *
 * 只靠 (1) 不够：SPA 站点的锚点跳转只有 `did-navigate-in-page`。
 * 只靠 (2) 就是原来的 bug。
 *
 * ## 超时行为没变
 *
 * 超时仍然 resolve（不 reject）—— 调用方的语义是「尽力等一下再操作」，
 * 抛出去会让一次慢加载变成工具失败，agent 会重试，更糟。
 * 但此时会打一条 warn：**超时放行是页面漂移的另一个来源**，
 * 真遇到了得能从日志里看出来。
 */
async function waitForLoad(webview: BrowserWebview, timeoutMs = 30000): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!isWebviewConnected(webview)) {
      resolve()
      return
    }

    let resolved = false
    let started = false
    const timers: { timeout?: number; detach?: number } = {}
    const cleanup = (): void => {
      if (timers.timeout !== undefined) window.clearTimeout(timers.timeout)
      if (timers.detach !== undefined) window.clearInterval(timers.detach)
      webview.removeEventListener('did-start-loading', onStart)
      webview.removeEventListener('did-stop-loading', onStop)
      webview.removeEventListener('did-fail-load', onStop)
    }
    const done = (reason: string): void => {
      if (resolved) return
      resolved = true
      if (reason === 'timeout') {
        console.warn(
          `[browser] waitForLoad 超时 ${timeoutMs}ms（started=${started}），` +
            '放行后脚本可能跑在旧页面上'
        )
      }
      cleanup()
      resolve()
    }
    const onStart = (): void => {
      started = true
    }
    const onStop = (): void => {
      // 没等到 `did-start-loading` 就来的 stop 是**上一次**的残留，跳过。
      if (!started) return
      done('loaded')
    }

    webview.addEventListener('did-start-loading', onStart)
    webview.addEventListener('did-stop-loading', onStop)
    webview.addEventListener('did-fail-load', onStop)
    timers.timeout = window.setTimeout(() => done('timeout'), timeoutMs)
    timers.detach = window.setInterval(() => {
      if (!isWebviewConnected(webview)) done('detached')
    }, 100)
  })
}

async function waitForWebview(
  ctx?: ToolContext,
  maxWaitMs = 5000
): Promise<BrowserWebview | null> {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    const webview = getWebview(ctx)
    if (webview) return webview
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}

// Returns the attached browser webview, self-healing when none is present.
// The webview stays mounted in the background once a page has been opened (see
// RightPanel), so this normally hits the fast path. If it is missing — e.g. the
// browser tab was never created for this session — we launch it in the background
// (without stealing the UI) using the last known URL so the tool can still run.
async function ensureAttachedWebview(ctx: ToolContext): Promise<BrowserWebview> {
  const existing = getWebview(ctx)
  if (existing) return existing

  // Nothing is attached. Without a previously opened page there is genuinely
  // nothing to read or interact with, so keep the original "navigate first" hint
  // rather than spawning an empty browser tab.
  const storedUrl = useUIStore.getState().getBrowserState(ctx.sessionId).url
  if (!storedUrl) {
    throw new Error('No attached browser view is available. Use BrowserNavigate first.')
  }

  // A page was opened before but its webview is no longer mounted (e.g. the tab was
  // dropped). Relaunch it in the background — without stealing the UI — and wait for
  // the freshly mounted webview to reload the stored URL before proceeding.
  useUIStore.getState().openBrowserTab(storedUrl, ctx.sessionId, undefined, { background: true })

  const webview = await waitForWebview(ctx)
  if (!webview) {
    throw new Error('No attached browser view is available. Use BrowserNavigate first.')
  }
  await waitForLoad(webview)
  return webview
}

function parseWebviewJson<T>(raw: unknown): T {
  if (typeof raw === 'string') return JSON.parse(raw) as T
  if (raw && typeof raw === 'object') return raw as T
  throw new Error(`Unexpected browser script result: ${String(raw)}`)
}

function extractBase64ImageData(dataUrl: string): { data: string; mediaType: string } | null {
  const commaIndex = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || commaIndex === -1) return null

  const metadata = dataUrl.slice(5, commaIndex)
  if (!metadata.includes(';base64')) return null

  return {
    data: dataUrl.slice(commaIndex + 1),
    mediaType: metadata.split(';')[0] || 'image/png'
  }
}

/**
 * S-260：一次浏览器工具调用期间把该会话的保活名额「钉住」。
 *
 * 返回的释放函数必须在 finally 里调 —— 漏了就是名额泄漏，池再也腾不出来。
 * 拿不到名额时**不阻止**本次调用：已有挂载的 webview 照样能用，真正需要新挂载时
 * `ensureAttachedWebview` 会给出「谁占着、怎么办」的说明。
 */
function acquireBrowserLease(sessionId?: string | null): () => void {
  try {
    useUIStore.getState().beginBrowserLease(sessionId)
  } catch {
    return () => {}
  }
  let released = false
  return () => {
    if (released) return
    released = true
    useUIStore.getState().endBrowserLease(sessionId)
  }
}

export {
  type BrowserWebview,
  acquireBrowserLease,
  getWebview,
  requireWebview,
  runWebviewCommand,
  waitForLoad,
  waitForWebview,
  ensureAttachedWebview,
  parseWebviewJson,
  extractBase64ImageData
}
