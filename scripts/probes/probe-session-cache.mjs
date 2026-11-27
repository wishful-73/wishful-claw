// T-039/T-040 verification probe: call worker/session-cache through the real renderer.
// Usage: node probe-session-cache.mjs [port]
import WebSocket from 'ws'

const port = process.argv[2] ?? '9445'
const listUrl = `http://127.0.0.1:${port}/json/list`

const targets = await (await fetch(listUrl)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error('no page target')
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString())
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
  }
})

function send(method, params = {}) {
  const myId = ++id
  return new Promise((resolve, reject) => {
    pending.set(myId, { resolve, reject })
    ws.send(JSON.stringify({ id: myId, method, params }))
  })
}

await new Promise((resolve, reject) => {
  ws.on('open', resolve)
  ws.on('error', reject)
})

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? 'eval failed')
  }
  return res.result.value
}

const out = await evaluate(`(async () => {
  const r = await window.api.invoke('worker/session-cache', {})
  return JSON.stringify(r)
})()`)

console.log('worker/session-cache ->')
try {
  console.log(JSON.stringify(JSON.parse(out), null, 2))
} catch {
  console.log(out)
}

ws.close()
