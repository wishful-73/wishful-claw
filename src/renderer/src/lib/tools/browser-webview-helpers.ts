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
 * ## 超时行为（T-410 §10.8 改过一次）
 *
 * 仍然**不 reject** —— 抛出去会让一次慢加载变成工具失败，agent 会重试，更糟。
 * 但返回值从 `void` 改成 `BrowserLoadOutcome`：调用方靠它区分「真的加载完了」与「等超时了」。
 *
 * 为什么必须区分：T-410 实测三次 `capturePage()` 的图**指纹完全相同**（`608fbc04`），
 * 而 `getURL()` 已经换到新地址 —— 新页面首次呈现前 compositor 里还是旧帧，
 * `Page.captureScreenshot` 不报错，静默给一张上一页的画面。
 * 对 agent 来说比报错更坏：它会把上一张成功的图当成本次结果。
 * 所以**截图**路径拿到 `timeout` 一律不截（见 `executeBrowserScreenshot`）；
 * 其它调用方（取 DOM / 跑脚本）忽略返回值，行为不变。
 */
export type BrowserLoadOutcome = 'loaded' | 'timeout' | 'detached' | 'unknown'

async function waitForLoad(webview: BrowserWebview, timeoutMs = 30000): Promise<BrowserLoadOutcome> {
  return new Promise<BrowserLoadOutcome>((resolve) => {
    if (!isWebviewConnected(webview)) {
      resolve('detached')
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
    const done = (outcome: BrowserLoadOutcome): void => {
      if (resolved) return
      resolved = true
      if (outcome === 'timeout') {
        console.warn(
          `[browser] waitForLoad 超时 ${timeoutMs}ms（started=${started}），` +
            '放行后脚本可能跑在旧页面上'
        )
      }
      cleanup()
      resolve(outcome)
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

/**
 * 导航串行闸（T-265 / BUG-B）。
 *
 * ## 为什么必须有
 *
 * 内置浏览器**一个会话只有一个 webview**，`goto` 是改 `target.src` 触发的。
 * 一批并发发 5 个 goto 时，5 个调用同时改同一个 `src`：后一次覆盖前一次，
 * 只有最后一个真的生效。但五个 `await loadPromise` 都会返回（各自等到了
 * 那一次加载的 stop 事件），然后**各自去读「当前」位置** ——
 * 读到的全是最后那个页面的 url/title，于是前四条回执显示成功却串了台，
 * 实测表现为「前两条的 url 和 title 双双被写成第 3 个（Strata）的」。
 *
 * ## 怎么修
 *
 * 同一个会话的导航**排队**，前一个落定 + 回执读完，才允许下一个改 `src`。
 * 这不会让并发变慢到不可接受：串行 5 个页面本来就只能一个一个看，
 * 并发只会让前四个白跑。
 *
 * 键用 `sessionId ?? 'global'`：不同会话是不同 webview，可以真并行。
 *
 * ## 为什么放在这个模块
 *
 * 它要被 `waitForLoad` 的调用方共享，但又不该绑死某个工具的上下文；
 * 这里是所有浏览器工具共同的依赖点。
 */
const navigationQueues = new Map<string, Promise<void>>()

/**
 * 把一个「会改 webview 导航状态」的操作排进该会话的队列，前一个结算后才执行。
 *
 * 返回被排队的那个 promise，调用方照常 `await` 即可。
 * **队列本身不吞异常**：前一个失败不影响后一个（用 `catch` 抹平），
 * 但当前这个的异常原样抛给调用方。
 */
function serializeNavigation<T>(sessionId: string | null | undefined, task: () => Promise<T>): Promise<T> {
  const key = sessionId ?? 'global'
  const previous = navigationQueues.get(key) ?? Promise.resolve()

  // 前一个无论成功失败都放行 —— 一个页面的失败不该把整条队列堵死
  const run = previous.then(task, task)

  // 队列尾巴只记「已结算」，不保留结果，也不向外抛（避免未处理拒绝）
  navigationQueues.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  )
  return run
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
  // dropped). Relaunch it and wait for the freshly mounted webview to reload the
  // stored URL before proceeding.
  //
  // **T-276**：这里原来是 `{ background: true }` —— 与下面 `attachWebviewForScreenshot`
  // 的写法冲突，而 T-269 已经实测过 background 分支的后果（提前 return、不置
  // `rightPanelOpen`、面板不渲染 ⇒ 元素不挂载 ⇒ 干等到超时）。同一个文件里两套
  // 写法必有一套是错的，按有实测背书的那套统一。
  //
  // 「不抢 UI」这一条不用这里操心：`ensureBrowserTab` 里的 `isRightPanelScopeActive`
  // （S-259）已经把非当前作用域挡在 store 层了。
  useUIStore
    .getState()
    .openBrowserTab(storedUrl, ctx.sessionId, undefined, { keepAliveExplicit: false })

  // 超时口径与 goto 那条链一致（10000）：这里是「面板要重建 + 页面要重载」，
  // 5 秒的默认值比首次建面板还紧，没有必要。
  const webview = await waitForWebview(ctx, 10000)
  if (!webview) {
    throw new Error('No attached browser view is available. Use BrowserNavigate first.')
  }
  await waitForLoad(webview)
  return webview
}

/**
 * 截图专用的附着逻辑（T-268）。
 *
 * ## 为什么不复用 `ensureAttachedWebview`
 *
 * 那个函数的定位是「读页面内容」—— 冷启动且没有历史 URL 时它**故意抛错**
 * （「什么都没有，没东西可读」），这个判断对它自己是正确的。
 *
 * 但截图不一样：`capturePage` 只需要**一块挂上的画布**，不要求画布上有网页。
 * 空白面板截出来是一张白图，可那正是用户想看的「页面还没画出来」——
 * 而旧逻辑连这张白图都不给，直接报「先导航」。
 *
 * dev 回执实测：冷启动截图报
 * `No attached browser view is available. Use BrowserNavigate first.`
 * —— 这个错来自 `ensureAttachedWebview:202`，**发生在 `waitForNativePane`
 * 之前**，所以 T-265 新加的 50ms 退让轮询根本没机会跑。回执那句
 * 「错误换了位置，图还是没有」说的就是这个。
 *
 * ## 判据
 *
 * 没挂上就自己开一个**空白面板**（`openBrowserTab()` 的 url 是可选参数）。
 * 有历史 URL 时照旧带回那个 URL。
 *
 * **不能用 `{ background: true }`**（T-269 实测）：`ensureBrowserTab` 在
 * background 分支里提前 return，**不置 `rightPanelOpen`**，面板不渲染 ⇒
 * webview 元素永远不挂载 ⇒ `waitForWebview` 干等到超时 ⇒ 回执那句
 * 「错误换了位置，图还是没有」。开面板的写法必须和 `goto` 那条链一致
 * （`{ keepAliveExplicit: false }`），后台会话仍由 store 里的
 * `isRightPanelScopeActive` 挡住，不会替用户掀开别的会话。
 */
async function attachWebviewForScreenshot(
  ctx: ToolContext
): Promise<{ webview: BrowserWebview; load: BrowserLoadOutcome }> {
  const existing = getWebview(ctx)
  // 已有面板：它可能正在加载某个新地址，但我们没有「本次导航的开始时刻」，
  // 分不清「早加载完了」与「还在加载」。给 `unknown`，不冒充 `loaded`。
  if (existing) return { webview: existing, load: 'unknown' }

  // 有历史 URL 就回到那一页（用户看到的东西和上次一致）；没有就开空白面板。
  const storedUrl = useUIStore.getState().getBrowserState(ctx.sessionId).url
  useUIStore
    .getState()
    .openBrowserTab(storedUrl || undefined, ctx.sessionId, undefined, { keepAliveExplicit: false })

  // 面板刚建时 DOM 元素晚一拍挂上，等它 —— 与 goto 那条链的超时口径一致（10s）。
  const webview = await waitForWebview(ctx, 10000)
  if (!webview) {
    throw new Error(
      'Browser panel did not attach in time. Ensure the browser plugin is enabled.'
    )
  }
  // 有 URL 时等它加载完（截图才有内容）；空白面板没有加载过程，不必特判。
  // 返回的是**加载结论**，`executeBrowserScreenshot` 拿 `timeout` 就不截了。
  if (!storedUrl) return { webview, load: 'loaded' }
  return { webview, load: await waitForLoad(webview) }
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
  serializeNavigation,
  ensureAttachedWebview,
  attachWebviewForScreenshot,
  parseWebviewJson,
  extractBase64ImageData
}
