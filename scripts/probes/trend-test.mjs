// T-089 决定性实验：切换会话到底是「泄漏」还是「周期性缓存震荡 + 采样相位假象」。
//
// ## 为什么必须做这一步
//
// layer-count-test 的逐轮原始数据出现明确的锯齿：
//   renderer: 244 256 263 265 277 285 286 295 293 317 315 252 262 276 282 293 298 317 312 263 271
//   gpu:      158 188 182 181 192 197 194 173 191 200 187 172 198 214 200 186 189 198 189 178 196
// 周期恰好等于侧栏会话数（4）。层数量 19→62→10→18 同样 4 周期循环，DOM 节点每周期回到 957。
//
// 这意味着 attribute-process 那种「首末两点相减 / N」算斜率，只要起止相位不同就会
// 造出漂亮的假斜率。之前报的 +5.01 MB/次、+4.93 MB/次 全部有这个问题。
//
// ## 本脚本的判据（三条都必须成立才算真泄漏）
//
//   1. 同相位对比：把每条样本按 (i % 会话数) 分组，同组内首末相减。
//      真泄漏 → 每组都显著为正；锯齿 → 每组都接近 0。
//   2. 线性回归：斜率 + R²。真泄漏 R² 会很高；锯齿 R² 很低（约 0）。
//   3. 峰谷漂移：第一个周期的 min/max vs 最后一个周期的 min/max。
//      真泄漏 → 峰谷整体抬高；有上限缓存 → 峰谷基本重合。
//
// 用法: node trend-test.mjs [--port 9334] [--clicks 60] [--wait 800]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const clicks = Number(argOf('--clicks', '60'))
const wait = Number(argOf('--wait', '800'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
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
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

const SEL = 'aside button[data-slot="context-menu-trigger"]'
const nSessions = await evalJs(`document.querySelectorAll('${SEL}').length`)
if (nSessions < 2) { console.error('侧栏会话不足 2 个'); ws.close(); process.exit(3) }

console.log(`会话 ${nSessions} 个，切 ${clicks} 次（${(clicks / nSessions).toFixed(1)} 个完整周期）\n`)

const series = { renderer: [], gpu: [], layers: [], nodes: [] }

for (let i = 0; i <= clicks; i++) {
  if (i > 0) {
    await evalJs(`(() => {
      const items = [...document.querySelectorAll('${SEL}')]
      const el = items[${i} % items.length]
      if (el) el.click()
      return items.length
    })()`).catch(() => {})
    await new Promise((r) => setTimeout(r, wait))
  }
  const tree = sampleTree(0)
  series.renderer.push(tree.rows.find((x) => x.role === 'renderer')?.privMB ?? 0)
  series.gpu.push(tree.rows.find((x) => x.role === 'gpu')?.privMB ?? 0)
  if (i % 4 === 0 || i === clicks) {
    process.stdout.write(`  ${String(i).padStart(3)}: R=${series.renderer[i].toFixed(1)} G=${series.gpu[i].toFixed(1)}\n`)
  }
}

/** 最小二乘：斜率（每轮 MB）、R²。 */
function regress(ys) {
  const n = ys.length
  const xs = ys.map((_, i) => i)
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxy = 0
  let sxx = 0
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my)
    sxx += (xs[i] - mx) ** 2
  }
  const slope = sxy / sxx
  const intercept = my - slope * mx
  let ssRes = 0
  let ssTot = 0
  for (let i = 0; i < n; i++) {
    ssRes += (ys[i] - (intercept + slope * xs[i])) ** 2
    ssTot += (ys[i] - my) ** 2
  }
  return { slope, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot, mean: my }
}

/** 同相位：按 (i % period) 分组，组内首末对比。 */
function samePhase(ys, period) {
  const groups = Array.from({ length: period }, () => [])
  ys.forEach((v, i) => groups[i % period].push(v))
  return groups.map((g) => ({
    first: g[0],
    last: g[g.length - 1],
    delta: g[g.length - 1] - g[0],
    count: g.length,
    min: Math.min(...g),
    max: Math.max(...g)
  }))
}

/** 第一个完整周期 vs 最后第一个完整周期 的峰谷。 */
function cycleWindows(ys, period) {
  const out = []
  for (let start = 0; start + period <= ys.length; start += period) {
    const w = ys.slice(start, start + period)
    out.push({ start, min: Math.min(...w), max: Math.max(...w), avg: w.reduce((a, b) => a + b, 0) / w.length })
  }
  return out
}

const fnum = (v, d = 2) => (v >= 0 ? ' ' : '') + v.toFixed(d)
const pad = (s, w) => String(s).padEnd(w)

for (const key of ['renderer', 'gpu']) {
  const ys = series[key]
  const { slope, r2, mean } = regress(ys)
  console.log(`\n${'='.repeat(72)}`)
  console.log(`${key.toUpperCase()}  —— 均值 ${mean.toFixed(1)} MB，全程 ${Math.min(...ys).toFixed(1)} ~ ${Math.max(...ys).toFixed(1)} MB`)
  console.log('='.repeat(72))

  console.log(`\n[1] 线性回归：斜率 ${fnum(slope, 3)} MB/次，R² = ${r2.toFixed(3)}`)
  console.log(`    判读：R² < 0.3 → 数据基本没有单调趋势，斜率为噪声`)
  console.log(`    ${clicks} 次外推总量 = ${(slope * clicks).toFixed(1)} MB`)

  console.log(`\n[2] 同相位（每 ${nSessions} 轮为同相位）：`)

  const sp = samePhase(ys, nSessions)
  sp.forEach((g, idx) => {
    console.log(
      `    相位 ${idx}: 首 ${g.first.toFixed(1)} → 末 ${g.last.toFixed(1)}  Δ ${fnum(g.delta, 1)}` +
      `  （${g.count} 样本，区间 ${g.min.toFixed(1)}~${g.max.toFixed(1)}）`
    )
  })
  const phaseDeltas = sp.map((g) => g.delta)
  const avgPhase = phaseDeltas.reduce((a, b) => a + b, 0) / phaseDeltas.length
  console.log(`    同相位平均 Δ = ${fnum(avgPhase, 2)} MB / ${(clicks / nSessions).toFixed(1)} 个周期` +
    `  ⇒ 折合每周期 ${fnum(avgPhase / (clicks / nSessions), 2)} MB`)

  console.log(`\n[3] 周期间峰谷漂移：`)
  const cw = cycleWindows(ys, nSessions)
  cw.forEach((w) => {
    console.log(`    周期@${String(w.start).padStart(2)}: 均值 ${w.avg.toFixed(1)}  谷 ${w.min.toFixed(1)}  峰 ${w.max.toFixed(1)}`)
  })
  if (cw.length >= 2) {
    const first = cw[0]
    const last = cw[cw.length - 1]
    console.log(
      `    首周期 → 末周期：均值 ${fnum(last.avg - first.avg, 1)}  谷 ${fnum(last.min - first.min, 1)}  峰 ${fnum(last.max - first.max, 1)} MB`
    )
  }
}

// ---- 总判据 ----
const rReg = regress(series.renderer)
const gReg = regress(series.gpu)
const rPhase = samePhase(series.renderer, nSessions).map((g) => g.delta)
const gPhase = samePhase(series.gpu, nSessions).map((g) => g.delta)
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length

console.log(`\n${'='.repeat(72)}`)
console.log('结论')
console.log('='.repeat(72))
const verdict = (name, reg, phase) => {
  const perCycle = avg(phase)
  const leak = reg.r2 >= 0.3 && reg.slope > 0.05 && perCycle > 0.3
  console.log(
    `${name}: R²=${reg.r2.toFixed(3)} 回归 ${fnum(reg.slope, 3)} MB/次 ` +
    `同相位 ${fnum(perCycle, 2)} MB/周期 → ${leak ? '⚠️  真泄漏' : '✅ 有上限的缓存震荡，非泄漏'}`
  )
  return leak
}
const rLeak = verdict('renderer', rReg, rPhase)
const gLeak = verdict('gpu     ', gReg, gPhase)
console.log(`\n综合判定：${rLeak || gLeak ? '存在真泄漏' : 'T-089 判定为伪阳性 —— 切换会话不构成无界泄漏'}`)
ws.close()
