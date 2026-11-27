/*
 * 热机后再测长序列斜率 —— 与修复前的 200 次基线（1.307 MB/次，R²=0.999）对比。
 *
 * 为什么必须先热机：页面重载后每个会话的 db/messages-list 要重新拉一遍
 * （重会话单次 53.99 MB responseBytes），这段开销不该计入「切换成本」。
 *
 * 输出每 20 次一段的斜率，末段/首段比值 < 1 表示有上界。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 120)
const WARM = Number(process.argv[4] ?? 12)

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
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 300)
  return r.result?.result?.value
}
const { execFileSync } = await import('node:child_process')
const priv = () =>
  Number(
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID}; "$([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
      { encoding: 'utf8' }
    ).trim()
  )

function regress(ys) {
  const n = ys.length
  if (n < 2) return { slope: 0, r2: 0 }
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
  const ic = my - slope * mx
  let ssRes = 0
  let ssTot = 0
  for (let i = 0; i < n; i += 1) {
    ssRes += (ys[i] - (ic + slope * xs[i])) ** 2
    ssTot += (ys[i] - my) ** 2
  }
  return { slope, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot }
}

const TITLES = await ev(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)
if (!Array.isArray(TITLES) || TITLES.length < 2) {
  console.log('会话不足:', TITLES)
  ws.close()
  process.exit(1)
}
const clickTitle = (t) =>
  ev(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click(); return 'ok'
  })()`)

console.log(`renderer ${PID}｜热机 ${WARM} 次 + 测量 ${N} 次｜"${TITLES[0]}" ⇄ "${TITLES[1]}"`)

// 热机
for (let i = 0; i < WARM; i += 1) {
  await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  await new Promise((res) => setTimeout(res, 900))
}
await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1200))
console.log(`热机完成，基线 Private ${priv()} MB｜时间线 ${await ev(`performance.getEntries().length`)}`)
console.log('')

const series = [priv()]
const tl = []
let misses = 0
for (let i = 0; i < N; i += 1) {
  const r = await clickTitle(i % 2 === 0 ? TITLES[0] : TITLES[1])
  if (r !== 'ok') misses += 1
  await new Promise((res) => setTimeout(res, 850))
  series.push(priv())
  tl.push(Number(await ev(`performance.getEntries().length`)))
  if ((i + 1) % 20 === 0) {
    const seg = series.slice(i - 19)
    const g = regress(seg)
    console.log(
      `  ${String(i + 1).padStart(3)} 次  Private ${series[series.length - 1]} MB  ` +
        `本段 ${g.slope.toFixed(3)} MB/次  R² ${g.r2.toFixed(2)}  时间线 ${tl[tl.length - 1]}`
    )
  }
}

const gAll = regress(series)
const half = Math.floor(series.length / 2)
const g1 = regress(series.slice(0, half))
const g2 = regress(series.slice(half))
console.log('')
console.log(`总体 ${gAll.slope.toFixed(3)} MB/次  R² ${gAll.r2.toFixed(3)}｜未命中 ${misses}`)
console.log(`首半段 ${g1.slope.toFixed(3)}｜末半段 ${g2.slope.toFixed(3)}｜比值 ${(g2.slope / (g1.slope || 1)).toFixed(2)}`)
console.log(`Private ${series[0]} → ${series[series.length - 1]} MB（+${(series[series.length - 1] - series[0]).toFixed(1)}）`)
console.log(`时间线 min ${Math.min(...tl)} / max ${Math.max(...tl)} / 末 ${tl[tl.length - 1]}`)
console.log(`守卫 ${await ev(`JSON.stringify(window.__perfTimelineGuard ?? null)`)}`)
console.log('')
console.log('修复前长序列基线: 1.307 MB/次，R²=0.999，末段/首段 = 1.06（无上界）')
ws.close()
