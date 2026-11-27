// 真实负载验证：走「发消息 → 建会话 → agent 干活」这条从未测过的路径。
// T-125 的结论全部来自空载（sessions=0），这里是补那个盲区。
//
// 用法: node scripts/probes/mem-under-load.mjs [port]
//
// 判据（这是关键，别改成"看 ws 涨没涨"）：
//   ① worker 的 sessionCount 从 0 变正 —— 这才是"真实负载"的定义。
//      空载时它恒为 0，所以之前所有内存结论都覆盖不到这里。
//   ② managed/loh 在 agent 跑完后能不能回落 —— 只看峰值不算泄漏。
//
// ⚠️ 会真的发一条消息、产生一次模型调用。dataDir 必须是 dev 库。

const PORT = process.argv[2] || '9334'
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
  const cdp = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id
      pending.set(i, (m) => res(m.result))
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  return { evaluate, cdp, close: () => ws.close() }
}

const mb = (b) => (b == null ? '—' : (b / 1048576).toFixed(1))

async function snap(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify(r)).catch(() => 'ERR')`,
    true
  )
  try { return JSON.parse(raw).worker } catch { return null }
}

async function jsState(evaluate, cdp) {
  await cdp('HeapProfiler.collectGarbage')
  await cdp('HeapProfiler.collectGarbage')
  await sleep(900)
  const raw = await evaluate(`JSON.stringify({
    heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576*10)/10 : null,
    nodes: document.getElementsByTagName('*').length
  })`)
  try { return JSON.parse(raw) } catch { return { heap: null, nodes: null } }
}

;(async () => {
  const { evaluate, cdp, close } = await connect()

  // 数据目录硬闸：不是 dev 库就拒绝跑（会真发消息）
  // 注意 projectDirName 是**字符串属性**不是函数（是函数的话 String(值) 会打印函数源码，闸门失效）
  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('项目数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev/test 目录，拒绝在真实库上发消息。')
    close()
    process.exit(1)
  }

  const w0 = await snap(evaluate)
  const j0 = await jsState(evaluate, cdp)
  console.log('\n=== 基线（发送前）===')
  console.log(`  worker: ws=${mb(w0?.workingSetBytes)} managed=${mb(w0?.managedBytes)} loh=${mb(w0?.largeObjectHeapBytes)} sessions=${w0?.sessionCount}`)
  console.log(`  renderer: heap=${j0.heap} MB nodes=${j0.nodes}`)

  // 输入框是 contenteditable div（不是 textarea —— 用 textarea 选择器会一直找不到）
  const typed = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '找不到 contenteditable' })
    el.focus()
    el.innerHTML = '<p>内存负载验证：请只回复"收到"两个字，不要调用任何工具。</p>'
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }))
    return JSON.stringify({ ok: true, text: el.innerText.slice(0, 40) })
  })()`)
  console.log('\n输入:', typed)

  await sleep(1200)
  const sent = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '编辑器消失' })
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    }))
    return JSON.stringify({ ok: true })
  })()`)
  console.log('回车:', sent)

  console.log('\n等待 agent 循环（每 8s 采一次，共 9 次）...')
  const seq = []
  for (let i = 1; i <= 9; i++) {
    await sleep(8000)
    const w = await snap(evaluate)
    seq.push(w)
    console.log(
      `  ${String(i * 8).padStart(3)}s  ws=${mb(w?.workingSetBytes).padStart(6)}  managed=${mb(w?.managedBytes).padStart(6)}  ` +
        `loh=${mb(w?.largeObjectHeapBytes).padStart(6)}  frag=${mb(w?.fragmentedBytes).padStart(5)}  sessions=${w?.sessionCount}`
    )
  }

  // 再等一轮看能不能回落（判据：能回落就不是泄漏）
  console.log('\n静置观察回落（间隔 15s，共 3 次）...')
  for (let i = 1; i <= 3; i++) {
    await sleep(15000)
    const w = await snap(evaluate)
    console.log(`  +${i * 15}s  ws=${mb(w?.workingSetBytes).padStart(6)}  managed=${mb(w?.managedBytes).padStart(6)}  loh=${mb(w?.largeObjectHeapBytes).padStart(6)}  frag=${mb(w?.fragmentedBytes).padStart(5)}  sessions=${w?.sessionCount}`)
  }

  const jEnd = await jsState(evaluate, cdp)
  const last = seq[seq.length - 1]
  const peakManaged = Math.max(...seq.map((s) => s?.managedBytes ?? 0))
  const peakLoh = Math.max(...seq.map((s) => s?.largeObjectHeapBytes ?? 0))

  console.log('\n=== 对比 ===')
  console.log(`  worker sessions: ${w0?.sessionCount} → ${last?.sessionCount}   ← 关键：有没有建后端条目`)
  console.log(`  worker managed:  ${mb(w0?.managedBytes)} → 峰值 ${mb(peakManaged)} → 末值 ${mb(last?.managedBytes)} MB`)
  console.log(`  worker loh:      ${mb(w0?.largeObjectHeapBytes)} → 峰值 ${mb(peakLoh)} → 末值 ${mb(last?.largeObjectHeapBytes)} MB`)
  console.log(`  renderer heap:   ${j0.heap} → ${jEnd.heap} MB    nodes: ${j0.nodes} → ${jEnd.nodes}`)

  const built = (last?.sessionCount ?? 0) > 0
  console.log(built ? '\n✅ 后端会话条目已建立 —— 这次才算真正覆盖到「真实负载」' : '\n⚠️ sessions 仍为 0，消息可能没发出去，结论无效')
  close()
})().catch((e) => { console.error('失败:', e.message); process.exit(1) })
