// 最小化期间视口尺寸 vs 滚动状态：验证 WebView2 占位视口是否触发 autoScroll。
import { execSync } from 'node:child_process'
const PORT = process.argv[2] || '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  const evaluate = (expression) =>
    new Promise((res, rej) => {
      const i = ++id
      pending.set(i, (m) => {
        if (m.result?.exceptionDetails) return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 200)))
        res(m.result?.result?.value)
      })
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
    })
  return { evaluate, close: () => ws.close() }
}

const shellPid = () =>
  execSync(`powershell -NoProfile -Command "(Get-Process wishful-work | Select-Object -First 1).Id"`, { encoding: 'utf8' }).trim()
function ps(name, args) {
  const p = new URL(`./${name}`, import.meta.url).pathname.replace(/^\//, '')
  execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${p}" ${args}`, { encoding: 'utf8' })
}

const snap = `(() => {
  const t = window.__st
  return JSON.stringify({
    vw: window.innerWidth, vh: window.innerHeight,
    docH: document.documentElement.clientHeight,
    st: t ? t.scrollTop : null,
    ch: t ? t.clientHeight : null,
    sh: t ? t.scrollHeight : null,
    dist: t ? (t.scrollHeight - t.scrollTop - t.clientHeight) : null
  })
})()`

;(async () => {
  const { evaluate, close } = await connect()
  await evaluate(`(() => {
    const cands = [...document.querySelectorAll('*')].filter(
      (el) => el.scrollHeight > el.clientHeight + 50 && el.clientHeight > 100
    )
    const t = cands.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
    window.__st = t
    if (t) t.scrollTop = 400
  })()`)
  console.log('恢复态基线:', await evaluate(snap))

  for (let round = 1; round <= 4; round++) {
    await evaluate(`window.__st && (window.__st.scrollTop = 400)`)
    ps('win-syscommand-minimize.ps1', `-ProcId ${shellPid()}`)
    console.log(`\n── 第 ${round} 轮 最小化中采样 ──`)
    for (let i = 0; i < 3; i++) {
      await sleep(700)
      console.log(`  [${(i + 1) * 0.7}s]`, await evaluate(snap))
    }
    ps('win-show-window.ps1', `-ProcId ${shellPid()} -Cmd 9`)
    for (let i = 0; i < 3; i++) {
      await sleep(700)
      console.log(`  恢复+${((i + 1) * 0.7).toFixed(1)}s`, await evaluate(snap))
    }
  }
  close()
})()
