// 把全局默认 provider/model 改成有 key 的那个。
//
// 用法: node scripts/probes/set-global-model.mjs <providerId> <modelId> [port]
// 例:   node scripts/probes/set-global-model.mjs opencode-go deepseek-flash
//
// 为什么要这个：
// ModelSwitcher 的 selectModel 在有会话时**只写会话**（setSessionModelManual），
// 全局 activeProviderId 纹丝不动。所以「点新对话」永远回到全局默认，
// 而 dev 库的全局默认是 workbuddy（OAuth 未登录）⇒ 新会话一发消息就
// `Provider requires apiKey`。要批量造负载就得先把全局换成有 key 的。
//
// 走的是应用自己的 `ai-provider:set` 通道（和设置面板同一条路），不是手改磁盘文件。
// 只改 activeProviderId / activeModelId，其余字段原样回写。
//
// ⚠️ 载荷形状必须严格照渲染层的写法（ipc-state-storage.ts:74）：
//      invoke('ai-provider:set', { key: name, value: parsed })
//    少了 `key` 包装、直接传 { state: {...} }，会让 Rust 侧 map_get(args,"value")
//    得到 Nil —— 2026-11-07 就是这么把 dev 库 11 个 provider 删光的（T-136）。
//    现在那边已经改成「缺 value 直接报错」，但探针这边也必须照正确形状传。

const providerId = process.argv[2]
const modelId = process.argv[3]
const PORT = process.argv[4] || '9334'
if (!providerId || !modelId) {
  console.error('用法: node scripts/probes/set-global-model.mjs <providerId> <modelId> [port]')
  process.exit(1)
}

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
  console.log('数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev 目录，拒绝写全局模型。')
    close()
    process.exit(1)
  }

  const result = await evaluate(
    `(async () => {
       const cur = await window.api.invoke('ai-provider:get');
       if (!cur || !cur.state) return JSON.stringify({ ok: false, reason: 'no state' });
       const s = cur.state;
       const list = s.providers || [];
       const target = list.find(p => p.id === ${JSON.stringify(providerId)});
       if (!target) return JSON.stringify({ ok: false, reason: 'provider not found',
         available: list.map(p => p.id) });

       const hasKey = !!(target.apiKey && target.apiKey.trim());
       const oauth = target.oauthAccounts ? target.oauthAccounts.length : 0;
       if (!hasKey && !oauth)
         return JSON.stringify({ ok: false, reason: 'target has no credential' });

       const model = (target.models || []).find(m => m.id === ${JSON.stringify(modelId)});
       if (!model) return JSON.stringify({ ok: false, reason: 'model not found',
         available: (target.models || []).map(m => m.id).slice(0, 30) });

       const before = { provider: s.activeProviderId, model: s.activeModelId };
       const nextValue = { ...cur, state: { ...s,
         activeProviderId: ${JSON.stringify(providerId)},
         activeModelId: ${JSON.stringify(modelId)},
         defaultModel: null
       } };
       // 严格照 ipc-state-storage.ts 的形状：{ key, value }
       const writeResult = await window.api.invoke('ai-provider:set', {
         key: 'wishful-claw-providers',
         value: nextValue
       });

       const after = await window.api.invoke('ai-provider:get');
       const as = (after && after.state) || {};
       return JSON.stringify({ ok: true, before, writeResult,
         after: { provider: as.activeProviderId, model: as.activeModelId },
         providerCount: (as.providers || []).length });
     })()`,
    true
  )

  console.log(result)
  let r = {}
  try {
    r = JSON.parse(result)
  } catch {}

  if (r.ok) {
    console.log(`\n✅ 全局模型: ${r.before.provider}/${r.before.model} → ${r.after.provider}/${r.after.model}`)
  } else {
    console.error('\n❌ 失败:', r.reason)
    if (r.available) console.error('   可选:', r.available.join(', '))
  }

  close()
  process.exit(r.ok ? 0 : 1)
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
