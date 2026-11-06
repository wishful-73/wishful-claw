/*
 * 补齐最后一个缺口：**大载荷** IPC 的斜率。
 *
 * 为什么这是关键 —— 之前所有「IPC 不漏」的结论都建立在**小载荷**上：
 *   ipc-percall-test 的 messages-list 段特意挑了一个 <300 KB 的会话，测出 -0.006 MB/次。
 *   而 worker 日志实测过一次 db/messages-list 返回 **53,991,193 字节**（requestBytes 只有 71）。
 *
 * payload-correlation 那轮本想测重会话，但侧栏只渲染 4 个会话，而 db/sessions-list 返回 10 个，
 * 重的那个根本不在 DOM 里 → clickByTitle 全部 miss，脚本没检查返回值，
 * 于是「重会话 -0.042 MB/次」是**假数据**。这个坑必须记。
 *
 * 现在绕开侧栏，直接用 workerRequest 反复取同一份大载荷：
 *   段 ① 小载荷会话（<300 KB）—— 对照
 *   段 ② 大载荷会话（~50 MB）—— 真正的嫌疑
 *
 * 并同时拆开看：
 *   - Private 斜率        进程真占
 *   - backingStorageSize   ArrayBuffer 后备（atob / new Uint8Array 的产物）
 *   - usedSize            V8 普通堆（base64 字符串属这里）
 *   - 单次耗时             判断是不是在「慢慢磨」
 *
 * ② 明显大于 ① ⇒ 按字节计费，且在大载荷的传输/解码路径上（shim revive、base64、MessagePack）。
 * ② ≈ ① ≈ 0 ⇒ React 渲染路径，IPC 彻底无罪。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 15)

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
  if (r.result?.exceptionDetails)
    return { error: (r.result.exceptionDetails.exception?.description ?? '').slice(0, 200) }
  return { value: r.result?.result?.value }
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 700))
}

const heap = async () => {
  const r = await send('Runtime.getHeapUsage')
  return {
    used: Math.round((r.result.usedSize ?? 0) / 1048576),
    backing: Math.round((r.result.backingStorageSize ?? 0) / 1048576)
  }
}

function regress(ys) {
  const n = ys.length
  if (n < 2) return { slope: 0, r2: 0, sd: 0 }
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

// ── 挑出最小与最大的会话 ──
console.log('扫描各会话载荷大小…')
const scan = await evaluate(`(async () => {
  const r = await window.api.workerRequest('db/sessions-list', {})
  const arr = Array.isArray(r) ? r : (r && (r.sessions || r.items)) || []
  const out = []
  for (const s of arr.slice(0, 12)) {
    const msgs = await window.api.workerRequest('db/messages-list', { sessionId: s.id })
    const rows = Array.isArray(msgs) ? msgs : []
    let chars = 0
    for (const row of rows) {
      for (const v of Object.values(row)) {
        if (typeof v === 'string') chars += v.length
        else if (v && typeof v === 'object') chars += JSON.stringify(v).length
      }
    }
    out.push({ id: s.id, title: (s.title || '').slice(0, 18), rows: rows.length, mb: Math.round((chars / 1048576) * 10) / 10 })
  }
  return out
})()`)

if (scan.error || !Array.isArray(scan.value)) {
  console.log('扫描失败:', scan.error ?? 'no data')
  ws.close()
  process.exit(1)
}

const all = scan.value.filter((s) => s.rows > 0)
for (const s of all) console.log(`  ${String(s.mb).padStart(6)} MB  ${String(s.rows).padStart(4)} 行  ${s.title}`)
console.log('')

if (all.length < 2) {
  console.log('会话不足')
  ws.close()
  process.exit(1)
}

const sorted = [...all].sort((a, b) => a.mb - b.mb)
const small = sorted[0]
const big = sorted[sorted.length - 1]
console.log(`小载荷: ${small.mb} MB (${small.title})`)
console.log(`大载荷: ${big.mb} MB (${big.title})`)
console.log(`renderer ${PID}｜每段 ${N} 次`)
console.log('')

async function segment(label, sessionId, loadMb) {
  await gc()
  await new Promise((r) => setTimeout(r, 600))
  const s0 = mem()
  const h0 = await heap()
  const privSeries = [s0.priv]
  const backingSeries = [h0.backing]
  const usedSeries = [h0.used]
  const times = []

  for (let i = 0; i < N; i += 1) {
    const t = Date.now()
    const r = await evaluate(
      `(async () => { const r = await window.api.workerRequest('db/messages-list', { sessionId: ${JSON.stringify(sessionId)} }); return Array.isArray(r) ? r.length : 0 })()`
    )
    times.push(Date.now() - t)
    if (r.error) {
      console.log(`  第 ${i + 1} 次失败: ${r.error}`)
      break
    }
    await gc()
    const m = mem()
    const h = await heap()
    privSeries.push(m.priv)
    backingSeries.push(h.backing)
    usedSeries.push(h.used)
  }

  const gp = regress(privSeries)
  const gb = regress(backingSeries)
  const gu = regress(usedSeries)
  const avgMs = Math.round(times.reduce((a, b) => a + b, 0) / Math.max(times.length, 1))
  console.log(
    `${label.padEnd(24)} 载荷 ${String(loadMb).padStart(5)} MB  ` +
      `Private ${String(gp.slope.toFixed(3)).padStart(8)} MB/次 (R²${gp.r2.toFixed(2)})  ` +
      `backing ${gb.slope.toFixed(3)}  used ${gu.slope.toFixed(3)}  ${avgMs} ms/次`
  )
  return { gp, gb, gu, loadMb }
}

const a = await segment('① 小载荷', small.id, small.mb)
const b = await segment('② 大载荷', big.id, big.mb)

console.log('')
console.log('=== 判决 ===')
console.log(`小载荷 ${a.loadMb} MB → ${a.gp.slope.toFixed(3)} MB/次（R² ${a.gp.r2.toFixed(2)}）`)
console.log(`大载荷 ${b.loadMb} MB → ${b.gp.slope.toFixed(3)} MB/次（R² ${b.gp.r2.toFixed(2)}）`)
console.log('')
const sig = (r) => r.gp.r2 > 0.5 && Math.abs(r.gp.slope) > 0.15
if (sig(b) && !sig(a)) {
  console.log('→ 只有大载荷漏 ⇒ **按字节计费**。查 shim 的 base64/revive 与 Tauri IPC 大消息路径。')
} else if (sig(b) && sig(a)) {
  console.log('→ 两者都漏，大载荷更凶 ⇒ 固定开销 + 字节开销叠加。')
} else if (!sig(b) && !sig(a)) {
  console.log('→ 都不漏 ⇒ IPC 彻底无罪（含大载荷）。1.4 MB/次 只能在 React 渲染路径。')
} else {
  console.log('→ 只有小载荷「漏」，数值太小，按噪声处理。')
}
ws.close()
