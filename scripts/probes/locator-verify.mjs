// T-090 验证：db/messages-list-locator 修复后是否真的返回行，且载荷是否被压下来。
//
// 修复前：SELECT 缺 meta/usage 两列 → MapMessage 的 GetOrdinal 抛 → 空 catch 静默 → 恒 0 行。
// 修复后：显式构造 MessageRow，meta 换成 instr 判出的三个标记位精简 JSON。
//
// 用法: node locator-verify.mjs [--port 9334]
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
if (!page) { console.error('no page'); process.exit(2) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 400))
  return r.result.value
}

const boot = await evalJs(`(async () => {
  const m = await import(/* @vite-ignore */ '/src/lib/ipc/messagepack-ipc-client.ts')
  window.__invokeMPB = m.invokeMessagePackBinary
  window.__locCh = 'db:messages:list-locator:msgpack'
  return 'ok'
})()`)
console.log('引导：' + boot)

const report = await evalJs(`(async () => {
  const ipc = (await import(/* @vite-ignore */ '/src/lib/ipc/ipc-client.ts')).ipcClient
  const rows = await ipc.invoke('db/sessions-list', {})
  const list = Array.isArray(rows) ? rows : (rows?.sessions ?? [])
  const out = []
  for (const s of list.slice(0, 10)) {
    const id = s.id ?? s.sessionId
    if (!id) continue
    let n = -1, bytes = 0, err = null, flagged = 0, sampleMeta = null
    try {
      const r = await window.__invokeMPB(window.__locCh, id)
      if (Array.isArray(r)) {
        n = r.length
        bytes = JSON.stringify(r).length
        for (const row of r) {
          if (row.meta) { flagged++; if (!sampleMeta) sampleMeta = row.meta }
        }
      } else {
        err = 'not-array: ' + JSON.stringify(r)?.slice(0, 120)
      }
    } catch (e) { err = String(e.message).slice(0, 160) }
    out.push({ id: String(id).slice(0, 12), title: String(s.title ?? '').slice(0, 18), n, kb: +(bytes / 1024).toFixed(1), flagged, sampleMeta, err })
  }
  return out
})()`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
console.log('\n' + pad('session', 14) + pad('title', 20) + padL('rows', 6) + padL('KB', 10) + padL('flagged', 9) + '  sampleMeta / error')
console.log('-'.repeat(96))
let totalRows = 0
let totalKb = 0
for (const r of report) {
  totalRows += Math.max(0, r.n)
  totalKb += r.kb
  console.log(
    pad(r.id, 14) + pad(r.title, 20) + padL(r.n, 6) + padL(r.kb, 10) + padL(r.flagged, 9) +
    '  ' + (r.err ?? r.sampleMeta ?? '-')
  )
}
console.log('-'.repeat(96))
console.log(`合计 ${totalRows} 行 / ${(totalKb / 1024).toFixed(2)} MB`)
console.log(totalRows > 0 ? '\n✅ locator 有数据了' : '\n❌ locator 仍然 0 行 —— 修复未生效')
ws.close()
