// 找出页面上真正可滚动的容器（scrollHeight > clientHeight），按面积排序。
// 目的是拿到「聊天窗滚动条」的真实元素，避免对 window 做无效测量。
(() => {
  const out = []
  const walk = (el) => {
    for (const child of el.children) {
      const cs = getComputedStyle(child)
      const scrollable =
        /auto|scroll/.test(cs.overflowY) && child.scrollHeight > child.clientHeight + 8
      if (scrollable) {
        out.push({
          tag: child.tagName.toLowerCase(),
          cls: (child.className || '').toString().slice(0, 120),
          testid: child.getAttribute('data-testid') || null,
          clientH: child.clientHeight,
          scrollH: child.scrollHeight,
          scrollTop: Math.round(child.scrollTop),
          area: child.clientWidth * child.clientHeight
        })
      }
      walk(child)
    }
  }
  walk(document.body)
  out.sort((a, b) => b.area - a.area)
  return JSON.stringify(
    {
      viewport: { w: innerWidth, h: innerHeight },
      count: out.length,
      top: out.slice(0, 8)
    },
    null,
    2
  )
})()
