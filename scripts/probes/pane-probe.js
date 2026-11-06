// T-102 验证：原生子 WebView 面板是否真的装上了、页面是否真的渲染、eval 回执是否通。
// 用法：node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/pane-probe.js
;(async () => {
  const el = document.querySelector('wishful-webview')
  if (!el) return JSON.stringify({ error: '页面里没有 wishful-webview 元素' })
  const rect = el.getBoundingClientRect()
  let evalResult
  try {
    evalResult = await el.executeJavaScript(
      'JSON.stringify({ title: document.title, h1: (document.querySelector("h1") || {}).textContent || null, w: innerWidth, h: innerHeight })'
    )
  } catch (err) {
    evalResult = 'EVAL_FAILED: ' + err.message
  }
  return JSON.stringify({
    paneId: el.__paneId,
    created: el.__created,
    visible: el.__visible,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    evalResult
  })
})()
