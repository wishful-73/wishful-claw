// 恢复后读判据：mark 在不在、scrollTop 还是不是 3000、有没有 resize 事件。
//
// 用法（接 plant-mark.js 之后）:
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/check-mark.js
//
// 判据解读：
//   mark === null / reloaded === true  ⇒ 页面重载了（真 bug）
//   scrollTop !== 3000                 ⇒ 滚动位置丢了（真 bug）
//   events 里有 t 明显 > 0 的 el:resize ⇒ 真的发生过重排（真 bug）
//   events 只有 1 条、t 是十几毫秒      ⇒ 那是 ResizeObserver 订阅时的初始回调，不是最小化引起
(() => {
  const el = document.querySelector('div.absolute.inset-0.overflow-y-auto')
  return {
    mark: window.__probeMark ?? null,
    reloaded: window.__probeMark === undefined,
    scrollTop: el ? Math.round(el.scrollTop) : null,
    maxScrollTop: el ? el.scrollHeight - el.clientHeight : null,
    innerW: innerWidth,
    innerH: innerHeight,
    views: innerWidth + 'x' + innerHeight,
    eventCount: (window.__probeEvents || []).length,
    events: (window.__probeEvents || []).slice(0, 8),
  }
})()
