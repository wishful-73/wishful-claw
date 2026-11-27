/*
 * CDP probe for the Tauri shell renderer.
 *
 * Usage:
 *   node scripts/probes/cdp-probe.mjs <port> <command> [json-args]
 *
 * Commands:
 *   info      heap + DOM + image decode summary        (default)
 *   heap      JS heap only, with forced GC
 *   dom       DOM node / listener census
 *   eval      run arbitrary JS (json-args = expression string)
 *   curve     sample heap N times with GC each round
 *
 * The Tauri shell must be started with WISHFUL_CLAW_CDP_PORT set.
 */

import WebSocket from 'ws'

const PORT = Number(process.argv[2] ?? 9445)
const CMD = process.argv[3] ?? 'info'
const ARG = process.argv[4]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`)
  return res.json()
}

function open(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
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
    setTimeout(() => {
      ws.off('message', onMsg)
      reject(new Error(`${method} timed out`))
    }, 30_000)
  })
}

async function evalJs(ws, expression) {
  const r = await send(ws, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description ?? ''))
  }
  return r.result.value
}

const MB = (n) => `${(n / 1048576).toFixed(1)} MB`

async function main() {
  const list = await targets()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('no page target')
  console.log(`target: ${page.url}`)

  const ws = await open(page.webSocketDebuggerUrl)
  await send(ws, 'Runtime.enable')
  await send(ws, 'HeapProfiler.enable')

  if (CMD === 'eval') {
    if (!ARG) throw new Error('eval needs an expression')
    const v = await evalJs(ws, ARG)
    console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : v)
    ws.close()
    return
  }

  if (CMD === 'curve') {
    const n = Number(ARG ?? 6)
    const rows = []
    for (let i = 0; i < n; i++) {
      await send(ws, 'HeapProfiler.collectGarbage')
      await sleep(1200)
      const m = await evalJs(
        ws,
        `({used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize,
           imgs: performance.getEntriesByType('resource').filter(e=>e.initiatorType==='img').length,
           nodes: document.getElementsByTagName('*').length})`
      )
      rows.push({ round: i, ...m })
      console.log(
        `round ${i}: used=${MB(m.used)}  total=${MB(m.total)}  nodes=${m.nodes}  imgRes=${m.imgs}`
      )
      await sleep(1500)
    }
    ws.close()
    return
  }

  // Always force GC so we measure live objects, not lazy garbage.
  await send(ws, 'HeapProfiler.collectGarbage')
  await sleep(1500)

  const info = await evalJs(
    ws,
    `(() => {
      const imgs = [...document.images]
      const media = performance.getEntriesByType('resource').filter(e => e.initiatorType === 'img')
      return {
        url: location.href,
        heap: {
          used: performance.memory.usedJSHeapSize,
          total: performance.memory.totalJSHeapSize,
          limit: performance.memory.jsHeapSizeLimit
        },
        dom: {
          nodes: document.getElementsByTagName('*').length,
          imgsTotal: imgs.length,
          imgsBroken: imgs.filter(i => !i.complete || i.naturalWidth === 0).length,
          imgDecodedBytes: imgs.reduce((s,i) => s + (i.naturalWidth*i.naturalHeight*4), 0),
          imgDataUrl: imgs.filter(i => i.src.startsWith('data:')).length,
          imgBlob: imgs.filter(i => i.src.startsWith('blob:')).length,
          imgMedia: imgs.filter(i => i.src.startsWith('oc-media:')).length,
          imgHttp: imgs.filter(i => /^https?:/.test(i.src)).length,
          canvases: document.getElementsByTagName('canvas').length,
          svgs: document.getElementsByTagName('svg').length,
          iframes: document.getElementsByTagName('iframe').length,
          webviews: document.getElementsByTagName('webview').length
        },
        resource: {
          imgRequests: media.length,
          imgTransfer: media.reduce((s,e) => s + (e.transferSize||0), 0),
          imgDecodedSize: media.reduce((s,e) => s + (e.decodedBodySize||0), 0)
        },
        sheets: [...document.styleSheets].map(s => {
          try { return s.cssRules.length } catch { return -1 }
        })
      }
    })()`
  )

  console.log('\n--- heap ---')
  console.log(`used  ${MB(info.heap.used)}`)
  console.log(`total ${MB(info.heap.total)}`)
  console.log(`limit ${MB(info.heap.limit)}`)

  console.log('\n--- dom ---')
  for (const [k, v] of Object.entries(info.dom)) console.log(`${k.padEnd(16)} ${v}`)
  const decoded = info.dom.imgDecodedBytes
  console.log(`${'decodedPixels'.padEnd(16)} ${MB(decoded)}   <-- RGBA bitmaps, outside JS heap`)

  console.log('\n--- img resource timing ---')
  console.log(`requests ${info.resource.imgRequests}`)
  console.log(`transfer ${MB(info.resource.imgTransfer)}`)
  console.log(`decoded  ${MB(info.resource.imgDecodedSize)}`)

  console.log('\n--- styleSheets ---')
  console.log(info.sheets.join(', ') || '(none)')

  ws.close()
}

main().catch((e) => {
  console.error('ERR', e.message)
  process.exit(1)
})
