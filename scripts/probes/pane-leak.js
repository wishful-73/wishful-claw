// T-102 内存判据：反复「切走 → 切回」内置浏览器，pane 必须每次销毁重建、不累积。
;(async () => {
  const store = await import('/src/stores/ui-store.ts')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const count = async () => (await window.api.invoke('diagnostics:memory', {})).paneCount
  const heap = () => Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576)

  const s0 = store.useUIStore.getState()
  s0.setRightPanelOpen(true)
  s0.setRightPanelTab('browser')
  await wait(1500)

  const samples = []
  for (let i = 0; i < 8; i += 1) {
    store.useUIStore.getState().setRightPanelTab('artifacts')
    await wait(600)
    const away = await count()
    store.useUIStore.getState().setRightPanelTab('browser')
    await wait(1200)
    const back = await count()
    samples.push({ i, away, back, heap: heap() })
  }

  const maxCount = Math.max(...samples.map((x) => Math.max(x.away, x.back)))
  const firstHeap = samples[0].heap
  const lastHeap = samples[samples.length - 1].heap
  // 基线里可能还有免费对话页那个常驻 pane，所以判据是「不随迭代增长」，不是「等于 1」。
  const baseline = samples[0].back
  return JSON.stringify({
    pass: maxCount <= baseline,
    baseline,
    maxPaneCount: maxCount,
    heapFirst: firstHeap,
    heapLast: lastHeap,
    samples
  })
})()
