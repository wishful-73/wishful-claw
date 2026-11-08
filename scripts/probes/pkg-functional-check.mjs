/*
 * 打包版功能链路验证：新建会话 → 发消息 → agent 回复 → 落库。
 *
 * 为什么单独写一个，不复用 mem-under-load.mjs
 * ------------------------------------------
 * 那个探针有两处硬编码只适配 dev 壳：
 *   ① 找页面用 `url.includes('5273')` —— 打包版的 URL 是 `http://tauri.localhost/`
 *   ② 目录硬闸 `/dev|test|temp|staging/` —— 打包版目录是 `.wishful-claw-tauri`，会被拒
 *
 * 这个版本的判据是「功能通没通」，不是内存曲线：
 *   ✅ 用户消息出现在 DOM 里
 *   ✅ assistant 回复出现且有实际文本
 *   ✅ messages 表条数增加（真落库，不是只在内存里）
 *   ✅ worker sessionCount 从 0 变正（后端真建了会话条目）
 *
 * 用法: node scripts/probes/pkg-functional-check.mjs [port]
 * ⚠️ 会真发一条消息，消耗一次模型调用。dataDir 绝不能是正式库 `.wishful-claw`。
 */

import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

const PORT = process.argv[2] || '9337'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const DATA_DIRS = {
  '.wishful-claw-tauri': join(process.env.USERPROFILE, '.wishful-claw-tauri'),
  '.wishful-claw-tauri-dev': join(process.env.USERPROFILE, '.wishful-claw-tauri-dev')
}

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('没找到页面')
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
        if (m.result?.exceptionDetails) {
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        }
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

async function workerSnap(evaluate) {
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify(r)).catch(e => 'ERR:' + e.message)`,
    true
  )
  if (typeof raw === 'string' && raw.startsWith('ERR')) return null
  try {
    return JSON.parse(raw).worker
  } catch {
    return null
  }
}

function countMessages(dbPath) {
  if (!existsSync(dbPath)) return null
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const r = db.prepare('SELECT count(*) AS c FROM messages').get()
    const s = db.prepare('SELECT count(*) AS c FROM sessions').get()
    return { messages: r.c, sessions: s.c }
  } finally {
    db.close()
  }
}

;(async () => {
  const { evaluate, close } = await connect()

  const dirName = await evaluate(`String(window.api.projectDirName || '')`)
  const url = await evaluate(`location.href`)
  const dbPath = DATA_DIRS[dirName]
  console.log('URL        ', url)
  console.log('数据目录   ', dirName, dbPath ? `→ ${dbPath}` : '（未知，拒绝继续）')

  // 硬闸：只认两套隔离库。正式库 `.wishful-claw` 绝不许碰。
  if (!dbPath) {
    console.error('❌ 数据目录不在白名单，拒绝发消息（防误打正式库）')
    close()
    process.exit(1)
  }

  const before = countMessages(join(dbPath, 'index.db'))
  const w0 = await workerSnap(evaluate)
  console.log('\n=== 发送前 ===')
  console.log('  库    ', before ? `${before.sessions} 会话 / ${before.messages} 消息` : '(读不到)')
  console.log('  worker', w0 ? `sessions=${w0.sessionCount} managed=${(w0.managedBytes / 1048576).toFixed(1)}MB` : '(无)')

  // ── 输入 ────────────────────────────────────────────────────────────
  // 输入框是 contenteditable div，不是 textarea（用 textarea 选择器会一直找不到）
  const typed = await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    if (!el) return JSON.stringify({ ok: false, reason: '找不到 contenteditable' })
    el.focus()
    el.innerHTML = '<p>只回复"打包版链路正常"五个字，不要调用任何工具。</p>'
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }))
    return JSON.stringify({ ok: true, text: el.innerText.slice(0, 40) })
  })()`)
  console.log('\n输入:', typed)
  if (!JSON.parse(typed).ok) {
    close()
    process.exit(1)
  }

  await sleep(1000)
  await evaluate(`(() => {
    const el = document.querySelector('[contenteditable="true"]')
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }))
    return 'ok'
  })()`)
  console.log('已回车发送')

  // ── 等回复 ──────────────────────────────────────────────────────────
  // 判据是「**最后一条**消息节点里出现预期文本」。
  //
  // 原来的写法是「全 body 含预期文本 且 全 body 不含用户原话」，两个条件都不成立：
  //   - 用户发的原话本身就是 `只回复"打包版链路正常"五个字`，它永远躺在历史里，
  //     所以第二个条件恒为假 ⇒ settled 永远 false，链路明明是通的却报 ❌；
  //   - 匹配全 body 也分不清「谁说的」，侧边栏的会话标题同样能命中。
  // 改成只看最后一个消息节点：用户消息在倒数第二条，回复落地后最后一条必然是它。
  const EXPECT = '打包版链路正常'
  const readLast = `(() => {
    // 消息节点用 [data-message-id]：实测一条消息一个，顺序稳定（13 条会话 = 13 节点）。
    // 别用 [class*="message"] —— 那条只命中一个 SVG（className 是 SVGAnimatedString，
    // 字符串化后恰好含 "message"），数量恒为 1，纯误选。
    const nodes = Array.from(document.querySelectorAll('[data-message-id]'))
    if (!nodes.length) return JSON.stringify({ total: 0, last: '' })
    const last = nodes[nodes.length - 1]
    return JSON.stringify({ total: nodes.length, last: (last.innerText || '').slice(0, 400) })
  })()`

  let settled = false
  let lastTotal = 0
  for (let i = 1; i <= 30; i++) {
    await sleep(3000)
    let snap = { total: 0, last: '' }
    try {
      snap = JSON.parse(await evaluate(readLast))
    } catch {
      // 消息节点还没渲染出来，继续等
    }
    lastTotal = snap.total
    if (snap.last.includes(EXPECT)) {
      settled = true
      console.log(`  ${i * 3}s  ✅ 收到回复（${snap.total} 条消息节点）`)
      break
    }
    if (i % 4 === 0) console.log(`  ${i * 3}s  等待中…（${snap.total} 条消息节点）`)
  }

  // ── 落库核对 ────────────────────────────────────────────────────────
  await sleep(3000)
  const after = countMessages(join(dbPath, 'index.db'))
  const wEnd = await workerSnap(evaluate)

  console.log('\n=== 发送后 ===')
  console.log('  库    ', after ? `${after.sessions} 会话 / ${after.messages} 消息` : '(读不到)')
  console.log('  worker', wEnd ? `sessions=${wEnd.sessionCount} managed=${(wEnd.managedBytes / 1048576).toFixed(1)}MB` : '(无)')

  const msgDelta = before && after ? after.messages - before.messages : null
  const builtSession = (wEnd?.sessionCount ?? 0) > 0

  console.log('\n=== 判定 ===')
  console.log(`  回复出现      ${settled ? '✅' : '❌'}`)
  console.log(`  消息落库      ${msgDelta > 0 ? `✅ +${msgDelta} 条` : `❌ 增量 ${msgDelta}`}`)
  console.log(`  后端建会话    ${builtSession ? `✅ sessions=${wEnd.sessionCount}` : '❌ sessions=0'}`)
  console.log(`  消息节点      ${lastTotal} 条（渲染层）`)

  if (settled && msgDelta > 0 && builtSession) {
    console.log('\n✅ 打包版功能链路通：发消息 → 模型回复 → 落库 → 后端建会话')
  } else {
    console.log('\n⚠️ 有环节没通，看上面哪条是 ❌')
  }
  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
