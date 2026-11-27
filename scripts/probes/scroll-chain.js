// 从鼠标位置（视口中心）往上走祖先链，打印每层的 clientHeight / scrollHeight / overflowY。
//
// 用法:
//   node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/scroll-chain.js
//
// 这是「找滚动容器」的正确方法。**不要**拿 class 名 `overflow-y-auto` 去 match
// `getComputedStyle().overflowY` —— 值是 `auto`，判据写错就永远找不到，
// 会误得出「页面上没有可滚动容器」的结论。
// 实测真实容器是 `div.absolute.inset-0.overflow-y-auto`。
(() => {
  const chain = []
  // 用视口中间的坐标取元素，再从它往上走 —— 比猜 class 名可靠
  let el = document.elementFromPoint(innerWidth * 0.55, innerHeight * 0.45)
  const seen = []
  while (el && seen.length < 14) {
    const cs = getComputedStyle(el)
    seen.push({
      tag: el.tagName.toLowerCase(),
      cls: (el.className || '').toString().slice(0, 70),
      overflowY: cs.overflowY,
      clientH: el.clientHeight,
      scrollH: el.scrollHeight,
      scrollTop: Math.round(el.scrollTop),
      canScroll: el.scrollHeight > el.clientHeight + 4,
    })
    el = el.parentElement
  }
  return {
    viewport: { w: innerWidth, h: innerHeight },
    hitChain: seen,
  }
})()
