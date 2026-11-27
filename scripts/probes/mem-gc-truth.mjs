// 内存判定：GC 之后能不能回去。判据来自 docs/tauri-memory-report.md ——
// "GC 后回得去就不是泄漏"，必须和 usedJSHeapSize 一起看。
//
// 用法: node scripts/probes/mem-gc-truth.mjs [port] [rounds]
// 退出码: 判定为增长则 exit 1

import { execSync } from 'node:child_process'

const PORT = process.argv[2] || '9334'
const ROUNDS = +(process.argv[3] || 5)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const shellStats = () => {
  const out = execSync(
    `powershell -NoProfile -Command "Get-Process msedgewebview2,wishful-claw -ErrorAction SilentlyContinue | ForEach-Object { \\"$($_.Id),$($_.ProcessName),$([math]::Round($_.WorkingSet64/1MB,1)),$([math]::Round($_.PrivateMemorySize64/1MB,1))\\" }"`,
    { encoding: 'utf8' }
  )
  return out
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [id, name, ws, priv] = l.split(',')
      return { id: +id, name, ws: +ws, priv: +priv }
    })
}

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  const evaluate = (expression) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => {
        if (m.result?.exceptionDetails) return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)))
        res(m.result?.result?.value)
      })
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
    })
  const cdp = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id
      pending.set(i, (m) => res(m.result))
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  return { evaluate, cdp, close: () => ws.close() }
}

const SNAPSHOT = `JSON.stringify((() => {
  const m = performance.memory || {}
  return {
    jsHeap: m.usedJSHeapSize ? Math.round(m.usedJSHeapSize / 1048576 * 10) / 10 : null,
    totalHeap: m.totalJSHeapSize ? Math.round(m.totalJSHeapSize / 1048576 * 10) / 10 : null,
    limit: m.jsHeapSizeLimit ? Math.round(m.jsHeapSizeLimit / 1048576) : null,
    nodes: document.getElementsByTagName('*').length,
    listeners: (window.__listenerCount || null)
  }
})())`

;(async () => {
  const { evaluate, cdp, close } = await connect()

  // 先拿进程基线（renderer 是 webview2 里 Private 最大的那个）
  const before = shellStats()
  const wv = before.filter((p) => p.name === 'msedgewebview2').sort((a, b) => b.priv - a.priv)
  console.log(`进程基线（msedgewebview2 按 private 降序）：`)
  for (const p of wv.slice(0, 4)) console.log(`  PID ${String(p.id).padStart(6)}  WS ${String(p.ws).padStart(7)}  Private ${String(p.priv).padStart(7)} MB`)
  console.log()

  const samples = []
  for (let r = 1; r <= ROUNDS; r++) {
    // 强制 GC + 回收 DOM
    await cdp('HeapProfiler.collectGarbage')
    await cdp('HeapProfiler.collectGarbage')
    await sleep(1200)

    let snap
    try {
      snap = JSON.parse(await evaluate(SNAPSHOT))
    } catch (e) {
      // performance.memory 可能不存在（非 Chromium 或未开启），退化成 DOM 计数
      const nodes = await evaluate(`document.getElementsByTagName('*').length`)
      snap = { jsHeap: null, totalHeap: null, limit: null, nodes, listeners: null }
    }
    samples.push(snap)
    console.log(
      `第 ${r} 轮 GC 后: jsHeap ${String(snap.jsHeap).padStart(6)} MB  ` +
        `total ${String(snap.totalHeap).padStart(6)} MB  nodes ${String(snap.nodes).padStart(5)}`
    )
    await sleep(800)
  }

  const heapVals = samples.map((s) => s.jsHeap).filter((v) => v != null)
  const nodeVals = samples.map((s) => s.nodes)
  console.log()

  if (heapVals.length >= 2) {
    const growth = heapVals[heapVals.length - 1] - heapVals[0]
    const perRound = growth / (heapVals.length - 1)
    // 判据: 5 轮累计增长 < 10 MB 且每轮 < 2 MB 视为无泄漏
    const leak = growth >= 10 && perRound >= 2
    console.log(
      `jsHeap: ${heapVals[0]} → ${heapVals[heapVals.length - 1]} MB，` +
        `累计 ${growth > 0 ? '+' : ''}${growth} MB，每轮 ${perRound.toFixed(2)} MB  ${leak ? '❌ 持续增长' : '✅ 无泄漏'}` +
        `（阈值: 累计 ≥10 MB 且每轮 ≥2 MB）`
    )
    const nodeGrowth = nodeVals[nodeVals.length - 1] - nodeVals[0]
    console.log(`DOM 节点: ${nodeVals[0]} → ${nodeVals[nodeVals.length - 1]}（Δ${nodeGrowth >= 0 ? '+' : ''}${nodeGrowth}）  ${nodeGrowth > 50 ? '❌ 涨了' : '✅ 稳定'}`)

    const after = shellStats()
    const wv2 = after.filter((p) => p.name === 'msedgewebview2').sort((a, b) => b.priv - a.priv)
    const mainBefore = wv[0], mainAfter = wv2[0]
    if (mainBefore && mainAfter && mainBefore.id === mainAfter.id) {
      console.log(
        `主 renderer private: ${mainBefore.priv} → ${mainAfter.priv} MB（Δ${(mainAfter.priv - mainBefore.priv).toFixed(1)}）` +
          ` —— Managed 之外的部分受 V8 编译码/DOM/共享内存影响，需配合 jsHeap 一起看`
      )
    }
    close()
    process.exit(leak ? 1 : 0)
  }

  console.log('⚠️ performance.memory 不可用，只能看 DOM 节点')
  close()
  process.exit(0)
})().catch((e) => {
  console.error('探针失败:', e.message)
  process.exit(1)
})
