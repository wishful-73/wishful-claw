// 剪贴板增强（T-174）运行态验证。
//
// ## 验什么
//
// 剪贴板这条只有启动日志「已就绪：26 条历史，快捷键 Ctrl+Shift+F9」一个证据 ——
// 那只说明**捕获线程起来了**，不代表面板能开、数据能读、条目结构对不对。
//
// 这里只打只读面 + 开合：
//
//   clipboard:get-config    配置快照
//   clipboard:get-history   历史列表（结构 + 条数）
//   clipboard:read-image    图片条目的 data URL（历史里真有图时才验）
//   clipboard:show / hide   面板窗口能建、能关
//
// ## 故意不碰的三条
//
//   clipboard:copy   会写**系统剪贴板**，正在跑别的活的人会被打断
//   clipboard:clear  会清空用户历史
//   clipboard:delete 会删条目
//
// 「写系统剪贴板」这一层留给手工验（复制一次、粘贴一次）。

const PORT = process.argv[2] || '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  // 别按 URL 含 5273 判主页面 —— 那是 dev server 的地址，打包版是 http://tauri.localhost/。
  // 模拟器和装机形态都要能跑，所以认「第一个 page target」即可（与 verify-packaged 的 waitForCdp 同口径）。
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error(`没找到主页面（CDP ${PORT} 上没有 page target，壳起来了吗？）`)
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
          return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)))
        res(m.result?.result?.value)
      })
      ws.send(
        JSON.stringify({
          id: i,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise },
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

const rows = []
const record = (name, ok, detail, note) => {
  rows.push({ name, ok, detail, note })
  console.log(`  ${ok ? '✓' : '✗'} ${name.padEnd(28)} ${detail}`)
  if (note) console.log(`      └ ${note}`)
}

async function invoke(evaluate, channel, args) {
  const payload = args === undefined ? '' : `, ${JSON.stringify(args)}`
  const raw = await evaluate(
    `window.api.invoke('${channel}'${payload})
       .then(r => JSON.stringify({ ok: true, v: r }))
       .catch(e => JSON.stringify({ ok: false, e: String(e) }))`,
    true
  )
  try {
    return JSON.parse(raw)
  } catch {
    return { ok: false, e: 'unparsable response' }
  }
}

;(async () => {
  const { evaluate, close } = await connect()

  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('页面:', await evaluate('document.title'))
  console.log('数据目录:', dir)

  console.log('\n── 只读面 ──────────────────────────────')

  // ① 配置
  const cfg = await invoke(evaluate, 'clipboard:get-config')
  const cfgKeys = cfg.ok && cfg.v && typeof cfg.v === 'object' ? Object.keys(cfg.v) : []
  record(
    'clipboard:get-config',
    cfg.ok && cfgKeys.length > 0,
    cfg.ok ? `字段 ${cfgKeys.length} 个: ${cfgKeys.slice(0, 8).join(', ')}` : `失败: ${cfg.e}`,
    '面板的开关/上限/快捷键都从这里来'
  )

  // ② 历史
  const hist = await invoke(evaluate, 'clipboard:get-history')
  const list = Array.isArray(hist.v) ? hist.v : Array.isArray(hist.v?.entries) ? hist.v.entries : null
  const sample = list && list.length ? list[0] : null
  record(
    'clipboard:get-history',
    hist.ok && Array.isArray(list),
    hist.ok ? `${list ? list.length : '非数组'} 条` : `失败: ${hist.e}`,
    sample ? `首条字段: ${Object.keys(sample).join(', ')}` : '历史为空（捕获线程可能还没抓到东西）'
  )

  // ③ 图片条目（有才验）
  const imageEntry = (list || []).find((e) => e.type === 'image' || e.kind === 'image')
  if (imageEntry) {
    // 入参是 `{ file }` 不是 `{ id }` —— 照渲染层 `clipboard/main.tsx:32` 的实际调用。
    // 传 id 时 Rust 侧 `map_str(args, "file")` 拿到空串，会返回 `{ error }` 而非抛错，
    // 旧断言只看 `img.ok`（这条通道永远 Ok）⇒ 空 data URL 也能「通过」。
    const img = await invoke(evaluate, 'clipboard:read-image', {
      file: imageEntry.imageFile || imageEntry.file || ''
    })
    const url = typeof img.v === 'string' ? img.v : img.v?.dataUrl || img.v?.data || ''
    const err = img.v && typeof img.v === 'object' ? img.v.error : undefined
    record(
      'clipboard:read-image',
      img.ok && !err && String(url).startsWith('data:image/'),
      err
        ? `壳返回 error: ${err}（imageFile=${imageEntry.imageFile || imageEntry.file || '(缺)'}）`
        : img.ok
          ? `${String(url).slice(0, 32)}…（${Math.round(String(url).length / 1024)} KB）`
          : `失败: ${img.e}`,
      '面板缩略图就走这条'
    )
  } else {
    record('clipboard:read-image', true, '跳过 —— 历史里没有图片条目', '不是缺陷，库里本来就没图')
  }

  console.log('\n── 面板开合 ────────────────────────────')

  // ④ show：面板是懒建窗口，第一次调用才建
  const before = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).length
  const shown = await invoke(evaluate, 'clipboard:show')
  await sleep(1200)
  const afterTargets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const panel = afterTargets.find((t) => /clipboard/i.test(t.url) || /clipboard/i.test(t.title || ''))
  record(
    'clipboard:show',
    shown.ok,
    shown.ok ? `返回 ${JSON.stringify(shown.v)}` : `失败: ${shown.e}`,
    panel ? `面板目标出现: ${panel.title || panel.url}` : `CDP 目标数 ${before} → ${afterTargets.length}（懒建窗口可能不进 CDP 列表）`
  )

  // ⑤ hide：自己开完要自己关，别留在屏幕上
  await sleep(500)
  const hidden = await invoke(evaluate, 'clipboard:hide')
  record(
    'clipboard:hide',
    hidden.ok,
    hidden.ok ? `返回 ${JSON.stringify(hidden.v)}` : `失败: ${hidden.e}`,
    '验证完必须收起，不留残窗'
  )

  console.log('\n── 汇总 ──────────────────────────────')
  const bad = rows.filter((r) => !r.ok)
  console.log(`  ${rows.length - bad.length}/${rows.length} 通过`)
  if (bad.length) {
    console.log('  失败项:')
    bad.forEach((r) => console.log(`    ✗ ${r.name} — ${r.detail}`))
    close()
    process.exit(1)
  }
  console.log('\n  未覆盖（手工验）：clipboard:copy 真写系统剪贴板 + 面板点击 -> Ctrl+V 粘贴')
  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
