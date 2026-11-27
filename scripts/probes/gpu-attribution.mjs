// T-089 角色归因 + 对照组：确认 GPU 进程的增长到底由什么触发。
//
// 刚发现（新事实，此前所有脚本只读 renderer，漏了 GPU 这一半）：
//   20 次切会话 → 总计 +63.4MB
//     gpu      +32.6MB (1.63MB/次)
//     renderer +30.7MB (1.54MB/次)
//     其余 6 个进程全部 0.0
//   ⇒ renderer 只占一半。GPU 涨 = 纹理/瓦片(backing store, tiling)侧。
//
// 三组对照（同一进程，逐进程采样）：
//   idle   完全不操作，只等          → 基线漂移
//   same   反复点「当前会话」        → 有交互但不换内容
//   switch 轮流点不同会话            → 真实切换
//
// 判据：
//   idle 也涨      → 时间漂移，前面所有斜率都要扣掉这个本底
//   same 涨 ≈ switch → 与「切换」无关，是点击/重绘本身
//   same 不涨、switch 涨 → 切换引发，方向对
//
// 用法: node gpu-attribution.mjs --mode switch --cycles 10
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'switch')
const cycles = Number(argOf('--cycles', '10'))
const wait = Number(argOf('--wait', '1300'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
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
    setTimeout(() => reject(new Error('timeout ' + method)), 120000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result.value
}

const N = await evalJs(`document.querySelectorAll('aside button[data-slot="context-menu-trigger"]').length`)
console.log(`侧栏 ${N} 个会话，模式 ${mode}，${cycles} 圈\n`)

// 当前选中项：靠 data-state / aria-selected / class 里的 active 判断
const CURRENT = `(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  for (let i = 0; i < items.length; i++) {
    const el = items[i]
    if (el.getAttribute('data-state') === 'active' || el.getAttribute('aria-selected') === 'true') return i
    if (/(^|\\s)(active|selected)(\\s|$)/.test(el.className || '')) return i
    if (el.getAttribute('data-active') === 'true') return i
  }
  return 0
})()`

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  return 1
})()`)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

const readRoles = () => {
  const tree = sampleTree(0)
  const gpu = tree.rows.find((r) => r.role === 'gpu')?.privMB ?? 0
  const ren = tree.rows.find((r) => r.role === 'renderer')?.privMB ?? 0
  return { gpu, ren, total: tree.privTotalMB }
}

await send('HeapProfiler.collectGarbage')
await new Promise((r) => setTimeout(r, 1500))

const base = readRoles()
console.log(pad('圈', 4) + padL('GPU', 9) + padL('ΔGPU', 8) + padL('renderer', 10) + padL('ΔR', 8) + padL('合计', 9))
console.log('-'.repeat(48))
console.log(pad(0, 4) + padL(base.gpu.toFixed(1), 9) + padL('-', 8) + padL(base.ren.toFixed(1), 10) + padL('-', 8) + padL(base.total.toFixed(1), 9))

let cur = 1 % N
const series = [{ gpu: base.gpu, ren: base.ren, total: base.total }]
for (let c = 1; c <= cycles; c++) {
  for (let h = 0; h < 2; h++) {
    if (mode === 'idle') {
      // 什么都不做
    } else if (mode === 'same') {
      const i = await evalJs(CURRENT)
      await clickI(i)
    } else {
      await clickI(cur)
      cur = (cur + 1) % N
    }
    await new Promise((r) => setTimeout(r, wait))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))

  const r = readRoles()
  const prev = series[series.length - 1]
  series.push(r)
  console.log(
    pad(c, 4) + padL(r.gpu.toFixed(1), 9) + padL((r.gpu - prev.gpu).toFixed(2), 8) +
    padL(r.ren.toFixed(1), 10) + padL((r.ren - prev.ren).toFixed(2), 8) + padL(r.total.toFixed(1), 9)
  )
}

function slopeOf(vals) {
  const n = vals.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = vals.reduce((a, b) => a + b, 0) / n
  let num = 0, den = 0
  for (let i = 0; i < n; i++) { num += (i - mx) * (vals[i] - my); den += (i - mx) ** 2 }
  return den ? num / den : 0
}
const half = series.slice(Math.floor(series.length / 2))
const sg = slopeOf(half.map((p) => p.gpu))
const sr = slopeOf(half.map((p) => p.ren))
const st = slopeOf(half.map((p) => p.total))

console.log(`\n[${mode}] 半段斜率：GPU ${sg.toFixed(2)}  renderer ${sr.toFixed(2)}  合计 ${st.toFixed(2)} MB/圈`)
console.log(`  GPU 占比 ${((sg / (sg + sr || 1)) * 100).toFixed(0)}%`)
ws.close()
