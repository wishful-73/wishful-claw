/*
 * 定时任务真写链路闭环：建 → 查 → 改 → 删。
 *
 * 只读探针只能证明通道注册了，证明不了「任务真能建出来、规则能读回来」。
 * 这里走完整一圈，最后**必然删除**，不留脏数据。
 *
 * 安全设计：
 *   - `kind: 'every'` + `every: 3600000`（1 小时），跑脚本这几秒不可能触发；
 *   - 名字带 `__probe__` 前缀，万一脚本中途崩了，人一眼能认出来去删；
 *   - 结尾无条件 delete，并用 `cron:list` 复查「条数回到起点」。
 *
 * 跑法：node scripts/probes/cron-roundtrip.mjs [--port 9334]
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

const before = await invoke('cron:list', { includeDeleted: true })
const beforeRows = Array.isArray(before?.v) ? before.v : []

// 先扫掉上一轮脚本中途失败留下的同名脏数据（`cron:add` 返回 `{jobId}` 而不是 `{id}`，
// 第一版探针按 `id` 取值为空，任务建成了却没删掉）。
for (const r of beforeRows) {
  if (typeof r?.name === 'string' && r.name.startsWith('__probe__')) {
    const d = await invoke('cron:delete', { jobId: r.id })
    console.log(`清理上一轮残留 ${r.id?.slice(0, 8)}… → ${JSON.stringify(d?.v)?.slice(0, 60)}`)
  }
}
const cleaned = await invoke('cron:list', null)
const beforeCount = Array.isArray(cleaned?.v) ? cleaned.v.length : -1
console.log(`起始 cron:list（不含已删）= ${beforeCount} 条`)

// ── 1. 建 ─────────────────────────────────────────────
const created = await invoke('cron:add', {
  name: '__probe__ 自动化闭环',
  prompt: '__probe__ 这条由脚本创建，脚本结束前会删除',
  schedule: { kind: 'every', every: 3600000 },
})
// 返回形如 `{ jobId, name, schedule, success }` —— 字段是 `jobId`，不是 `id`。
const job = created?.v
const jobId = job?.jobId ?? job?.id ?? job?.job?.id
check(!!jobId, 'cron:add 返回了 jobId', jobId ? jobId.slice(0, 8) + '…' : JSON.stringify(job)?.slice(0, 120))

// ── 2. 查：能查到，且 schedule 是对象不是字符串 ─────────
//
// 全程用**默认** list。`includeDeleted:true` 会把历史墓碑也捞出来，
// 拿它比条数会得出「建一条涨 8 条」这种鬼话。
const afterAdd = await invoke('cron:list', null)
const rows = Array.isArray(afterAdd?.v) ? afterAdd.v : []
check(rows.length === beforeCount + 1, 'cron:list 条数 +1', `${beforeCount} → ${rows.length}`)
const mine = rows.find((r) => r.id === jobId)
check(!!mine, '按 id 能查回刚建的任务')
if (mine) {
  // 这条是 cron.rs 头部注释里的坑：schedule 若是字符串，schedule.kind 永远 undefined
  check(
    mine.schedule && typeof mine.schedule === 'object' && !Array.isArray(mine.schedule),
    'schedule 是对象（不是被双重编码的字符串）',
    `kind=${mine.schedule?.kind} every=${mine.schedule?.every}`
  )
  check(mine.name === '__probe__ 自动化闭环', 'name 原样读回', JSON.stringify(mine.name))
}

// ── 3. 改：toggle ─────────────────────────────────────
const toggled = await invoke('cron:toggle', { jobId, enabled: false })
check(toggled?.ok && !toggled.v?.error, 'cron:toggle 成功', JSON.stringify(toggled?.v)?.slice(0, 80))
const afterToggle = await invoke('cron:list', null)
const toggledRow = (afterToggle?.v ?? []).find((r) => r.id === jobId)
check(
  toggledRow?.enabled === false || toggledRow?.enabled === 0,
  'toggle 后 enabled=false',
  `enabled=${JSON.stringify(toggledRow?.enabled)}`
)

// ── 4. 删 ─────────────────────────────────────────────
const deleted = await invoke('cron:delete', { jobId })
check(deleted?.ok && !deleted.v?.error, 'cron:delete 成功', JSON.stringify(deleted?.v)?.slice(0, 80))

// ── 5. 复查：条数回到起点 ──────────────────────────────
//
// ⚠ 这里必须用**默认** list（`includeDeleted` 缺省为 false）。
// `cron:delete` 是软删除（置 `deleted=1`），带 `includeDeleted:true` 查当然还看得见，
// 拿那个当判据会误判成「删了没生效」—— 第一版探针就这么假失败了。
const afterDel = await invoke('cron:list', null)
const afterCount = Array.isArray(afterDel?.v) ? afterDel.v.length : -1
check(afterCount === beforeCount, 'cron:list（不含已删）条数回到起点', `${beforeCount} → ${afterCount}`)
const ghost = (afterDel?.v ?? []).find((r) => r.id === jobId)
check(!ghost, '默认列表里不再出现该 id')

const tomb = await invoke('cron:list', { includeDeleted: true })
const tombRow = (tomb?.v ?? []).find((r) => r.id === jobId)
check(!!tombRow, '软删除墓碑在 includeDeleted:true 下仍可见', JSON.stringify(tombRow?.deletedAt ?? null))

console.log('')
console.log(`== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
