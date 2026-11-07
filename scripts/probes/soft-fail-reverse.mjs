// T-118 反向验证：修好「假成功」之后，**正常通道必须一个都没被误伤**。
//
// 用法：node scripts/probes/soft-fail-reverse.mjs [--port 9334]
//
// 为什么需要这个脚本 —— 只验证「坏的变坏了」是不够的。判据写成
// 「返回值 falsy / 空对象就报错」也能让软失败扫描全绿，但会把下面这些
// 合法返回全部打成失败：
//
//   app:get-login-item-settings → false      （布尔假值）
//   cron:list                   → []         （空数组）
//   log:read-file               → null       （没这个文件，语义正确）
//
// 现在的判据只认字符串前缀 `Unsupported method`，不猜语义。
// 这个脚本就是拿上面这些「语义上的空」去撞它。

const argv = process.argv.slice(2)
const portIndex = argv.indexOf('--port')
const port = portIndex >= 0 && argv[portIndex + 1] ? argv[portIndex + 1] : '9334'

// 每条都断言「必须 ok:true」以及可选的形状校验
const CASES = [
  { channel: 'app:get-login-item-settings', args: {}, why: '布尔假值 false', expect: /^false$/ },
  { channel: 'cron:list', args: {}, why: '空数组 []', expect: /^\[\]$/ },
  { channel: 'log:list-files', args: {}, why: '真实文件列表' },
  { channel: 'app:system-info', args: {}, why: '真实机器信息' }
]

async function findPage() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await res.json()
  const page =
    list.find((t) => t.type === 'page' && t.url.includes('index.html')) ||
    list.find((t) => t.type === 'page')
  if (!page) throw new Error('没有找到 page 目标')
  return page
}

function evaluate(wsUrl, expression, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error('CDP evaluate 超时'))
    }, timeoutMs)
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true }
        })
      )
    ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data)
      if (data.id !== 1) return
      clearTimeout(timer)
      ws.close()
      resolve(data.result)
    }
    ws.onerror = (err) => {
      clearTimeout(timer)
      reject(err)
    }
  })
}

const page = await findPage()

console.log(`\nT-118 反向验证 · CDP :${port}`)
console.log('正常通道不得被「缺方法」判据误伤')
console.log('='.repeat(96))
console.log('通道'.padEnd(34) + '判定'.padEnd(10) + '返回值 / 说明')
console.log('-'.repeat(96))

let failed = 0

for (const { channel, args, why, expect } of CASES) {
  const expression = `(async () => {
    try {
      const value = await window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args)})
      return JSON.stringify({ ok: true, payload: JSON.stringify(value) })
    } catch (error) {
      return JSON.stringify({ ok: false, message: String((error && error.message) || error) })
    }
  })()`

  let parsed
  try {
    const result = await evaluate(page.webSocketDebuggerUrl, expression)
    parsed = JSON.parse(result?.result?.value || 'null')
  } catch (error) {
    console.log(channel.padEnd(34) + 'CDP_FAIL'.padEnd(10) + error.message)
    failed += 1
    continue
  }

  if (!parsed) {
    console.log(channel.padEnd(34) + 'NO_RESULT'.padEnd(10) + 'CDP 没返回值')
    failed += 1
    continue
  }

  if (parsed.ok !== true) {
    console.log(channel.padEnd(34) + '误伤'.padEnd(10) + `${why} → 被 reject：${parsed.message}`)
    failed += 1
    continue
  }

  if (expect && !expect.test(parsed.payload)) {
    console.log(
      channel.padEnd(34) + '形状不符'.padEnd(10) + `${why} → 期望 ${expect}，实际 ${parsed.payload}`
    )
    failed += 1
    continue
  }

  const brief = (parsed.payload || '').slice(0, 48)
  console.log(channel.padEnd(34) + 'OK'.padEnd(10) + `${why}：${brief}`)
}

console.log('-'.repeat(96))
if (failed > 0) {
  console.log(`\n[FAIL] ${failed}/${CASES.length} 条正常通道被误伤 —— 判据太宽了。`)
  console.log('       判据只应认字符串前缀 `Unsupported method`，不许猜「falsy / 空对象」。')
  process.exit(1)
}
console.log(`\n[OK] ${CASES.length}/${CASES.length} 正常通道未被误伤。`)
