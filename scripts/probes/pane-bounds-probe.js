// 显式调用 pane:set-bounds，隔离「逻辑像素 → 物理窗口矩形」的映射。
;(async () => {
  const el = document.querySelector('wishful-webview')
  const host = document.getElementById('root').getBoundingClientRect()
  const call = (channel, payload) =>
    window.__TAURI_INTERNALS__.invoke('bridge_invoke', { channel, payload })

  const before = await el.executeJavaScript('JSON.stringify({iw:innerWidth, ih:innerHeight})')
  const r = await call('pane:set-bounds', { id: el.__paneId, x: 300, y: 200, width: 500, height: 400 })
  await new Promise((res) => setTimeout(res, 400))
  const after = await el.executeJavaScript('JSON.stringify({iw:innerWidth, ih:innerHeight})')
  return JSON.stringify({
    setBoundsResult: r,
    elRect: (() => { const q = el.getBoundingClientRect(); return { x: Math.round(q.x), y: Math.round(q.y), w: Math.round(q.width), h: Math.round(q.height) } })(),
    hostRoot: { x: Math.round(host.x), y: Math.round(host.y), w: Math.round(host.width), h: Math.round(host.height) },
    hostDpr: window.devicePixelRatio,
    before: JSON.parse(before),
    after: JSON.parse(after)
  })
})()
