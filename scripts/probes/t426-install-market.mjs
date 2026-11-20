/*
 * T-426 判据 2/3/4 的真机探针：从 npm 装官方 `dshmarket`，看它能不能在我们壳里活下来。
 *
 * 为什么不用 UI 点：市场页还没装上（鸡生蛋），只能走我们自己的安装入口
 * `extension-js/install-from-spec`——这条正是判据 3 要证明的同一根流水线。
 *
 * 判据对应：
 *   2 → 装完它 host 半 apply 后日志里 `profileSource: 'desktop shell (desktopProfiles)'`（脚本只报「装上没」，
 *       日志要另外看）
 *   3 → 这条脚本本身就是在走 install-runner：`extension:install-log` 广播里能看到 npm 逐行输出
 *   4 → 装完**不重启**再列一次 `extension:list`，条目还在且 `dshClientEntry` 在，说明宿主侧可重放
 *
 * 跑法：node scripts/probes/t426-install-market.mjs [--port 9334] [--spec dshmarket@1.73.23] [--wait 480]
 */
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const CDP = argOf('port', '9334')
const SPEC = argOf('spec', 'dshmarket@1.73.23')
const WAIT_SEC = Number(argOf('wait', '480'))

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
    allowUnsafeEvalBlocklistedAPI: true
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { ok: false, e: ex.exception?.value ?? ex.text }
  return r.result?.result?.value ?? { ok: false, e: '空返回' }
}

const extRows = async () => {
  const r = await invoke('extension:list', null)
  const v = r?.v
  return Array.isArray(v) ? v : Array.isArray(v?.extensions) ? v.extensions : []
}
const idOf = (e) => String(e?.id ?? e?.manifest?.id ?? '')
const findMarket = (rows) => rows.find((e) => idOf(e).startsWith('dshmarket'))

const before = await extRows()
console.log(`起始 extension:list = ${before.length} 条`)
const had = findMarket(before)
if (had) {
  console.log(`  dshmarket 已经在装好的列表里：${JSON.stringify(had).slice(0, 200)}`)
  ws.close()
  process.exit(0)
}

const requestId = `t426-market-${Date.now().toString(36)}`
const started = await invoke('extension-js/install-from-spec', { spec: SPEC, requestId })
console.log(`受理：${JSON.stringify(started?.v ?? started).slice(0, 200)}`)
if (started?.v?.phase === 'failed' || started?.ok === false) {
  console.error('安装没被受理，判据 3 不成立')
  ws.close()
  process.exit(1)
}

const deadline = Date.now() + WAIT_SEC * 1000
let last = ''
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 4000))
  const rows = await extRows()
  const mine = findMarket(rows)
  if (mine) {
    console.log(`✓ 装上：${JSON.stringify(mine).slice(0, 400)}`)
    // 判据 4：同一个进程里再列一次，条目与客户端入口都还在（不需要重启）
    await new Promise((r) => setTimeout(r, 2000))
    const again = findMarket(await extRows())
    const hasClient = Boolean(again?.dshClientEntry ?? again?.manifest?.dshClientEntry)
    console.log(`  再列一次：${again ? '在' : '不见了'}；dshClientEntry：${hasClient ? '有' : '没有'}`)
    console.log(`== 判据 3/4：${again ? '成立' : '不成立'}（判据 2 看日志 profileSource）`)
    ws.close()
    process.exit(again ? 0 : 1)
  }
  const active = await invoke('extension-js/install-active', null)
  const count = active?.v?.count ?? '?'
  const line = `等待中… 进行中安装 ${String(count)} 条，已用 ${Math.round((WAIT_SEC * 1000 - (deadline - Date.now())) / 1000)}s`
  if (line !== last) {
    console.log(`  ${line}`)
    last = line
  }
}

console.error(`✗ ${WAIT_SEC}s 内没装成，判据 3 不成立`)
ws.close()
process.exit(1)
