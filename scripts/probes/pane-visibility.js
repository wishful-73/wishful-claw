// T-102 显隐验收：面板收起 → 原生 WebView 必须隐藏（不是销毁，keep-alive）；展开 → 重新显示。
;(async () => {
  const store = await import('/src/stores/ui-store.ts')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const el = () => document.querySelector('wishful-webview')

  store.useUIStore.getState().setRightPanelOpen(false)
  await wait(1000)
  const whenClosed = { visible: el()?.__visible, connected: el()?.isConnected }

  const st = store.useUIStore.getState()
  st.setRightPanelOpen(true)
  st.setRightPanelTab('browser')
  await wait(1500)
  const whenOpen = { visible: el()?.__visible, connected: el()?.isConnected }

  const count = (await window.api.invoke('diagnostics:memory', {})).paneCount
  return JSON.stringify({ pass: whenClosed.visible === false && whenOpen.visible === true, whenClosed, whenOpen, paneCount: count })
})()
