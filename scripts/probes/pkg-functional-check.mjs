/*
 * 打包版功能链路验证：新建会话 → 发消息 → agent 回复 → 落库。
 *
 * 为什么单独写一个，不复用 mem-under-load.mjs
 * ------------------------------------------
 * 那个探针有两处硬编码只适配 dev 壳：
 *   ① 找页面用 `url.includes('5273')` —— 打包版的 URL 是 `http://tauri.localhost/`
 *   ② 目录硬闸 `/dev|test|temp|staging/` —— 打包版目录是 `.wishful-work`，会被拒
 *
 * 这个版本的判据是「功能通没通」，不是内存曲线：
 *   ✅ 用户消息出现在 DOM 里
 *   ✅ assistant 回复出现且有实际文本
 *   ✅ messages 表条数增加（真落库，不是只在内存里）
 *   ✅ worker sessionCount 从 0 变正（后端真建了会话条目）
 *
 * ⚠️ 库路径不能按 `projectDirName` 硬映射（2026-11-09 踩的坑）
 * ------------------------------------------------------------------
 * 原来这么写过：`projectDirName === '.wishful-work'` ⇒ 就查 `~/.wishful-work`。
 * 结果报「消息落库 ❌ 增量 0」，而消息其实好好地躺在 `~/.wishful-work-dev` 里。
 *
 * 原因在 worker 那一侧：`WishfulClawDataDir` 有一条「源码树判据」——
 * 从 `AppContext.BaseDirectory` 上溯 12 层找 `src/runtime/WishfulClaw.sln`，
 * 找到就把身份从 prod 降成 dev，并把 `~/.wishful-work` 改写成 `~/.wishful-work-dev`。
 * 打包版 exe 放在 `<repo>/release/` 里，也在源码树内 ⇒ 同样被判 dev
 * （所以 `verify-packaged.mjs` 会先把它拷到 `%TEMP%` 再跑，那里在树外）。
 *
 * 那个降级是**对的**（源码树里跑出来的东西不可能是真正的发布版），
 * 错的是探针「壳用哪个库」这件事去猜。所以改成黑盒观测：
 * 发送前后把两套隔离库各数一遍，谁涨了就算谁 —— 不复制生产判据，判据改了也不用修探针。
 *
 * 用法: node scripts/probes/pkg-functional-check.mjs [port]
 * ⚠️ 会真发一条消息，消耗一次模型调用。候选库白名单里绝不允许出现 `.wishful-claw`。
 */

import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

const PORT = process.argv[2] || '9337'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOME = process.env.USERPROFILE

// 白名单 = 本仓自己的两套隔离库。正式库 `.wishful-claw` 永远不在里面。
const CANDIDATES = [join(HOME, '.wishful-work'), join(HOME, '.wishful-work-dev')]

function snapAll() {
  return CANDIDATES.map((dir) => {
    const c = countMessages(join(dir, 'index.db'))
    return { dir, messages: c?.messages ?? null, sessions: c?.sessions ?? null }
  })
}

function describe(snap) {
  return snap.messages == null
    ? `${snap.dir}（读不到）`
    : `${snap.sessions} 会话 / ${snap.messages} 消息  ← ${snap.dir}`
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
  console.log('URL        ', url)
  console.log('项目目录名 ', dirName || '(空)')
  console.log('候选库     ', CANDIDATES.join('  |  '))

  // 硬闸：候选库名单本身就不含正式库，这里再兜一层，防将来有人手改名单。
  if (CANDIDATES.some((d) => /\.wishful-claw$/i.test(d.replace(/[\\/]+$/, '')))) {
    console.error('❌ 候选库名单里出现了正式库 `.wishful-claw`，拒绝继续')
    close()
    process.exit(1)
  }

  const beforeAll = snapAll()
  const w0 = await workerSnap(evaluate)
  console.log('\n=== 发送前 ===')
  for (const s of beforeAll) console.log('  ', describe(s))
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
  const afterAll = snapAll()
  const wEnd = await workerSnap(evaluate)

  console.log('\n=== 发送后 ===')
  for (const s of afterAll) console.log('  ', describe(s))
  console.log('  worker', wEnd ? `sessions=${wEnd.sessionCount} managed=${(wEnd.managedBytes / 1048576).toFixed(1)}MB` : '(无)')

  // 谁涨了算谁。两套库先后被写（比如壳和打包版同时在跑）时取增量最大的那个。
  let hitIndex = -1
  let msgDelta = 0
  for (let i = 0; i < afterAll.length; i++) {
    const b = beforeAll[i]
    const a = afterAll[i]
    if (b.messages == null || a.messages == null) continue
    const d = a.messages - b.messages
    if (d > msgDelta) {
      msgDelta = d
      hitIndex = i
    }
  }
  const builtSession = (wEnd?.sessionCount ?? 0) > 0

  console.log('\n=== 判定 ===')
  console.log(`  回复出现      ${settled ? '✅' : '❌'}`)
  console.log(`  消息落库      ${msgDelta > 0 ? `✅ +${msgDelta} 条 → ${afterAll[hitIndex].dir}` : `❌ 两套库都没涨`}`)
  console.log(`  后端建会话    ${builtSession ? `✅ sessions=${wEnd.sessionCount}` : '❌ sessions=0'}`)
  console.log(`  消息节点      ${lastTotal} 条（渲染层）`)
  if (msgDelta > 0 && hitIndex >= 0 && afterAll[hitIndex].dir.endsWith('-dev')) {
    console.log('  说明：打包版 exe 在源码树内，worker 按源树判据降到 dev 库 —— 装机后不会这样')
  }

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
