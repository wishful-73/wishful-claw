// T-102 二次探测：pane 的视口尺寸与文档状态。
;(async () => {
  const el = document.querySelector('wishful-webview')
  const rect = el.getBoundingClientRect()
  const external = await el.executeJavaScript(
    'JSON.stringify({ title: document.title, ready: document.readyState, iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, dpr: devicePixelRatio, cw: document.documentElement.clientWidth, h1: (document.querySelector("h1")||{}).textContent||null, bodyLen: document.body ? document.body.innerText.length : -1 })'
  )
  return JSON.stringify({
    hostRect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    hostDpr: window.devicePixelRatio,
    hostInner: { w: innerWidth, h: innerHeight },
    pane: JSON.parse(external)
  })
})()
