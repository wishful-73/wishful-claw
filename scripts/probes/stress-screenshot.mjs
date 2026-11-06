// 截图往返压力探针（T-032 / T-049 / T-050 之后的回归观测）。
//
// 兄弟报的原始症状：反复截图、读图能把内存推到 2–4 GB。之前几轮把这条链拆成四段分别
// 治过（worker 侧 base64 副本、request_debug 整包下发、壳侧 MessagePack 往返、渲染层
// 模块级尺寸缓存），但**没有一条端到端的判据**：拿真实截图反复跑，看堆回不回得去。
//
// 这条探针不调模型、不写业务数据，只做一件事：
//   window.api.invoke('desktop:screenshot:capture', {})   × N
// 每 K 次强制 GC 后采样一次，输出 renderer 堆 / 壳侧自报的进程内存。
//
// 判据：强 GC 后堆回落到基线附近（±10 MB）就算没泄漏；单调爬升且 GC 收不回才是泄漏。
//
// 用法: node scripts/probes/stress-screenshot.mjs [--port 9334] [--rounds 40] [--every 5]

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = Number(argOf('--port', '9334'))
const rounds = Number(argOf('--rounds', '40'))
const every = Number(argOf('--every', '5'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`CDP :${port} 上没找到 page 目标`)
  process.exit(3)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)

let nextId = 1
const pending = new Map()

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })

const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
  }
  return res.result?.value
}

const collectGarbage = () => send('HeapProfiler.collectGarbage')

const sample = async (label) => {
  await collectGarbage()
  const info = await evaluate(
    `(() => {
       const m = performance.memory
       return JSON.stringify({
         used: m ? m.usedJSHeapSize : -1,
         total: m ? m.totalJSHeapSize : -1,
         nodes: document.getElementsByTagName('*').length
       })
     })()`
  )
  const parsed = JSON.parse(info)

  // 壳侧自报（含 worker 行）；拿不到不算失败 —— 只影响可观测性。
  let shell = 'n/a'
  try {
    const diag = await evaluate(
      `(async () => { try { return JSON.stringify(await window.api.invoke('diagnostics:memory')) } catch (e) { return JSON.stringify({ error: String(e) }) } })()`
    )
    const d = JSON.parse(diag)
    if (d && Array.isArray(d.processes)) {
      // 壳自报形状：processes[].kind = main/browser/renderer/utility/gpu；worker 单独一段。
      const renderer = d.processes.find((p) => p.kind === 'renderer')
      const mb = (bytes) => (typeof bytes === 'number' ? Math.round(bytes / 1048576) : '-')
      const workerManaged = d.worker?.managedBytes
      shell =
        `renderer=${mb(renderer?.workingSetBytes)}MB ` +
        `worker=${mb(d.worker?.workingSetBytes)}MB(managed ${mb(workerManaged)}) ` +
        `total=${mb(d.totalWorkingSetBytes)}MB`
    } else if (d && d.error) {
      shell = `err:${String(d.error).slice(0, 40)}`
    }
  } catch (err) {
    shell = `err:${String(err).slice(0, 40)}`
  }

  console.log(
    `${label.padEnd(10)} heap=${(parsed.used / 1048576).toFixed(1)}MB ` +
      `total=${(parsed.total / 1048576).toFixed(1)}MB nodes=${parsed.nodes} ${shell}`
  )
  return parsed.used
}

const main = async () => {
  console.log(`截图往返压力探针：${rounds} 次，每 ${every} 次采样（CDP :${port}）`)
  console.log(`页面：${page.title} ${page.url}`)

  const baseline = await sample('#0 基线')
  let max = baseline
  let failures = 0

  for (let i = 1; i <= rounds; i += 1) {
    const ok = await evaluate(
      `(async () => {
         try {
           const r = await window.api.invoke('desktop:screenshot:capture', {})
           // 只留长度，别把 base64 留在页面里 —— 探针自己不能成为泄漏源。
           return JSON.stringify({ success: !!r?.success, bytes: r?.data ? r.data.length : 0, error: r?.error ?? null })
         } catch (e) { return JSON.stringify({ success: false, error: String(e) }) }
       })()`
    )
    const r = JSON.parse(ok)
    if (!r.success) {
      failures += 1
      if (failures <= 3) console.error(`  第 ${i} 次截图失败: ${r.error}`)
    }

    if (i % every === 0) {
      const used = await sample(`#${i}`)
      max = Math.max(max, used)
    }
  }

  const finalUsed = await sample('#final')
  const growthMb = (finalUsed - baseline) / 1048576
  const maxMb = (max - baseline) / 1048576

  console.log('')
  console.log(
    `结果：基线 ${(baseline / 1048576).toFixed(1)}MB → 结束 ${(finalUsed / 1048576).toFixed(1)}MB ` +
      `(净变化 ${growthMb >= 0 ? '+' : ''}${growthMb.toFixed(1)}MB，峰值 ${maxMb >= 0 ? '+' : ''}${maxMb.toFixed(1)}MB)`
  )
  console.log(`失败次数：${failures}/${rounds}`)

  const leak = growthMb > 10
  console.log(leak ? '判定：强 GC 后收不回 ⇒ 疑似泄漏' : '判定：强 GC 后回得去 ⇒ 不是泄漏')
  process.exit(leak ? 1 : 0)
}

ws.addEventListener('open', () => {
  main()
    .catch((err) => {
      console.error(`探针异常: ${err?.stack ?? err}`)
      process.exit(5)
    })
    .finally(() => {
      try {
        ws.close()
      } catch {}
    })
})

ws.addEventListener('message', (event) => {
  let msg
  try {
    msg = JSON.parse(event.data)
  } catch {
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
    if (text) console.error(`[page:${msg.params.type}] ${text}`)
    return
  }
  const entry = msg.id !== undefined ? pending.get(msg.id) : undefined
  if (!entry) return
  pending.delete(msg.id)
  if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
  else entry.resolve(msg.result)
})

ws.addEventListener('error', (e) => {
  console.error(`WS_ERROR: ${e.message ?? e}`)
  process.exit(7)
})
