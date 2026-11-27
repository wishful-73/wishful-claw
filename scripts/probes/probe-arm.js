// 步骤 1：把滚动容器停到中间位置，并留下三个「页面一旦重载就必丢」的标记。
// 判据：
//   - __probeMark        → 页面重载 ⇒ undefined
//   - __probeEvents      → 记录到的 resize 次数（重载 ⇒ 空）
//   - scrollTop          → 回到中间值附近才算保住
//
// 坑（已踩）：选容器要按**计算样式** `overflowY ∈ {auto, scroll}` 判断，
// 不是按 class 名 `overflow-y-auto` —— `getComputedStyle().overflowY` 返回的是 `auto`，
// 拿类名去 match 永远不成立。
(() => {
  const isScroller = (el) => {
    const cs = getComputedStyle(el)
    return /^(auto|scroll)$/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 8
  }
  const el = [...document.querySelectorAll('div')].find(isScroller)

  if (!el) return 'NO_SCROLLER'

  el.scrollTop = 3000

  window.__probeMark = 'alive-' + Date.now()
  window.__probeEvents = []
  window.__probeEl = el

  const rec = (kind) => () =>
    window.__probeEvents.push({
      kind,
      t: Date.now(),
      w: innerWidth,
      h: innerHeight,
      st: Math.round(el.scrollTop)
    })

  window.addEventListener('resize', rec('window:resize'))
  if (window.ResizeObserver) new ResizeObserver(rec('el:resize')).observe(el)
  document.addEventListener('visibilitychange', rec('visibility'))

  return JSON.stringify({
    mark: window.__probeMark,
    scrollTop: Math.round(el.scrollTop),
    clientH: el.clientHeight,
    scrollH: el.scrollHeight,
    viewport: { w: innerWidth, h: innerHeight }
  })
})()
