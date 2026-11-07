// 真实触发 T-040 的容量闸：造 > 8 个会话，每个都发一条消息，看有没有 evicted 日志。
//
// 用法: node scripts/probes/eviction-capacity.mjs [port] [轮数]
//
// 为什么之前跑不出来：2026-11-07 那轮用 session-eviction-live.mjs 跑了 10 轮，
// sessions 恒为 0 —— 当时会话选中的 provider 是 workbuddy（OAuth 未登录，
// apiKey/oauthAccounts 都为空），每轮 agent loop 一启动就
// `InvalidOperationException: Provider requires apiKey`，后端条目根本没建起来。
// 换成有 key 的 provider（opencode-go）之后单条消息 4 秒就能建立条目。
//
// 判据：
//   - SessionConversationManager.MaxRetainedSessions = 8，超过就按最久未访问砍
//   - 日志出现 `session conversation evicted key=... reason=capacity`
//   - 同时 worker 的 sessionCount 不应无限增长

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const PORT = process.argv[2] || '9334'
const ROUNDS = Number(process.argv[3] || 11) // 需要 > 8
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const LOG_DIR = path.join(os.homedir(), '.wishful-claw-tauri-dev', 'logs')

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

const mem = async (evaluate) => {
  const raw = await evaluate(
    `window.api.invoke('diagnostics:memory').then(r => JSON.stringify({
       sessions: r?.worker?.sessionCount ?? null,
       ws: r?.worker?.workingSetBytes ?? null,
       managed: r?.worker?.managedBytes ?? null
     })).catch(() => '{}')`,
    true
  )
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

const mb = (b) => (b == null ? '?' : (b / 1048576).toFixed(1))

// 读 evicted 行。
//
// ⚠️ 关键：worker 的 `WorkerLog.Write` 是 `Console.Error.WriteLine` —— 日志走 **stderr**，
// 由 `npm run dev:tauri` 重定向到 `.wishful-claw/notes/dev-tauri.log`，
// **不写** `~/.wishful-claw-tauri-dev/logs/*.log`（那个目录是壳自己的日志）。
//
// 2026-11-07 第一版只读 logs/*.log，于是「明明 evicted 了却报 0 条」，
// 差点得出「T-040 没生效」的错误结论。两个来源都读。
function readEvictions() {
  const lines = []

  // 来源一：dev 启动脚本重定向的 stderr（主要来源）
  const devLog = path.resolve('.wishful-claw/notes/dev-tauri.log')
  if (fs.existsSync(devLog)) {
    lines.push(...fs.readFileSync(devLog, 'utf8').split(/\r?\n/))
  }

  // 来源二：壳自己的按天日志（如果将来把 worker stderr 也接进去）
  const today = new Date().toISOString().slice(0, 10)
  const file = path.join(LOG_DIR, `${today}.log`)
  if (fs.existsSync(file)) {
    lines.push(...fs.readFileSync(file, 'utf8').split(/\r?\n/))
  }

  return lines.filter((l) => /session conversation evicted/.test(l))
}

;(async () => {
  // `--report` 只读现有日志，不造负载
  if (process.argv.includes('--report')) {
    const lines = readEvictions()
    console.log(`evicted 总行数: ${lines.length}\n`)
    if (!lines.length) {
      console.log('没有记录。要么没触发过，要么读错了文件（见 readEvictions 的注释）。')
      process.exit(1)
    }
    const byReason = {}
    let maxResident = 0
    for (const l of lines) {
      const m = l.match(/reason=(\w+)/)
      const r = m ? m[1] : '?'
      byReason[r] = (byReason[r] || 0) + 1
      const rr = l.match(/resident=(\d+)/)
      if (rr) maxResident = Math.max(maxResident, Number(rr[1]))
    }
    console.log('按 reason 分布:')
    for (const [k, v] of Object.entries(byReason)) console.log(`  ${k}: ${v}`)
    console.log(`\nresident 峰值: ${maxResident}（容量闸应在 8）`)
    console.log('\n最后 5 条:')
    for (const l of lines.slice(-5)) console.log('  ' + l.trim().slice(0, 160))

    const capacityFired = (byReason.capacity || 0) > 0
    const idleFired = (byReason.idle || 0) > 0
    console.log(`\n容量闸: ${capacityFired ? '✅ 真实触发过' : '❌ 从未触发'}`)
    console.log(`时间闸: ${idleFired ? '✅ 真实触发过' : '⚠️ 从未触发（需闲置 2 小时）'}`)
    process.exit(capacityFired ? 0 : 1)
  }

  const { evaluate, close } = await connect(PORT)

  const dir = await evaluate(`String(window.api.projectDirName || '')`)
  console.log('数据目录:', dir)
  if (dir && !/dev|test|temp|staging/i.test(dir)) {
    console.error('❌ 不是 dev 目录，拒绝造负载。')
    close()
    process.exit(1)
  }

  // 确认当前 provider 有 key —— 没 key 的话这条探针会白跑
  const prov = await evaluate(
    `window.api.invoke('ai-provider:get').then(r => {
       const s = r && r.state ? r.state : {};
       const list = s.providers || [];
       const active = list.find(p => p.id === s.activeProviderId);
       return JSON.stringify({
         provider: s.activeProviderId,
         model: s.activeModelId,
         hasKey: !!(active && active.apiKey && active.apiKey.trim()),
         authMode: active ? active.authMode : null,
         oauth: active && active.oauthAccounts ? active.oauthAccounts.length : 0
       });
     })`,
    true
  )
  const p = JSON.parse(prov)
  console.log(`provider=${p.provider} model=${p.model} apiKey=${p.hasKey} authMode=${p.authMode} oauth=${p.oauth}`)
  if (!p.hasKey && !p.oauth) {
    console.error('\n❌ 当前 provider 既无 apiKey 也无 OAuth 账号 —— 发消息必然失败，先切模型再跑。')
    console.error('   切法: node scripts/probes/switch-model.mjs "OpenCode Go" "DeepSeek V4.1 Flash"')
    close()
    process.exit(1)
  }

  const base = await mem(evaluate)
  const evictBefore = readEvictions().length
  console.log(`\n基线: sessions=${base.sessions} ws=${mb(base.ws)}MB managed=${mb(base.managed)}MB`)
  console.log(`evicted 日志基线行数: ${evictBefore}\n`)

  const seq = []
  for (let i = 1; i <= ROUNDS; i++) {
    // 新建会话：点「新对话」
    const created = await evaluate(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b =>
        /新对话|New chat/i.test(b.innerText || b.getAttribute('aria-label') || ''));
      if (!btn) return 'no-button';
      btn.click();
      return 'clicked';
    })()`)
    await sleep(1200)

    const typed = await evaluate(`(() => {
      const el = document.querySelector('[contenteditable="true"]');
      if (!el) return 'no-editor';
      el.focus();
      el.innerHTML = '<p>容量闸测试第 ${i} 轮，只回复 ok，不要调用工具。</p>';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }));
      return 'typed';
    })()`)
    await sleep(600)
    await evaluate(`(() => {
      const el = document.querySelector('[contenteditable="true"]');
      if (!el) return 'no-editor';
      el.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
      }));
      return 'sent';
    })()`)

    // 等后端建立条目 + agent 跑完（最多 25 秒）
    let s = base.sessions
    for (let k = 0; k < 12; k++) {
      await sleep(2000)
      const m = await mem(evaluate)
      if (m.sessions !== null && m.sessions > s) {
        s = m.sessions
        break
      }
    }
    const m = await mem(evaluate)
    seq.push(m)
    const evictNow = readEvictions().length
    console.log(
      `  轮 ${String(i).padStart(2)}  ${created}/${typed}  sessions=${String(m.sessions).padStart(2)}  ` +
        `ws=${mb(m.ws).padStart(6)}  managed=${mb(m.managed).padStart(5)}  ` +
        `evicted=${evictNow}` + (evictNow > evictBefore ? `  ← 新增 ${evictNow - evictBefore}` : '')
    )
  }

  console.log('\n=== 结论 ===')
  const last = seq[seq.length - 1] || {}
  const maxSessions = Math.max(...seq.map((x) => x.sessions ?? 0))
  console.log(`  sessionCount 峰值: ${maxSessions}（上限 MaxRetainedSessions=8）`)

  const evictions = readEvictions().slice(evictBefore)
  if (evictions.length) {
    console.log(`  ✅ 容量闸真实触发 ${evictions.length} 次：`)
    for (const l of evictions.slice(0, 5)) console.log('    ' + l.trim().slice(0, 160))
  } else {
    console.log('  ❌ 仍然没有 evicted 日志。')
    console.log('     排查顺序：')
    console.log('      1) sessionCount 有没有超过 8？没超过说明会话没真的进缓存')
    console.log('      2) SessionConversationManager.Sweep 是不是只在「新建」时调用（第 61 行）')
    console.log('      3) 日志级别是不是把 info 过滤掉了')
  }

  close()
})().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
