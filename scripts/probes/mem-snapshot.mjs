// 读 diagnostics:memory 实时快照（T-047 加的 LOH 指标在这里）。
// 用法: node scripts/probes/mem-snapshot.mjs [port]
//
// 为什么要它：worker 的 sessions / managed / loh 只能靠这条通道即时问，
// 壳每 5s/5min 写日志是采样，瞬时状态要单独问一次。
//
// 字段口径（src/shared/diagnostics-types.ts 的 WorkerMemoryRow）：
//   全部是 **bytes**，不是 MB。largeObjectHeapBytes / totalAllocatedBytes / sessionCount
//   在 worker 是老版本时为 undefined（**不是 0**）—— 0 会被误读成「LOH 很健康」。

const PORT = process.argv[2] || '9334'

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  const evaluate = (expression, awaitPromise = false) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => {
        if (m.result?.exceptionDetails) return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        res(m.result?.result?.value)
      })
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise } }))
    })
  return { evaluate, close: () => ws.close() }
}

const mb = (v) => (v == null ? '—' : (v / 1048576).toFixed(1) + ' MB')

;(async () => {
  const { evaluate, close } = await connect()
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify(r)).catch(e => 'ERR:' + (e && e.message))`,
    true
  )
  if (typeof raw === 'string' && raw.startsWith('ERR:')) {
    console.error('调用失败:', raw.slice(0, 300))
    process.exit(1)
  }
  const data = JSON.parse(raw)

  const w = data.worker
  if (!w) {
    console.log('worker: null（worker 没起 / 超时 / 采样失败）')
    if (data.warnings?.length) console.log('warnings:', data.warnings.join(' | '))
    close()
    return
  }

  console.log('worker:')
  console.log(`  pid            ${w.pid}`)
  console.log(`  workingSet     ${mb(w.workingSetBytes)}`)
  console.log(`  managed        ${mb(w.managedBytes)}`)
  console.log(`  heap           ${mb(w.heapBytes)}`)
  console.log(`  fragmented     ${mb(w.fragmentedBytes)}`)
  console.log(`  largeObjectHeap ${mb(w.largeObjectHeapBytes)}${w.largeObjectHeapBytes == null ? '  ← worker 未提供该指标' : ''}`)
  console.log(`  totalAllocated  ${mb(w.totalAllocatedBytes)}${w.totalAllocatedBytes == null ? '  ← worker 未提供该指标' : ''}`)
  console.log(`  sessionCount    ${w.sessionCount == null ? '—' : w.sessionCount}`)

  // 汇总行，便于贴进文档
  console.log()
  console.log(
    `汇总: ws=${mb(w.workingSetBytes)} managed=${mb(w.managedBytes)} ` +
      `loh=${mb(w.largeObjectHeapBytes)} frag=${mb(w.fragmentedBytes)} sessions=${w.sessionCount ?? '—'}`
  )
  if (data.warnings?.length) console.log('warnings:', data.warnings.join(' | '))
  close()
})().catch((e) => { console.error('探针失败:', e.message); process.exit(1) })
