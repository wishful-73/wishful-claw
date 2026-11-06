// CDP 求值小工具：连上渲染进程，执行一段 JS，打印结果。
// 用法: node cdp-eval.mjs --port 9334 --expr "1+1"
//       node cdp-eval.mjs --port 9334 --file some-script.js
//
// 为什么不用 PowerShell 的 ClientWebSocket：本机实测 ReceiveAsync().Wait() 会抛
// AggregateException（Node 侧同一端口一切正常），排查成本不值得，直接用 Node
// 原生 WebSocket（Node 22+ 内置）。

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = Number(argOf('--port', '9334'))
const expr = argOf('--expr', null)
const file = argOf('--file', null)
const timeoutMs = Number(argOf('--timeout', '15000'))

if (!expr && !file) {
  console.error('需要 --expr 或 --file')
  process.exit(2)
}

const source = expr ?? (await import('node:fs')).readFileSync(file, 'utf8')

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`CDP :${port} 上没找到 page 目标`)
  process.exit(3)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let done = false

const finish = (code, text) => {
  if (done) return
  done = true
  if (text !== undefined) console.log(text)
  try {
    ws.close()
  } catch {}
  process.exit(code)
}

const timer = setTimeout(() => finish(4, 'TIMEOUT'), timeoutMs)

ws.addEventListener('open', () => {
  ws.send(
    JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: {
        expression: source,
        returnByValue: true,
        awaitPromise: true,
        // 让页面自己的 console.log 也能被看到
        includeCommandLineAPI: true,
      },
    })
  )
})

ws.addEventListener('message', (event) => {
  let msg
  try {
    msg = JSON.parse(event.data)
  } catch {
    return
  }

  // 顺手打印页面控制台输出，方便观察副作用
  if (msg.method === 'Runtime.consoleAPICalled') {
    const text = (msg.params.args ?? [])
      .map((a) => a.value ?? a.description ?? '')
      .join(' ')
    console.error(`[page:${msg.params.type}] ${text}`)
    return
  }

  if (msg.id !== 1) return
  clearTimeout(timer)

  if (msg.error) {
    finish(5, JSON.stringify(msg.error, null, 2))
    return
  }

  const r = msg.result
  if (r.exceptionDetails) {
    const d = r.exceptionDetails
    finish(
      6,
      `EXCEPTION: ${d.exception?.description ?? d.text ?? JSON.stringify(d)}`
    )
    return
  }

  const v = r.result?.value
  finish(0, typeof v === 'string' ? v : JSON.stringify(v, null, 2))
})

ws.addEventListener('error', (e) => finish(7, `WS_ERROR: ${e.message ?? e}`))
