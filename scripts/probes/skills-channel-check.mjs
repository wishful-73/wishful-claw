/*
 * T-095 验证：技能通道能不能真的穿过壳到 worker。
 *
 * 只读通道：skills:list / skills:read / skills:list-files。
 * 不碰会改用户数据的 delete / save / set-enabled / add-from-folder
 * —— 技能目录是全局的 ~/.agents/skills，跟正在跑的正式版共用，乱写会伤到人。
 *
 * 跑法：node scripts/probes/skills-channel-check.mjs
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'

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

const ev = async (expression) => {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  if (r.result?.exceptionDetails) {
    return { __exc: (r.result.exceptionDetails.exception?.description ?? '').slice(0, 400) }
  }
  return r.result?.result?.value
}

console.log('页面:', page.title, page.url)

const surface = await ev(`(() => {
  const e = window.electron
  if (!e) return 'window.electron 不存在'
  return { keys: Object.keys(e), ipc: e.ipcRenderer ? Object.keys(e.ipcRenderer) : null }
})()`)
console.log('window.electron 面:', JSON.stringify(surface))

const invoke = async (channel, args) => {
  const expr = args
    ? `window.electron.ipcRenderer.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args)})`
    : `window.electron.ipcRenderer.invoke(${JSON.stringify(channel)})`
  const v = await ev(expr)
  return v
}

// 1) 列表
const skills = await invoke('skills:list')
if (skills && skills.__exc) {
  console.log('skills:list  EXC', skills.__exc)
} else if (Array.isArray(skills)) {
  console.log(`skills:list  → ${skills.length} 条`)
  console.log('  前 5:', skills.slice(0, 5).map((s) => s?.name).join(', '))
} else {
  console.log('skills:list  → 非数组:', JSON.stringify(skills)?.slice(0, 300))
}

const probe = Array.isArray(skills) && skills.length ? skills[0]?.name : null

if (probe) {
  // 2) 读单个技能
  const read = await invoke('skills:read', { name: probe })
  const readShape =
    read && typeof read === 'object'
      ? { keys: Object.keys(read), contentLen: typeof read.content === 'string' ? read.content.length : null, error: read.error }
      : read
  console.log(`skills:read(${probe})  →`, JSON.stringify(readShape)?.slice(0, 300))

  // 3) 列文件
  const files = await invoke('skills:list-files', { name: probe })
  console.log(
    `skills:list-files(${probe})  →`,
    Array.isArray(files) ? `${files.length} 个: ${files.slice(0, 6).map((f) => f?.name ?? f).join(', ')}` : JSON.stringify(files)?.slice(0, 300)
  )
}

ws.close()
