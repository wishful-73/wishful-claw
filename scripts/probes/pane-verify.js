// T-102 端到端验收：打开内置浏览器面板 → 原生子 WebView 建出来 → 几何/内容/eval 全对齐。
// 用法：node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/pane-verify.js
;(async () => {
  const store = await import('/src/stores/ui-store.ts')
  const s = store.useUIStore.getState()
  s.setRightPanelOpen(true)
  s.setRightPanelTab('browser')
  if (typeof s.openBrowserTab === 'function') {
    s.openBrowserTab('https://example.com/', null, null)
  }
  await new Promise((r) => setTimeout(r, 3500))

  const el = document.querySelector('wishful-webview')
  if (!el) return JSON.stringify({ pass: false, reason: '没有 wishful-webview 元素' })

  const rect = el.getBoundingClientRect()
  const rounded = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }
  let inner = null
  let evalOut = null
  try {
    inner = JSON.parse(await el.executeJavaScript('JSON.stringify({w:innerWidth,h:innerHeight})'))
    evalOut = JSON.parse(
      await el.executeJavaScript('JSON.stringify({title:document.title,ready:document.readyState,h1:document.body.innerText.slice(0,40)})')
    )
  } catch (err) {
    evalOut = 'EVAL_FAILED: ' + err.message
  }

  const geoOk = inner && Math.abs(inner.w - rounded.width) <= 2 && Math.abs(inner.h - rounded.height) <= 2
  return JSON.stringify({
    pass: Boolean(geoOk && evalOut && evalOut.ready === 'complete'),
    paneId: el.__paneId,
    created: el.__created,
    elRect: rounded,
    paneInner: inner,
    page: evalOut
  })
})()
