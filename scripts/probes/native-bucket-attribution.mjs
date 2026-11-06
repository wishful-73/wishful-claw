/*
 * 用 Chromium 原生堆采样把「1.3 MB/次」归到具体子系统。
 *
 * 前情：所有计数器账户都已排除干净（见 docs/tauri-memory-report.md §5.12.13），
 * 但 Private 每次切换 +1.3 MB、200 次不衰减（R²=0.999）。
 *
 * `Memory.getSamplingProfile` 返回的是 Chromium 的 native heap sampler 结果：
 *   { samples: [{ size, total, stack: ["<V8 Heap>", ...] }], modules: [...] }
 * 其中 stack 顶层名就是归属桶（<V8 Heap> / PartitionAlloc / Skia / Oilpan ...）。
 *
 * 做法：
 *   1. 起点取一次 profile，聚合成 桶名 → 字节
 *   2. 切 N 次
 *   3. 终点再取一次，聚合成 桶名 → 字节
 *   4. 差值排序，涨得最凶的桶就是主因
 *
 * 注意：本 API 已在 WebView2 上验过可用（Memory.enable 不存在但 sampling 系列在）。
 * 若某次返回空 samples，说明采样器还没攒够，延长间隔重试即可。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const N = Number(process.argv[2] ?? 30)
const PID = process.argv[3]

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
    const timer = setTimeout(() => {
      waits.delete(id)
      res({ __timeout: true })
    }, 60000)
    waits.set(id, (m) => {
      clearTimeout(timer)
      res(m)
    })
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))

const { execFileSync } = await import('node:child_process')
const privateMb = () => {
  if (!PID) return null
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID}; "$([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
    { encoding: 'utf8' }
  ).trim()
  return Number(out)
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

/** 取一次采样，聚合成 顶层栈名 → 字节（total 是含子树的累计，size 是本节点） */
async function profile() {
  const r = await send('Memory.getSamplingProfile')
  if (!r.result?.profile?.samples) return { error: r.error?.message ?? 'no samples', buckets: new Map() }
  const buckets = new Map()
  let sum = 0
  for (const s of r.result.profile.samples) {
    const stack = s.stack && s.stack.length ? s.stack : ['<unknown>']
    // 顶层是模块名；对 <V8 Heap> 之类它本身就是桶
    const key = stack[stack.length - 1] ?? stack[0]
    buckets.set(key, (buckets.get(key) ?? 0) + (s.size ?? 0))
    sum += s.size ?? 0
  }
  return { buckets, sum }
}

const fmtMb = (b) => (b / 1048576).toFixed(2)

const TITLES = await evaluate(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)

if (!Array.isArray(TITLES) || TITLES.length < 2) {
  console.log('会话不足:', TITLES)
  ws.close()
  process.exit(1)
}

const clickTitle = (t) =>
  evaluate(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click()
    return 'ok'
  })()`)

console.log(`renderer ${PID ?? '-'}｜互切 "${TITLES[0]}" ⇄ "${TITLES[1]}"｜${N} 次`)
console.log('')

await gc()
await new Promise((r) => setTimeout(r, 1200))
const p0Mb = privateMb()
const p0 = await profile()
console.log(`起点 Private=${p0Mb ?? '-'} MB｜采样合计 ${fmtMb(p0.sum ?? 0)} MB｜桶 ${p0.buckets.size} 个`)

let misses = 0
for (let i = 0; i < N; i += 1) {
  const hit = await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  if (hit !== 'ok') misses += 1
  await new Promise((r) => setTimeout(r, 800))
  await gc()
}

await new Promise((r) => setTimeout(r, 1200))
const p1Mb = privateMb()
const p1 = await profile()
console.log(`终点 Private=${p1Mb ?? '-'} MB｜采样合计 ${fmtMb(p1.sum ?? 0)} MB｜桶 ${p1.buckets.size} 个`)
if (misses) console.log(`警告: ${misses} 次点击未命中`)
console.log('')

const keys = new Set([...p0.buckets.keys(), ...p1.buckets.keys()])
const deltas = []
for (const k of keys) {
  const a = p0.buckets.get(k) ?? 0
  const b = p1.buckets.get(k) ?? 0
  deltas.push({ k, a, b, d: b - a })
}
deltas.sort((x, y) => y.d - x.d)

console.log('=== 采样桶增量（正数=增长）===')
console.log('增量(MB)   起点      终点   桶')
for (const d of deltas) {
  if (Math.abs(d.d) < 1048576) continue
  console.log(`${fmtMb(d.d).padStart(9)}  ${fmtMb(d.a).padStart(8)}  ${fmtMb(d.b).padStart(8)}   ${d.k.slice(0, 70)}`)
}

const total = deltas.reduce((s, d) => s + d.d, 0)
console.log('')
console.log(`采样总增量 ${fmtMb(total)} MB｜Private 增量 ${p1Mb !== null && p0Mb !== null ? (p1Mb - p0Mb).toFixed(1) : '-'} MB`)
if (p1Mb !== null && p0Mb !== null) {
  console.log(`每次切换 Private +${((p1Mb - p0Mb) / N).toFixed(3)} MB，采样侧 +${(total / 1048576 / N).toFixed(3)} MB`)
}
console.log('')
const top = deltas.find((d) => d.d > 1048576)
if (top) {
  console.log(`→ 主因桶：${top.k}`)
  console.log('   这是 native heap sampler 给的归属，可直接据此定位代码子系统。')
} else {
  console.log('→ 采样没捕捉到增长：增量可能落在未被 sampler 覆盖的区间（如 GPU 侧共享内存、线程栈）。')
}
ws.close()
