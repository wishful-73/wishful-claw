/*
 * Clean A/B measurement of the full-session load path.
 *
 * Forces GC before and after each step so we measure live objects only.
 * This is the difference between "temporary garbage" and "held by a store".
 *
 * Usage: node scripts/probes/measure-load.mjs <port> <sessionId>
 */

import WebSocket from 'ws'

const PORT = Number(process.argv[2] ?? 9445)
const SID = process.argv[3] ?? '4n_xBR24HcNwwkcAcl4u1'
const MB = (n) => +(n / 1048576).toFixed(1)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function targets() {
  return (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
}

function open(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url)
    ws.on('open', () => res(ws))
    ws.on('error', rej)
  })
}

let id = 0
function send(ws, method, params = {}) {
  const cur = ++id
  return new Promise((res, rej) => {
    const on = (raw) => {
      let m
      try {
        m = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (m.id !== cur) return
      ws.off('message', on)
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)
    }
    ws.on('message', on)
    ws.send(JSON.stringify({ id: cur, method, params }))
  })
}

async function evalJs(ws, expression) {
  const r = await send(ws, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result.value
}

async function gcHeap(ws) {
  await send(ws, 'HeapProfiler.collectGarbage')
  await sleep(1500)
  return evalJs(ws, 'performance.memory.usedJSHeapSize')
}

async function main() {
  const page = (await targets()).find((t) => t.type === 'page')
  const ws = await open(page.webSocketDebuggerUrl)
  await send(ws, 'Runtime.enable')
  await send(ws, 'HeapProfiler.enable')

  const base = await gcHeap(ws)
  console.log(`baseline (after GC)      : ${MB(base)} MB`)

  // ── step 1: raw fetch, held in a global so it cannot be collected ──
  await evalJs(
    ws,
    `window.__probe = await window.api.workerRequest('db/messages-list', { sessionId: '${SID}' }); true`
  )
  const afterFetch = await gcHeap(ws)
  const info = await evalJs(
    ws,
    `({ n: window.__probe.length,
        metaMB: +(window.__probe.reduce((s,r)=>s+((r.meta||'').length),0)/1048576).toFixed(1),
        contentMB: +(window.__probe.reduce((s,r)=>s+((r.content||'').length),0)/1048576).toFixed(1) })`
  )
  console.log(`rows                     : ${info.n}`)
  console.log(`meta chars               : ${info.metaMB} MB`)
  console.log(`content chars            : ${info.contentMB} MB`)
  console.log(`after fetch (held)       : ${MB(afterFetch)} MB   (+${MB(afterFetch - base)})`)
  console.log(`  -> amplification       : ${((afterFetch - base) / 1048576 / (info.metaMB + info.contentMB)).toFixed(2)}x of wire chars`)

  // ── step 2: JSON.parse every meta, held in another global ──
  await evalJs(ws, `window.__parsed = window.__probe.map(r => { try { return JSON.parse(r.meta) } catch { return null } }); true`)
  const afterParse = await gcHeap(ws)
  console.log(`after JSON.parse (held)  : ${MB(afterParse)} MB   (+${MB(afterParse - afterFetch)})`)

  // ── cleanup ──
  await evalJs(ws, `delete window.__probe; delete window.__parsed; true`)
  const final = await gcHeap(ws)
  console.log(`after release (GC)       : ${MB(final)} MB   (back to baseline? ${Math.abs(final - base) < 5 ? 'YES' : 'NO'})`)

  ws.close()
}

main().catch((e) => {
  console.error('ERR', e.message)
  process.exit(1)
})
