// T-102 免费对话页验收：每个已打开站点一个常驻 pane，切换只改可见性。
;(async () => {
  const store = await import('/src/stores/ui-store.ts')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const paneCount = async () => (await window.api.invoke('diagnostics:memory', {})).paneCount

  store.useUIStore.getState().closeFreeChatPage?.()
  await wait(500)
  const before = await paneCount()

  store.useUIStore.getState().openFreeChatPage()
  await wait(4000)

  const els = Array.from(document.querySelectorAll('wishful-webview'))
  const states = els.map((e) => ({
    id: e.__paneId,
    src: e.getAttribute('src'),
    created: e.__created,
    visible: e.__visible,
    rect: (() => { const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })()
  }))
  const after = await paneCount()

  return JSON.stringify({ before, after, items: states })
})()
