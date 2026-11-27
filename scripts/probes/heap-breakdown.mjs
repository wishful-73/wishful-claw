// Measure where the renderer's non-JS memory lives. ASCII only.
// 1) V8 heap detail via HeapProfiler
// 2) DOM / layout / style counters
// 3) canvas / image / media footprint
// 4) process-level memory breakdown (JS out-of-heap, DOM nodes, style, layout)

const port = Number(process.argv[2] ?? 9333)
const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waiters = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && waiters.has(m.id)) {
    const { resolve, reject } = waiters.get(m.id)
    waiters.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
  }
})
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq
    waiters.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => { if (waiters.has(id)) { waiters.delete(id); reject(new Error('timeout ' + method)) } }, 120000)
  })
const js = async (expression, awaitPromise = true) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })).result?.value

const MB = (n) => +(n / 1048576).toFixed(1)

await send('Runtime.enable')
await send('HeapProfiler.enable')
await send('Performance.enable')
await send('DOM.enable')
await send('CSS.enable')

async function forceGC() {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 300))
}

await forceGC()
console.log('=== after GC ===')
const metrics = (await send('Performance.getMetrics')).metrics
const pick = (n) => { const m = metrics.find((x) => x.name === n); return m ? m.value : null }
for (const n of ['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'JSEventListeners', 'LayoutObjects', 'Documents']) {
  const v = pick(n)
  console.log(`  ${n} = ${v}${/Size/.test(n) ? ` (${MB(v)} MB)` : ''}`)
}

// Canvas / image decode footprint
const media = await js(`(() => {
  const imgs = [...document.images];
  let imgPx = 0, decoded = 0;
  for (const i of imgs) {
    if (i.naturalWidth) { imgPx += i.naturalWidth * i.naturalHeight; }
    if (i.complete && i.naturalWidth) decoded++;
  }
  const canvases = [...document.querySelectorAll('canvas')].map(c => ({
    w: c.width, h: c.height, bytes4: c.width * c.height * 4
  }));
  return {
    imgCount: imgs.length,
    imgDecoded: decoded,
    imgDecodedMB: +(imgPx * 4 / 1048576).toFixed(1),
    canvasCount: canvases.length,
    canvasMB: +(canvases.reduce((a, c) => a + c.bytes4, 0) / 1048576).toFixed(1),
    canvases: canvases.slice(0, 8),
    svgs: document.querySelectorAll('svg').length,
    videos: document.querySelectorAll('video').length
  };
})()`)
console.log('\n=== media ===')
console.log(JSON.stringify(media, null, 2))

// Style sheet footprint
const css = await js(`(() => {
  let rules = 0;
  for (const s of document.styleSheets) { try { rules += s.cssRules.length } catch {} }
  return { sheets: document.styleSheets.length, rules };
})()`)
console.log('\n=== css ===', JSON.stringify(css))

// Event listener leak suspects: mounted React roots / duplicated app shells
const dupes = await js(`(() => {
  const counts = {};
  for (const el of document.querySelectorAll('[class]')) {
    const c = el.className;
    if (typeof c === 'string' && c.includes('app-shell')) counts[c] = (counts[c] || 0) + 1;
  }
  const ids = {};
  for (const el of document.querySelectorAll('[id]')) ids[el.id] = (ids[el.id] || 0) + 1;
  const dupIds = Object.entries(ids).filter(([, n]) => n > 1);
  return { dupIds: dupIds.slice(0, 20), rootChildren: document.getElementById('root')?.children.length ?? -1 };
})()`)
console.log('\n=== structure ===')
console.log(JSON.stringify(dupes, null, 2))

// Where are we in the UI?
const route = await js(`(() => ({
  title: document.title,
  hasSplash: !!document.querySelector('[class*="splash"]'),
  bodyText: (document.body.innerText || '').slice(0, 300)
}))()`)
console.log('\n=== page ===')
console.log(JSON.stringify(route, null, 2))

// Process memory: CDP Memory.getDOMCounters + Performance metrics for layout
const domCounters = await send('Memory.getDOMCounters')
console.log('\n=== DOM counters ===')
console.log(JSON.stringify(domCounters))

const v8 = await js(`(() => {
  const m = performance.memory;
  return { used: ${0}, total: 0, limit: 0 };
})()`, false)

// V8 heap stats breakdown
const heapStats = await send('Runtime.getHeapUsage').catch(() => null)
console.log('\n=== V8 heap usage ===')
console.log(JSON.stringify(heapStats))

ws.close()
