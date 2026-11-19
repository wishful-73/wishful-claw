// T-410 §11.6 取证探针：挂起导航期间，渲染层到底收不收得到 did-start-loading？
//
// 结论（2026-11-19 实测，dev 壳 CDP）：**挂起期间收不到**，要等约 5s 才来。
// 实测时间线（导航到 `10.255.255.1:8123`，SYN 无应答）：
//   35ms   did-finish-load / did-stop-loading / did-navigate  ← 上一发导航的收尾
//   500ms  0 个事件，store.browserLoading = false
//   2000ms 0 个事件，store.browserLoading = false
//   5130ms did-start-loading → 5170ms did-finish-load / did-navigate  ← 出错页
// 即：壳的 `did-start-loading` 来自 Tauri `on_page_load(Started)`
// （`src/tauri/src/pane/create.rs:136-139`），而「TCP SYN 无应答」这种挂起导航
// 在 WebView2 有东西可渲染之前**不会**走到那个回调。于是：
//   - 渲染层 store 的 `browserLoading` 在真正需要它的那 5 秒里是 false；
//   - shim 侧也没有任何「在飞」事件可记（试过一版 `isPaneLoading()`，同样 false）。
// 谁再想「问一下加载态就能拦假图」，先看这条探针 —— 两版都试过，都会把
// `unknown` 谎报成 `loaded`，已回退。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const { useChatStore } = await import('/src/stores/chat-store.ts')
  const { useUIStore } = await import('/src/stores/ui-store.ts')
  const tools = await import('/src/lib/tools/browser-native-ui.ts')
  const sessionId = useChatStore.getState().activeSessionId

  const out = { sessionId: sessionId || null, events: [], steps: [] }
  const wv = () => {
    try {
      const ref = useUIStore.getState().getBrowserWebviewRef?.(sessionId)
      return ref && ref.current ? ref.current : null
    } catch {
      return null
    }
  }
  const snap = (label) =>
    out.steps.push({
      label,
      hasElement: !!wv(),
      paneId: wv() && wv().__paneId ? wv().__paneId : null,
      storeLoading: useUIStore.getState().getBrowserState(sessionId).loading === true
    })

  // 先确保面板存在（截图这条链自己会建）
  await tools.handleNativeBrowserToolRequest({
    toolName: 'BrowserScreenshot',
    input: {},
    sessionId,
    workingFolder: 'D:\\claw\\wishful-work'
  })
  snap('after-first-screenshot')

  const el = wv()
  const t0 = Date.now()
  const names = ['did-start-loading', 'did-finish-load', 'did-stop-loading', 'did-navigate', 'page-title-updated']
  const handlers = names.map((name) => {
    const fn = () => out.events.push({ name, at: Date.now() - t0 })
    el.addEventListener(name, fn)
    return { name, fn }
  })

  // 导航到一个必然挂起（SYN 无应答）的地址，不 await 它
  const nav = tools.handleNativeBrowserToolRequest({
    toolName: 'BrowserNavigate',
    input: { action: 'goto', url: '10.255.255.1:8123' },
    sessionId,
    workingFolder: 'D:\\claw\\wishful-work'
  })
  await sleep(500)
  snap('during-nav-500ms')
  await sleep(1500)
  snap('during-nav-2000ms')

  const shot = await tools.handleNativeBrowserToolRequest({
    toolName: 'BrowserScreenshot',
    input: {},
    sessionId,
    workingFolder: 'D:\\claw\\wishful-work'
  })
  const texts = Array.isArray(shot.content)
    ? shot.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
    : String(shot.content || '')
  out.screenshotDuringNav = {
    isError: !!shot.isError,
    error: shot.error ? String(shot.error).slice(0, 200) : null,
    text: texts.slice(0, 300)
  }
  snap('after-screenshot-during-nav')

  await Promise.race([nav.then(() => null, () => null), sleep(30000)])
  handlers.forEach((h) => el.removeEventListener(h.name, h.fn))
  return out
})()
