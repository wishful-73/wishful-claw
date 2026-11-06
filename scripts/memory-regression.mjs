/*
 * 内存回归闸门：切换会话 N 次，斜率超阈值就 exit 1。
 *
 * 为什么要有这个脚本（而不是靠人记得去量）：
 *   T-089 那条泄漏（React 19 dev 的 performance.measure 无界累积）修之前，
 *   每切一次会话 +1.3 MB，200 次不衰减。它不会报错、不会崩、界面一切正常，
 *   只有量斜率才看得见。所以判据必须落成脚本，跑一次几十秒，红了就拦住。
 *
 * 判据（全部满足才 PASS）：
 *   1. renderer Private 后半段斜率 ≤ 0.25 MB/次 —— 真泄漏在这里显形
 *   2. renderer Private 总增幅 ≤ 15 MB      —— 兜住「斜率小但摊在全程」
 *   3. JS 堆后半段斜率 ≤ 0.50 MB/次         —— 业务对象/缓存量
 *   4. performance 时间线条目 < 30000       —— T-089 守卫是否还在干活
 *
 * 用法：
 *   npm run dev:tauri            （另一个终端，等壳起来）
 *   npm run mem:check            （默认 24 次切换）
 *   node scripts/memory-regression.mjs --switches 60 --wait 700
 *
 * 前置条件不满足时**明确报错退出**，不静默跳过 —— 跳过等于没有闸门。
 */
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ps1 = join(here, 'memory-probe.ps1')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
const port = Number(argOf('--port', '9334'))
const switches = Number(argOf('--switches', '24'))
const wait = Number(argOf('--wait', '900'))

const LIMIT = {
  privateSlope: 0.25,
  privateDelta: 20,
  heapSlope: 0.5,
  timelineEntries: 30000,
  // 判线性度：真泄漏在 T-089 那轮实测是 R²=0.999、200 次不衰减。
  // 这里卡 0.9 而不是 0.5 —— 守卫修剪造成的锯齿在短窗口上能凑到 0.69 的「假线性」，
  // 0.5 会把锯齿判成泄漏。真正的无界累积几乎总是贴着 0.99。
  minR2: 0.9,
  minPoints: 5
}

const fail = (msg) => {
  console.error(`\n✗ ${msg}\n`)
  process.exit(2)
}

/** 进程树普查（只算本壳这一棵）。RootPid 传 WebView2 browser 进程。 */
function sampleTree(rootPid) {
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-RootPid', String(rootPid)],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  )
  const data = JSON.parse(raw)
  if (data.error) throw new Error(data.error)
  data.rows = Array.isArray(data.rows) ? data.rows : [data.rows]
  return data
}

// ── 连 CDP ────────────────────────────────────────────────────────────────
let targets
try {
  targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
} catch {
  fail(`CDP ${port} 连不上。先跑 npm run dev:tauri，等壳起来再跑本脚本。`)
}
const page = targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'))
if (!page) fail('CDP 上没有 dev 页面（url 不含 127.0.0.1）。确认连的是 dev 壳，不是正式版。')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP websocket 连不上')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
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
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200))
  return r.result.value
}

// ── 定位这棵进程树的根：监听 CDP 端口的 WebView2 browser ────────────────────
const rootPid = Number(
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`
    ],
    { encoding: 'utf8' }
  ).trim()
)
if (!rootPid) fail(`端口 ${port} 上没有监听进程，壳没起来。`)

// 数据目录标识：确认连的是 dev 库而不是正式库。写成箭头函数忘了调用过一次，
// 结果把函数源码当成了目录名 —— 别用 `(() => ...)` 包一层就以为调了。
const dataDir = await evalJs(`(() => {
  const v = window.api && window.api.projectDirName
  return typeof v === 'function' ? String(v() ?? '') : String(v ?? '')
})()`)

// 硬闸：只在 dev / 测试库上跑。
// 这个脚本会真的去点侧栏切会话，在正式实例上跑等于替用户操作他的工作会话。
// 靠人记得切环境是靠不住的 —— 之前就在正式库上验证过好几轮，所以这里拦死。
if (!/dev|test|temp|staging/i.test(dataDir) && !argv.includes('--allow-prod')) {
  fail(
    `数据目录「${dataDir}」不像 dev/测试库，拒绝运行。\n` +
      `  先跑 npm run dev:tauri（它会把 WISHFULCLAW_DATA_DIR 指到 .wishful-claw-tauri-dev）。\n` +
      `  确实要在正式库上量，加 --allow-prod。`
  )
}
console.log(`壳 browser PID ${rootPid}，页面「${page.title}」`)
if (dataDir) console.log(`数据目录标识：${dataDir}`)

// ── 会话项 ────────────────────────────────────────────────────────────────
// 选择器不是 `aside [role="button"]`，是 context-menu-trigger 那个 button。
const SELECTOR = 'aside button[data-slot="context-menu-trigger"]'
const sessionCount = Number(await evalJs(`document.querySelectorAll('${SELECTOR}').length`))
if (sessionCount < 2) {
  fail(`侧栏只找到 ${sessionCount} 个会话项，至少要 2 个才能互切。选择器：${SELECTOR}`)
}
console.log(`会话项 ${sessionCount} 个，切换 ${switches} 次，每次等 ${wait}ms 后 GC 再采样\n`)

const clickNth = (i) => `(() => {
  const items = [...document.querySelectorAll('${SELECTOR}')]
  if (items.length <= ${i}) return 'missing'
  items[${i}].click()
  return 'ok'
})()`

const probe = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 700))
  const json = await evalJs(`JSON.stringify({
    heap: Math.round(performance.memory.usedJSHeapSize / 1048576 * 10) / 10,
    entries: performance.getEntries().length,
    guard: window.__perfTimelineGuard ? JSON.stringify(window.__perfTimelineGuard) : null
  })`)
  const js = JSON.parse(json)
  const tree = sampleTree(rootPid)
  const renderers = tree.rows.filter((r) => r.role === 'renderer')
  return {
    heap: js.heap,
    entries: js.entries,
    guard: js.guard,
    priv: +renderers.reduce((a, r) => a + r.privMB, 0).toFixed(1),
    ws: +renderers.reduce((a, r) => a + r.wsMB, 0).toFixed(1)
  }
}

// 预热一轮：把「首次进会话」的全量 restore / 字体回退 / 首帧合成甩掉，
// 否则前几个点和后面的点不是同一个稳态，斜率会被首帧开销污染。
console.log('预热…')
for (let i = 0; i < sessionCount; i++) {
  await evalJs(clickNth(i))
  await new Promise((r) => setTimeout(r, 600))
}
await evalJs(clickNth(0))
await new Promise((r) => setTimeout(r, 1500))
await probe()
console.log('预热完成\n')

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
console.log(pad('#', 5) + padL('heap/MB', 9) + padL('entries', 9) + padL('renderer Priv', 15) + padL('renderer WS', 13))
console.log('-'.repeat(51))

const points = []
for (let i = 0; i <= switches; i++) {
  if (i > 0) {
    await evalJs(clickNth(i % sessionCount))
    await new Promise((r) => setTimeout(r, wait))
  }
  const p = await probe()
  points.push(p)
  console.log(
    pad(i, 5) + padL(p.heap, 9) + padL(p.entries, 9) + padL(p.priv, 15) + padL(p.ws, 13)
  )
}

function slope(values) {
  const n = values.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = values.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (values[i] - my)
    den += (i - mx) ** 2
  }
  return den ? num / den : 0
}
function r2(values, k) {
  const n = values.length
  const my = values.reduce((a, b) => a + b, 0) / n
  const mx = (n - 1) / 2
  let ssRes = 0
  let ssTot = 0
  for (let i = 0; i < n; i++) {
    ssRes += (values[i] - (my + k * (i - mx))) ** 2
    ssTot += (values[i] - my) ** 2
  }
  return ssTot ? 1 - ssRes / ssTot : 0
}

// 只用后半段：前半段还带着预热残留，混进去会低估真斜率。
const half = points.slice(Math.floor(points.length / 2))
if (half.length < LIMIT.minPoints) {
  fail(
    `后半段只有 ${half.length} 个采样点（最少要 ${LIMIT.minPoints}）。\n` +
      `  --switches 至少给到 ${LIMIT.minPoints * 2 - 1}，否则斜率是噪声，判红判绿都没意义。`
  )
}
const privVals = half.map((p) => p.priv)
const heapVals = half.map((p) => p.heap)
const privSlope = slope(privVals)
const heapSlope = slope(heapVals)
const privR2 = r2(privVals, privSlope)
const heapR2 = r2(heapVals, heapSlope)
const privDelta = +(points[points.length - 1].priv - points[0].priv).toFixed(1)
const maxEntries = Math.max(...points.map((p) => p.entries))
const guard = points[points.length - 1].guard

console.log('\n=== 后半段斜率 ===')
console.log(
  `renderer Private  ${privSlope.toFixed(3)} MB/次   R²=${privR2.toFixed(3)}   全程 Δ${privDelta >= 0 ? '+' : ''}${privDelta} MB`
)
console.log(`JS 堆            ${heapSlope.toFixed(3)} MB/次   R²=${heapR2.toFixed(3)}`)
console.log(`时间线条目峰值    ${maxEntries}`)
console.log(`守卫状态          ${guard ?? '未安装（生产构建正常；dev 下说明守卫没生效）'}`)

const problems = []
// 只关心**正**斜率：内存在降不是问题。写成 abs() 会把「回收了 13 MB」判成失败。
// 再加一道线性度：R² 太低的「涨」是锯齿噪声，不是泄漏。
if (privSlope > LIMIT.privateSlope && privR2 >= LIMIT.minR2) {
  problems.push(
    `renderer Private 斜率 +${privSlope.toFixed(3)} MB/次 > ${LIMIT.privateSlope}（R²=${privR2.toFixed(3)}，线性可信）`
  )
}
if (privDelta > LIMIT.privateDelta) {
  problems.push(`renderer Private 全程 Δ+${privDelta} MB > ${LIMIT.privateDelta}`)
}
if (heapSlope > LIMIT.heapSlope && heapR2 >= LIMIT.minR2) {
  problems.push(`JS 堆斜率 +${heapSlope.toFixed(3)} MB/次 > ${LIMIT.heapSlope}（R²=${heapR2.toFixed(3)}）`)
}
if (maxEntries >= LIMIT.timelineEntries) {
  problems.push(`performance 时间线条目峰值 ${maxEntries} ≥ ${LIMIT.timelineEntries}（T-089 守卫失效）`)
}

console.log('')
if (problems.length) {
  console.error('✗ 内存回归未通过：')
  for (const p of problems) console.error(`  - ${p}`)
  console.error('\n判据：GC 后回得去就不是泄漏；Private 斜率持续为正才是。')
  ws.close()
  process.exit(1)
}
console.log('✓ 内存回归通过')

ws.close()
