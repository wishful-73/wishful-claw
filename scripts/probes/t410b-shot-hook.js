// T-410 续 真机判据 5：截图工具在异常状态下必须**有限时间内返回**（成功或报错），
// 不能永不 settle。三个场景各一次，每次外层加 90s 保护，避免探针自己把自己卡死。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const { useChatStore } = await import('/src/stores/chat-store.ts')
  const tools = await import('/src/lib/tools/browser-native-ui.ts')
  const sessionId = useChatStore.getState().activeSessionId
  const out = { sessionId: sessionId || null, cases: [] }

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
      contentPreview: typeof result.content === 'string' ? result.content.slice(0, 160) : null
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
