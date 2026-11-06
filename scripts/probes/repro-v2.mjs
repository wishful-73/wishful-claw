// 最小复现 v2：v1 失败的原因找到了 —— 宿主放在 left:-9999px，
// 屏幕外元素不会进入合成/光栅化，所以「创建又销毁可滚动容器」测不出任何东西。
//
// 这一版把宿主放在真实可见区域，走完整的光栅化路径。
//
// 已知事实：
//   每次切换会话固定泄漏 ~1.2-1.7MB 原生内存，与切换间隔无关（50ms 和 3000ms 都一样）
//   JS 堆 / DOM 节点 / 监听器 / LayoutObjects 全部恒定
//   => 泄漏量像是「一帧或多帧图像缓冲」，最可能是合成器的 backing store / tiling
//
// 要区分的：
//   visible  在可见区创建并销毁滚动容器（完整光栅化）—— 若复现，是 Chromium 侧
//   offscreen 同样容器但屏幕外（v1 的做法）—— 预期不复现，作对照
//   reuse    只创建一次，之后只换内容（不反复创建销毁）—— 若不漏，说明"创建销毁"才是关键
//
// 用法: node repro-v2.mjs --mode visible|offscreen|reuse [--rounds 10]
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d
}
const port = Number(argOf('--port', '9334'))
const mode = argOf('--mode', 'visible')
const rounds = Number(argOf('--rounds', '10'))

const { sampleTree } = await import(pathToFileURL(join(here, 'proc-tree.mjs')).href)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) { console.error('no page'); process.exit(2) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('connect fail')), { once: true })
})
let nextId = 1
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => reject(new Error('timeout ' + method)), 60000)
  })
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 160))
  return r.result.value
}

// 宿主：可见区覆盖层，跑完就删掉
const HOST_INIT = `(() => {
  let h = document.getElementById('__rv2')
  if (!h) {
    h = document.createElement('div')
    h.id = '__rv2'
    h.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;overflow:hidden;'
    document.body.appendChild(h)
  }
  return 'host ready'
})()`

const CLEAN = `(() => {
  const h = document.getElementById('__rv2')
  if (h) h.remove()
  return 'cleaned'
})()`

// 造一个真实可见、可滚动的列表，塞满 60 行
const buildList = (hostCss, id) => `
  const sc = document.createElement('div')
  sc.setAttribute('data-rv2', '${id}')
  sc.style.cssText = ${JSON.stringify(hostCss)}
  for (let i = 0; i < 60; i++) {
    const d = document.createElement('div')
    d.textContent = 'row ' + i + ' ' + 'x'.repeat(100)
    d.style.cssText = 'height:96px;border-bottom:1px solid #eee;'
    sc.appendChild(d)
  }
`

const ACTIONS = {
  // 可见区：完整光栅化路径
  visible: `(() => {
    ${HOST_INIT}
    const h = document.getElementById('__rv2')
    h.innerHTML = ''
    ${buildList('overflow-y:auto;height:100%;width:100%;', 'vis')}
    h.appendChild(sc)
    sc.scrollTop = 2000
    return 'built visible ' + sc.scrollHeight
  })()`,
  // 屏幕外：v1 的做法，作对照
  offscreen: `(() => {
    ${HOST_INIT}
    const h = document.getElementById('__rv2')
    h.innerHTML = ''
    h.style.cssText = 'position:fixed;left:-99999px;top:0;width:1200px;height:800px;overflow:hidden;'
    ${buildList('overflow-y:auto;height:800px;width:1200px;', 'off')}
    h.appendChild(sc)
    return 'built offscreen ' + sc.scrollHeight
  })()`,
  // 不反复创建：只换内容
  reuse: `(() => {
    ${HOST_INIT}
    const h = document.getElementById('__rv2')
    h.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;overflow:hidden;'
    let sc = h.querySelector('[data-rv2="reuse"]')
    if (!sc) {
      ${buildList('overflow-y:auto;height:100%;width:100%;', 'reuse')}
      h.appendChild(sc)
    }
    // 只改内容，不重建容器
    for (const c of sc.children) c.textContent = 'row ' + Math.random().toFixed(6) + ' ' + 'y'.repeat(90)
    return 'reused ' + sc.scrollHeight
  })()`
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log(`模式 ${mode}，${rounds} 轮（每轮构建→销毁→GC→读数）\n`)
console.log(pad('轮', 4) + padL('heap', 7) + padL('nodes', 7) + padL('rendererPriv', 14) + padL('Δ', 7))
console.log('-'.repeat(40))

const series = []
for (let i = 0; i <= rounds; i++) {
  if (i > 0) {
    try {
      await evalJs(ACTIONS[mode])
    } catch (e) {
      console.log('构建失败：' + e.message.slice(0, 80))
      break
    }
    // 让合成器真的画一帧，再拆掉
    await new Promise((r) => setTimeout(r, 500))
    if (mode !== 'reuse') await evalJs(CLEAN)
    await new Promise((r) => setTimeout(r, 400))
  }
  await send('HeapProfiler.collectGarbage')
  await new Promise((r) => setTimeout(r, 900))

  const m = JSON.parse(await evalJs(`JSON.stringify({
    heap: Math.round(performance.memory.usedJSHeapSize / 1048576),
    nodes: document.getElementsByTagName('*').length
  })`))
  const tree = sampleTree(0)
  const r = tree.rows.find((x) => x.role === 'renderer')
  const priv = r?.privMB ?? 0
  const delta = series.length ? priv - series[series.length - 1].priv : 0
  series.push({ i, heap: m.heap, nodes: m.nodes, priv })
  console.log(pad(i, 4) + padL(m.heap, 7) + padL(m.nodes, 7) + padL(priv, 14) + padL(delta.toFixed(1), 7))
}

if (series.length > 2) {
  const total = series[series.length - 1].priv - series[0].priv
  console.log(`\n[${mode}] 全程 Δ${total.toFixed(1)}MB / ${rounds} 轮 = ${(total / rounds).toFixed(2)} MB/轮`)
  console.log(total / rounds > 0.8
    ? '⚠️ 复现了 ⇒ 不是应用代码特有，是 Chromium 合成器层的问题'
    : '✅ 没复现 ⇒ 本应用特有路径，继续在应用代码里二分')
}
ws.close()
