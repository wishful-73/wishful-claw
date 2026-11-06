// T-102 生命周期验收：关面板 → 原生 WebView 必须销毁；再开 → 重建。
;(async () => {
  const store = await import('/src/stores/ui-store.ts')
  const call = (channel, payload) =>
    window.__TAURI_INTERNALS__.invoke('bridge_invoke', { channel, payload })
  const paneCount = async () => (await window.api.invoke('diagnostics:memory', {})).paneCount
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))

  const before = await paneCount()

  store.useUIStore.getState().setRightPanelOpen(false)
  await wait(1200)
  const closed = await paneCount()
  const elsAfterClose = document.querySelectorAll('wishful-webview').length

  const st = store.useUIStore.getState()
  st.setRightPanelOpen(true)
  st.setRightPanelTab('browser')
  await wait(2500)
  const reopened = await paneCount()
  const el = document.querySelector('wishful-webview')
  let title = null
  try {
    title = await el.executeJavaScript('document.title')
  } catch (err) {
    title = 'EVAL_FAILED: ' + err.message
  }

  return JSON.stringify({
    pass: before === 1 && closed === 0 && elsAfterClose === 0 && reopened === 1,
    paneCount: { before, closed, reopened },
    elsAfterClose,
    newPaneId: el ? el.__paneId : null,
    title
  })
})()
