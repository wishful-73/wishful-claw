/*
 * 关键判别：泄漏是按「IPC 调用次数」计费，还是按「数据量」计费？
 *
 * 已确证（干净 renderer，每次 V8 GC，带回归）：
 *   点同一个会话 40 次   斜率 -0.010 MB/次  R²=0.38  → 纯点击免费
 *   两会话互切   40 次   斜率 +1.487 MB/次  R²=0.98  → 真泄漏
 *   四会话循环   40 次   斜率 +1.334 MB/次  R²=0.98
 *   静置 45s 只回落 8%            → 不是惰性 GC
 *   CSS 特效全关                  → 斜率不变
 *   消息区 display:none           → 斜率只降 18%
 *   nodes/listeners/LayoutObjects/backing → 同相位恒定
 *
 * 而纯 IPC 测试（只调 db/messages-list，不碰 React）测到 **0.110 MB/次**——不是零。
 * 一次真实切换会走十几条 channel。若「每条 IPC 固定漏 ~0.1 MB」，
 * 十几条正好 1.4 MB，与实测斜率吻合。
 *
 * 这个假设能同时解释所有现象：
 *   - 与内容大小无关（固定开销）
 *   - display:none / 关特效无效（IPC 照走）
 *   - DOM / Blink 计数器全干净（泄漏在桥接层，不在页面里）
 *
 * 三段对照，每段同一个 channel 重复 40 次：
 *   ① worker/ping            零载荷、零返回体  → 纯往返开销
 *   ② db/sessions-list       小载荷
 *   ③ db/messages-list       大载荷（单次可达 54 MB）
 *
 * ① 也漏 ⇒ 桥接层每次往返固定泄漏，与业务无关。
 * ① 不漏而 ③ 漏 ⇒ 按字节计费，往 shim 的 hydrate/dehydrate 查。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 40)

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
const mem = () => {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID};"$([math]::Round($p.WorkingSet64/1MB,1)) $([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
    { encoding: 'utf8' }
  ).trim()
  const [wsMb, priv] = out.split(/\s+/).map(Number)
  return { ws: wsMb, priv }
}

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return null
  return r.result?.result?.value
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 700))
}

function regress(ys) {
  const n = ys.length
  const xs = ys.map((_, i) => i)
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxy = 0
  let sxx = 0
  for (let i = 0; i < n; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my)
    sxx += (xs[i] - mx) ** 2
  }
  const slope = sxy / sxx
  const intercept = my - slope * mx
  let ssRes = 0
  let ssTot = 0
  for (let i = 0; i < n; i += 1) {
    const pred = intercept + slope * xs[i]
    ssRes += (ys[i] - pred) ** 2
    ssTot += (ys[i] - my) ** 2
  }
  return { slope, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot, sd: Math.sqrt(ssRes / n) }
}

// 取一个「小」会话 id 用于 messages-list（避免每轮搬 50 MB 干扰）
const sid = await evaluate(`(async () => {
  const r = await window.api.workerRequest('db/sessions-list', {})
  const arr = Array.isArray(r) ? r : (r && (r.sessions || r.items)) || []
  for (const s of arr) {
    const msgs = await window.api.workerRequest('db/messages-list', { sessionId: s.id })
    const rows = Array.isArray(msgs) ? msgs : []
    let chars = 0
    for (const row of rows) for (const v of Object.values(row)) if (typeof v === 'string') chars += v.length
    if (rows.length > 0 && chars < 300000) return s.id
  }
  return arr.length ? arr[0].id : null
})()`)
console.log(`小会话 id: ${sid ? String(sid).slice(0, 12) + '…' : '未取到'}`)
console.log(`renderer ${PID}｜每段 ${N} 次｜每次都 V8 GC`)
console.log('')

async function segment(label, expression) {
  await gc()
  await new Promise((r) => setTimeout(r, 600))
  const series = [mem().priv]
  let okCount = 0
  for (let i = 0; i < N; i += 1) {
    const ok = await evaluate(expression)
    if (ok !== null) okCount += 1
    await new Promise((r) => setTimeout(r, 150))
    await gc()
    series.push(mem().priv)
  }
  const g = regress(series)
  console.log(
    `${label.padEnd(32)} ${String(okCount).padStart(3)}/${N} 成功｜斜率 ${String(g.slope.toFixed(4)).padStart(8)} MB/次｜R² ${g.r2.toFixed(2)}｜σ ${g.sd.toFixed(1)} MB`
  )
  return g
}

const a = await segment('① worker/ping（零载荷）', `(async () => { await window.api.ping(); return 1 })()`)
const b = await segment('② db/sessions-list（小载荷）', `(async () => { const r = await window.api.workerRequest('db/sessions-list', {}); return 1 })()`)
const c = await segment(
  '③ db/messages-list（中载荷）',
  `(async () => { const r = await window.api.workerRequest('db/messages-list', { sessionId: ${JSON.stringify(sid)} }); return 1 })()`
)

console.log('')
console.log('=== 判决 ===')
console.log(`① ping          ${a.slope.toFixed(4)} MB/次`)
console.log(`② sessions-list ${b.slope.toFixed(4)} MB/次`)
console.log(`③ messages-list ${c.slope.toFixed(4)} MB/次`)
console.log('')
if (a.slope > 0.05) {
  console.log('→ 零载荷往返也漏 ⇒ **桥接层每次 IPC 固定泄漏**。往 shim / Tauri invoke 查，与业务数据无关。')
  console.log(`   按每次切换 ~13 条 IPC 估算：${(a.slope * 13).toFixed(2)} MB/次，实测斜率 1.4~1.5 MB/次。`)
} else if (c.slope > a.slope * 3) {
  console.log('→ 按字节计费 ⇒ 往 shim 的 hydrate/dehydrate 与 MessagePack 解码查。')
} else {
  console.log('→ IPC 都不是主因，回头看 React 状态层。')
}
ws.close()
