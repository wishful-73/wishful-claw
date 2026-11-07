// 打标记 + 把滚动条设到 3000（中间值），用于验证「最小化→恢复是否丢滚动位置」。
//
// 用法:
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/plant-mark.js
//   # 然后最小化再恢复（两条路径都要测，见下），最后跑 check-mark.js
//
// ⚠️ 两个判据设计要点（这是前几轮验证失效的真实原因，别改）：
//   1. scrollTop 必须设**中间值**。设在底部的话，「重载后拉到底」和「位置保住了」
//      读数完全一样，验收等于没验。
//   2. mark 用全局变量：页面重载 ⇒ undefined，不可伪造。
//
// 两条路径都要测：
//   - 系统路径  user32 ShowWindow(SW_MINIMIZE=6) → SW_RESTORE(9)
//   - 壳自己    window.api.invoke('window:minimize')  ← 标题栏按钮走的是这条，不是 SC_*
//   只验系统路径等于没验用户真实操作（T-085 的教训）。
(() => {
  const el = document.querySelector('div.absolute.inset-0.overflow-y-auto')
  if (!el) return { error: '没找到滚动容器 —— 先打开一个有足够消息的会话' }

  window.__probeMark = 'planted-' + Date.now()
  window.__probeEvents = []
  const t0 = Date.now()
  new ResizeObserver((entries) => {
    for (const e of entries) {
      window.__probeEvents.push({
        t: Date.now() - t0,
        kind: 'el:resize',
        w: Math.round(e.contentRect.width),
        h: Math.round(e.contentRect.height),
      })
    }
  }).observe(el)

  el.scrollTop = 3000
  return {
    mark: window.__probeMark,
    scrollTop: Math.round(el.scrollTop),
    maxScrollTop: el.scrollHeight - el.clientHeight,
    innerW: innerWidth,
    innerH: innerHeight,
    events: window.__probeEvents.length,
  }
})()
