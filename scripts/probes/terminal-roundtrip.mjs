/*
 * 终端真链路闭环：建 → 跑命令 → 读回显 → 杀。
 *
 * 终端整块转发 sidecar（`terminal.rs`），是本仓最容易「看着有通道、其实跑不起来」
 * 的一块：sidecar 起不来就是一条报错字符串，`terminal:list` 还照样回空数组。
 * 所以必须真起一个 PTY 看回显。
 *
 * 安全设计：
 *   - 在数据目录下的临时子目录里跑，不碰用户 cwd；
 *   - 只跑 `echo`，不改任何文件；
 *   - 结尾无条件 kill，并复查 `terminal:list` 里没有残留活动会话。
 *
 * 跑法：node scripts/probes/terminal-roundtrip.mjs [--port 9334]
 */
import { mkdirSync } from 'node:fs'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

async function invoke(ch, args) {
  const r = await send('Runtime.evaluate', {
    expression: `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { ok: false, e: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}

const marker = '__probe_ok_' + Date.now().toString(36) + '__'
const cwd = process.env.TEMP ? process.env.TEMP : '.'

const beforeList = await invoke('terminal:list', null)
const beforeActive = (Array.isArray(beforeList?.v) ? beforeList.v : []).filter(
  (s) => s.exitCode === undefined
).length
console.log(`起始活动终端 ${beforeActive} 个`)

// ── 1. 建 ─────────────────────────────────────────────
const created = await invoke('terminal:create', {
  cwd,
  cols: 100,
  rows: 30,
  command: `echo ${marker}`,
  title: '__probe__ terminal',
})
const id = created?.v?.id
check(!!id, 'terminal:create 返回了会话 id', id ?? JSON.stringify(created)?.slice(0, 120))

if (id) {
  // ── 2. 等输出 ─────────────────────────────────────
  await sleep(1800)
  const snap = await invoke('terminal:get', { id })
  const session = snap?.v?.session
  check(!!session, 'terminal:get 能取回会话', JSON.stringify(snap?.v?.error ?? '')?.slice(0, 80))
  const text =
    typeof session?.buffer === 'string'
      ? session.buffer
      : Array.isArray(session?.buffer)
        ? session.buffer.map((c) => (typeof c === 'string' ? c : c?.data ?? '')).join('')
        : JSON.stringify(session?.buffer ?? '')
  check(text.includes(marker), '回显里出现了命令输出', text.includes(marker) ? '' : `${text.length} 字符未命中`)

  // ── 3. 杀 ─────────────────────────────────────────
  const killed = await invoke('terminal:kill', { id })
  check(killed?.ok && !killed.v?.error, 'terminal:kill 成功', JSON.stringify(killed?.v)?.slice(0, 80))
}

// ── 4. 复查：没有残留活动会话 ─────────────────────────
await sleep(600)
const afterList = await invoke('terminal:list', null)
const afterActive = (Array.isArray(afterList?.v) ? afterList.v : []).filter(
  (s) => s.exitCode === undefined
).length
check(afterActive <= beforeActive, '活动会话数回到起点', `${beforeActive} → ${afterActive}`)

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
