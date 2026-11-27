// 定位到具体 IPC 通道：用小载荷 vs 大载荷做对照。
//
// 已确认（不要重复）：
//   - 每次真实切会话漏 1.90MB 原生内存，与 CDP 无关（cdp-free-test，117 次点击无调试通道）
//   - 纯 DOM 建删（可见区、可滚动、光栅化）不漏
//   - ipc 调 db/sessions-list（小载荷）不漏
//
// 本轮假设：切会话时 renderer 调 db/messages-list 拿**整个会话的全部消息**，
//   MessagePack 走 base64（内存报告里记过 toBase64 是 O(n²)），
//   大 payload 的 ArrayBuffer 属于 V8 external memory —— 不计入 usedJSHeapSize，
//   但计入进程 Private。若这条通道一次切换泄漏量能对上 1.9MB 量级，根因就锁定了。
//
// 对照设计（同一进程、同一会话，只改**载荷大小**）：
//   small  db/sessions-list         返回几条会话（~KB 级）
//   large  db/messages-list         返回该会话全部消息（可能 MB 级）
//
// 用法: node ipc-payload-test.mjs [--port 9334] [--mode small|large] [--rounds 12]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'small')
const rounds = Number(argOf('--rounds', '12'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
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
    setTimeout(() => reject(new Error('timeout ' + method)), 60000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 200))
  return r.result.value
}

// 通过应用自己的模块图拿 store / ipcClient，避免手搓 MessagePack
const BOOT = `(async () => {
  const ipc = await import(/* @vite-ignore */ '/src/lib/ipc/ipc-client.ts')
  window.__ipc = ipc.ipcClient
  return 'ok'
})()`
console.log(await evalJs(BOOT).then((v) => '模块加载：' + v).catch((e) => '模块加载失败：' + e.message))

// 取一个真实 sessionId
const sid = await evalJs(`(async () => {
  const rows = await window.__ipc.invoke('db/sessions-list', {})
  const list = Array.isArray(rows) ? rows : (rows?.sessions ?? [])
  return list.length ? (list[0].id ?? list[0].sessionId ?? null) : null
})()`)
console.log('目标 sessionId：' + sid)

const ACTIONS = {
  small: `(async () => {
    const r = await window.__ipc.invoke('db/sessions-list', {})
    return 'ok ' + (Array.isArray(r) ? r.length : '?')
  })()`,
  large: `(async () => {
    const r = await window.__ipc.invoke('db/messages-list', { sessionId: ${JSON.stringify(sid)} })
    const n = Array.isArray(r) ? r.length : -1
    return 'ok msgs=' + n
  })()`
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(`模式 ${mode}，${rounds} 轮\n`)
console.log(pad('轮', 4) + padL('heap', 7) + padL('heapTotal', 11) + padL('Private', 10) + padL('Δ', 7) + '  返回')
console.log('-'.repeat(52))

const series = []
for (let i = 0; i <= rounds; i++) {
  let label = '-'
  if (i > 0) {
    try {
      label = String(await evalJs(ACTIONS[mode])).slice(0, 22)
    } catch (e) {
      label = 'ERR ' + e.message.slice(0, 30)
    }
    await new Promise((r) => setTimeout(r, 600))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))

  const h = JSON.parse(await evalJs(`JSON.stringify({
    used: Math.round(performance.memory.usedJSHeapSize/1048576),
    total: Math.round(performance.memory.totalJSHeapSize/1048576)
  })`))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const priv = r?.privMB ?? 0
  const delta = series.length ? priv - series[series.length - 1].priv : 0
  series.push({ i, priv })
  console.log(pad(i, 4) + padL(h.used, 7) + padL(h.total, 11) + padL(priv, 10) + padL(delta.toFixed(1), 7) + '  ' + label)
}

function slopeOf(vals) {
  const n = vals.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = vals.reduce((a, b) => a + b, 0) / n
  let num = 0, den = 0
  for (let i = 0; i < n; i++) { num += (i - mx) * (vals[i] - my); den += (i - mx) ** 2 }
  return den ? num / den : 0
}
const half = series.slice(Math.floor(series.length / 2))
const s = slopeOf(half.map((p) => p.priv))
console.log(`\n[${mode}] 斜率 ${s.toFixed(2)} MB/轮  ⇒ ${Math.abs(s) > 0.8 ? '⚠️ 漏' : '✅ 不漏'}`)
ws.close()
