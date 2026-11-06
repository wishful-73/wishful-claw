// 遮挡判据验收：往面板上方盖一层全屏浮层 → 原生 WebView 必须隐藏；撤掉 → 恢复。
;(async () => {
  const el = Array.from(document.querySelectorAll('wishful-webview')).find((e) =>
    (e.getAttribute('src') || '').includes('example')
  )
  if (!el) return JSON.stringify({ pass: false, reason: '找不到 example 面板' })
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))

  const overlay = document.createElement('div')
  overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.4)'
  document.body.appendChild(overlay)
  await wait(300)
  const covered = el.__visible

  overlay.remove()
  await wait(300)
  const restored = el.__visible

  return JSON.stringify({ pass: covered === false && restored === true, covered, restored })
})()
