// T-135：读 diagnostics:memory 里的 unhandledChannels，确认「未登记 channel」按域计数。
// 用法: node scripts/probes/unhandled-channels.mjs [port]
//
// 存在的理由：`bridge.rs` 兜底把未知 channel 转发给 worker，失败只写日志。
// 日志是逐条的、会被刷走；`unhandledChannels` 是**按域聚合的计数**，
// 能一眼看出「哪一域整块没接」，是判断壳健壮性的唯一稳定观测点。

const PORT = process.argv[2] || '9334'

async function connect(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const evaluate = (expression, awaitPromise = false) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => {
        if (m.result?.exceptionDetails)
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)))
        res(m.result?.result?.value)
      })
      ws.send(
        JSON.stringify({
          id: i,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise }
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

;(async () => {
  const { evaluate, close } = await connect(PORT)
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify({
       unhandled: r.unhandledChannels ?? null,
       paneCount: r.paneCount ?? null,
       workerSessions: r.worker?.sessionCount ?? null
     })).catch(e => JSON.stringify({ error: String(e) }))`,
    true
  )

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    console.error('解析失败，原始返回：', raw)
    close()
    process.exit(1)
  }

  console.log('paneCount:', data.paneCount, ' workerSessions:', data.workerSessions)
  const list = data.unhandled
  if (!Array.isArray(list)) {
    console.log('unhandledChannels:', list)
  } else if (list.length === 0) {
    console.log('\n✅ 零条未登记 channel')
  } else {
    console.log('\n未登记 channel 按域聚合（次数降序）:')
    for (const row of list) {
      console.log(`  ${String(row.count).padStart(5)}  ${row.domain}`)
    }
    console.log('\n判据：某个域几百次 ⇒ 那个域整块没接，按 domain 回去查 bridge dispatch。')
  }
  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
