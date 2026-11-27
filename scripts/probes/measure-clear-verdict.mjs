/*
 * 决定性实验：performance timeline 里 50 万条 measure 是不是内存大头？
 *
 * 前情：
 *   - 换会话 Private +1.2~4.9 MB/次，200 次不衰减
 *   - 纯 DOM 装卸 40 轮零增长 ⇒ 不是 Blink 固定成本
 *   - 原生资源（Observer/Image/URL/Worker）全部成对释放
 *   - 堆快照：PerformanceMeasure 对象线性增长，其它构造器几乎不动
 *   - 当前 performance.getEntriesByType('measure').length = 497372
 *
 * 实验三步：
 *   1. 记录基线 Private
 *   2. performance.clearMeasures() → 观察 Private 是否回落
 *   3. 清空后再切 N 次，测斜率是否变小（若变小 ⇒ measure 确为计费项）
 *
 * 若第 2 步回落明显 ⇒ 修复方案就一条：定期/切换时 clearMeasures，
 * 或干掉产生 measure 的源头（React DevTools profiling）。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 20)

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
const priv = () =>
  Number(
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID}; "$([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
      { encoding: 'utf8' }
    ).trim()
  )
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 200)
  return r.result?.result?.value
}
const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 800))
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

console.log(`renderer ${PID}｜互切 "${TITLES[0]}" ⇄ "${TITLES[1]}"`)
console.log('')
console.log('--- 第 1 步：基线 ---')
await gc()
const p0 = priv()
const m0 = await ev(`performance.getEntriesByType('measure').length`)
console.log(`Private ${p0} MB｜measure ${m0} 条`)

console.log('')
console.log('--- 第 2 步：清空 measure，看是否回落 ---')
await ev(`(() => { performance.clearMeasures(); performance.clearMarks(); return performance.getEntriesByType('measure').length })()`)
const mCleared = await ev(`performance.getEntriesByType('measure').length`)
await gc()
await new Promise((r) => setTimeout(r, 1500))
const p1 = priv()
console.log(`清空后 measure ${mCleared} 条｜Private ${p1} MB｜变化 ${(p1 - p0).toFixed(1)} MB`)

console.log('')
console.log('--- 第 3 步：清空后再切 ' + N + ' 次，测斜率 ---')
const series = [priv()]
const measures = []
let misses = 0
for (let i = 0; i < N; i += 1) {
  const r = await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  if (r !== 'ok') misses += 1
  await new Promise((res) => setTimeout(res, 780))
  await gc()
  series.push(priv())
  measures.push(await ev(`performance.getEntriesByType('measure').length`))
}
const g = regress(series)
const lastM = measures[measures.length - 1]
const mPerSwitch = (Number(lastM) - Number(mCleared)) / N
console.log(`Private ${series[0]} → ${series[series.length - 1]} MB`)
console.log(`斜率 ${g.slope.toFixed(3)} MB/次  R² ${g.r2.toFixed(2)}｜未命中 ${misses}`)
console.log(`measure 回升到 ${lastM} 条（每轮 +${mPerSwitch.toFixed(0)} 条）`)

console.log('')
console.log('=== 判定 ===')
const drop = p0 - p1
if (drop > 20) {
  console.log(`清空 measure 直接释放 ${drop.toFixed(1)} MB ⇒ **measure 累积是确凿的 native 内存大头**。`)
} else if (drop > 5) {
  console.log(`清空 measure 释放 ${drop.toFixed(1)} MB ⇒ 是其中一部分，但不是全部。`)
} else {
  console.log(`清空 measure 只释放 ${drop.toFixed(1)} MB ⇒ measure 不是大头（或 native 内存未归还 OS）。`)
}
if (g.slope > 0.6) {
  console.log(`清空后斜率仍 ${g.slope.toFixed(3)} MB/次 ⇒ 还有第二个泄漏源。`)
} else {
  console.log(`清空后斜率降到 ${g.slope.toFixed(3)} MB/次 ⇒ 泄漏主要跟着 measure 走。`)
}
ws.close()
