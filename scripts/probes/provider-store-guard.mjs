// T-136 回归：验证 ai-provider:set 的删除保护。
//
// 用法: node scripts/probes/provider-store-guard.mjs [port]
//
// 必须过这四条（对应 docs/plans/t3-iter-1/requirements/T-136.md 第六节）：
//   1. invoke('ai-provider:set')             不带参数 → 抛错，磁盘不变
//   2. invoke('ai-provider:set', null)       显式 null → 抛错，磁盘不变
//   3. invoke('ai-provider:set', {key})      有 key 无 value → 抛错，磁盘不变
//   4. 正常写入 → 成功，provider 数量不变
//
// 判据核心：**任何失败路径下，ai-provider 目录的文件数和总字节数都不能变**。
// 2026-11-07 就是因为这条没守住，一次误调把 11 个 provider（5 个带 key）删光了。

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

// 从渲染层能拿到的「磁盘指纹」：provider 数量 + 总字节（拿文件大小近似）
const fingerprint = async (ev) =>
  ev(
    `window.api.invoke('ai-provider:get').then(r => {
       const s = r && r.state ? r.state : {};
       const list = s.providers || [];
       const bytes = JSON.stringify(list).length;
       return JSON.stringify({ count: list.length, bytes, active: s.activeProviderId });
     }).catch(e => JSON.stringify({ error: String(e) }))`,
    true
  )

// 调一个「应该失败」的写入，返回是否真的失败了
const expectFail = async (ev, label, payloadJs) => {
  const raw = await ev(
    `(async () => {
       try {
         const r = await window.api.invoke('ai-provider:set'${payloadJs});
         return JSON.stringify({ threw: false, result: r });
       } catch (e) {
         return JSON.stringify({ threw: true, message: String(e && e.message || e).slice(0, 160) });
       }
     })()`,
    true
  )
  let r = {}
  try {
    r = JSON.parse(raw)
  } catch {}
  const ok = r.threw === true
  console.log(`  ${ok ? '✅' : '❌'} ${label}`)
  console.log(`     ${ok ? '拒绝写入：' : '竟然成功了！'} ${r.message ?? JSON.stringify(r.result)}`)
  return ok
}

;(async () => {
  const { evaluate, close } = await connect(PORT)

  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev 目录，拒绝跑破坏性验证。')
    close()
    process.exit(1)
  }

  const before = JSON.parse(await fingerprint(evaluate))
  console.log(`基线: provider=${before.count} 指纹字节=${before.bytes} active=${before.active}\n`)
  if (before.count === 0) {
    console.error('❌ 基线就是 0 个 provider，这条回归没有意义，先恢复数据再跑。')
    close()
    process.exit(1)
  }

  console.log('=== 应当失败的四条 ===')
  let allOk = true
  allOk = (await expectFail(evaluate, '1. 不带任何参数', '')) && allOk
  allOk = (await expectFail(evaluate, '2. 显式 null', ', null')) && allOk
  allOk = (await expectFail(evaluate, '3. 只有 key 没有 value', `, { key: 'wishful-claw-providers' }`)) && allOk
  allOk = (await expectFail(evaluate, '4. value 是 undefined', `, { key: 'wishful-claw-providers', value: undefined }`)) && allOk

  const after = JSON.parse(await fingerprint(evaluate))
  console.log(`\n失败路径之后: provider=${after.count} 指纹字节=${after.bytes} active=${after.active}`)
  const intact = after.count === before.count && after.bytes === before.bytes
  console.log(intact ? '✅ 数据完全未变' : '❌ 数据被改动了！')

  console.log('\n=== 正常写入仍要工作 ===')
  const normal = await evaluate(
    `(async () => {
       const cur = await window.api.invoke('ai-provider:get');
       if (!cur || !cur.state) return JSON.stringify({ ok: false, reason: 'no state' });
       const r = await window.api.invoke('ai-provider:set', {
         key: 'wishful-claw-providers',
         value: cur
       });
       const after = await window.api.invoke('ai-provider:get');
       const s = (after && after.state) || {};
       return JSON.stringify({ ok: true, write: r, count: (s.providers || []).length });
     })()`,
    true
  )
  const n = JSON.parse(normal)
  const normalOk = n.ok && n.count === before.count
  console.log(`  ${normalOk ? '✅' : '❌'} 回写同一份 state：count=${n.count}（应保持 ${before.count}）`)
  if (n.write) console.log(`     write 返回: ${JSON.stringify(n.write)}`)

  console.log('\n=== 结论 ===')
  const pass = allOk && intact && normalOk
  console.log(pass ? '✅ T-136 四条回归全过' : '❌ 有回归失败，见上')
  close()
  process.exit(pass ? 0 : 1)
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
