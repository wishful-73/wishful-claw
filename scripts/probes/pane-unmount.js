// 卸载路径验收（React 卸载等价物）：把元素从 DOM 摘掉 → 原生 WebView 必须销毁；插回 → 重建。
;(async () => {
  const el = Array.from(document.querySelectorAll('wishful-webview')).find((e) =>
    (e.getAttribute('src') || '').includes('example')
  )
  if (!el) return JSON.stringify({ pass: false, reason: '找不到 example 面板' })
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const count = async () => (await window.api.invoke('diagnostics:memory', {})).paneCount

  const parent = el.parentElement
  const next = el.nextSibling
  const before = await count()

  el.remove()
  await wait(800)
  const afterRemove = await count()

  parent.insertBefore(el, next)
  await wait(2500)
  const afterReinsert = await count()
  let title = null
  try {
    title = await el.executeJavaScript('document.title')
  } catch (err) {
    title = 'EVAL_FAILED: ' + err.message
  }

  return JSON.stringify({
    pass: afterRemove === before - 1 && afterReinsert === before,
    before,
    afterRemove,
    afterReinsert,
    created: el.__created,
    visible: el.__visible,
    title
  })
})()
