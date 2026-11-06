/*
 * 决定性归因：这 1.2 MB/次 是「我们的 React 代码」还是「Blink/WebView2 本身」？
 *
 * 已知（全部实测，见 docs/tauri-memory-report.md §5.12.13）：
 *   - 换会话 +1.2~1.5 MB/次，200 次不衰减，R²=0.999
 *   - 点同一个会话 0（纯点击免费）
 *   - 所有计数器干净：V8 used/backing、DOM nodes/listeners、LayoutObjects、
 *     detached DOM、styleSheets、线程/句柄/GDI、容器几何
 *   - IPC（含 48.7 MB）零泄漏
 *   - CSS 特效、display:none 都无因果
 *   - native heap sampler 只覆盖 <V8 Heap>，抓不到这 96%
 *
 * 现在的问题不是「哪里漏」，而是「这漏是不是我们能修的」。
 * 做法：完全绕开 React，用一个 detached 的容器手工批量挂载/卸载 DOM 子树，
 * 反复 N 次。三个对照组：
 *   A 挂 0 个节点（只有一次 appendChild/removeChild）—— 只测 DOM 操作本身
 *   B 挂 300 个纯 div —— 中等规模
 *   C 挂 300 个带文本 + Tailwind 类名的 div —— 接近真实消息卡
 *
 * A 也漏 ⇒ 是 WebView2/Blink 的每次 DOM 装卸固定成本，与我们的代码无关，
 *          只能靠「少装卸」或换壳解决；此时改 React 代码是白费力气。
 * C 明显大于 B ⇒ 与样式计算量相关，可以在样式层面优化。
 * 全都不漏   ⇒ 泄漏在我们的 React/状态层，继续挖业务代码。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 40)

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
const priv = () =>
  Number(
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `$p=Get-Process -Id ${PID}; "$([math]::Round($p.PrivateMemorySize64/1MB,1))"`],
      { encoding: 'utf8' }
    ).trim()
  )

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails)
    return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 160)
  return r.result?.result?.value
}

const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 650))
}

function regress(ys) {
  const n = ys.length
  if (n < 2) return { slope: 0, r2: 0 }
  const xs = ys.map((_, i) => i)
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let sxy = 0
  let sxx = 0
  for (let i = 0; i < n; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my)
    sxx += (xs[i] - mx) ** 2
  }
  const slope = sxy / sxx
  const ic = my - slope * mx
  let ssRes = 0
  let ssTot = 0
  for (let i = 0; i < n; i += 1) {
    ssRes += (ys[i] - (ic + slope * xs[i])) ** 2
    ssTot += (ys[i] - my) ** 2
  }
  return { slope, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot }
}

// 准备一个固定宿主容器，永远挂在 body 上；每轮装/卸的是它的子树
await evaluate(`(() => {
  let h = document.getElementById('__probe_host')
  if (!h) {
    h = document.createElement('div')
    h.id = '__probe_host'
    h.style.cssText = 'position:fixed;left:-99999px;top:0;width:600px;'
    document.body.appendChild(h)
  }
  return 'ready'
})()`)

async function runCase(label, nodeCount, withTextAndClass) {
  await gc()
  await new Promise((r) => setTimeout(r, 600))
  const series = [priv()]
  for (let i = 0; i < N; i += 1) {
    const r = await evaluate(`(() => {
      const host = document.getElementById('__probe_host')
      if (!host) return 'no-host'
      // 装
      const wrap = document.createElement('div')
      ${nodeCount > 0 ? `
      for (let k = 0; k < ${nodeCount}; k += 1) {
        const d = document.createElement('div')
        ${withTextAndClass ? `
        d.className = 'flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-foreground hover:bg-accent/50'
        d.textContent = '第 ' + k + ' 条：这是一个用于测试的文本片段，包含中文与 English 混排。'
        ` : ''}
        wrap.appendChild(d)
      }` : ''}
      host.appendChild(wrap)
      // 立刻卸（模拟卸载）
      host.removeChild(wrap)
      return 'ok'
    })()`)
    if (r !== 'ok') {
      console.log(`  第 ${i + 1} 轮失败: ${r}`)
      break
    }
    await new Promise((res) => setTimeout(res, 250))
    await gc()
    series.push(priv())
  }
  const g = regress(series)
  console.log(
    `${label.padEnd(34)} 节点 ${String(nodeCount).padStart(4)}  ` +
      `斜率 ${String(g.slope.toFixed(3)).padStart(7)} MB/次  R² ${g.r2.toFixed(2)}  ` +
      `(${series[0]} → ${series[series.length - 1]} MB)`
  )
  return g
}

console.log(`renderer ${PID}｜纯手工 DOM 装卸，绕开 React｜每种 ${N} 轮｜每轮 GC`)
console.log('')

const a = await runCase('A 空 wrap（0 节点）', 0, false)
const b = await runCase('B 300 个纯 div', 300, false)
const c = await runCase('C 300 个 div + 文本 + 类名', 300, true)

console.log('')
console.log('=== 判决 ===')
console.log(`A 空装卸   ${a.slope.toFixed(3)} MB/次（R² ${a.r2.toFixed(2)}）`)
console.log(`B 纯节点   ${b.slope.toFixed(3)} MB/次（R² ${b.r2.toFixed(2)}）`)
console.log(`C 节点+样式 ${c.slope.toFixed(3)} MB/次（R² ${c.r2.toFixed(2)}）`)
console.log('')
const sig = (r) => r.r2 > 0.5 && Math.abs(r.slope) > 0.15
if (sig(a) && Math.abs(a.slope) > 0.5) {
  console.log('→ 空的 appendChild/removeChild 都在漏 ⇒ **WebView2/Blink 的 DOM 装卸固定成本**，')
  console.log('  与我们业务代码无关。修 React 代码无效，只能减少装卸次数或换壳。')
} else if (sig(b) || sig(c)) {
  console.log('→ 泄漏随节点数放大 ⇒ 是 Blink 侧「建/拆 DOM 子树」的原生分配，')
  console.log('  可行方向：减少每轮新建节点数（列表复用、减少包装层、虚拟化窗口化）。')
} else {
  console.log('→ 纯 DOM 装卸不漏 ⇒ 泄漏在 React/状态层（引用持有），继续挖业务代码。')
}
ws.close()
