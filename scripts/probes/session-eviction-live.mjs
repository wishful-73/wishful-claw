// T-135：真实触发 T-040 的会话淘汰闸（容量闸 + 时间闸）。
//
// 用法: node scripts/probes/session-eviction-live.mjs [port] [会话数]
//
// 为什么需要它：T-040 上线（2026-11-05）至今，dev 壳日志里
// `session conversation evicted` **零条命中** —— 也就是说那条闸从来没被真实触发过。
// T-133 的回归只验了纯函数内核 + 进程内直接调 `GetOrCreate`，
// 没证明「壳在真实运行时会不会走到那条路径」。
//
// 本探针的做法：**把容量打满**，让闸必然要砍人。
//   - 容量闸（Sweep）在每次 `GetOrCreate` 时检查，超过 MaxRetainedSessions(8) 就砍最旧的；
//   - 触发条件是「后端真的建了会话条目」，而条目只在**发过消息**时建立（会话前后端分离）。
//
// 判据（别改成「看 ws 涨没涨」）：
//   ① 日志里出现 `session conversation evicted ... reason=capacity`
//      —— 这是闸真的跑了的唯一直接证据；
//   ② `sessions` 被压在 8 附近，不随发送次数线性增长；
//   ③ 每条被砍的 key 都不以 `__` 开头（受保护前缀不该被容量闸碰）。
//
// ⚠️ 会真的发消息、产生多次模型调用。dataDir 必须是 dev 库。

const PORT = process.argv[2] || '9334'
const ROUNDS = Number(process.argv[3] || 12)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
          params: { expression, returnByValue: true, awaitPromise }
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

const mb = (b) => (b == null ? '—' : (b / 1048576).toFixed(1))

async function snap(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify(r)).catch(() => 'ERR')`,
    true
  )
  try {
    return JSON.parse(raw).worker
  } catch {
    return null
  }
}

/** 会话缓存细节（T-039 的观测通道）：key → 消息条数。 */
async function cacheDetail(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('worker/session-cache').then(r => JSON.stringify(r)).catch(e => JSON.stringify({ error: String(e) }))`,
    true
  )
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** 发一条消息并等它落定。返回是否成功把消息发出去。 */
async function sendOne(evaluate, index) {
  const typed = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '找不到 contenteditable' })
    el.focus()
    el.innerHTML = '<p>第 ${index} 轮：只回复"ok"，不要调用任何工具。</p>'
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }))
    return JSON.stringify({ ok: true })
  })()`)

  let ok = false
  try {
    ok = JSON.parse(typed).ok
  } catch {
    ok = false
  }
  if (!ok) return false

  await sleep(900)
  await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return 'no-editor'
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    }))
    return 'sent'
  })()`)
  return true
}

/** 新建一个会话（走真实的 store action），确保每次都落到**不同**的 sessionId。 */
async function newSession(evaluate) {
  const raw = await evaluate(`(async () => {
    try {
      // 注意路径是 /src/stores/（复数），不是 /src/store/
      const mod = await import('/src/stores/chat-store.ts')
      const useChatStore = mod.useChatStore
      if (!useChatStore) return JSON.stringify({ ok: false, reason: 'no useChatStore export' })
      const state = useChatStore.getState()
      if (typeof state.createSession !== 'function') {
        return JSON.stringify({ ok: false, reason: 'createSession 不存在', keys: Object.keys(state).slice(0, 50) })
      }
      // 签名：createSession(mode, projectId?, options?) => string(id)
      const mode = state.activeMode || 'chat'
      const id = state.createSession(mode, null)
      if (typeof state.setActiveSession === 'function') {
        await state.setActiveSession(id)
      }
      return JSON.stringify({ ok: true, id, mode })
    } catch (e) {
      return JSON.stringify({ ok: false, reason: String(e) })
    }
  })()`, true)
  try {
    return JSON.parse(raw)
  } catch {
    return { ok: false, reason: raw }
  }
}

;(async () => {
  const { evaluate, close } = await connect()

  // 数据目录硬闸：不是 dev 库就拒绝跑（会真发消息）
  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('项目数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev/test 目录，拒绝在真实库上造负载。')
    close()
    process.exit(1)
  }

  const w0 = await snap(evaluate)
  const c0 = await cacheDetail(evaluate)
  console.log('\n=== 基线 ===')
  console.log(`  worker: sessions=${w0?.sessionCount} ws=${mb(w0?.workingSetBytes)} managed=${mb(w0?.managedBytes)} loh=${mb(w0?.largeObjectHeapBytes)}`)
  console.log(`  缓存明细: ${JSON.stringify(c0)?.slice(0, 300)}`)

  const probes = []
  for (let i = 1; i <= ROUNDS; i++) {
    const created = await newSession(evaluate)
    if (!created.ok) {
      console.log(`\n⚠️ 第 ${i} 轮建会话失败：${created.reason}`)
      if (created.keys) console.log('   store keys:', created.keys.join(', '))
      break
    }

    const sent = await sendOne(evaluate, i)
    await sleep(6000)
    const w = await snap(evaluate)
    probes.push({ i, sessionId: created.id, sent, sessions: w?.sessionCount, ws: w?.workingSetBytes, managed: w?.managedBytes })
    console.log(
      `  第 ${String(i).padStart(2)} 轮  id=${String(created.id).slice(0, 18).padEnd(18)}  ` +
        `sessions=${String(w?.sessionCount).padStart(2)}  ws=${mb(w?.workingSetBytes).padStart(5)}MB  ` +
        `managed=${mb(w?.managedBytes).padStart(5)}MB`
    )
  }

  console.log('\n=== 静置等后台时钟（Timer 每 10 分钟一次；容量闸在每次 GetOrCreate 时也会跑）===')
  await sleep(5000)
  const wEnd = await snap(evaluate)
  const cEnd = await cacheDetail(evaluate)
  console.log(`  sessions=${wEnd?.sessionCount}  ws=${mb(wEnd?.workingSetBytes)}MB  managed=${mb(wEnd?.managedBytes)}MB`)

  console.log('\n=== 汇总 ===')
  const peak = Math.max(...probes.map((p) => p.sessions ?? 0))
  console.log(`  发送轮次:        ${probes.length}`)
  console.log(`  sessions 峰值:   ${peak}`)
  console.log(`  sessions 末值:   ${wEnd?.sessionCount}`)
  console.log(`  是否压住上限:    ${peak <= 9 ? '✅ 是（MaxRetainedSessions=8）' : '❌ 否，可能闸没跑'}`)
  console.log(`\n  末态缓存明细: ${JSON.stringify(cEnd)?.slice(0, 500)}`)
  console.log('\n  下一步：查日志里有没有 evicted 记录')
  console.log(`  Select-String -Path "$env:USERPROFILE\\.wishful-claw-tauri-dev\\logs\\$(Get-Date -f yyyy-MM-dd).log" -Pattern "session conversation evicted"`)

  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
