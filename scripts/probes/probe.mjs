/*
 * 通用 CDP 探针：连上壳的 page target，执行一段表达式并回读结果。
 * 用法：node probe.mjs "表达式"
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
if (!page) {
  console.log('没有 page target')
  process.exit(1)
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

const expr = process.argv[2]
if (expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
    includeCommandLineAPI: true
  })
  if (r.result?.exceptionDetails) {
    console.log('EXC:', JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails))
  } else {
    const v = r.result?.result?.value
    console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2))
  }
}

const dom = await send('Memory.getDOMCounters')
console.log('--- DOM counters ---')
console.log(JSON.stringify(dom.result))
ws.close()
