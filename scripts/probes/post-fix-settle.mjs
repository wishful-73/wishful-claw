/*
 * 稳态判据：切换 N 次后静置 + GC，Private 能不能回到基线附近？
 *
 * 判据来自 docs/tauri-memory-report.md：
 *   「GC 后回得去就不是泄漏」
 *
 * 修复前实测：切 20 次 +34.4 MB，静置 45 秒只回落 2.9 MB（8%）——回不去。
 * 本脚本对比：切换后 → GC → 静置 60 秒 → 再 GC，逐点记录 Private。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 60)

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
const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))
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

// 热机
for (let i = 0; i < 10; i += 1) {
  await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  await new Promise((r) => setTimeout(r, 850))
}
await gc()
const base = priv()
const baseTl = await ev(`performance.getEntries().length`)
console.log(`基线 Private ${base} MB｜时间线 ${baseTl}`)

console.log('')
console.log(`切 ${N} 次…`)
for (let i = 0; i < N; i += 1) {
  await clickTitle(i % 2 === 0 ? TITLES[0] : TITLES[1])
  await new Promise((r) => setTimeout(r, 830))
}
await gc()
const after = priv()
const peakTl = await ev(`performance.getEntries().length`)
console.log(`切完 GC 后 ${after} MB（+${(after - base).toFixed(1)}）｜时间线 ${peakTl}`)

console.log('')
console.log('--- 静置回落曲线 ---')
const trail = []
for (let t = 0; t < 6; t += 1) {
  await new Promise((r) => setTimeout(r, 10000))
  await gc()
  const now = priv()
  trail.push(now)
  console.log(`  +${(t + 1) * 10}s  ${now} MB`)
}

const settled = trail[trail.length - 1]
const peak = Math.max(after, ...trail)
const retained = settled - base
const reverted = after - settled
console.log('')
console.log(`峰值 ${peak} MB｜静置后 ${settled} MB｜相对基线净留存 ${retained.toFixed(1)} MB`)
const revertedPct = Math.round((reverted / (after - base || 1)) * 100)
console.log(`静置期间回落 ${reverted.toFixed(1)} MB（占切换增量 ${revertedPct}%）`)
console.log(`守卫 ${await ev(`JSON.stringify(window.__perfTimelineGuard ?? null)`)}`)
console.log('')
console.log('修复前同口径：切 20 次 +34.4 MB，静置 45s 只回落 2.9 MB（8%）')
ws.close()
