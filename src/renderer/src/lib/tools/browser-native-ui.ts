import type { ImageBlock, ToolResultContent } from '@renderer/lib/api/types'
import { getBrowserAccessDecision, normalizeBrowserUrl } from '../app-plugin/browser-access'
import { describeWebviewOperationError } from '../browser/webview-helpers'
import { IPC } from '../ipc/channels'
import { ipcClient } from '../ipc/ipc-client'
import { useUIStore } from '../../stores/ui-store'
import { useChatStore } from '../../stores/chat-store'
import { encodeStructuredToolResult, encodeToolError } from './tool-result-format'
import { executeBrowserSearch, WEB_SEARCH_TOOL_NAME } from './browser-search'
import { executeBrowserSetDevice } from './browser-device-native'
import type { ToolContext } from './tool-types'
import {
  HTML_TO_MD_SCRIPT,
  SNAPSHOT_SCRIPT,
  CLICK_SCRIPT,
  TYPE_SCRIPT
} from './browser-scripts'
import {
  type BrowserWebview,
  type NativeImageLike,
  acquireBrowserLease,
  ensureAttachedWebview,
  requireWebview,
  runWebviewCommand,
  waitForLoad,
  waitForWebview,
  parseWebviewJson,
  extractBase64ImageData
} from './browser-webview-helpers'
import { detectBlankScreenshotWarning } from './browser-screenshot-blank'

type NativeBrowserToolResponse = {
  content: ToolResultContent
  isError?: boolean
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function createToolContext(record: Record<string, unknown>): ToolContext {
  return {
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : undefined,
    workingFolder: typeof record.workingFolder === 'string' ? record.workingFolder : undefined,
    currentToolUseId: typeof record.toolUseId === 'string' ? record.toolUseId : undefined,
    agentRunId:
      typeof record.agentRunId === 'string'
        ? record.agentRunId
        : typeof record.runId === 'string'
          ? record.runId
          : undefined,
    signal: new AbortController().signal,
    ipc: ipcClient
  }
}

/** Check URL access rules; throw if blocked. */
function assertBrowserAccess(url: string): void {
  const decision = getBrowserAccessDecision(url)
  if (!decision.allowed) {
    throw new Error(decision.reason ?? 'Browser navigation blocked.')
  }
}

/** Check current page URL access rules; throw if blocked. */
function assertCurrentBrowserAccess(ctx?: ToolContext): void {
  const url = useUIStore.getState().getBrowserState(ctx?.sessionId).url
  if (url) assertBrowserAccess(url)
}

/**
 * 回执里的 `url` / `title`（T-263 / BUG-2 / BUG-4 / BUG-5）。
 *
 * **不能读 store。** `openBrowserTab(url)` 是乐观更新：导航还没发生就把
 * store 的 url 改成了目标值。于是三件事会打架：
 *   - goto 被站点重定向（`example.com` → `www.example.com`）时 store 是旧的；
 *   - goto 压根失败时 store 已经「成功」了；
 *   - 标题由壳的另一条回调异步送，可能还没到（BUG-4）。
 *
 * 真值只有壳知道。所以每次回执现问一次 `getLiveLocation()`
 * （shim 侧落到 `pane:nav-state`，取 `wv.url()` + `DocumentTitle`）。
 * 面板不是 shim 实现（Electron 主仓）时没有这个方法，退回 store ——
 * 主仓那边本来就是准的，不需要为它多一次 IPC。
 */
async function readLiveLocation(
  webview: WebviewWithLiveLocation,
  ctx: ToolContext
): Promise<{ url: string; title: string }> {
  if (typeof webview.getLiveLocation === 'function') {
    try {
      const live = await webview.getLiveLocation()
      return { url: live.url, title: live.title }
    } catch {
      /* 问不到就退回 store，别让一次诊断查询把工具打成失败 */
    }
  }
  const state = useUIStore.getState().getBrowserState(ctx.sessionId)
  return { url: state.url, title: state.pageTitle }
}

/** `webview.getLiveLocation()` 只在本仓的 shim 里有；主仓（Electron）没有。 */
type WebviewWithLiveLocation = BrowserWebview & {
  getLiveLocation?: () => Promise<{ url: string; title: string }>
}

// ── Tool executors ──
//
// Convention: all execute* functions throw on error (never return encodeToolError).
// handleNativeBrowserToolRequest's catch block converts thrown errors into
// { content, isError: true, error } so the Worker can emit tool_call_result
// with status "error" and the agent loop continues.

async function executeBrowserNavigate(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  const action = (input.action as string) || 'goto'

  if (action === 'goto') {
    let url = input.url as string
    if (!url || typeof url !== 'string') throw new Error('"url" is required for goto')
    url = normalizeBrowserUrl(url)
    assertBrowserAccess(url)
    // 面板要不要掀开由 store 判（S-259）：只有「用户当前正在看的那个会话」才开，
    // 后台会话静默建 tab。判据在 ui-store.ts 的 ensureBrowserTab 里收口一次，
    // 这里不要自己再判 —— 四处各写一遍必漏，漏掉的那处就是下一次「面板莫名弹开 + 空白」。
    useUIStore
      .getState()
      .openBrowserTab(url, ctx.sessionId, undefined, { keepAliveExplicit: false })
    // Wait for the webview element to mount and register its ref.
    const webview = await waitForWebview(ctx, 10000)
    if (!webview) {
      throw new Error('Browser panel did not attach in time. Ensure the browser plugin is enabled.')
    }
    // Explicitly set src in case BrowserPanel's committedUrl hasn't updated yet.
    const loadPromise = waitForLoad(webview)
    await runWebviewCommand(webview, 'navigate', (target) => {
      target.src = url
    })
    await loadPromise
    // T-263（BUG-4）：title 必须现取。store 里那个由 `page-title-updated`
    // 异步写入，`waitForLoad` 一放行就读它必然是上一页的。
    const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
    return encodeStructuredToolResult({
      success: true,
      url: live.url,
      title: live.title
    })
  }

  if (action !== 'back' && action !== 'forward' && action !== 'refresh') {
    throw new Error(`Unknown action "${action}". Use goto, back, forward, or refresh.`)
  }

  const webview = requireWebview(ctx)
  if (action === 'back') {
    const canGoBack = await runWebviewCommand(webview, 'read back navigation state', (target) =>
      target.canGoBack()
    )
    if (!canGoBack) throw new Error('Browser cannot go back.')
  } else if (action === 'forward') {
    const canGoForward = await runWebviewCommand(
      webview,
      'read forward navigation state',
      (target) => target.canGoForward()
    )
    if (!canGoForward) throw new Error('Browser cannot go forward.')
  } else {
    assertCurrentBrowserAccess(ctx)
  }

  const loadPromise = waitForLoad(webview)
  if (action === 'back') {
    await runWebviewCommand(webview, 'go back', (target) => target.goBack())
  } else if (action === 'forward') {
    await runWebviewCommand(webview, 'go forward', (target) => target.goForward())
  } else {
    await runWebviewCommand(webview, 'refresh', (target) => target.reload())
  }
  await loadPromise
  const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
  return encodeStructuredToolResult({
    success: true,
    url: live.url,
    title: live.title
  })
}

async function executeBrowserGetContent(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const selector = (input.selector as string) || ''
  const outputType = (input.type as string) || 'markdown'

  if (outputType === 'html') {
    const raw = await runWebviewCommand(webview, 'read page HTML', (target) =>
      target.executeJavaScript(
        `(function(sel) {
          var root = sel ? document.querySelector(sel) : document.body
          if (!root) return JSON.stringify({ error: 'Element not found: ' + sel })
          return JSON.stringify({ title: document.title, content: root.innerHTML })
        })(${selector ? JSON.stringify(selector) : 'null'})`
      )
    )
    const parsed = parseWebviewJson<{ error?: string; title?: string; content?: string }>(raw)
    if (parsed.error) throw new Error(parsed.error)
    const content = (parsed.content ?? '').slice(0, 80000)
    const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
    return encodeStructuredToolResult({
      url: live.url,
      title: parsed.title,
      type: 'html',
      content
    })
  }

  const raw = await runWebviewCommand(webview, 'read page Markdown', (target) =>
    target.executeJavaScript(
      `${HTML_TO_MD_SCRIPT}(${selector ? JSON.stringify(selector) : 'null'})`
    )
  )
  const parsed = parseWebviewJson<{ error?: string; title?: string; content?: string }>(raw)
  if (parsed.error) throw new Error(parsed.error)
  const content = (parsed.content ?? '').slice(0, 80000)
  const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
  return encodeStructuredToolResult({
    url: live.url,
    title: parsed.title,
    type: 'markdown',
    content
  })
}

/**
 * Session scope facts for `image:persist-generated`, so a screenshot with no
 * explicit target lands in a directory the session sandbox already covers
 * (`{workingFolder}/.wishful-claw/image` for a local project, the data root for
 * a global session, an SSH project's slot under it otherwise). Unknown session
 * ⇒ `{}` ⇒ the main process falls back to the data root.
 */
function resolveScreenshotPersistScope(sessionId?: string): {
  scope?: 'global' | 'project'
  workingFolder?: string | null
  projectId?: string | null
  sshConnectionId?: string | null
} {
  if (!sessionId) return {}
  const state = useChatStore.getState()
  const index = state.sessionsById[sessionId]
  const session = typeof index === 'number' ? state.sessions[index] : undefined
  if (!session) return {}
  return {
    scope: session.scope,
    workingFolder: session.workingFolder ?? null,
    projectId: session.projectId ?? null,
    sshConnectionId: session.sshConnectionId ?? null
  }
}

async function executeBrowserScreenshot(
  _input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const nativeImage = await runWebviewCommand<NativeImageLike>(webview, 'capture screenshot', (target) =>
    (target as unknown as { capturePage: () => NativeImageLike }).capturePage()
  )
  if (nativeImage.isEmpty()) {
    throw new Error('Failed to capture screenshot; page may still be loading.')
  }
  const encodedImage = extractBase64ImageData(nativeImage.toDataURL())
  if (!encodedImage?.data) {
    throw new Error('Failed to encode screenshot image.')
  }
  const size = nativeImage.getSize()
  const persisted = (await ctx.ipc.invoke(IPC.IMAGE_PERSIST_GENERATED, {
    data: encodedImage.data,
    mediaType: encodedImage.mediaType,
    ...resolveScreenshotPersistScope(ctx.sessionId)
  })) as { filePath?: string; mediaType?: string; data?: string; error?: string }
  const image: ImageBlock = {
    type: 'image',
    source: {
      type: 'base64',
      mediaType: persisted?.mediaType || encodedImage.mediaType,
      data: persisted?.data || encodedImage.data,
      ...(persisted?.filePath ? { filePath: persisted.filePath } : {})
    }
  }
  // 缺陷 A：截图成功但页面什么都没画（未构建的 SPA 被 file:// 打开）时，
  // agent 会拿着一张白图以为看到了。加一句警告，失败一律静默。
  const blankWarning = await detectBlankScreenshotWarning(webview, nativeImage)
  return [
    image,
    {
      type: 'text',
      text:
        `Screenshot captured: ${size.width}x${size.height}px - ${useUIStore.getState().getBrowserState(ctx.sessionId).url}` +
        (blankWarning ? `\n${blankWarning}` : '')
    }
  ]
}

async function executeBrowserSnapshot(
  _input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const raw = await runWebviewCommand(webview, 'read interactive elements', (target) =>
    target.executeJavaScript(SNAPSHOT_SCRIPT)
  )
  const parsed = parseWebviewJson<{
    title?: string
    count?: number
    elements?: Array<{ selector: string; description: string }>
  }>(raw)
  const elements = parsed.elements ?? []
  const lines = elements
    .map((item, index) => `[${index}] ${item.description}\n    selector: ${item.selector}`)
    .join('\n')
  const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
  return encodeStructuredToolResult({
    url: live.url,
    title: parsed.title,
    elementCount: parsed.count ?? elements.length,
    elements: lines
  })
}

async function executeBrowserClick(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const selector = input.selector as string
  if (!selector) throw new Error('"selector" is required')
  const raw = await runWebviewCommand(webview, 'click page element', (target) =>
    target.executeJavaScript(`${CLICK_SCRIPT}(${JSON.stringify(selector)})`)
  )
  const parsed = parseWebviewJson<{ error?: string; tag?: string; text?: string }>(raw)
  if (parsed.error) {
    // T-263（BUG-3）：页面漂走了的时候，报「选择器写错了」会把排查方向带偏。
    // 附上**当前真实 URL**，一眼就能看出是不是页面换了。
    const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
    throw new Error(`${parsed.error} (current page: ${live.url || 'unknown'})`)
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
  return encodeStructuredToolResult({
    success: true,
    clicked: `<${parsed.tag}> "${parsed.text}"`
  })
}

async function executeBrowserType(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const selector = input.selector as string
  const text = input.text as string
  const clear = input.clear !== false
  const submit = input.submit === true
  if (!selector) throw new Error('"selector" is required')
  if (text == null) throw new Error('"text" is required')
  const raw = await runWebviewCommand(webview, 'type into page element', (target) =>
    target.executeJavaScript(
      `${TYPE_SCRIPT}(${JSON.stringify(selector)}, ${JSON.stringify(text)}, ${clear}, ${submit})`
    )
  )
  const parsed = parseWebviewJson<{ error?: string; tag?: string; value?: string }>(raw)
  if (parsed.error) throw new Error(parsed.error)
  return encodeStructuredToolResult({
    success: true,
    element: parsed.tag,
    value: parsed.value
  })
}

async function executeBrowserScroll(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const direction = (input.direction as string) || 'down'
  const amount = typeof input.amount === 'number' ? input.amount : 0
  // T-263（BUG-6 / BUG-8）：
  //   BUG-8：`${amount} || window.innerHeight` 里 `0` 是 falsy —— 但 0 本身
  //          就不该被当成「没传」。改成在 JS 里显式判 `null/undefined`。
  //   BUG-6：`scrollBy` 在带 `scroll-behavior: smooth` 的站点上是**动画**，
  //          紧跟着读 `scrollY` 读到的是滚动**前**的值（实测 0→实际 956）。
  //          两种修法：强制 `behavior: 'instant'`，或等一帧再读。
  //          这里两个都做 —— `instant` 让行为确定，`await` 两帧保证拿尾值。
  const raw = await runWebviewCommand(webview, 'scroll page', (target) =>
    target.executeJavaScript(`
      (function() {
        var amt = ${Number.isFinite(amount) && amount > 0 ? amount : 'null'}
        if (amt === null) amt = window.innerHeight
        window.scrollBy({ top: ${direction === 'up' ? '-' : ''}amt, behavior: 'instant' })
        return new Promise(function(resolve) {
          requestAnimationFrame(function() {
            requestAnimationFrame(function() {
              resolve(JSON.stringify({
                scrollY: Math.round(window.scrollY),
                scrollHeight: document.documentElement.scrollHeight,
                viewportHeight: window.innerHeight
              }))
            })
          })
        })
      })()
    `)
  )
  const parsed = parseWebviewJson<{
    scrollY?: number
    scrollHeight?: number
    viewportHeight?: number
  }>(raw)
  return encodeStructuredToolResult({
    success: true,
    scrollY: parsed.scrollY,
    scrollHeight: parsed.scrollHeight,
    viewportHeight: parsed.viewportHeight
  })
}

async function executeBrowserEvaluate(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  assertCurrentBrowserAccess(ctx)
  const webview = await ensureAttachedWebview(ctx)
  const code = input.code
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('"code" is required and must be a non-empty string')
  }

  // User code is inserted verbatim so it runs as real JavaScript in the page.
  // It is wrapped in an async IIFE (so `await` and top-level `return` both work)
  // and the resolved value is JSON-serialized with a string fallback for
  // non-serializable results (DOM nodes, functions, circular refs).
  const script = `
    (function() {
      function __serialize(v) {
        if (v === undefined) return { type: 'undefined', value: null }
        try { return { type: typeof v, value: JSON.parse(JSON.stringify(v)) } }
        catch (e) { return { type: typeof v, value: String(v) } }
      }
      return Promise.resolve()
        .then(function() { return (async function() {\n${code}\n})() })
        .then(function(r) { return JSON.stringify({ success: true, result: __serialize(r) }) })
        .catch(function(e) {
          return JSON.stringify({
            error: (e && e.message) ? String(e.message) : String(e),
            stack: (e && e.stack) ? String(e.stack) : ''
          })
        })
    })()
  `

  const raw = await runWebviewCommand(webview, 'evaluate JavaScript', (target) =>
    target.executeJavaScript(script)
  )
  const parsed = parseWebviewJson<{
    success?: boolean
    result?: { type?: string; value?: unknown }
    error?: string
    stack?: string
  }>(raw)
  if (parsed.error) {
    throw new Error(parsed.stack ? `${parsed.error}\n${parsed.stack}` : parsed.error)
  }
  const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
  return encodeStructuredToolResult({
    success: true,
    url: live.url,
    resultType: parsed.result?.type,
    result: parsed.result?.value
  })
}

// ── Dispatch + entry point ──

async function runBrowserTool(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResultContent> {
  switch (toolName) {
    case 'BrowserNavigate':
      return await executeBrowserNavigate(input, ctx)
    case 'BrowserGetContent':
      return await executeBrowserGetContent(input, ctx)
    case 'BrowserScreenshot':
      return await executeBrowserScreenshot(input, ctx)
    case 'BrowserSnapshot':
      return await executeBrowserSnapshot(input, ctx)
    case 'BrowserClick':
      return await executeBrowserClick(input, ctx)
    case 'BrowserType':
      return await executeBrowserType(input, ctx)
    case 'BrowserScroll':
      return await executeBrowserScroll(input, ctx)
    case 'BrowserEvaluate':
      return await executeBrowserEvaluate(input, ctx)
    case 'BrowserSetDevice':
      return await executeBrowserSetDevice(input, ctx)
    case WEB_SEARCH_TOOL_NAME:
      return await executeBrowserSearch(input, ctx)
    default:
      throw new Error(`Unsupported browser tool: ${toolName}`)
  }
}

export async function handleNativeBrowserToolRequest(
  params: unknown
): Promise<NativeBrowserToolResponse> {
  const record = normalizeRecord(params)
  const toolName = typeof record.toolName === 'string' ? record.toolName : ''
  const input = normalizeRecord(record.input)
  const ctx = createToolContext(record)
  // S-260：整个工具执行期间钉住该会话的浏览器名额（思考间隙不算空闲，
  // 但工具正在跑的时候它绝不能被回收）。
  const releaseBrowserLease = acquireBrowserLease(ctx.sessionId)

  try {
    return {
      content: await runBrowserTool(toolName, input, ctx),
      isError: false
    }
  } catch (error) {
    const message = describeWebviewOperationError(
      toolName ? `run ${toolName}` : 'run browser tool',
      error
    )
    return {
      content: encodeToolError(message),
      isError: true,
      error: message
    }
  } finally {
    releaseBrowserLease()
  }
}
