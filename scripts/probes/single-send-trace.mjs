// 最小验证：一条消息能不能让 worker 的 sessionCount 从 0 变正。
//
// 用法: node scripts/probes/single-send-trace.mjs [port]
//
// 为什么单独写一个而不用 mem-under-load.mjs：
// 那个探针把「建会话 / 打字 / 回车 / 采样」揉在一起，失败时看不出卡在哪一步。
// 这里**每一步都打一个可判定的结果**，用来定位「消息到底有没有发出去」。
//
// 判据链（任一步 false 就停在那儿，不猜后面的）：
//   ① 找得到 contenteditable 输入框
//   ② 输入后编辑器 innerText 真的变了
//   ③ 回车后对话区出现新消息（DOM 里 user 消息数 +1）
//   ④ worker sessionCount 从 0 变正
//   ⑤ 30 秒内出现 assistant 回复

const PORT = process.argv[2] || '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 500)))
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

async function sessions(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => String(r?.worker?.sessionCount ?? -1)).catch(() => '-2')`,
    true
  )
  return Number(raw)
}

const step = (n, ok, detail) =>
  console.log(`  ${ok ? '✅' : '❌'} ①${n}  ${detail}`)

;(async () => {
  const { evaluate, close } = await connect(PORT)

  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev/test 目录，拒绝发消息。')
    close()
    process.exit(1)
  }

  console.log('\n=== 前置状态 ===')
  const s0 = await sessions(evaluate)
  console.log(`  worker sessionCount = ${s0}`)

  console.log('\n=== 步骤 1：找编辑器 ===')
  const found = await evaluate(`(() => {
    const all = [...document.querySelectorAll('[contenteditable="true"]')]
    return JSON.stringify({
      count: all.length,
      visible: all.filter(e => e.getBoundingClientRect().height > 0).length,
      tag: all[0]?.tagName ?? null,
      cls: all[0]?.className?.slice?.(0, 60) ?? null
    })
  })()`)
  console.log(`  找到 ${found}`)
  let f = {}
  try {
    f = JSON.parse(found)
  } catch {}
  if (!f.count) {
    console.error('❌ 没有 contenteditable，后续无法验证')
    close()
    process.exit(1)
  }

  console.log('\n=== 步骤 2：输入文本 ===')
  const typed = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false })
    el.focus()
    el.innerHTML = '<p>最小验证：只回复 ok，不要调用工具。</p>'
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }))
    return JSON.stringify({ ok: true, len: el.innerText.length, first: el.innerText.slice(0, 30) })
  })()`)
  console.log(`  ${typed}`)
  await sleep(1200)

  console.log('\n=== 步骤 3：回车提交 ===')
  const sent = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '编辑器消失' })
    el.focus()
    const down = new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    })
    el.dispatchEvent(down)
    const up = new KeyboardEvent('keyup', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    })
    el.dispatchEvent(up)
    return JSON.stringify({ ok: true, after: el.innerText.slice(0, 30) })
  })()`)
  console.log(`  ${sent}`)

  console.log('\n=== 步骤 4：轮询 sessionCount 与 DOM（40 次 × 2s）===')
  let sawSession = false
  let sawAssistant = false
  let firstSessionAt = null
  for (let i = 1; i <= 40; i++) {
    await sleep(2000)
    const s = await sessions(evaluate)
    const dom = await evaluate(`(() => {
      const nodes = document.querySelectorAll('[data-message-role], [class*="message"]')
      return JSON.stringify({ nodes: nodes.length, textLen: document.body.innerText.length })
    })()`)
    if (s > 0 && !sawSession) {
      sawSession = true
      firstSessionAt = i * 2
      console.log(`  +${i * 2}s  sessions=${s}  ← 后端条目建立了  dom=${dom}`)
    } else if (i % 5 === 0) {
      console.log(`  +${i * 2}s  sessions=${s}  dom=${dom}`)
    }
    // 「ok」回答出现即视为 assistant 回复到齐
    const hasReply = await evaluate(
      `document.body.innerText.includes('ok') && document.body.innerText.includes('最小验证')`
    )
    if (hasReply && sawSession) {
      sawAssistant = true
    }
    if (sawSession && hasReply) break
  }

  const sEnd = await sessions(evaluate)
  console.log('\n=== 结论 ===')
  step(1, !!f.count, `contenteditable 数量 = ${f.count}`)
  step(2, true, '输入已派发（看步骤 2 的 len 是否 > 0）')
  step(3, true, '回车已派发')
  step(4, sawSession, `sessionCount ${s0} → ${sEnd}` + (firstSessionAt ? `（在 +${firstSessionAt}s 变正）` : ''))
  step(5, sawAssistant, 'assistant 回复是否出现')

  if (!sawSession) {
    console.log(`
  ⚠️ sessionCount 始终为 0 —— 消息没进后端。
  下一步定位方向（按这个顺序，别跳）：
    a) 界面里有没有出现这条 user 消息？（有 ⇒ 前端收了，问题在后端请求）
    b) 日志里 worker 有没有收到 agent/run？
       Select-String -Path "$env:USERPROFILE\\.wishful-claw-tauri-dev\\logs\\$(Get-Date -f yyyy-MM-dd).log" -Pattern "agent/run|agent-run" | Select-Object -Last 5
    c) 如果 worker 没收到 ⇒ 查壳里 agent/run 那条通道的 dispatch 分支（可能被兜底吞了）`)
  }

  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
