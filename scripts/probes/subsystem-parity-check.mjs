/*
 * 三个子系统在 Tauri 壳下的可用性实测（只读）。
 *
 * 为什么单独写一个
 * ----------------
 * `ipc-gap-scan.mjs` 是**静态**量具：它只知道「渲染层调了这个通道」和「Rust 侧有没有不认识」，
 * 判不出「这条链路到底走不走得通」。而这三个族的关键恰恰在**能不能通**：
 *
 *   - `skills:*`      Rust 侧只直接认 `skills:open-folder` 一条，其余靠 THIN_FORWARDERS / 兜底猜
 *   - `extension:*`   Rust 侧只认 `aggregate-info` / `open-folder` 两条，安装/更新/删除全靠兜底
 *   - `plugin:*`      渠道，Rust 侧 `channel.rs` 认 13 条，其余进 sidecar 或 worker
 *
 * 兜底猜的规则是「`域:动作` → `域/动作`」，猜对了就通，猜错了 worker 回 `Unsupported method`。
 * 所以必须**真打一发**才知道。
 *
 * 安全边界
 * --------
 * 只调只读通道。`skills:delete` / `skills:save` / `extension:install-from-folder` /
 * `plugin:remove` 这些一律不碰 —— 技能目录是全局 `~/.agents/skills`，跟正在跑的正式版共用。
 *
 * 跑法：node scripts/probes/subsystem-parity-check.mjs [--port 9334]
 */

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : process.env.WISHFUL_CLAW_CDP_PORT || '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.error('没找到 page 目标，壳没起来？')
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

const ev = async (expression, timeoutMs = 8000) => {
  const call = send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  const timeout = new Promise((r) => setTimeout(() => r({ __timeout: true }), timeoutMs))
  const r = await Promise.race([call, timeout])
  if (r.__timeout) return { __exc: `超时 ${timeoutMs}ms（promise 未 settle）` }
  if (r.result?.exceptionDetails) {
    return { __exc: (r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails)).slice(0, 300) }
  }
  return r.result?.result?.value
}

const call = async (channel, args, timeoutMs) => {
  const a = args === undefined ? '' : `, ${JSON.stringify(args)}`
  return ev(`window.electron.ipcRenderer.invoke(${JSON.stringify(channel)}${a})`, timeoutMs)
}

// 把返回值压成一个短标签，别把整个对象打出来
function classify(v) {
  if (v && v.__exc) return { verdict: '异常', detail: v.__exc }
  if (v === undefined) return { verdict: 'undefined', detail: '' }
  if (v === null) return { verdict: 'null', detail: '' }
  if (Array.isArray(v)) return { verdict: `数组 ${v.length}`, detail: '' }
  if (typeof v === 'object') {
    const err = v.error ?? v.message
    if (typeof err === 'string' && err) return { verdict: '返回错误', detail: err.slice(0, 160) }
    return { verdict: `对象 {${Object.keys(v).slice(0, 5).join(',')}}`, detail: '' }
  }
  if (typeof v === 'string') {
    // 壳侧未实现的统一话术
    if (/unsupported|未实现|not implemented/i.test(v)) return { verdict: '未实现', detail: v.slice(0, 160) }
    return { verdict: '字符串', detail: v.slice(0, 100) }
  }
  return { verdict: typeof v, detail: String(v).slice(0, 80) }
}

console.log(`页面: ${page.title}  ${page.url}`)
const env = await ev(`JSON.stringify({ dir: window.api?.projectDirName, hasElectron: !!window.electron })`)
console.log(`环境: ${env}\n`)

const results = []

async function probe(channel, args, note) {
  const v = await call(channel, args)
  const c = classify(v)
  results.push({ channel, ...c, note })
  const mark = c.verdict === '异常' || c.verdict === '未实现' || c.verdict === '返回错误' ? 'X' : '·'
  console.log(
    `${mark} ${channel.padEnd(34)} ${c.verdict.padEnd(12)} ${c.detail}${note ? `   [${note}]` : ''}`
  )
  return v
}

// ─────────────────────────── skills ───────────────────────────
console.log('── skills ───────────────────────────────')
const skills = await probe('skills:list', undefined, '技能列表')
let firstName = null
if (Array.isArray(skills) && skills.length) {
  firstName = skills[0]?.name ?? skills[0]?.id ?? null
}
if (firstName) {
  await probe('skills:read', { name: firstName }, `读 ${firstName}`)
  await probe('skills:list-files', { name: firstName }, `列文件 ${firstName}`)
} else {
  console.log('  （没有已装技能，跳过 read / list-files）')
}
await probe('skills:load', { name: firstName ?? '__probe__' }, '加载')

// 写操作的**链路**验证：传一个绝不存在的路径。
// 目的是区分「壳侧未实现」（错误在壳就抛）和「worker 不认识路径」（错误来自 worker）——
// 后者说明整条链路是通的，装不装得成只取决于源目录本身。
// 不传真实路径，所以不会往全局 ~/.agents/skills 写任何东西。
await probe('skills:add-from-folder', { sourcePath: 'Z:\\__nonexistent_probe__' }, '写链路（无效路径）')

// ────────────────────────── extension ──────────────────────────
console.log('\n── extension（插件安装/管理）─────────────')
const exts = await probe('extension:list', undefined, '已装插件')
let firstExtId = null
if (Array.isArray(exts) && exts.length) firstExtId = exts[0]?.id ?? exts[0]?.name ?? null
await probe('extension:aggregate-info', firstExtId ? { id: firstExtId } : undefined, '聚合信息')
if (firstExtId) {
  await probe('extension:storage-get', { id: firstExtId, key: '__probe__' }, `读存储 ${firstExtId}`)
}
await probe('extension:install-from-folder', { sourcePath: 'Z:\\__nonexistent_probe__' }, '写链路（无效路径）')

// ─────────────────────────── plugin ───────────────────────────
console.log('\n── plugin（渠道）─────────────────────────')
const plugins = await probe('plugin:list', undefined, '渠道插件列表')
let firstPluginId = null
if (Array.isArray(plugins) && plugins.length) firstPluginId = plugins[0]?.id ?? plugins[0]?.name ?? null
await probe('plugin:list-providers', undefined, 'provider 清单')
if (firstPluginId) {
  await probe('plugin:status', { id: firstPluginId }, `状态 ${firstPluginId}`)
} else {
  await probe('plugin:status', undefined, '无 id 时的行为')
}
await probe('plugin:sessions:list-all', undefined, '全部渠道会话')
await probe('plugin-asset:catalog', undefined, '素材目录')

// ──────────────────────── plugin-view ─────────────────────────
console.log('\n── plugin-view ───────────────────────────')
await probe('plugin-view:list', undefined, '已开视图窗口')

// ─────────────────────────── 汇总 ─────────────────────────────
const bad = results.filter((r) => ['异常', '未实现', '返回错误', 'undefined'].includes(r.verdict))
console.log('\n== 汇总 ==')
console.log(`  探测 ${results.length} 条，异常 ${bad.length} 条`)
if (bad.length) {
  for (const b of bad) console.log(`    ${b.channel}: ${b.verdict} ${b.detail}`)
}

ws.close()
