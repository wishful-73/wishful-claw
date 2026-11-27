// T-089 决定性问题：静置水位会不会被「一轮一轮地抬高」？
//
// ## 为什么这是最后一个关键实验
//
// 高频采样（hf-measure）已经把整件事的形态改了：
//   噪声带宽只有 2.9 MB
//   CLICK 窗口前半段 +13.4 MB/s，后半段 -7.16 MB/s（自己回落）
//   峰值 477 MB，停止后 20 秒内稳定在 275.6 MB（270 个样本只抖 2.4 MB）
//
// 也就是说：**40 次点击内部就冲顶并回落了**，不是单调涨。
//
// 但还有一个疑点：实验开始前静置水位是 168 MB，全部结束后的静置水位是 275.6 MB。
// 这 +108 MB 是「一次性的缓存预热」还是「每轮都会再抬高一点」？
//
// ## 判据
//
// 重复 N 轮：每轮点 K 次 → 静置 S 秒 → 记录**静置末尾**的水位（稳定值，不是峰值）
//
//   静置水位逐轮上升          → 真泄漏，会一直涨到 OOM
//   静置水位前几轮抬高后走平  → 缓存/分配器有上限，属正常
//
// 用静置末尾而不是峰值，是为了排除「操作期间的瞬时膨胀」——
// 那个已经证明会自己退（后半段负斜率）。
//
// 用法: node plateau-test.mjs [--port 9334] [--rounds 6] [--clicks 30] [--settle 20]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const rounds = Number(argOf('--rounds', '6'))
const clicks = Number(argOf('--clicks', '30'))
const settle = Number(argOf('--settle', '20'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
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
    setTimeout(() => reject(new Error('timeout ' + method)), 60000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
  if (r.exceptionDetails) throw new Error('eval failed')
  return r.result.value
}

const SEL = 'aside button[data-slot="context-menu-trigger"]'
const total = await evalJs(`document.querySelectorAll('${SEL}').length`)
if (total < 2) { console.error('侧栏会话不足 2 个'); ws.close(); process.exit(3) }

const tree = sampleTree(0)
const rs = tree.rows.filter((x) => x.role === 'renderer')
if (rs.length !== 1) { console.error(`renderer 数异常 ${rs.length}`); ws.close(); process.exit(4) }
const pid = rs[0].pid

/** 用长驻采样器采 settle 秒，返回末尾稳定值（最后 25% 的中位） */
function sampleStable(seconds) {
  const ps1 = join(here, 'continuous-sample.ps1')
  const samples = Math.ceil((seconds * 1000) / 200) + 10
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1,
      '-TargetPid', String(pid), '-Samples', String(samples), '-IntervalMs', '200'
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    child.stdout.on('data', (d) => { buf += d.toString('utf8') })
    child.on('error', reject)
    child.on('close', () => {
      const rows = []
      for (const line of buf.split(/\r?\n/)) {
        const s = line.trim()
        if (!s.startsWith('{')) continue
        try { rows.push(JSON.parse(s)) } catch { /* skip */ }
      }
      if (!rows.length) return resolve({ tail: 0, peak: 0, n: 0 })
      const tail = rows.slice(Math.floor(rows.length * 0.75))
      const vals = tail.map((r) => r.priv).sort((a, b) => a - b)
      const med = vals[Math.floor(vals.length / 2)]
      resolve({ tail: med, peak: Math.max(...rows.map((r) => r.priv)), n: rows.length })
    })
  })
}

const f = (v) => v.toFixed(1)
const pad = (s, w) => String(s).padEnd(w)
const padL = (s, w) => String(s).padStart(w)

console.log(`renderer pid=${pid}  会话 ${total} 个`)
console.log(`${rounds} 轮 × (点 ${clicks} 次 + 静置 ${settle}s)\n`)

// 起始静置基线
console.log('测起始静置基线（15s）...')
const base = await sampleStable(15)
console.log(`  静置水位 ${f(base.tail)} MB（${base.n} 样本）\n`)

console.log(pad('轮', 5) + padL('峰值', 10) + padL('静置水位', 12) + padL('较上轮', 10) + padL('较基线', 10))
console.log('-'.repeat(48))

const results = [{ round: 0, peak: base.peak, stable: base.tail }]
let prev = base.tail

for (let r = 1; r <= rounds; r++) {
  // 采样器先跑起来，再开始点，避免错过峰值
  const samplerPromise = sampleStable(clicks * 0.7 + settle)
  await new Promise((x) => setTimeout(x, 400))

  for (let i = 1; i <= clicks; i++) {
    // ⚠️ 下标必须在 Node 侧算好再插进去。
    // 写成 `${... % items.length}` 会在模板字符串阶段被 Node 求值，
    // 而 items 是浏览器里的变量 —— 直接 ReferenceError（11-05 踩过）。
    const idx = (r * clicks + i) % total
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('${SEL}')]
      const el = items[${idx}]
      if (el) el.click()
      return items.length
    })()`).catch(() => {})
    await new Promise((x) => setTimeout(x, 700))
  }

  const s = await samplerPromise
  results.push({ round: r, peak: s.peak, stable: s.tail })
  console.log(
    pad(r, 5) + padL(f(s.peak), 10) + padL(f(s.tail), 12) +
    padL((s.tail - prev >= 0 ? '+' : '') + f(s.tail - prev), 10) +
    padL((s.tail - base.tail >= 0 ? '+' : '') + f(s.tail - base.tail), 10)
  )
  prev = s.tail
}

console.log('-'.repeat(48))

const stables = results.map((x) => x.stable)
const drifts = results.slice(1).map((x, i) => x.stable - results[i].stable)
const totalDrift = stables[stables.length - 1] - stables[0]
const avgDrift = drifts.reduce((a, b) => a + b, 0) / drifts.length
const maxDrift = Math.max(...drifts)

console.log(`\n静置水位：${f(stables[0])} → ${f(stables[stables.length - 1])} MB，累计 ${(totalDrift >= 0 ? '+' : '') + f(totalDrift)} MB`)
console.log(`每轮平均漂移 ${(avgDrift >= 0 ? '+' : '') + f(avgDrift)} MB，最大单轮 ${(maxDrift >= 0 ? '+' : '') + f(maxDrift)} MB`)
console.log(`总计点击 ${rounds * clicks} 次`)

// 后 3 轮是否趋平
const lastDeltas = drifts.slice(-3)
const lastAvg = lastDeltas.reduce((a, b) => a + b, 0) / lastDeltas.length
console.log(`\n最后 ${lastDeltas.length} 轮平均漂移 ${(lastAvg >= 0 ? '+' : '') + f(lastAvg)} MB/轮`)

console.log(`\n${'='.repeat(60)}`)
const unbounded = lastAvg > 3 && maxDrift > 3
if (unbounded) {
  console.log('⚠️  静置水位仍在逐轮抬高 → 无界增长，真泄漏，会走到 OOM')
} else if (lastAvg < 1 && Math.abs(totalDrift) < 20) {
  console.log('✅ 静置水位基本走平 → 有上限，属缓存/分配器预热，不是无界泄漏')
} else {
  console.log('🟡 部分抬高后趋缓 → 有上限但水位偏高，可优化但不会 OOM')
}
console.log('='.repeat(60))
ws.close()
