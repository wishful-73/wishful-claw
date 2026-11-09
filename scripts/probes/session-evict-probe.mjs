// T-040 会话闲置淘汰 —— 真实触发验证。
//
// ## 为什么这条一直没验过
//
// 判据是「闲置 2 小时的会话被丢掉」，靠等学不了：worker 得连续活 2 小时、
// 且中途建立过会话条目。上线至今日志里 `reason=idle` 零条命中，不是闸坏了，
// 是**没人有机会触发它**。
//
// T-138 早就留了覆盖口 `WISHFUL_CLAW_SESSION_IDLE_MS`（默认 2 小时，env 可调），
// 就是为了让这条能被验。这个探针吃的就是那个口子：把阈值压到秒级再跑。
//
// ## 用法
//
// 1. 带阈值启壳（`SweepPeriod = min(10min, 阈值/4)`，10 秒阈值 ⇒ 2.5 秒扫一次）：
//
//      $env:WISHFUL_CLAW_SESSION_IDLE_MS = '10000'
//      npm run dev:tauri -- --no-build
//
// 2. 壳起来后：
//
//      node scripts/probes/session-evict-probe.mjs 9334
//
// ## 判据
//
//   ① 发消息后 `worker/session-cache` 的 sessionCount 从 0 变非 0（条目真建了）
//   ② 静置后回落到 0（条目真被淘汰了，不是「消息没发出去」的假通过）
//   ③ worker stderr 里出现 `session conversation evicted key=... reason=idle`
//
// 只看 ② 是不够的：如果消息压根没发出去，sessionCount 会一直是 0，看起来也像
// 「淘汰成功」。所以 ① 必须先成立。

const PORT = process.argv[2] || '9334'
const IDLE_HINT_MS = Number(process.env.PROBE_IDLE_MS || 10000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（dev server 起了吗？端口 5273）')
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
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        res(m.result?.result?.value)
      })
      ws.send(
        JSON.stringify({
          id: i,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise },
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

/** `worker/session-cache` → { count, wire } */
async function cache(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('worker/session-cache').then(r => JSON.stringify(r)).catch(e => JSON.stringify({ error: String(e) }))`,
    true
  )
  try {
    const j = JSON.parse(raw)
    return { count: j.sessionCount ?? j.SessionCount ?? null, top: j.topSessions ?? j.TopSessions ?? [] }
  } catch {
    return { count: null, top: [] }
  }
}

;(async () => {
  const { evaluate, close } = await connect()

  // 硬闸：不是 dev 目录就拒绝（会真发消息、真建会话）
  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('项目数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev/test 目录，拒绝在真实库上发消息。')
    close()
    process.exit(1)
  }

  const before = await cache(evaluate)
  console.log(`\n基线 sessionCount = ${before.count}`)

  // ── 发一条消息，逼后端建会话条目 ──
  const typed = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '找不到 contenteditable' })
    el.focus()
    el.innerHTML = '<p>闲置淘汰验证：只回复"收到"，不要调用任何工具。</p>'
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }))
    return JSON.stringify({ ok: true })
  })()`)
  console.log('输入:', typed)

  await sleep(1200)
  await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return 'no-editor'
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    }))
    return 'sent'
  })()`)

  // ── 判据 ①：条目必须真的建起来 ──
  console.log('\n等待会话条目建立（最多 60s）...')
  let peak = 0
  for (let i = 0; i < 12; i++) {
    await sleep(5000)
    const c = await cache(evaluate)
    console.log(`  +${(i + 1) * 5}s  sessionCount=${c.count}  top=${JSON.stringify(c.top).slice(0, 80)}`)
    if ((c.count ?? 0) > peak) peak = c.count ?? 0
    if (peak > 0 && i >= 5) break // 已建起来，且给 agent 一点时间跑完
  }

  if (peak === 0) {
    console.log('\n⚠️ 会话条目始终没建起来 —— 消息可能没发出去，本次结论无效')
    close()
    process.exit(1)
  }
  console.log(`\n✓ 判据①：条目已建立（峰值 ${peak}）`)

  // ── 判据 ②：静置到阈值之后应当回落 ──
  // 清扫周期 = min(10min, 阈值/4)。默认阈值 10s ⇒ 2.5s 一次，
  // 留 4 倍余量（阈值 + 清扫 + agent 尾部活动）足够。
  const waitMs = Math.max(30000, IDLE_HINT_MS * 4)
  console.log(`\n静置观察淘汰（最多 ${Math.round(waitMs / 1000)}s，每 5s 采一次）...`)
  let evicted = false
  let elapsed = 0
  while (elapsed < waitMs) {
    await sleep(5000)
    elapsed += 5000
    const c = await cache(evaluate)
    console.log(`  +${elapsed / 1000}s  sessionCount=${c.count}`)
    if ((c.count ?? 1) === 0) {
      evicted = true
      break
    }
  }

  console.log('\n=== 结论 ===')
  if (evicted) {
    console.log(`✅ 判据②：条目在 ${elapsed / 1000}s 后被淘汰（阈值 ${IDLE_HINT_MS}ms）`)
    console.log('   → 现在去 worker 日志里确认 reason=idle 那一行（判据③）')
  } else {
    console.log(`❌ 判据②：${waitMs / 1000}s 内没有回落 —— 淘汰没触发`)
    console.log('   排查顺序：① 壳启动时带了 WISHFUL_CLAW_SESSION_IDLE_MS 吗')
    console.log('             ② 该会话 key 是不是受保护的 __default__ / 正在跑的 __goal__')
    console.log('             ③ Program.cs 的清扫 Timer 起了吗')
  }

  close()
  process.exit(evicted ? 0 : 1)
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
