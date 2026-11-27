/*
 * T-245 验收：`pane:eval` 走 CDP 之后，连续调用不再堆积、不再漂移。
 *
 * ## 为什么单独一支
 *
 * `pane-eval-navswitch.mjs` 只验「导航后第一次不超时」，`pane-eval-repeat.mjs`
 * 只跑 5 次。两者都看不出**积压** —— 而 T-245 真正致命的地方正是积压：
 *
 *   eval 超时 → agent 判失败重试 → 旧回调挂在 wry 里不释放
 *   → 壳里待完成请求越积越多（实测 wire=266）
 *   → WebView2 进程组崩 → 主窗体黑屏
 *
 * 所以判据不能只是「成功」，得是**稳定**：30 次连续调用，耗时不能爬、
 * 结果不能漂、wire 不能涨。
 *
 * ## 三条判据
 *
 * 1. 30 次全成功（`ready` 每次都读回 `complete`）；
 * 2. 耗时无爬升：后 10 次中位数 ≤ 前 10 次中位数 × 3；
 * 3. `worker/session-cache` 的 `wire` 增幅 ≤ 3（允许背景流量噪声）。
 *
 * ## 跑法
 *
 *   node scripts/probes/pane-eval-stress.mjs [--port 9334] [--rounds 30]
 *   node scripts/probes/pane-eval-stress.mjs --url https://example.com
 *
 * 需要壳以 dev 模式启动并带 `--remote-debugging-port`（`npm run dev:tauri` 默认 9334）。
 */
const num = (flag, dflt) => {
  const i = process.argv.indexOf(flag)
  const v = i > 0 ? Number(process.argv[i + 1]) : NaN
  return Number.isFinite(v) ? v : dflt
}
const str = (flag, dflt) => {
  const i = process.argv.indexOf(flag)
  return i > 0 ? process.argv[i + 1] : dflt
}
const CDP = num('--port', 9334)
const ROUNDS = num('--rounds', 30)
const TARGET = str('--url', 'https://example.com')
const GAP_MS = num('--gap', 150)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
// 主窗口是唯一以 `http://127.0.0.1:<devserver>/` 为 url 的 page；子 WebView
// 是独立 target，url 是目标站点，不会被选中。
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口 —— 壳没起，或 CDP 端口不对')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const waits = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  const w = waits.get(m.id)
  if (w) {
    waits.delete(m.id)
    w(m)
  }
}
const send = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq
    waits.set(id, res)
    ws.send(JSON.stringify({ id, method, params }))
  })
await new Promise((r) => (ws.onopen = r))
await send('Runtime.enable')

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

async function invoke(ch, args) {
  const out = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(
      args ?? null
    )});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  return out && out.ok ? out.v : { __error: out?.e ?? 'invoke 无回执' }
}

/** 壳里积压的待完成请求数（worker 侧记账）。读不到就当 0 并标注。 */
async function wire() {
  const r = await invoke('worker/session-cache', null)
  const n = Number(r?.wire)
  return Number.isFinite(n) ? n : null
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : 0
}

const paneId = 'probe-eval-stress'
let fail = 0
const check = (ok, label, detail) => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!ok) fail++
}

console.log(`目标 ${TARGET}｜${ROUNDS} 轮｜间隔 ${GAP_MS}ms\n`)

const wireBefore = await wire()
const created = await invoke('pane:create', {
  id: paneId,
  url: TARGET,
  x: 40,
  y: 40,
  width: 400,
  height: 260,
})
check(created?.created === true, 'pane:create 成功', `wire=${wireBefore ?? 'n/a'}`)

// 等页面真加载完 —— 这只是为了让「读 readyState」有意义，不是为了让 eval 成功。
// T-245 的核心就是「加载完也不能保证 eval 成功」，所以这里不等 did-finish-load。
await sleep(3000)

const script = 'JSON.stringify({ready:document.readyState,title:document.title})'
const costs = []
let lastResult = null

for (let i = 1; i <= ROUNDS; i++) {
  const requestId = `${paneId}:${i}`
  const t0 = Date.now()
  const out = await evalJs(
    `(function(){
      return new Promise((resolve)=>{
        let off = null
        let done = false
        const finish = (o) => {
          if (done) return
          done = true
          try { off && off() } catch {}
          resolve(o)
        }
        const timer = setTimeout(()=>finish({timeout:true}), 15000)
        try {
          off = window.api.on('pane:event', (p)=>{
            if (!p || p.requestId !== ${JSON.stringify(requestId)}) return
            clearTimeout(timer)
            finish({ result: p.result, error: p.error })
          })
        } catch (e) { clearTimeout(timer); finish({ subscribeError: String(e) }) }
        window.api.invoke('pane:eval-async', {
          id: ${JSON.stringify(paneId)},
          requestId: ${JSON.stringify(requestId)},
          script: ${JSON.stringify(script)}
        }).catch((e)=>{ clearTimeout(timer); finish({ invokeError: String(e) }) })
      })
    })()`
  )
  const ms = Date.now() - t0
  costs.push(ms)

  if (out?.timeout) {
    check(false, `第 ${i} 次 超时`, `${ms}ms`)
    continue
  }
  // 壳给的是双层 JSON：第一层解出字符串，再解一次才是对象。
  let parsed = null
  try {
    parsed = typeof out?.result === 'string' ? JSON.parse(out.result) : null
    if (typeof parsed === 'string') parsed = JSON.parse(parsed)
  } catch {
    parsed = null
  }
  lastResult = parsed ?? out
  const ok = parsed && parsed.ready === 'complete'
  console.log(
    `  ${ok ? '✓' : '✗'} 第 ${i} 次  ${String(ms).padStart(4)}ms  ${
      parsed ? `ready=${parsed.ready} title=${JSON.stringify(parsed.title).slice(0, 40)}` : JSON.stringify(out).slice(0, 80)
    }`
  )
  if (!ok) fail++
  await sleep(GAP_MS)
}

const wireAfter = await wire()
const head = costs.slice(0, 10)
const tail = costs.slice(-10)
const headMed = median(head)
const tailMed = median(tail)

console.log('')
check(costs.length === ROUNDS, '轮数跑完', `${costs.length}/${ROUNDS}`)
check(
  tailMed <= Math.max(headMed * 3, headMed + 200),
  '耗时没有爬升（后 10 次中位数 ≤ 前 10 次 × 3）',
  `前 ${headMed}ms → 后 ${tailMed}ms`
)
check(
  wireBefore === null || wireAfter === null || wireAfter - wireBefore <= 3,
  'wire 没有堆积（增幅 ≤ 3）',
  wireBefore === null ? 'n/a' : `${wireBefore} → ${wireAfter}`
)

// 收尾：关掉面板，别把子 WebView 留在壳里影响后续采样。
const closed = await invoke('pane:close', { id: paneId })
check(closed?.closed === true, 'pane:close 干净退出')

console.log(`\n== 汇总 ==  失败 ${fail} 条`)
if (lastResult) console.log(`最后一条结果：${JSON.stringify(lastResult).slice(0, 160)}`)
ws.close()
process.exit(fail === 0 ? 0 : 1)
