/*
 * 给「创建 / 销毁」配对计数：谁只增不减，谁就是持有者。
 *
 * 背景（见 docs/tauri-memory-report.md §5.12.13 / §5.12.14）：
 *   - 换会话 +1.2 MB/次，200 次不衰减（R²=0.999）；同会话点击 0
 *   - 纯手工 DOM 装卸 40 轮零增长 ⇒ 不是 Blink 的固定成本
 *   - V8 计数器、DOM 计数器、Blink metrics、detached DOM 全干净
 *   - native heap sampler 只覆盖 <V8 Heap>，96% 的增量在它视野外
 *
 * 所以增量来自「V8 之外但由 JS 创建的原生对象」。这类对象有明确的构造器/释放器，
 * 可以成对打点。只增不减的那个就是持有者。
 *
 * 打点对象：
 *   ResizeObserver / IntersectionObserver / MutationObserver / PerformanceObserver
 *     —— 观察者持有 DOM 引用，未 disconnect 会连同整棵子树一起留住
 *   Image        —— 解码位图在 Skia，属 native 内存
 *   Audio/Worker/BroadcastChannel
 *   URL.createObjectURL / revokeObjectURL —— blob 未释放会留住 backing store
 *   HTMLCanvasElement.getContext —— 每个 2D/WebGL 上下文都占原生内存
 *
 * 读法：created 与 disposed 同步增长=正常；created 线性涨而 disposed 不动=泄漏源。
 */
const CDP = process.env.WISHFUL_CLAW_CDP_PORT || '9334'
const PID = process.argv[2]
const N = Number(process.argv[3] ?? 25)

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
    return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? '').slice(0, 200)
  return r.result?.result?.value
}
const gc = async () => {
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 650))
}

// ---------- 装钩子 ----------
const install = await evaluate(`(() => {
  if (window.__churn) return 'already'
  const C = {
    ResizeObserver: { make: 0, kill: 0 },
    IntersectionObserver: { make: 0, kill: 0 },
    MutationObserver: { make: 0, kill: 0 },
    PerformanceObserver: { make: 0, kill: 0 },
    Image: { make: 0, kill: 0 },
    Worker: { make: 0, kill: 0 },
    Audio: { make: 0, kill: 0 },
    BroadcastChannel: { make: 0, kill: 0 },
    createObjectURL: { make: 0, kill: 0 },
    canvas2d: { make: 0, kill: 0 },
  }
  window.__churn = C

  const patchObserver = (name) => {
    const Orig = window[name]
    if (!Orig) return
    const Wrapped = function (...args) {
      C[name].make += 1
      const inst = new Orig(...args)
      const d = inst.disconnect
      inst.disconnect = function () {
        C[name].kill += 1
        return d.apply(this, arguments)
      }
      return inst
    }
    Wrapped.prototype = Orig.prototype
    Object.setPrototypeOf(Wrapped, Orig)
    window[name] = Wrapped
  }
  ;['ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'PerformanceObserver'].forEach(patchObserver)

  // Image
  if (window.Image) {
    const OrigImage = window.Image
    const WrappedImage = function (...args) {
      C.Image.make += 1
      return new OrigImage(...args)
    }
    WrappedImage.prototype = OrigImage.prototype
    Object.setPrototypeOf(WrappedImage, OrigImage)
    window.Image = WrappedImage
  }

  // URL.createObjectURL / revokeObjectURL
  if (URL.createObjectURL) {
    const cm = URL.createObjectURL.bind(URL)
    const rm = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = function (o) {
      C.createObjectURL.make += 1
      return cm(o)
    }
    URL.revokeObjectURL = function (u) {
      C.createObjectURL.kill += 1
      return rm(u)
    }
  }

  // Worker
  if (window.Worker) {
    const OW = window.Worker
    const WW = function (...a) {
      C.Worker.make += 1
      const w = new OW(...a)
      const t = w.terminate
      w.terminate = function () {
        C.Worker.kill += 1
        return t.apply(this, arguments)
      }
      return w
    }
    WW.prototype = OW.prototype
    Object.setPrototypeOf(WW, OW)
    window.Worker = WW
  }

  // canvas getContext
  if (HTMLCanvasElement.prototype.getContext) {
    const og = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (...a) {
      C.canvas2d.make += 1
      return og.apply(this, a)
    }
  }

  // Audio / BroadcastChannel
  ;['Audio', 'BroadcastChannel'].forEach((n) => {
    const O = window[n]
    if (!O) return
    const W = function (...a) {
      C[n].make += 1
      const i = new O(...a)
      if (typeof i.close === 'function') {
        const c = i.close
        i.close = function () {
          C[n].kill += 1
          return c.apply(this, arguments)
        }
      }
      return i
    }
    W.prototype = O.prototype
    Object.setPrototypeOf(W, O)
    window[n] = W
  })

  return 'installed'
})()`)
console.log(`钩子安装: ${install}`)

const TITLES = await evaluate(`[...document.querySelectorAll('aside button')].filter(el => {
  const h = el.getBoundingClientRect().height
  return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
}).map(el => (el.textContent || '').trim().slice(0, 12))`)
if (!Array.isArray(TITLES) || TITLES.length < 2) {
  console.log('会话不足:', TITLES)
  ws.close()
  process.exit(1)
}
const clickTitle = (t) =>
  evaluate(`(() => {
    const items = [...document.querySelectorAll('aside button')].filter(el => {
      const h = el.getBoundingClientRect().height
      return h >= 26 && h <= 30 && (el.textContent || '').trim().length > 0
    })
    const idx = items.findIndex(el => (el.textContent || '').trim().startsWith(${JSON.stringify(t)}))
    if (idx < 0) return 'miss'
    items[idx].click(); return 'ok'
  })()`)

await gc()
const snap = () => evaluate('JSON.stringify(window.__churn)')
const s0 = JSON.parse(await snap())
const p0 = priv()

console.log(`互切 "${TITLES[0]}" ⇄ "${TITLES[1]}"｜${N} 次｜起点 Private ${p0} MB`)
console.log('')

let misses = 0
for (let i = 0; i < N; i += 1) {
  const r = await clickTitle(i % 2 === 0 ? TITLES[1] : TITLES[0])
  if (r !== 'ok') misses += 1
  await new Promise((res) => setTimeout(res, 750))
  await gc()
}

const s1 = JSON.parse(await snap())
const p1 = priv()

console.log(`终点 Private ${p1} MB｜净增 ${(p1 - p0).toFixed(1)} MB｜${misses} 次未命中`)
console.log('')
console.log('资源                 新建   销毁   净存活   每次净增')
console.log('-'.repeat(64))
const rows = []
for (const k of Object.keys(s1)) {
  const dm = s1[k].make - s0[k].make
  const dk = s1[k].kill - s0[k].kill
  const net = dm - dk
  rows.push({ k, dm, dk, net, per: net / N })
}
rows.sort((a, b) => b.net - a.net)
for (const r of rows) {
  const flag = r.net > 0 ? '  ←' : ''
  console.log(
    `${r.k.padEnd(20)} ${String(r.dm).padStart(6)} ${String(r.dk).padStart(6)} ${String(r.net).padStart(8)} ${r.per.toFixed(2).padStart(9)}${flag}`
  )
}

console.log('')
const leaked = rows.filter((r) => r.net > 0)
if (!leaked.length) {
  console.log('→ 所有原生资源都成对释放。泄漏不在观察者/图片/URL 这一层，')
  console.log('  继续往「模块级 Map/Set/数组无上限增长」方向找。')
} else {
  console.log('→ 只增不减的资源：' + leaked.map((r) => `${r.k}(+${r.net})`).join('、'))
}
ws.close()
