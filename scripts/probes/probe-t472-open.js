// T-472 现场探针：点开侧栏「自媒体工作台」，让看板里的封面图真的进 DOM。
(() => {
  const wanted = '自媒体工作台'
  const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="tab"], div'))
    .filter((node) => (node.textContent || '').trim() === wanted)
  if (nodes.length === 0) return 'not-found'
  // 取 DOM 最深的那个（外层容器 textContent 也是同一句话）。
  const target = nodes[nodes.length - 1]
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
  return `clicked:${nodes.length}:${target.tagName}`
})()
