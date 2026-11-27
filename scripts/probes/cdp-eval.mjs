// CDP 求值小工具：连上渲染进程，执行一段 JS，打印结果。
// 用法: node cdp-eval.mjs --port 9334 --expr "1+1"
//       node cdp-eval.mjs --port 9334 --file some-script.js
//       node cdp-eval.mjs --port 9334 --match httpbin --expr "location.href"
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
const match = argOf('--match', null)
const timeoutMs = Number(argOf('--timeout', '15000'))

if (!expr && !file) {
  console.error('需要 --expr 或 --file')
  process.exit(2)
}

const source = expr ?? (await import('node:fs')).readFileSync(file, 'utf8')

/**
 * 选 target。
 *
 * **不能再取「第一个 page」。** 内置浏览器一开，WebView2 的 guest 页面会作为
 * 独立 page target 挂到同一个 CDP 端口上，而且常常排在主窗口前面。取第一个
 * 的结果是：探针跑在某个网页里，`customElements.get('wishful-webview')` 当然
 * 未定义、`document.hasFocus()` 当然为 false —— 结论全是假的（T-268 实测）。
 *
 * 所以默认按「应用主窗口」的特征挑：`__wishfulShell` / `wishful-webview` 已定义，
 * 取不到才退回第一个 page，并把挑中的 target 打到 stderr 上让人看见。
 */
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const pages = targets.filter((t) => t.type === 'page')
if (pages.length === 0) {
  console.error(`CDP :${port} 上没找到 page 目标`)
  process.exit(3)
}

let picked
if (match) {
  picked = pages.find((t) => (t.url ?? '').includes(match) || (t.title ?? '').includes(match))
  if (!picked) {
    console.error(`没有 match=${match} 的 target，现有：`)
    pages.forEach((t) => console.error(`  ${t.title} | ${t.url}`))
    process.exit(3)
  }
} else if (pages.length === 1) {
  picked = pages[0]
} else {
  // 多 target：逐个试「是不是 app 主窗口」。
  const probeTarget = async (t) => {
    const ws = new WebSocket(t.webSocketDebuggerUrl)
    try {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { ws.close() } catch {}
          resolve(false)
        }, 3000)
        ws.addEventListener('open', () => {
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: {
                expression: "typeof __wishfulShell !== 'undefined' || !!customElements.get('wishful-webview')",
                returnByValue: true
              }
            })
          )
        })
        ws.addEventListener('message', (ev) => {
          let m
          try { m = JSON.parse(ev.data) } catch { return }
          if (m.id !== 1) return
          clearTimeout(timer)
          try { ws.close() } catch {}
          resolve(m.result?.result?.value === true)
        })
        ws.addEventListener('error', () => {
          clearTimeout(timer)
          resolve(false)
        })
      })
    } catch {
      return false
    }
  }

  picked = pages[0]
  for (const t of pages) {
    if (await probeTarget(t)) {
      picked = t
      break
    }
  }
  console.error(`[cdp-eval] 多 target(${pages.length})，选中：${picked.title} | ${picked.url}`)
}

const ws = new WebSocket(picked.webSocketDebuggerUrl)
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
