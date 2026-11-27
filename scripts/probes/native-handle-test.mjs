/*
 * 原生资源泄漏的廉价探针：线程 / 句柄 / GDI / USER 对象。
 *
 * 背景：T-089 已把内存泄漏锁进 renderer 的渲染路径，所有可测账户都干净：
 *   V8 used/backing         恒定
 *   DOM nodes/listeners     同相位恒定
 *   LayoutObjects           同相位恒定
 *   detached DOM            恒为 1
 *   IPC（含 48.7 MB 载荷）   0
 *   CSS 特效 / display:none  无因果
 *   静置 45 秒               只回落 8%
 *   → 但斜率 1.487 MB/次，R²=0.978，40 次切换 +73 MB，无封顶
 *
 * 一个 per-switch 固定开销的原生泄漏，最常见的载体是**内核对象**：
 *   线程（默认保留 1 MB 栈）→ 每加一个线程 Private 就抬一截
 *   句柄 / GDI / USER 对象   → 每加一个就丢不掉
 * 这些都不进任何 JS/Blink 计数器，但实打实占进程。
 *
 * 判据：
 *   线程数 / 句柄数随切换线性增长 ⇒ 锁定内核对象，往订阅/观察者/定时器/原生回调查
 *   全部恒定                      ⇒ 内核对象无罪，是堆内分配，继续挖 Blink 内部
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 24)

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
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

const { execFileSync } = await import('node:child_process')
const native = () => {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$p=Get-Process -Id ${PID}; "$($p.Threads.Count) $($p.HandleCount) $([math]::Round($p.WorkingSet64/1MB,1)) $([math]::Round($p.PrivateMemorySize64/1MB,1)) $([math]::Round($p.GDIObjects,0))"`
    ],
    { encoding: 'utf8' }
  ).trim()
  const [threads, handles, wsMb, priv, gdi] = out.split(/\s+/).map(Number)
  return { threads, handles, ws: wsMb, priv, gdi }
}

const click = async (t) => {
  const r = await send('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `(() => {
      const items = [...document.querySelectorAll('aside button')].filter(el => {
        const h = el.getBoundingClientRect().height
        return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
      })
      const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
      if (idx < 0) return 'miss'
      items[idx].click()
      return idx
    })()`
  })
  return r.result?.result?.value
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 650))
}

const TITLES = (
  await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `[...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    }).map(el => (el.textContent || '').trim().slice(0, 12))`
  })
).result?.result?.value

console.log(`renderer ${PID}｜会话 ${TITLES.length} 个｜切换 ${N} 次｜每次都 V8 GC`)
console.log('')
await gc()
const b = native()
console.log(`基线  线程=${b.threads} 句柄=${b.handles} GDI=${b.gdi} Private=${b.priv} MB`)
console.log('')
console.log('轮次  线程  句柄   GDI   Private')

const series = []
for (let i = 0; i < N; i += 1) {
  const hit = await click(TITLES[i % Math.min(2, TITLES.length)])
  if (hit === 'miss') {
    console.log('  点击 miss，中止')
    break
  }
  await new Promise((r) => setTimeout(r, 800))
  await gc()
  const s = native()
  series.push(s)
  if (i % 3 === 0 || i === N - 1) {
    console.log(
      `${String(i + 1).padStart(4)}  ${String(s.threads).padStart(4)}  ${String(s.handles).padStart(4)}  ${String(s.gdi).padStart(4)}  ${String(s.priv).padStart(7)}`
    )
  }
}

const e = series[series.length - 1]
console.log('')
console.log('=== 净变化 ===')
console.log(`线程  ${b.threads} → ${e.threads}  (${e.threads - b.threads >= 0 ? '+' : ''}${e.threads - b.threads})`)
console.log(`句柄  ${b.handles} → ${e.handles}  (${e.handles - b.handles >= 0 ? '+' : ''}${e.handles - b.handles})`)
console.log(`GDI   ${b.gdi} → ${e.gdi}  (${e.gdi - b.gdi >= 0 ? '+' : ''}${e.gdi - b.gdi})`)
console.log(`Private ${b.priv} → ${e.priv} MB  (+${(e.priv - b.priv).toFixed(1)})，${series.length} 次切换 = ${((e.priv - b.priv) / series.length).toFixed(3)} MB/次`)
console.log('')
if (e.threads - b.threads >= 3) {
  const perThreadMb = (e.priv - b.priv) / (e.threads - b.threads)
  console.log(`→ 线程在涨，每个约 ${perThreadMb.toFixed(2)} MB。与内存增量${Math.abs(perThreadMb - 1) < 0.6 ? '吻合（≈1 MB 栈）' : '不完全吻合'}。`)
} else if (e.handles - b.handles >= 10) {
  console.log('→ 句柄在涨，是内核对象泄漏（订阅/事件/文件/共享内存段）。')
} else if (e.gdi - b.gdi >= 10) {
  console.log('→ GDI 对象在涨。')
} else {
  console.log('→ 线程/句柄/GDI 全恒定 ⇒ 内核对象无罪，是堆内分配，继续挖 Blink 内部。')
}
ws.close()
