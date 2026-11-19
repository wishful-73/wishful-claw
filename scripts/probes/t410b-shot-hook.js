// T-410 续 真机判据 5：截图工具在异常状态下必须**有限时间内返回**（成功或报错），
// 不能永不 settle。三个场景各一次，每次外层加 90s 保护，避免探针自己把自己卡死。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const { useChatStore } = await import('/src/stores/chat-store.ts')
  const { useUIStore } = await import('/src/stores/ui-store.ts')
  const tools = await import('/src/lib/tools/browser-native-ui.ts')
  const sessionId = useChatStore.getState().activeSessionId
  const out = { sessionId: sessionId || null, cases: [] }

  // 回执的文本块单独抽出来：`load=` / `capturedAt` 都写在文本里，
  // 原来只看 `content` 的字符串形式，全被抹成了 null（T-410 §11.6）。
  const textsOf = (result) => {
    const c = result && result.content
    if (Array.isArray(c)) {
      return c
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .slice(0, 400)
    }
    return typeof c === 'string' ? c.slice(0, 400) : null
  }
  const loadingNow = () => {
    try {
      return useUIStore.getState().getBrowserState(sessionId).loading === true
    } catch {
      return null
    }
  }

  const call = async (input) => {
    const started = Date.now()
    let guard
    const guarded = Promise.race([
      tools.handleNativeBrowserToolRequest({
        toolName: 'BrowserScreenshot',
        input: input || {},
        sessionId,
        workingFolder: 'D:\\claw\\wishful-work'
      }),
      new Promise((resolve) => {
        guard = setTimeout(() => resolve({ __probeTimeout: true }), 90000)
      })
    ])
    const result = await guarded
    clearTimeout(guard)
    const ms = Date.now() - started
    return {
      ms,
      probeTimeout: !!result.__probeTimeout,
      isError: result.isError,
      error: result.error ? String(result.error).slice(0, 220) : null,
      storeLoadingAfter: loadingNow(),
      text: textsOf(result)
    }
  }

  // ① 正常页（当前 pane 停在 http://localhost:5273）
  out.cases.push({ name: 'normal', ...(await call({})) })

  // ② TCP 挂起地址：导航不等加载，挂着就截图
  const nav = tools.handleNativeBrowserToolRequest({
    toolName: 'BrowserNavigate',
    input: { action: 'goto', url: '10.255.255.1:8123' },
    sessionId,
    workingFolder: 'D:\\claw\\wishful-work'
  })
  await sleep(600)
  out.storeLoadingDuringNav = loadingNow()
  out.cases.push({ name: 'tcp-hang', ...(await call({})) })
  await Promise.race([nav.then(() => null, () => null), sleep(45000)])

  // ③ 右栏收起（pane 变 0×0 隐藏 —— T-410 §八 记的就是这一路必挂）
  const collapse = Array.from(document.querySelectorAll('button, [role="button"]')).find(
    (el) => el.getAttribute('title') === '切换右侧面板'
  )
  if (collapse) {
    collapse.click()
    await sleep(800)
    out.cases.push({ name: 'collapsed', ...(await call({})) })
    collapse.click()
    await sleep(600)
  }

  return out
})()
