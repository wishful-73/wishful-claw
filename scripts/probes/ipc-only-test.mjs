/*
 * 纯 IPC 测试：只调 db/messages-list，完全不碰 React。
 *
 * 已知（干净 renderer 14452，每轮 GC）：
 *   纯点击同会话        -0.005 MB/次
 *   换内容切换          +1.09~1.71 MB/次
 *   关掉 CSS 特效        斜率不变（1.52 vs 1.64）
 *   消息区 display:none  斜率只降 18%（1.225 vs 1.500）
 *   而且 k1(3130 节点) 与 k3(1094 节点) 斜率相同 → 与 DOM 量无关
 *
 * 这几条把「DOM 构建 / 布局 / 绘制 / CSS 特效」全排掉了。剩下的公共项是
 * 每次切换都要走的那条 IPC：`db/messages-list`，参数 { sessionId }，
 * 返回**全量 SELECT ***。§5.12 记载过它没有 LIMIT。
 *
 * 本测试绕开所有 React：直接用 window.api 调同一条 channel，把会话轮着换。
 * 若斜率出现，坐实 IPC 侧；若斜率为 0，问题在 React 状态层。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const ROUNDS = Number(process.argv[3] ?? 20)
const METHOD = process.argv[4] ?? 'db/messages-list'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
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
const mem = () =>
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID};"$([math]::Round($p.WorkingSet64/1MB,1)) $([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
    { encoding: 'utf8' }
  )
    .trim()
    .split(/\s+/)
    .map(Number)

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails)
    return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text).slice(0, 300)
  return r.result?.result?.value
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 750))
}

const heap = async () => {
  const r = await send('Runtime.getHeapUsage')
  return {
    used: Math.round(r.result.usedSize / 1048576),
    backing: Math.round(r.result.backingStorageSize / 1048576)
  }
}

// 1) 先拿到会话 id 列表（走真实的 store 状态）
const ids = await evaluate(`(async () => {
  const store = window.__chatStore || null
  if (!store) return 'no-store'
  const s = store.getState()
  const list = s.sessions || s.sessionList || []
  return list.map(x => x.id).filter(Boolean)
})()`)
console.log('会话 id 探测:', typeof ids === 'string' ? ids : `${ids.length} 个`)

// 走不通就用侧栏点击拿到「当前会话 id」的另一种方式：直接问 worker
let sessionIds = Array.isArray(ids) ? ids : []
if (!sessionIds.length) {
  const probe = await evaluate(`(async () => {
    const r = await window.api.workerRequest('db/sessions-list', {})
    const arr = Array.isArray(r) ? r : (r && (r.sessions || r.items)) || []
    return arr.slice(0, 8).map(s => s.id)
  })()`)
  console.log('worker 探测:', typeof probe === 'string' ? probe : `${probe.length} 个`)
  if (Array.isArray(probe)) sessionIds = probe
}

if (!sessionIds.length) {
  console.log('拿不到会话 id，退出')
  ws.close()
  process.exit(1)
}

console.log(`方法 ${METHOD}｜${sessionIds.length} 个会话轮换｜${ROUNDS} 轮｜每轮 GC`)
console.log('')

await gc()
await new Promise((r) => setTimeout(r, 500))
const before = mem()
const h0 = await heap()
console.log(`起点: WS=${before[0]} Private=${before[1]} MB｜used=${h0.used} backing=${h0.backing}`)
console.log('')

const rows = []
for (let i = 0; i < ROUNDS; i += 1) {
  const sid = sessionIds[i % sessionIds.length]
  const res = await evaluate(`(async () => {
    try {
      const r = await window.api.workerRequest(${JSON.stringify(METHOD)}, { sessionId: ${JSON.stringify(sid)} })
      const n = Array.isArray(r) ? r.length : (r && r.messages ? r.messages.length : -1)
      return 'ok:' + n
    } catch (e) { return 'err:' + (e && e.message ? e.message.slice(0, 60) : e) }
  })()`)
  await new Promise((r) => setTimeout(r, 120))
  await gc()
  const m = mem()
  const h = await heap()
  rows.push({ i, res, ws: m[0], priv: m[1], used: h.used, backing: h.backing })
  if (i % 2 === 0 || i === ROUNDS - 1) {
    console.log(
      `  ${String(i + 1).padStart(3)} ${String(res).padEnd(10)} WS=${String(m[0]).padStart(6)} Private=${String(m[1]).padStart(6)} used=${String(h.used).padStart(3)} backing=${h.backing}`
    )
  }
}

const last = rows[rows.length - 1]
const dPriv = last.priv - before[1]
console.log('')
console.log(`净增: WS ${(last.ws - before[0]).toFixed(1)}  Private ${dPriv.toFixed(1)}  used ${last.used - h0.used}  backing ${last.backing - h0.backing} MB`)
console.log(`每次 ${(dPriv / ROUNDS).toFixed(3)} MB`)
console.log('')
if (dPriv / ROUNDS > 0.4) {
  console.log(`→ IPC(${METHOD}) 自身就漏。往 shim / Rust bridge / MessagePack 解码查。`)
} else {
  console.log(`→ IPC(${METHOD}) 不漏，问题在 React 状态层或消息对象驻留。`)
}
ws.close()
