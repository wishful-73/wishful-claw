/*
 * 验证 PerformanceMeasure 是无上限累积的（堆快照指向它）。
 * 只读 performance.getEntries()，不做任何 DOM 操作。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 200)
  return r.result?.result?.value
}

console.log('=== 当前 performance 缓冲区 ===')
console.log(await ev(`JSON.stringify({
  measure: performance.getEntriesByType('measure').length,
  mark: performance.getEntriesByType('mark').length,
  resource: performance.getEntriesByType('resource').length,
  navigation: performance.getEntriesByType('navigation').length,
  paint: performance.getEntriesByType('paint').length,
  event: performance.getEntriesByType('event').length,
  all: performance.getEntries().length,
}, null, 2)`))

console.log('')
console.log('=== 按 name 前缀聚合 measure（前 12）===')
console.log(
  await ev(`(() => {
    const m = performance.getEntriesByType('measure')
    const g = new Map()
    for (const e of m) {
      const k = String(e.name).replace(/[0-9]+/g, '#').slice(0, 60)
      const c = g.get(k) ?? { n: 0, dur: 0 }
      c.n += 1; c.dur += e.duration
      g.set(k, c)
    }
    return [...g.entries()].sort((a,b)=>b[1].n-a[1].n).slice(0,12)
      .map(([k,v]) => v.n + '  ' + k).join('\\n')
  })()`) ?? '')

console.log('')
console.log('=== 切 3 次会话，看 measure 增量 ===')
const TITLES = await ev(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)
const clickTitle = (t) =>
  ev(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click(); return 'ok'
  })()`)

if (Array.isArray(TITLES) && TITLES.length >= 2) {
  const before = await ev(`performance.getEntriesByType('measure').length`)
  for (let i = 0; i < 3; i += 1) {
    await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
    await new Promise((r) => setTimeout(r, 900))
  }
  const after = await ev(`performance.getEntriesByType('measure').length`)
  console.log(`measure: ${before} → ${after}（+${after - before}，${((after - before) / 3).toFixed(0)}/次）`)

  console.log('')
  console.log('=== 这 3 次新增的 measure 名字样本 ===')
  console.log(await ev(`(() => {
    const m = performance.getEntriesByType('measure')
    return m.slice(-40).map(e => e.name + '  dur=' + e.duration.toFixed(1)).join('\\n')
  })()`) ?? '')
} else {
  console.log('会话不足')
}

console.log('')
console.log('=== 是否有 PerformanceObserver 在消费 ===')
console.log(await ev(`(() => {
  const r = []
  r.push('绩效观察器相关 window 属性: ' + Object.keys(window).filter(k => /perf|Perf/.test(k)).join(',') || '无')
  r.push('performance.clearMarks 是否被篡改: ' + (performance.clearMarks.toString().includes('native') ? '原生' : '被包装'))
  return r.join('\\n')
})()`) ?? '')
ws.close()
