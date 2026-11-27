/*
 * Find who is holding big strings in the renderer heap.
 *
 * Uses CDP HeapProfiler.takeHeapSnapshot and aggregates retained string bytes by
 * the immediate owner object's constructor name + a coarse content signature.
 *
 * Usage: node scripts/probes/heap-strings.mjs <port> [minKB]
 */

import WebSocket from 'ws'

const PORT = Number(process.argv[2] ?? 9445)
const MIN_KB = Number(process.argv[3] ?? 64)

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`)
  return res.json()
}

function open(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { maxPayload: 512 * 1024 * 1024 })
    ws.on('open', () => resolve(ws))
    ws.on('error', reject)
  })
}

let msgId = 0
function send(ws, method, params = {}) {
  const id = ++msgId
  return new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      let m
      try {
        m = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (m.id !== id) return
      ws.off('message', onMsg)
      if (m.error) reject(new Error(`${method}: ${JSON.stringify(m.error)}`))
      else resolve(m.result)
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function main() {
  const list = await targets()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('no page target')

  const ws = await open(page.webSocketDebuggerUrl)
  await send(ws, 'HeapProfiler.enable')

  console.log('taking heap snapshot...')
  await send(ws, 'HeapProfiler.collectGarbage')

  // Accumulate snapshot chunks.
  const chunks = []
  const onChunk = (raw) => {
    let m
    try {
      m = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (m.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(m.params.chunk)
  }
  ws.on('message', onChunk)

  await new Promise((resolve, reject) => {
    const id = ++msgId
    const onMsg = (raw) => {
      let m
      try {
        m = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (m.id !== id) return
      ws.off('message', onMsg)
      if (m.error) reject(new Error(JSON.stringify(m.error)))
      else resolve()
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'HeapProfiler.takeHeapSnapshot', params: { reportProgress: false } }))
  })

  ws.off('message', onChunk)
  const snap = JSON.parse(chunks.join(''))
  console.log(`snapshot nodes=${snap.snapshot.node_count}  edges=${snap.snapshot.edge_count}`)

  const { snapshot, nodes, strings, edges } = snap
  const meta = snapshot.meta
  const nodeFields = meta.node_fields
  const nodeTypes = meta.node_types[nodeFields.indexOf('type')]
  const S = nodeFields.length
  const E = meta.edge_fields.length
  const eTypes = meta.edge_types[meta.edge_fields.indexOf('type')]
  const eName = meta.edge_fields.indexOf('name_or_index')
  const eTo = meta.edge_fields.indexOf('to_node')

  const nodeCount = nodes.length / S
  const typeOf = (i) => nodeTypes[nodes[i * S + nodeFields.indexOf('type')]]
  const nameOf = (i) => strings[nodes[i * S + nodeFields.indexOf('name')]]

  // Group big strings by their immediate retainer's name.
  const buckets = new Map()
  let totalStringBytes = 0
  let bigCount = 0

  // Build reverse edges: for each node, who points at it (first retainer only).
  const firstRetainer = new Map()
  for (let e = 0; e < edges.length; e += E) {
    const to = edges[e + eTo] / S
    if (!firstRetainer.has(to)) firstRetainer.set(to, e)
  }

  const limit = MIN_KB * 1024
  const samples = []

  for (let i = 0; i < nodeCount; i++) {
    const t = typeOf(i)
    if (t !== 'string' && t !== 'concatenated string' && t !== 'sliced string') continue
    const selfSize = nodes[i * S + nodeFields.indexOf('self_size')]
    totalStringBytes += selfSize
    if (selfSize < limit) continue
    bigCount++
    const e = firstRetainer.get(i)
    let owner = '(root)'
    if (e !== undefined) {
      const from = edges[e] / S
      owner = `${typeOf(from)}:${nameOf(from)}`
    }
    const cur = buckets.get(owner) ?? { bytes: 0, n: 0 }
    cur.bytes += selfSize
    cur.n += 1
    buckets.set(owner, cur)
    if (samples.length < 12) samples.push({ owner, kb: Math.round(selfSize / 1024) })
  }

  console.log(`\nstrings > ${MIN_KB} KB : ${bigCount}`)
  console.log(`all string bytes     : ${(totalStringBytes / 1048576).toFixed(1)} MB`)
  console.log('\n--- big strings grouped by immediate owner ---')
  const rows = [...buckets.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 20)
  for (const [owner, v] of rows) {
    console.log(`${(v.bytes / 1048576).toFixed(2).padStart(9)} MB  n=${String(v.n).padStart(5)}  ${owner}`)
  }
  console.log('\n--- largest individual strings ---')
  for (const s of samples) console.log(`${String(s.kb).padStart(7)} KB  ${s.owner}`)

  ws.close()
}

main().catch((e) => {
  console.error('ERR', e.message)
  process.exit(1)
})
