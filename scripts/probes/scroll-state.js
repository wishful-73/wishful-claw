// 消息区滚动容器的状态：clientHeight / scrollHeight / scrollTop / atBottom。
//
// 用法:
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/scroll-state.js
//
// 配合 plant-mark.js + check-mark.js 做 T-085/T-137 的「最小化→恢复是否丢滚动位置」验证。
//
// 容器选择器怎么来的：**不要**拿 class 名去 match `getComputedStyle().overflowY`
// （值是 `auto`，判据写错就永远找不到）。用 scroll-chain.js 的
// `elementFromPoint(视口中心)` 往上走祖先链，一次定位。
(() => {
  const el = document.querySelector('div.absolute.inset-0.overflow-y-auto')
  if (!el) return { error: '没找到滚动容器 —— 可能没打开会话，或页面结构变了。先跑 scroll-chain.js' }
  const cs = getComputedStyle(el)
  // 数一下直接子层里的消息行（保守：统计带 data-* 或 role 的块）
  const kids = [...el.children].map((c) => ({
    tag: c.tagName.toLowerCase(),
    cls: (c.className || '').toString().slice(0, 80),
    h: Math.round(c.getBoundingClientRect().height),
  }))
  return {
    overflowY: cs.overflowY,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    scrollTop: Math.round(el.scrollTop),
    maxScrollTop: el.scrollHeight - el.clientHeight,
    atBottom: el.scrollHeight - el.clientHeight - el.scrollTop < 8,
    childCount: el.children.length,
    children: kids.slice(0, 10),
  }
})()
