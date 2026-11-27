// 软失败扫描：找出「报成功但其实是失败」的 IPC 通道。
//
// 用法：
//   node scripts/probes/soft-fail-scan.mjs              # 扫默认清单
//   node scripts/probes/soft-fail-scan.mjs --port 9334
//   node scripts/probes/soft-fail-scan.mjs --channel launcher:get-config
//
// 判据（见 docs/tauri-silent-failures.md）：
//   壳侧的兜底逻辑会把未实现 channel 猜成 `ns/sub` 发给 worker。worker 不认识时
//   回的是 `{ error: "Unsupported method: x/y" }` —— 但**管道层面这是一次成功调用**。
//   渲染层 `catch` 不触发、`ok` 也不是 false，于是把 `{error}` 当业务对象读，
//   字段全 undefined。用户看到「点了没反应」，日志里也没有异常。
//
//   T-118 之后壳会把这种形态转成真实的 reject，所以本脚本现在的期望输出是
//   `ok:false` + 中文提示。如果又看到 `ok:true` 并且返回值里含 `Unsupported method`，
//   说明兜底段被改回去了 —— 那是回归。

const DEFAULT_CHANNELS = [
  'launcher:get-config',
  'launcher:get-recent',
  'launcher:get-custom-apps',
  'launcher:get-everything-status',
  'launcher:get-es-status',
  'clipboard:get-config',
  'clipboard:get-history',
  'file-search:query',
  'file-search:count',
  'file-search:take-initial-keyword',
  'main-window:get-config'
]

const argv = process.argv.slice(2)
const argValue = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const port = argValue('--port', '9334')
const single = argValue('--channel', null)
const channels = single ? [single] : DEFAULT_CHANNELS

/** 找主窗口页面（有 index.html 的那个），不要 webview guest。 */
async function findPage() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await res.json()
  const page =
    list.find((t) => t.type === 'page' && t.url.includes('index.html')) ||
    list.find((t) => t.type === 'page')
  if (!page) throw new Error('没有找到 page 目标（壳可能还没加载完前端）')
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

console.log(`\n软失败扫描 · CDP :${port}`)
console.log(`页面：${page.url.slice(0, 80)}`)
console.log('='.repeat(96))
console.log('通道'.padEnd(32) + '判定'.padEnd(12) + '细节')
console.log('-'.repeat(96))

const softFails = []
const realErrors = []
const healthy = []

for (const channel of channels) {
  // 渲染层的桥对象是 window.api（不是 window.wishful / window.electron）
  const expression = `(async () => {
    const started = performance.now()
    try {
      const value = await window.api.invoke(${JSON.stringify(channel)}, {})
      return JSON.stringify({
        ok: true,
        ms: Math.round(performance.now() - started),
        payload: JSON.stringify(value)
      })
    } catch (error) {
      return JSON.stringify({
        ok: false,
        ms: Math.round(performance.now() - started),
        message: String((error && error.message) || error)
      })
    }
  })()`

  let raw
  try {
    const result = await evaluate(page.webSocketDebuggerUrl, expression)
    raw = result?.result?.value
  } catch (error) {
    console.log(channel.padEnd(34) + 'CDP_FAIL'.padEnd(12) + error.message)
    continue
  }

  if (!raw) {
    console.log(channel.padEnd(34) + 'NO_RESULT'.padEnd(12) + 'CDP 没返回值')
    continue
  }

  const parsed = JSON.parse(raw)

  if (parsed.ok === true && /Unsupported method/i.test(parsed.payload || '')) {
    // 这就是要治的形态：报成功，但载荷里藏着「不认识这个方法」
    softFails.push(channel)
    console.log(
      channel.padEnd(34) + 'SOFT-FAIL'.padEnd(12) + `${parsed.ms}ms  载荷含 Unsupported method`
    )
  } else if (parsed.ok === false) {
    // T-118 之后的正常形态：壳如实 reject
    const brief = parsed.message.length > 60 ? parsed.message.slice(0, 57) + '...' : parsed.message
    if (/在壳侧没有实现/.test(parsed.message)) {
      realErrors.push(channel)
      console.log(channel.padEnd(34) + '未实现'.padEnd(12) + `${parsed.ms}ms  ${brief}`)
    } else {
      healthy.push(channel)
      console.log(channel.padEnd(34) + '真实错误'.padEnd(12) + `${parsed.ms}ms  ${brief}`)
    }
  } else {
    healthy.push(channel)
    const brief = (parsed.payload || '').slice(0, 55)
    console.log(channel.padEnd(34) + 'OK'.padEnd(12) + `${parsed.ms}ms  ${brief}`)
  }
}

console.log('-'.repeat(96))
console.log(
  `\n汇总：软失败 ${softFails.length} · 已如实报错(未实现) ${realErrors.length} · 正常 ${healthy.length}`
)

if (softFails.length > 0) {
  console.log('\n[FAIL] 以下通道仍是假成功 —— 兜底段可能被改回原样：')
  for (const c of softFails) console.log('  - ' + c)
  console.log('\n  判据见 docs/tauri-silent-failures.md §2（unsupported_worker_method）')
  process.exit(1)
}

console.log('\n[OK] 没有发现软失败。')
if (realErrors.length > 0) {
  console.log(`     其中 ${realErrors.length} 条是「壳侧未实现」—— 能报出来就是对的，缺口归 T-072。`)
}
