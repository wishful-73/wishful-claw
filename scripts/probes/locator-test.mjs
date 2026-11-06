// T-089 定向：测 db/messages-list-locator 这条「第二份全量内容」通道。
//
// 为什么盯它：
//   useMessageListData.ts:285-327 的 useEffect（依赖 activeSessionId + 会话消息数）
//   每次切会话都会 invokeMessagePackBinary(DB_MESSAGES_LIST_LOCATOR_MSGPACK_CHANNEL, sessionId)
//   → 壳 bridge.rs:91 映射 db:messages:list-locator → worker db/messages-list-locator
//   → DbMessageToolsQueries.cs:64 的 SQL：
//       SELECT id, session_id, role, content, created_at, updated_at, sort_order
//       FROM messages WHERE session_id = @sid ORDER BY sort_order ASC
//     ⇒ **无 LIMIT，带完整 content**，即「整个会话的全部正文」再来一遍。
//
//   而已知的 db/messages-list 单次响应已是 53.9MB（日志 responseBytes=53991193）。
//   若 locator 也是同量级，那么每次切会话实际拉了两份全量正文。
//
// 本实验只调这条通道，完全不碰 DOM/store，看是否线性涨。
//
// 对照：big-payload-test 已证 db/messages-list（ipcClient.invoke）0.02MB/次 无罪。
//
// 用法: node locator-test.mjs [--rounds 10]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const rounds = Number(argOf('--rounds', '10'))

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
    setTimeout(() => reject(new Error('timeout ' + method)), 180000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

// 走应用真实的模块图，拿 invokeMessagePackBinary 与通道常量
const boot = await evalJs(`(async () => {
  const m = await import(/* @vite-ignore */ '/src/lib/ipc/messagepack-ipc-client.ts')
  window.__invokeMPB = m.invokeMessagePackBinary
  const b = await import(/* @vite-ignore */ '/src/../../src/shared/messagepack/binary-ipc.ts').catch(() => null)
  window.__locCh = b?.DB_MESSAGES_LIST_LOCATOR_MSGPACK_CHANNEL ?? null
  return 'ok locCh=' + window.__locCh
})()`).catch((e) => 'boot失败: ' + e.message)
console.log('引导：' + boot)

if (!(await evalJs('window.__locCh'))) {
  // 兜底：直接写死常量（binary-ipc.ts:22）
  await evalJs(`window.__locCh = 'db:messages:list-locator:msgpack'`)
  console.log('兜底通道名：' + await evalJs('window.__locCh'))
}

// 找最大会话
const sid = await evalJs(`(async () => {
  const ipc = (await import(/* @vite-ignore */ '/src/lib/ipc/ipc-client.ts')).ipcClient
  const rows = await ipc.invoke('db/sessions-list', {})
  const list = Array.isArray(rows) ? rows : (rows?.sessions ?? [])
  let best = null
  for (const s of list.slice(0, 12)) {
    const id = s.id ?? s.sessionId
    if (!id) continue
    try {
      const r = await window.__invokeMPB(window.__locCh, id)
      const n = Array.isArray(r) ? r.length : 0
      const bytes = JSON.stringify(r ?? []).length
      if (!best || bytes > best.bytes) best = { id, n, bytes }
    } catch (e) {}
  }
  return best
})()`)

if (!sid) { console.error('拿不到 locator 会话'); process.exit(3) }
console.log(`最大会话 ${sid.id}：locator 行 ${sid.n}，约 ${(sid.bytes / 1048576).toFixed(2)} MB JSON\n`)

const CALL = `(async () => {
  const r = await window.__invokeMPB(window.__locCh, ${JSON.stringify(sid.id)})
  return Array.isArray(r) ? r.length : -1
})()`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(pad('轮', 4) + padL('heap', 7) + padL('backing', 9) + padL('embedder', 10) + padL('renderer', 10) + padL('Δ', 8) + padL('gpu', 8))
console.log('-'.repeat(56))

const series = []
for (let i = 0; i <= rounds; i++) {
  let got = '-'
  if (i > 0) {
    try { got = String(await evalJs(CALL)) } catch (e) { got = 'ERR ' + e.message.slice(0, 24) }
    await new Promise((r) => setTimeout(r, 900))
  }
  await send('HeapProfiler.collectGarbage').catch(() => {})
  await new Promise((r) => setTimeout(r, 900))

  let backing = -1, embedder = -1
  try {
    const h = await send('Runtime.getHeapUsage')
    backing = (h.backingStorageSize ?? 0) / 1048576
    embedder = (h.embedderHeapUsedSize ?? 0) / 1048576
  } catch {}
  const heap = await evalJs('Math.round(performance.memory.usedJSHeapSize/1048576)')
  const tree = sampleTree(0)
  const priv = tree.rows.find((x) => x.role === 'renderer')?.privMB ?? 0
  const gpu = tree.rows.find((x) => x.role === 'gpu')?.privMB ?? 0
  const prev = series[series.length - 1]
  series.push({ priv, gpu })
  console.log(
    pad(i, 4) + padL(heap, 7) + padL(backing >= 0 ? backing.toFixed(2) : '-', 9) +
    padL(embedder >= 0 ? embedder.toFixed(1) : '-', 10) +
    padL(priv.toFixed(1), 10) + padL(prev ? (priv - prev.priv).toFixed(2) : '-', 8) + padL(gpu.toFixed(1), 8) +
    '  rows=' + got
  )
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
const total = series[series.length - 1].priv - series[0].priv
console.log(`\n[locator] 总增 ${total.toFixed(1)} MB / ${rounds} 次 = ${(total / rounds).toFixed(2)} MB/次`)
console.log(`          半段斜率 ${s.toFixed(2)} MB/次`)
console.log(`          ⇒ ${s > 0.5 ? '⚠️ locator 通道自己是泄漏源' : '✅ locator 数据链路无罪，问题在渲染/持有'}`)
ws.close()
