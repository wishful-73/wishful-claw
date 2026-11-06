/*
 * V8 堆快照 diff：切换会话涨的 1.7 MB/次，到底有没有被 JS 对象持有？
 *
 * 结论意义：
 *   若快照 diff 显示某个构造器对象数线性增长 ⇒ 是 JS 引用泄漏，直接去代码里找持有者。
 *   若快照 diff 几乎无差异，而 Private 却涨了几十 MB ⇒ 内存不在 JS 堆，
 *   是 native 侧（PartitionAlloc / Blink 内部缓存）分配且不被 JS 引用，
 *   此时改 React 代码无效，只能控制 renderer 生命周期或减少结构差异。
 *
 * 实现：CDP 的 HeapProfiler.takeHeapSnapshot 会通过
 *   HeapProfiler.addHeapSnapshotChunk 事件分片推送整份快照 JSON。
 * 按 node_fields 里的 type/name/self_size 三个位置解析，按构造器名聚合
 * 对象数与 self_size，两次快照相减。
 *
 * 注意：takeHeapSnapshot 本身会触发一次全量 GC，两次快照口径一致，相减有效。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 15)
const fs = await import('node:fs')

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 })
let seq = 0
const waits = new Map()
let chunks = null
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.method === 'HeapProfiler.addHeapSnapshotChunk' && chunks) {
    chunks.push(m.params.chunk)
    return
  }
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

const { execFileSync } = await import('node:child_process')
const priv = () =>
  Number(
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID}; "$([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
      { encoding: 'utf8' }
    ).trim()
  )

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails)
    return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 200)
  return r.result?.result?.value
}
const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 700))
}

await send('HeapProfiler.enable')

async function snapshot(tag) {
  const buffer = []
  chunks = buffer
  const t0 = Date.now()
  await send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false })
  chunks = null
  const raw = buffer.join('')
  console.log(`  快照 ${tag}: ${(raw.length / 1048576).toFixed(1)} MB JSON，${((Date.now() - t0) / 1000).toFixed(1)}s`)
  const snap = JSON.parse(raw)
  const meta = snap.snapshot.meta
  const nf = meta.node_fields
  const iType = nf.indexOf('type')
  const iName = nf.indexOf('name')
  const iSize = nf.indexOf('self_size')
  const stride = nf.length
  const types = meta.node_types[0]
  const strings = snap.strings
  const nodes = snap.nodes

  const byName = new Map()
  const byType = new Map()
  for (let i = 0; i < nodes.length; i += stride) {
    const t = types[nodes[i + iType]]
    const name = strings[nodes[i + iName]]
    const size = nodes[i + iSize]
    if (!name) continue
    const cur = byName.get(name) ?? { count: 0, size: 0 }
    cur.count += 1
    cur.size += size
    byName.set(name, cur)
    const ct = byType.get(t) ?? { count: 0, size: 0 }
    ct.count += 1
    ct.size += size
    byType.set(t, ct)
  }
  return { byName, byType, totalNodes: nodes.length / stride }
}

const TITLES = await evaluate(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)
if (!Array.isArray(TITLES) || TITLES.length < 2) {
  console.log('会话不足:', TITLES)
  ws.close()
  process.exit(1)
}
const clickTitle = (t) =>
  evaluate(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click(); return 'ok'
  })()`)

console.log(`互切 "${TITLES[0]}" ⇄ "${TITLES[1]}"｜${N} 次`)
await gc()
const p0 = priv()
const A = await snapshot('A')

for (let i = 0; i < N; i += 1) {
  await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  await new Promise((r) => setTimeout(r, 750))
  await gc()
}

const p1 = priv()
const B = await snapshot('B')

console.log('')
console.log(`Private ${p0} → ${p1} MB（+${(p1 - p0).toFixed(1)}）`)
console.log(`V8 堆对象总数 ${A.totalNodes} → ${B.totalNodes}（${B.totalNodes - A.totalNodes >= 0 ? '+' : ''}${B.totalNodes - A.totalNodes}）`)
const jsa = [...A.byType.values()].reduce((s, v) => s + v.size, 0)
const jsb = [...B.byType.values()].reduce((s, v) => s + v.size, 0)
console.log(`V8 堆 self_size 合计 ${(jsa / 1048576).toFixed(1)} → ${(jsb / 1048576).toFixed(1)} MB`)
console.log('')

console.log('=== 按类型 ===')
for (const t of [...new Set([...A.byType.keys(), ...B.byType.keys()])]) {
  const a = A.byType.get(t) ?? { count: 0, size: 0 }
  const b = B.byType.get(t) ?? { count: 0, size: 0 }
  const dc = b.count - a.count
  const ds = b.size - a.size
  if (Math.abs(dc) < 20 && Math.abs(ds) < 262144) continue
  console.log(`${t.padEnd(22)} 数量 ${String(dc).padStart(8)}  self_size ${(ds / 1048576).toFixed(2).padStart(8)} MB`)
}

console.log('')
console.log('=== self_size 增长最多的 25 个构造器 ===')
const names = new Set([...A.byName.keys(), ...B.byName.keys()])
const rows = []
for (const n of names) {
  const a = A.byName.get(n) ?? { count: 0, size: 0 }
  const b = B.byName.get(n) ?? { count: 0, size: 0 }
  rows.push({ n, dc: b.count - a.count, ds: b.size - a.size })
}
rows.sort((x, y) => y.ds - x.ds)
for (const r of rows.slice(0, 25)) {
  if (Math.abs(r.ds) < 65536 && Math.abs(r.dc) < 5) continue
  console.log(`${(r.ds / 1048576).toFixed(2).padStart(8)} MB  数量 ${String(r.dc).padStart(7)}   ${r.n.slice(0, 60)}`)
}

console.log('')
const totalDs = jsb - jsa
const perCall = totalDs / N
if (totalDs < 3 * 1048576) {
  console.log(`→ V8 堆只涨 ${(totalDs / 1048576).toFixed(1)} MB，而 Private 涨 ${(p1 - p0).toFixed(1)} MB。`)
  console.log('  **泄漏不在 JS 堆**：没有 JS 对象持有这些内存。')
  console.log('  方向：native 侧（PartitionAlloc / Blink 内部缓存），改 React 代码无效。')
} else {
  console.log(`→ V8 堆涨 ${(totalDs / 1048576).toFixed(1)} MB（${perCall.toFixed(0)} KB/次），见上表持有者。`)
}
ws.close()
