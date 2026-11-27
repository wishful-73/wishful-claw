// 超标待拆分（2026-11-11，行数以实际为准）：按「单个工具的实现」拆成多文件 ——
// `browser/exec-navigate.ts`（`executeBrowserNavigate` + `readLiveLocation` + `waitForNativePane`）、
// `browser/exec-read.ts`（`executeBrowserGetContent` + `executeBrowserSnapshot` + `describeElementMiss`）、
// `browser/exec-interact.ts`（`executeBrowserClick` / `executeBrowserType` / `executeBrowserScroll`）、
// `browser/exec-capture.ts`（`executeBrowserScreenshot` + `resolveScreenshotPersistScope`）、
// `browser/exec-eval.ts`（`executeBrowserEvaluate`），
// 本文件退化成分派器：只留 `isRecord` / `normalizeRecord` / `createToolContext` /
// `assertBrowserAccess` / `assertCurrentBrowserAccess` / `runBrowserTool` /
// `handleNativeBrowserToolRequest` 这七个没有工具语义的壳，加一张 name → 实现的表。
// 每个 exec-* 只依赖 `createToolContext` 的返回值和 `assertBrowserAccess`，不透传 props，
// 不新增中间层。未在本轮拆的原因：本轮是文档 + 量具轮，拆 736 行 TS 要连带改
// `tool-result-format` 的调用点并复跑粘贴/浏览器两套探针，收益不抵风险。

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
  attachWebviewForScreenshot,
  requireWebview,
  runWebviewCommand,
  waitForLoad,
  waitForWebview,
  serializeNavigation,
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
 * 面板不是 shim 实现（Electron 旧实现）时没有这个方法，退回 store ——
 * 旧实现那边本来就是准的，不需要为它多一次 IPC。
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

/** 只在 shim（本仓 Tauri 壳）里有；旧实现（Electron）没有这些方法。 */
type WebviewWithLiveLocation = BrowserWebview & {
  getLiveLocation?: () => Promise<{ url: string; title: string }>
  isPaneReady?: () => Promise<boolean>
}

/**
 * 等壳侧真的认这个 pane（T-265，T-268 修好）。
 *
 * `waitForWebview` 拿到的是 DOM 元素，元素一创建就在；而原生 WebView 是
 * shim 在下一帧里 `pane:create` 出来的，**晚一拍**。冷启动第一次截图正好卡
 * 这一拍上，报 `pane 不存在: wv-1`，手动再来一次就好 —— 典型的竞态。
 *
 * ## T-265 为什么白做了
 *
 * 原实现拿 `getLiveLocation()` 当探针，写的是「壳不认识这个 id 会明确回错，
 * 所以 try 里 await 成功 = 建好了」。但那个方法末尾挂着
 * `.catch(() => ({ url: this.__url, ... }))` —— **它永远不会 reject**。
 * 于是第一轮循环就 `return`，一次都没等过，冷启动截图照旧报 `pane 不存在`。
 *
 * 现在改用 `isPaneReady()`：它问 `pane:state` 并**读 `exists` 字段**。
 * 壳不认识这个 id 时回的是 `{ exists: false }` 而不是错误，所以判据必须是
 * 「resolve 且 exists 为真」，不能是「resolve 了」。
 *
 * 旧实现（Electron）两个方法都没有，直接放行：那边本来就没这个竞态。
 */
async function waitForNativePane(webview: WebviewWithLiveLocation): Promise<void> {
  if (typeof webview.isPaneReady !== 'function') return
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    try {
      // T-410 续：`isPaneReady()` 以前是裸 `await` —— 它自己挂住时这个 `while`
      // 就停在那一行，**3s deadline 一次都没被检查过**，截图工具调用于是永不返回
      // （用户看到的就是「截图卡死、没反应」，最后进程自己没了）。
      // 不管 shim 那边的超时有没有生效，这里都必须能走完一圈。
      const ready = await Promise.race([
        webview.isPaneReady().then(
          (value) => value === true,
          () => false
        ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500))
      ])
      if (ready) return
    } catch {
      /* 传输层出错，当作还没建好，退让一拍再问 */
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  // 超时不拦着截图：真建不出来时 `capturePage` 会给出更具体的错误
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
    // T-265（BUG-B）：整段「改 src → 等加载 → 读位置 → 出回执」必须**串行**。
    //
    // 并发 goto 会互相覆盖同一个 webview 的 src，而每个调用各自 await 到
    // 「某一次」加载结束就去读当前位置 —— 读到的都是最后那个页面。
    // 实测：一批 5 个，前两条回执的 url+title 双双变成第 3 个的，还显示成功。
    //
    // 排队而不是加锁失败：5 个页面本来就只能一个个看，并发只会让前四个白跑。
    // 不同会话是不同 webview，键分开，仍可并行。
    return serializeNavigation(ctx.sessionId, async () => {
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
    })
  }

  if (action !== 'back' && action !== 'forward' && action !== 'refresh') {
    throw new Error(`Unknown action "${action}". Use goto, back, forward, or refresh.`)
  }

  // back / forward / refresh 同样改导航状态，与 goto 共用一条队列 ——
  // 否则「goto 还没落定就来一个 refresh」照样串台。
  return serializeNavigation(ctx.sessionId, async () => {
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
    if (parsed.error) throw new Error(await describeElementMiss(webview, ctx, parsed.error))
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
  if (parsed.error) throw new Error(await describeElementMiss(webview, ctx, parsed.error))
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
 * 「找不到元素」时把**当前在哪一页**一起报出来（T-265）。
 *
 * 用户实测的痛点：`GetContent` 带 selector 取不到时只回一句 `Element not found: #x`，
 * 完全不知道页面此刻停在哪 —— 是没导航成功？被登录墙挡了？还是上一页的残留？
 * agent 只能瞎猜，人也没法判断。
 *
 * 这里补三样最判得动的东西：当前 url、页面标题、以及正文开头一小段。
 * 都取不到就只回原始错误，绝不因为诊断把错误本身弄丢。
 */
async function describeElementMiss(
  webview: BrowserWebview,
  ctx: ToolContext,
  original: string
): Promise<string> {
  let where = ''
  try {
    const live = await readLiveLocation(webview as WebviewWithLiveLocation, ctx)
    where = `当前页面：${live.url || '(未知)'}` + (live.title ? ` — 「${live.title}」` : '')
  } catch {
    /* 取不到位置就算了，原始错误更重要 */
  }
  let preview = ''
  try {
    const raw = await runWebviewCommand(webview, 'read page opening text', (target) =>
      target.executeJavaScript(
        `(function(){
           var b = document.body
           if (!b) return JSON.stringify({ text: '' })
           return JSON.stringify({ text: (b.innerText || '').slice(0, 200) })
         })()`
      )
    )
    const parsed = parseWebviewJson<{ text?: string }>(raw)
    const text = (parsed.text ?? '').replace(/\s+/g, ' ').trim()
    if (text) preview = `页面开头：${text}`
  } catch {
    /* 同上 */
  }

  return [original, where, preview].filter(Boolean).join('\n')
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
  const { webview, load } = await attachWebviewForScreenshot(ctx)
  // T-410 §10.8：页面没在 30s 内加载完时**不许截**。
  //
  // 实测证据：三次 `capturePage()` 的图指纹完全相同（`608fbc04`），而 `getURL()`
  // 已经是新地址 —— 新页面首次呈现前 compositor 里还是旧帧，`Page.captureScreenshot`
  // 不报错，静默给一张上一页的画面。以前这里靠「超时放行」继续截，agent 就拿着
  // 上一张成功的图说「页面显示正常」。宁可报错让它重试或去查网络，也不给假图。
  if (load === 'timeout') {
    const url = useUIStore.getState().getBrowserState(ctx.sessionId).url
    throw new Error(
      `页面在 30s 内没有加载完成，截图已取消（当前地址 ${url || '(空)'}；` +
        '继续截也只能拿到上一页的画面）'
    )
  }
  // T-265：冷启动第一次截图会报「pane 不存在: wv-1」，第二次就好。
  //
  // 原因是 shim 的 `__created` 是**乐观**置真的：它一置真就发 `pane:create`，
  // 但除非走 `__send` 那条串行链，别的调用点可能抢在 Rust 把 pane 插进表之前
  // 发命令。`capturePage` 走的就是 `__send`，正常情况下排在 create 之后 ——
  // 但 `waitForWebview` 拿到的是 **DOM 元素**，元素存在 ≠ 原生 WebView 建好。
  //
  // 判据不看元素，看**壳认不认这个 pane**：`pane:state` 是幂等只读查询，
  // 不存在就等下一拍再来，最多等一下建出来的时间。
  //
  // **T-268**：这段等待原先在 `ensureAttachedWebview` **之后**，而冷启动时
  // 那个函数会先抛「No attached browser view is available」—— 等待根本没机会
  // 执行。dev 回执实测就是「错误换了位置，图还是没有」。现在换成
  // `attachWebviewForScreenshot`，它自己建面板，不要求先导航。
  await waitForNativePane(webview)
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
        // T-410 §10.8 乙：带截图时刻。`unknown` 说明面板是复用的，没观察到本次加载，
        // 让模型自己知道这张图的确定性比 `loaded` 低。
        `\ncapturedAt: ${new Date().toISOString()} (load=${load})` +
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
  const parsed = parseWebviewJson<{
    error?: string
    tag?: string
    text?: string
    id?: string
    name?: string
    href?: string
    inputType?: string
    value?: string
    disabled?: boolean
  }>(raw)
  if (parsed.error) {
    // T-263（BUG-3）：页面漂走了的时候，报「选择器写错了」会把排查方向带偏。
    // 附上**当前真实 URL**，一眼就能看出是不是页面换了。
    //
    // T-268（dev 回执 F1）：原来只补 url，而同一次会话里 `BrowserGetContent`
    // 补的是 url + 标题 + 正文开头 —— 两种口径。既然 `describeElementMiss`
    // 已经存在且更完整，这里直接复用它，别再各写一份。
    throw new Error(await describeElementMiss(webview, ctx, parsed.error))
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
  // T-265：回执要能看出**点到了哪个元素**，不能只有 tag + 文案。
  // 同文案的元素满地都是，得多带几个能区分它们的属性。
  const detail = [
    parsed.id ? `#${parsed.id}` : '',
    parsed.name ? `name=${parsed.name}` : '',
    parsed.inputType ? `type=${parsed.inputType}` : '',
    parsed.href ? `href=${parsed.href}` : '',
    parsed.value ? `value="${parsed.value}"` : ''
  ].filter(Boolean)
  return encodeStructuredToolResult({
    success: true,
    clicked: `<${parsed.tag}> "${parsed.text}"${detail.length ? ` (${detail.join(', ')})` : ''}`,
    ...(parsed.disabled
      ? { warning: '这个元素带 disabled 属性，点击可能没有任何效果。' }
      : {})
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
  // T-268（dev 回执「未修」那节）：`amount` 一直被忽略，永远只滚一屏。
  //
  // 原来写的是 `typeof input.amount === 'number' ? input.amount : 0`。
  // 参数要跨 **worker(C#) → 壳 → 渲染层** 传一遍，到这里的类型不保证是
  // `number`：实测 1500 / 200 / 3000 三个值都被判成「没传」，全部退化成
  // `window.innerHeight`（956），回执因此是 `1500→956`、`200→956`、`3000→1912`。
  //
  // 同一个函数里 `direction` 用 `as string` 不做严格判定、`BrowserType` 的
  // `clear` / `submit` 用 `!!` 宽松转换 —— 只有 `amount` 用了严格 `typeof`，
  // 这本身就是不一致。改成与其它参数同样宽松：能解析出有限正数就採用。
  //
  // 用 `> 0` 而不是 `>= 0`：`0` 与「没传」在语义上等价（都表示「滚一屏」），
  // 负值没有意义（方向交给 `direction`）。非法值一律当没传，不抛错 ——
  // 一个滚动的辅助参数不值得让整次调用失败。
  const amountRaw = typeof input.amount === 'string' ? Number(input.amount) : input.amount
  const amount =
    typeof amountRaw === 'number' && Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : 0
  // T-263（BUG-6 / BUG-8）：
  //   BUG-8：`${amount} || window.innerHeight` 里 `0` 是 falsy —— 但 0 本身
  //          就不该被当成「没传」。改成在 JS 里显式判 `null/undefined`。
  //   BUG-6：`scrollBy` 在带 `scroll-behavior: smooth` 的站点上是**动画**，
  //          紧跟着读 `scrollY` 读到的是滚动**前**的值（实测 0→实际 956）。
  //          两种修法：强制 `behavior: 'instant'`，或等一帧再读。
  //          这里两个都做 —— `instant` 让行为确定，`await` 两帧保证拿尾值。
  // T-281：**不要再套 `requestAnimationFrame` 等结果。**
  //
  // 实测（dev 壳，CDP 9334，`browser-input-tools.mjs`）：Click / Type / Evaluate
  // 全过，只有 Scroll 报 `webview.executeJavaScript 超时` —— 10 秒兜底整条吃满。
  //
  // 原因：原来把读回执包在 `requestAnimationFrame` 里。**不可见的 webview 里
  // rAF 会被浏览器暂停**（Chromium 对隐藏文档不派发帧回调），Promise 永不
  // resolve，壳侧 `awaitPromise` 只能等满 10 秒超时，shim 那边更早就先 reject
  // 了。而 `__send` 是串行链（`api-shim.js:1050`），这一条挂住等于把该面板
  // 之后所有命令一起堵死 —— 正是「浏览器早就加载完了、agent 还在干等」的一种成因。
  //
  // T-263 当初加两帧是为了等 `scroll-behavior: smooth` 的动画落定（BUG-6）。
  // 但同一处已经显式传了 `behavior: 'instant'` —— 它就是**同步**滚动，读完
  // 立刻就是尾值，两帧等待没有任何收益，只换来一个必然挂死的路径。
  const raw = await runWebviewCommand(webview, 'scroll page', (target) =>
    target.executeJavaScript(`
      (function() {
        var amt = ${Number.isFinite(amount) && amount > 0 ? amount : 'null'}
        if (amt === null) amt = window.innerHeight
        var dy = Number(amt) || window.innerHeight
        window.scrollBy({ top: ${direction === 'up' ? '-' : ''}dy, behavior: 'instant' })
        return JSON.stringify({
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.documentElement.scrollHeight,
          viewportHeight: window.innerHeight
        })
      })()
    `)
  )
  const parsed = parseWebviewJson<{
    scrollY?: number
    scrollHeight?: number
    viewportHeight?: number
  }>(raw)
  // T-270：把「请求滚多少」也写进回执。
  //
  // dev 回执反复报「amount 被完全忽略（1500→956、200→956、3000→1912）」，
  // 但只看 `scrollY` 分不清两种成因：
  //   1. `amount` 没传到渲染层 ⇒ 退化成滚一屏（956）；
  //   2. `amount` 到了，页面滚不动那么多 ⇒ `scrollBy` 被滚到底截断（也是 956）。
  // 三个数字里 `3000→1912`（= 2×956）恰恰更像是「第二次已经贴底」。
  // 回执带上 `requestedAmount`，下一次实测就能一眼分开这两件事，
  // 不用再猜。`0` 表示没传（滚一屏），与行为一致。
  return encodeStructuredToolResult({
    success: true,
    requestedAmount: amount,
    direction,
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

  // T-265：漏写 `return` 时必须出声，不能静默给 null。
  //
  // 用户实测：写 `document.title` 而没写 `return document.title`，
  // 回执是 `{success: true, resultType: 'undefined', result: null}` ——
  // **看起来成功了，值就是 null**。agent 拿到会当成「页面返回 null」继续往下走，
  // 比直接报错还危险：报错它会改，静默它会信。
  //
  // 不直接抛错（有些脚本本来就没有返回值，比如点击类副作用），
  // 而是把「你可能漏了 return」明确写进回执文本，让模型和自己都能看见。
  const resultType = parsed.result?.type
  const missingReturnHint =
    resultType === 'undefined'
      ? '\n注意：脚本没有返回值（undefined）。是要读页面数据吗？' +
        '那必须在代码里写 return，例如 `return document.title` —— ' +
        '只写表达式本身不会把值带回来。'
      : ''

  return encodeStructuredToolResult({
    success: true,
    url: live.url,
    resultType,
    result: parsed.result?.value,
    ...(missingReturnHint ? { note: missingReturnHint.trim() } : {})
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
