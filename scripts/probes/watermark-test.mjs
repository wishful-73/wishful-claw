// T-089 锁定方向：泄漏是否跟「滚动高度 / 水位线」一起长？
//
// 排除线（本轮全部实测，别重复）：
//   - 数据链路 0.02MB/次（153 条 / 49.64MB × 10 次纹丝不动）→ 无罪
//   - backingStorage 恒定 27.13MB、usedJSHeap 恒定 82MB、DOM nodes/listeners 恒定
//   - purge + 连续 5 次 GC 只回收 10% → 真泄漏，不是 Chromium 缓存
//   - 同会话反复访问不变热（1835 每次仍 +4~+5）→ 不是按会话内容的缓存
//   - idle 0.00、same（点当前会话）0.00 → 必须有「真实切换」
//
// 关键新线索（来自 correlate-size 60 轮）：
//   | 会话节点 | 每次增量 |
//   | 1835     | +4.2 +4.7 +4.1 +2.8 +7.1  ← 恒正 |
//   | 459      | -2.5 -1.9 -2.2 -1.5 -10.7 ← 恒负 |
//   差异只在「内容高度」。大会话 scrollHeight≈5958 >> clientHeight 690，小会话不滚。
//
// 假设：useMessageListScroll 的「水位线」(scroll-watermark) 每次切换都往上抬一点，
//       水位线 → 垫高 scrollHeight → Blink 为更长的滚动区维持更多内部结构（含原生侧）。
//       JS 侧 DOM 节点数可以不变（虚拟列表只渲染视口），但滚动区整体高度在长。
//
// 本实验：反复在「大会话」与「小会话」之间切，每次回到大会话后立刻读：
//   scrollHeight / clientHeight / scrollTop / 该容器内元素数 / DOM 总节点 / renderer Private
//
// 判据：
//   scrollHeight 单调上涨  ⇒ 水位线在累积，锁定 scroll-watermark / 救援逻辑
//   scrollHeight 稳定      ⇒ 与高度无关，另找方向
//
// 用法: node watermark-test.mjs [--port 9334] [--cycles 10]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const cycles = Number(argOf('--cycles', '10'))
const wait = Number(argOf('--wait', '1400'))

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
    setTimeout(() => reject(new Error('timeout ' + method)), 180000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300))
  return r.result.value
}

// 定位会话项，按 DOM 节点数排序：最大的和最小的
const plan = await evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  return JSON.stringify(items.map((el, i) => ({
    i,
    label: el.textContent.replace(/\\s+/g,' ').trim().slice(0, 20)
  })))
})()`)
const items = JSON.parse(plan)
console.log('侧栏：')
for (const it of items) console.log(`  [${it.i}] ${it.label}`)

const clickI = (i) => evalJs(`(() => {
  const items = [...document.querySelectorAll('aside button[data-slot="context-menu-trigger"]')]
  if (items.length <= ${i}) return -1
  items[${i}].click()
  return 1
})()`)

// 每次采样：定位当前消息滚动容器并读全部高度数据
const MEASURE = `(() => {
  const probe = document.querySelector('[data-message-content]')
  if (!probe) return JSON.stringify({ err: 'no-message' })
  let el = probe
  let target = null
  while (el && el !== document.body) {
    const cs = getComputedStyle(el)
    if (/(auto|scroll)/.test(cs.overflowY)) { target = el; break }
    el = el.parentElement
  }
  if (!target) target = probe.parentElement
  const style = target ? getComputedStyle(target) : null

  // 水位线通常是 padding-bottom 或一个高 spacer；两者都记
  let spacerMax = 0
  let spacerCount = 0
  if (target) {
    for (const ch of target.children) {
      const h = ch.getBoundingClientRect().height
      if (h > (target.clientHeight || 1) * 1.5) { spacerMax = Math.max(spacerMax, h); spacerCount += 1 }
    }
  }
  return JSON.stringify({
    sh: target ? target.scrollHeight : -1,
    ch: target ? target.clientHeight : -1,
    st: target ? Math.round(target.scrollTop) : -1,
    inEls: target ? target.getElementsByTagName('*').length : -1,
    kids: target ? target.children.length : -1,
    padB: style ? style.paddingBottom : '-',
    marginB: style ? style.marginBottom : '-',
    spacerMax: Math.round(spacerMax),
    spacerCount,
    domNodes: document.getElementsByTagName('*').length
  })
})()`

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

const priv = () => sampleTree(0).rows.find((x) => x.role === 'renderer')?.privMB ?? 0

// 先找出「大会话」与「小会话」的索引：逐个点一次，读 inEls
console.log('\n探测各会话内容量…')
const sizes = []
for (const it of items) {
  await clickI(it.i)
  await new Promise((r) => setTimeout(r, 1800))
  const m = JSON.parse(await evalJs(MEASURE))
  sizes.push({ i: it.i, label: it.label, inEls: m.inEls, sh: m.sh })
  console.log(`  [${it.i}] "${it.label}"  元素 ${m.inEls}  scrollHeight ${m.sh}`)
}
sizes.sort((a, b) => b.inEls - a.inEls)
const big = sizes[0]
const small = sizes[sizes.length - 1]
console.log(`\n大会话 [${big.i}] "${big.label}"（${big.inEls} 元素）  小会话 [${small.i}] "${small.label}"（${small.inEls} 元素）\n`)

await send('HeapProfiler.collectGarbage').catch(() => {})
await new Promise((r) => setTimeout(r, 1500))

console.log(pad('圈', 4) + padL('scrollH', 9) + padL('clientH', 9) + padL('元素', 7) + padL('子节点', 8) +
  padL('padB', 8) + padL('spacer', 8) + padL('总节点', 8) + padL('Private', 10) + padL('Δ', 7))
console.log('-'.repeat(80))

const series = []
for (let c = 0; c <= cycles; c++) {
  // 先去小会话，再回大会话 —— 强制真实切换
  if (c > 0) {
    await clickI(small.i)
    await new Promise((r) => setTimeout(r, wait))
  }
  await clickI(big.i)
  await new Promise((r) => setTimeout(r, wait + 400))
  await send('HeapProfiler.collectGarbage').catch(() => {})
  await new Promise((r) => setTimeout(r, 800))

  const m = JSON.parse(await evalJs(MEASURE))
  const p = priv()
  const prev = series[series.length - 1]
  series.push({ ...m, priv: p })
  console.log(
    pad(c, 4) + padL(m.sh, 9) + padL(m.ch, 9) + padL(m.inEls, 7) + padL(m.kids, 8) +
    padL(m.padB, 8) + padL(m.spacerMax, 8) + padL(m.domNodes, 8) +
    padL(p.toFixed(1), 10) + padL(prev ? (p - prev.priv).toFixed(2) : '-', 7)
  )
}

const first = series[0]
const last = series[series.length - 1]
console.log('\n=== 结论 ===')
console.log(`  scrollHeight ${first.sh} → ${last.sh}  (Δ${last.sh - first.sh})`)
console.log(`  容器内元素 ${first.inEls} → ${last.inEls}  (Δ${last.inEls - first.inEls})`)
console.log(`  子节点数   ${first.kids} → ${last.kids}  (Δ${last.kids - first.kids})`)
console.log(`  paddingBottom ${first.padB} → ${last.padB}`)
console.log(`  最大 spacer  ${first.spacerMax} → ${last.spacerMax}  (Δ${last.spacerMax - first.spacerMax})`)
console.log(`  renderer Private ${first.priv.toFixed(1)} → ${last.priv.toFixed(1)}  (Δ${(last.priv - first.priv).toFixed(1)})`)

if (last.sh > first.sh + 50) {
  console.log('\n  ⚠️ scrollHeight 在长 ⇒ 水位线累积，锁定 scroll-watermark / 救援逻辑')
} else if (last.spacerMax > first.spacerMax + 50) {
  console.log('\n  ⚠️ spacer 高度在长 ⇒ 锁定占位元素')
} else {
  console.log('\n  ✅ 滚动高度稳定 ⇒ 与水位线无关，方向另找')
}
ws.close()
