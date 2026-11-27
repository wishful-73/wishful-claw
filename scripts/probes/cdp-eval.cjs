/*
 * 最小 CDP 求值器（T-087 验证用）。
 *
 * 为什么不用 puppeteer：只为发一条 Runtime.evaluate，装一整套浏览器驱动
 * 属于把验证工具做得比被测对象还重。Node 22 自带 WebSocket，够用。
 *
 * 用法：
 *   node cdp-eval.cjs 9334 "<js 表达式>"
 * 表达式默认按 awaitPromise 求值，返回值的 JSON 打到 stdout。
 */

const [, , portArg, expr] = process.argv
const port = Number(portArg || 9334)

async function main() {
  if (!expr) throw new Error('缺少表达式参数')

  // 1. 找页面目标。壳只有一个主窗口，但插件视图会额外开 renderer，
  //    所以按 url 里含项目目录/标题来挑，取第一个 page。
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((t) => t.type === 'page')
  if (!page) throw new Error(`端口 ${port} 上没有 page 目标`)

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  const pending = new Map()
  let nextId = 1

  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(JSON.stringify(msg.error)))
    else slot.resolve(msg.result)
  })

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })

  const result = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    // 页面可能有 CSP，但 Runtime.evaluate 走的是调试通道，不受限
    userGesture: true
  })

  if (result.exceptionDetails) {
    console.error('页面异常:', JSON.stringify(result.exceptionDetails, null, 2))
    process.exitCode = 2
  } else {
    console.log(JSON.stringify(result.result.value ?? result.result, null, 2))
  }

  ws.close()
}

main().catch((err) => {
  console.error('失败:', err.message)
  process.exit(1)
})
