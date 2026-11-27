// 查 dev 壳里 provider 与 key 的真实状态。
//
// 用法: node scripts/probes/provider-state.mjs [port]
//
// 背景：T-136 定位到 dev 库没有可用 key，消息一发就
//   InvalidOperationException: Provider requires apiKey
// 这个探针把「有哪些 provider / 哪个有 key / 当前选中哪个模型」一次问清，
// 避免再去猜「是不是探针发不出去」。
//
// 判据：hasKey=false 的 provider 不能用来发消息；选中模型若指向它，必然失败。

const PORT = process.argv[2] || '9334'

async function connect(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const evaluate = (expression, awaitPromise = false) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => {
        if (m.result?.exceptionDetails)
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        res(m.result?.result?.value)
      })
      ws.send(
        JSON.stringify({
          id: i,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise }
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

;(async () => {
  const { evaluate, close } = await connect(PORT)

  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('数据目录:', dir, '\n')

  const raw = await evaluate(
    `window.api.invoke('ai-provider:get')
       .then(r => JSON.stringify(r))
       .catch(e => JSON.stringify({ __err: String(e && e.message || e) }))`,
    true
  )

  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    console.log('返回不是 JSON:', String(raw).slice(0, 300))
    close()
    process.exit(1)
  }
  if (data && data.__err) {
    console.log('❌ ai-provider:get 失败:', data.__err.slice(0, 400))
    close()
    process.exit(1)
  }

  // 返回值结构是 { state: { providers: [...], activeProviderId, ... }, version }
  //
  // 踩过的坑：第一版按 `Array.isArray(data) ? data : data.providers` 取值，
  // 于是永远拿到空数组，看起来像「一个 provider 都没有」。
  // 实际 providers 嵌在 state 下面。这里三层都试，并把命中的路径打出来，
  // 免得下次又误判成环境问题。
  let providers = []
  let picked = 'none'
  if (Array.isArray(data)) {
    providers = data
    picked = 'root-array'
  } else if (Array.isArray(data?.state?.providers)) {
    providers = data.state.providers
    picked = 'state.providers'
  } else if (Array.isArray(data?.providers)) {
    providers = data.providers
    picked = 'providers'
  }
  console.log(`provider 数量: ${providers.length}（取值路径: ${picked}）\n`)

  if (!providers.length) {
    console.log('⚠️ 一个 provider 都没有 —— 这个库不能发消息。')
    console.log('   正式库有 key，但那些 key 是兄弟的，不该往 dev 里硬塞。')
    console.log('   需要兄弟在 dev 壳里手动配一次（或授权我从正式库读出来写进 dev）。')
    close()
    return
  }

  const rows = providers.map((p) => {
    const id = p.id ?? p.providerId ?? p.key ?? '?'
    const apiKey = p.apiKey ?? p.key ?? p.token ?? ''
    const hasKey = typeof apiKey === 'string' && apiKey.trim().length > 0
    const models = p.models ?? p.modelIds ?? []
    return {
      id,
      name: p.name ?? p.label ?? '',
      hasKey,
      keyLen: typeof apiKey === 'string' ? apiKey.trim().length : 0,
      baseUrl: p.baseUrl ?? p.baseURL ?? '',
      type: p.type ?? p.kind ?? p.source ?? '',
      models: Array.isArray(models) ? models.length : 0
    }
  })

  console.log('id                        hasKey  keyLen  models  baseUrl')
  console.log('------------------------  ------  ------  ------  ---------------------------')
  for (const r of rows) {
    console.log(
      `${String(r.id).padEnd(24)}  ${String(r.hasKey).padEnd(6)}  ${String(r.keyLen).padStart(6)}  ` +
        `${String(r.models).padStart(6)}  ${String(r.baseUrl).slice(0, 40)}`
    )
  }

  const withKey = rows.filter((r) => r.hasKey)
  console.log(`\n可用（有 key）: ${withKey.length} / ${rows.length}`)
  if (withKey.length) {
    console.log('  → ' + withKey.map((r) => r.id).join(', '))
  } else {
    console.log('\n⚠️ 全部没有 key。消息必然报 Provider requires apiKey，sessions 永远是 0。')
    console.log('   这不是内存问题，是环境缺 key —— 别再去查泄漏。')
  }

  // 顺带看一眼界面当前选中的模型
  const ui = await evaluate(`(() => {
    const t = document.body.innerText
    const m = t.match(/(Deepseek|GPT|Claude|GLM|Qwen|Kimi)[\\w.\\-]*/i)
    return JSON.stringify({ modelHint: m ? m[0] : null })
  })()`)
  console.log('\n界面选中模型:', ui)

  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
