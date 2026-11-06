/*
 * T-032 判据：反复截图之后，壳侧 RSS 与渲染层 JS 堆能不能回到基线。
 *
 * 背景：T-032 记的是「一张截图在链路上有 4–5 份副本」。worker 那半边已经改过
 * （单次 `GetString` + `Utf8JsonWriter` 直写 + 一次 `RootElement.Clone()` + LOH 压缩许可，
 * 见 `AgentRuntimeDesktopExecutor.cs:213-218` / `.Encoding.cs:37-69`）。这里量的是
 * **壳侧那半边**：PNG 字节 → base64 字符串 → JSON → 反序列化 → 回包，反复来一遍会不会留下东西。
 *
 * 判据（和 T-094 同一套口径）：
 *   1. 强制 GC 后 renderer `usedJSHeapSize` 相对基线增幅 ≤ 15 MB；
 *   2. 壳进程 Private 字节在停止后再取一次，不随次数线性涨（看后半段斜率）。
 *
 * 跑法：node scripts/probes/screenshot-churn-check.mjs [次数=20]
 * 副作用：会在 dev 数据目录的 screenshots 里落 N 个 PNG —— 脚本结束自己删。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const N = Number(process.argv[2] || 20)

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page 目标，壳没起来？')
  process.exit(2)
}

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
  if (r.result?.exceptionDetails) {
    throw new Error((r.result.exceptionDetails.exception?.description ?? '').slice(0, 300))
  }
  return r.result?.result?.value
}

const rendererPid = await ev(`1`).then(() => page.id) // 仅占位，下面用命令行认亲
void rendererPid

/** 按 exe 路径认壳进程：`target\debug\wishful-work.exe` 只有壳自己。
 *
 * ⚠️ 早先按 `--remote-debugging-port=9334` 匹配命令行是错的 —— 那个参数是壳传给
 * **WebView2** 的（日志里 `WebView2 额外参数: … --remote-debugging-port=9334`），
 * 壳自己的命令行里没有它，于是 `shellPid` 恒为 null，量出来全是 null。
 */
const shellPid = (() => {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='wishful-work.exe'" | Where-Object { $_.CommandLine -like '*target\\debug\\wishful-work.exe*' } | Select-Object -ExpandProperty ProcessId`
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  )
  const pid = Number(out.trim().split(/\r?\n/)[0])
  return Number.isFinite(pid) && pid > 0 ? pid : null
})()

const rssMB = () => {
  if (!shellPid) return null
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-Process -Id ${shellPid} -ErrorAction Stop).PrivateMemorySize64`
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    )
    const bytes = Number(out.trim())
    return Number.isFinite(bytes) ? Math.round(bytes / 1048576) : null
  } catch {
    return null
  }
}

/**
 * renderer JS 堆。**不用 `performance.memory`** —— WebView2 里它默认是 undefined，
 * 量出来恒为 null（第一版就栽在这，指标全空却还打印了「堆 超 15MB」）。
 * `Runtime.getHeapUsage` 是 CDP 自己的口径，和 `performance.memory` 同源但一定拿得到。
 */
const heapMB = async () => {
  await send('HeapProfiler.enable')
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 250))
  const r = await send('Runtime.getHeapUsage')
  const used = r?.result?.usedSize
  return typeof used === 'number' ? Math.round(used / 1048576) : null
}

const captureOnce = () =>
  ev(`(async () => {
    const r = await window.api.invoke('desktop:screenshot:capture', {})
    return { ok: !!(r && r.success), bytes: r && r.data ? r.data.length : 0, filePath: r && r.filePath, error: r && r.error }
  })()`)

const shotDirs = [
  join(process.env.USERPROFILE || '', '.wishful-claw-tauri-dev', 'screenshots')
].filter(existsSync)

const beforeBefore = shotDirs.flatMap((d) => readdirSync(d).map((f) => join(d, f)))
const baseRss = rssMB()
const baseHeap = await heapMB()
console.log(`壳 PID ${shellPid ?? '未识别'}，基线 Private ${baseRss} MB / JS 堆 ${baseHeap} MB`)
console.log(`截图 ${N} 次…\n`)

const rssSeries = []
const heapSeries = []
let failures = 0
let totalB64 = 0
for (let i = 1; i <= N; i += 1) {
  let r
  try {
    r = await captureOnce()
  } catch (error) {
    console.log(`第 ${i} 次抛错：${String(error).slice(0, 200)}`)
    failures += 1
    break
  }
  if (!r.ok) {
    console.log(`第 ${i} 次失败：${r.error}`)
    failures += 1
    break
  }
  totalB64 += r.bytes
  if (i % 5 === 0 || i === 1) {
    const s = rssMB()
    const h = await heapMB()
    rssSeries.push([i, s])
    heapSeries.push([i, h])
    console.log(`  ${String(i).padStart(3)} 次：Private ${s} MB / 堆 ${h} MB`)
  }
}

const afterRss = rssMB()
const afterHeap = await heapMB()
const afterBefore = shotDirs.flatMap((d) => readdirSync(d).map((f) => join(d, f)))
const created = afterBefore.filter((f) => !beforeBefore.includes(f))

const slope = (series) => {
  const pts = series.filter(([, v]) => typeof v === 'number')
  if (pts.length < 3) return null
  const half = pts.slice(Math.floor(pts.length / 2))
  const n = half.length
  const meanX = half.reduce((a, [, x]) => a + x, 0) / n
  const meanY = half.reduce((a, [, y]) => a + y, 0) / n
  let num = 0
  let den = 0
  for (const [x, y] of half) {
    num += (x - meanX) * (y - meanY)
    den += (x - meanX) ** 2
  }
  return den === 0 ? null : num / den
}

const heapSlope = slope(heapSeries)
const rssSlope = slope(rssSeries)
const heapGrowth = baseHeap != null && afterHeap != null ? afterHeap - baseHeap : null

console.log(`\n总量：base64 累计 ${Math.round(totalB64 / 1048576)} MB → 单张均 ${Math.round(totalB64 / Math.max(1, N) / 1024)} KB`)
console.log(`壳 Private：${baseRss} → ${afterRss} MB（后半段斜率 ${rssSlope?.toFixed(3)} MB/次）`)
console.log(`renderer 堆：${baseHeap} → ${afterHeap} MB（${heapGrowth > 0 ? '+' : ''}${heapGrowth} MB，后半段斜率 ${heapSlope?.toFixed(3)} MB/次）`)
console.log(`落盘：新增 ${created.length} 个 PNG，共 ${Math.round(created.reduce((a, f) => a + (statSync(f).size || 0), 0) / 1048576)} MB`)

for (const f of created) rmSync(f, { force: true })
console.log(`已清理本次落盘的 PNG`)

const heapOk = heapGrowth == null ? false : heapGrowth <= 15
const rssOk = rssSlope == null ? false : rssSlope <= 0.25
const ranOk = failures === 0
console.log(`\n${ranOk && heapOk && rssOk ? 'EXIT=0 PASS' : 'EXIT=1 FAIL'}（执行 ${ranOk ? 'OK' : '中断'} / 堆 ${heapOk ? 'OK' : '超'} 15MB / 壳斜率 ${rssOk ? 'OK' : '超'} 0.25 MB/次）`)
ws.close()
process.exit(ranOk && heapOk && rssOk ? 0 : 1)
