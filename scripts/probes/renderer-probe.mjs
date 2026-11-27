#!/usr/bin/env node
/**
 * T-522 §五 / T-523：渲染层用量探针 —— 与 `memory-snapshot.mjs` 配对。
 *
 * 那个脚本看**进程**（谁占了多少 WS），这个看**页面里到底堆了什么**（JS 堆 / DOM / video / iframe）。
 * 两个数字对不上的差额，就是 WebView2 自己的基线 —— 这正是 T-523 要证明的事：
 * renderer 289 MB 而 JS 堆只有 80.9 MB，剩下 208 MB 不在我们代码里。
 *
 * 走 WebView2 的 remote-debugging（dev 壳默认 9334，见 `scripts/dev-tauri.mjs`）。
 *
 * 用法：
 *   node scripts/probes/renderer-probe.mjs             # 打表
 *   node scripts/probes/renderer-probe.mjs --json      # 出 JSON，便于前后对比
 *   node scripts/probes/renderer-probe.mjs --port 9334
 *
 * 只读：只调 `Runtime.evaluate` 取几个数，不改页面状态。
 */

const args = process.argv.slice(2)
const portIndex = args.indexOf('--port')
const port = portIndex >= 0 ? args[portIndex + 1] : process.env.WC_CDP_PORT || '9334'
const wantJson = args.includes('--json')

/** 在页面里跑：全部只读，不点任何东西。 */
const EXPRESSION = `(() => {
  const m = performance.memory || {}
  const MB = (v) => (typeof v === 'number' ? +(v / 1048576).toFixed(1) : null)
  return JSON.stringify({
    href: location.href,
    usedJSHeapMB: MB(m.usedJSHeapSize),
    totalJSHeapMB: MB(m.totalJSHeapSize),
    domNodes: document.getElementsByTagName('*').length,
    imgs: document.querySelectorAll('img').length,
    iframes: document.querySelectorAll('iframe').length,
    canvases: document.querySelectorAll('canvas').length,
    videos: [...document.querySelectorAll('video')].map((v) => ({
      src: (v.currentSrc || v.src || '').split('/').pop().slice(0, 40),
      paused: v.paused,
      ready: v.readyState,
      size: v.videoWidth + 'x' + v.videoHeight,
      t: +v.currentTime.toFixed(1),
      visible: !!(v.offsetWidth || v.offsetHeight)
    }))
  })
})()`

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  const page = targets.find((t) => t.type === 'page')
  if (!page) {
    console.error(`没有 page target（端口 ${port}）。dev 壳起来了吗？`)
    process.exit(3)
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (err) => reject(new Error(String(err)))
  })

  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 超时：Runtime.evaluate')), 20000)
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== 1) return
      clearTimeout(timer)
      if (message.error) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    }
    opened.then(() => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression: EXPRESSION, returnByValue: true, awaitPromise: false }
        })
      )
    }, reject)
  })

  ws.close()

  const raw = result?.result?.value
  if (typeof raw !== 'string') {
    console.error('页面没有返回可解析的值：', JSON.stringify(result).slice(0, 300))
    process.exit(4)
  }
  const data = JSON.parse(raw)

  if (wantJson) {
    console.log(JSON.stringify(data, null, 2))
    return
  }

  const lines = []
  lines.push(`# 渲染层用量（${data.href}）`)
  lines.push(`  JS 堆        ${data.usedJSHeapMB} MB（总量 ${data.totalJSHeapMB} MB）`)
  lines.push(`  DOM 节点     ${data.domNodes}`)
  lines.push(`  img / iframe / canvas   ${data.imgs} / ${data.iframes} / ${data.canvases}`)
  if (data.videos.length === 0) {
    lines.push('  video        无（壁纸与启动动画此刻都没在跑）')
  } else {
    for (const v of data.videos) {
      lines.push(
        `  video        ${v.src}  ${v.size}  paused=${v.paused} visible=${v.visible} t=${v.t}s`
      )
    }
  }
  lines.push('')
  lines.push('  与进程侧数字对不上是正常的：差额就是 WebView2 基线 + 图像解码。')
  console.log(lines.join('\n'))
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
