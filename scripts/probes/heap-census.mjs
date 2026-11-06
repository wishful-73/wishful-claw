// Heap census over CDP. Connects to the first page target, forces GC, then
// reports every metric + the top constructor classes by shallow size.
//
// Usage: node heap-census.mjs [port] [outfile]

import { writeFileSync } from 'node:fs'

const port = Number(process.argv[2] ?? 9333)
const outFile = process.argv[3] ?? null

const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
const page = list.find((t) => t.type === 'page')
if (!page) throw new Error('no page target')
console.log('target:', page.title, page.url)

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waiters = new Map()

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && waiters.has(msg.id)) {
    const { resolve, reject } = waiters.get(msg.id)
    waiters.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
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
    setTimeout(() => {
      if (waiters.has(id)) {
        waiters.delete(id)
        reject(new Error(`timeout ${method}`))
      }
    }, 120000)
  })

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return r.result?.value
}

async function snapshot(label) {
  const before = await evalJs('performance.memory ? {used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit} : null')
  await send('HeapProfiler.collectGarbage')
  try { await evalJs('gc && gc()') } catch { /* not exposed */ }
  const after = await evalJs('performance.memory ? {used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit} : null')
  const mb = (n) => (n == null ? null : +(n / 1048576).toFixed(1))
  console.log(`\n[${label}] used before=${mb(before?.used)}MB after GC=${mb(after?.used)}MB total=${mb(after?.total)}MB limit=${mb(after?.limit)}MB`)
  return { before, after }
}

await send('Runtime.enable')
await send('HeapProfiler.enable')
await send('Performance.enable')

// --- 1. baseline ---
await snapshot('baseline')

// --- 2. DOM census ---
const dom = await evalJs(`(() => {
  const all = document.getElementsByTagName('*');
  const byTag = {};
  for (const el of all) { byTag[el.tagName] = (byTag[el.tagName] || 0) + 1; }
  const top = Object.entries(byTag).sort((a,b) => b[1]-a[1]).slice(0, 15);
  return {
    total: all.length,
    listeners: performance.eventCounts ? Object.fromEntries(performance.eventCounts) : null,
    top,
    nodes: document.querySelectorAll('*').length,
    bodyChildren: document.body ? document.body.children.length : 0,
    reactRoots: Object.keys(document.querySelectorAll('[data-reactroot]')).length
  };
})()`)
console.log('\n=== DOM ===')
console.log('elements:', dom?.total, ' body children:', dom?.bodyChildren)
console.log('top tags:', (dom?.top ?? []).map(([t, n]) => `${t}:${n}`).join(' '))

// --- 3. heavy globals ---
const globals = await evalJs(`(() => {
  const rows = [];
  for (const k of Object.keys(window)) {
    let v;
    try { v = window[k] } catch { continue }
    if (v == null) continue;
    const t = typeof v;
    if (t !== 'object' && t !== 'function') continue;
    let len = null;
    try {
      if (Array.isArray(v)) len = v.length;
      else if (ArrayBuffer.isView(v)) len = v.byteLength;
      else if (v instanceof Map) len = v.size;
      else if (v instanceof Set) len = v.size;
    } catch {}
    if (len != null && len > 1000) rows.push([k, t, len]);
  }
  return rows;
})()`)
console.log('\n=== big globals ===')
console.log(globals?.length ? globals.map((r) => r.join(':')).join('\n') : '(none)')

// --- 4. heap sampling profile: top classes by self size ---
await send('HeapProfiler.startSampling', { samplingInterval: 32768 })
await new Promise((r) => setTimeout(r, 200))
const prof = await send('HeapProfiler.stopSampling')

function walk(node, depthKey) {
  const self = node.selfSize ?? 0
  const name = node.callFrame?.functionName || '(anonymous)'
  const url = node.callFrame?.url || ''
  const line = node.callFrame?.lineNumber ?? -1
  const key = `${name}@${url}:${line}`
  const acc = { key, name, url, line, self }
  const kids = (node.children ?? []).map((c) => walk(c, depthKey))
  return { acc, kids }
}

const flat = new Map()
function collect(n) {
  const { acc, kids } = walk(n)
  if (acc.self > 0) {
    const prev = flat.get(acc.key) ?? { ...acc, self: 0 }
    prev.self += acc.self
    flat.set(acc.key, prev)
  }
  for (const k of kids) collect(k)
}
for (const s of prof.profile?.samples ?? []) collect(s)

const top = [...flat.values()].sort((a, b) => b.self - a.self).slice(0, 25)
console.log('\n=== top allocation sites (self size) ===')
for (const t of top) {
  console.log(`${(t.self / 1048576).toFixed(2).padStart(8)} MB  ${t.name}  ${t.url}:${t.line}`)
}

const metrics = await send('Performance.getMetrics')
console.log('\n=== performance metrics ===')
for (const m of metrics.metrics) {
  if (/Heap|Node|Document|Layout|Listener/i.test(m.name)) console.log(`${m.name} = ${m.value}`)
}

if (outFile) {
  writeFileSync(outFile, JSON.stringify({ dom, globals, top, metrics: metrics.metrics }, null, 2))
  console.log('\nwritten:', outFile)
}

ws.close()
