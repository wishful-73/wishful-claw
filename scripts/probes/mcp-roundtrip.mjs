/*
 * MCP 服务器配置闭环：加 → 查 → 删。
 *
 * 只验**配置层**（`mcp.rs` 的 list/add/update/remove，落盘 `mcp-servers.json`）。
 * `mcp:connect` 一类运行时要真起子进程连 server，这里不碰 —— 没有真 server 可连时
 * 那条路径验不出东西，反而会留一个活着的 stdio 子进程。
 *
 * 安全设计：id / name 带 `__probe__` 前缀，结尾无条件 remove，并复查列表回到起点。
 *
 * 跑法：node scripts/probes/mcp-roundtrip.mjs [--port 9334]
 */
const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'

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

const probeId = '__probe__mcp'
const nameOf = (s) => s?.name ?? s?.id ?? ''

// 先清残留
const pre = await invoke('mcp:list', null)
const preRows = Array.isArray(pre?.v) ? pre.v : []
for (const s of preRows) {
  if (String(nameOf(s)).startsWith('__probe__') || String(s?.id ?? '').startsWith('__probe__')) {
    await invoke('mcp:remove', { id: s.id })
    console.log(`清理上一轮残留 ${s.id}`)
  }
}
const before = await invoke('mcp:list', null)
const beforeRows = Array.isArray(before?.v) ? before.v : []
console.log(`起始 mcp:list = ${beforeRows.length} 条`)

// ── 1. 加 ─────────────────────────────────────────────
const added = await invoke('mcp:add', {
  id: probeId,
  name: '__probe__ MCP',
  transport: 'stdio',
  command: 'node',
  args: ['-e', 'process.exit(0)'],
  enabled: false,
})
check(added?.v?.success === true, 'mcp:add 成功', JSON.stringify(added?.v)?.slice(0, 100))

// ── 2. 查 ─────────────────────────────────────────────
const afterAdd = await invoke('mcp:list', null)
const rows = Array.isArray(afterAdd?.v) ? afterAdd.v : []
check(rows.length === beforeRows.length + 1, 'mcp:list 条数 +1', `${beforeRows.length} → ${rows.length}`)
const mine = rows.find((s) => s.id === probeId)
check(!!mine, '按 id 能查回', mine ? `name=${mine.name} command=${mine.command}` : '')
check(mine?.command === 'node', 'command 原样读回', JSON.stringify(mine?.command))
check(
  Array.isArray(mine?.args) && mine.args.length === 2,
  'args 数组原样读回',
  JSON.stringify(mine?.args)
)

// ── 3. 重复 add 应被拒 ────────────────────────────────
const dup = await invoke('mcp:add', { id: probeId, name: 'dup', command: 'node' })
check(dup?.v?.success !== true, '重复 id 被拒绝', JSON.stringify(dup?.v)?.slice(0, 100))

// ── 4. 删 ─────────────────────────────────────────────
const removed = await invoke('mcp:remove', { id: probeId })
check(removed?.v?.success === true, 'mcp:remove 成功', JSON.stringify(removed?.v)?.slice(0, 100))

const afterDel = await invoke('mcp:list', null)
const afterRows = Array.isArray(afterDel?.v) ? afterDel.v : []
check(afterRows.length === beforeRows.length, 'mcp:list 条数回到起点', `${beforeRows.length} → ${afterRows.length}`)
check(!afterRows.some((s) => s.id === probeId), '列表里不再出现该 id')

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
