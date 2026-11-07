// 深挖 scrollTop 被重置：最小化前记录，恢复后连续采样，看是什么时候变的、变成多少。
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

;(async () => {
  const { evaluate, close } = await connect()

  // 记录滚动容器的详细信息
  const setup = await evaluate(`(() => {
    const cands = [...document.querySelectorAll('*')].filter(
      (el) => el.scrollHeight > el.clientHeight + 50 && el.clientHeight > 100
    )
    const t = cands.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
    if (!t) return JSON.stringify({ error: 'no scrollable' })
    t.scrollTop = 400
    window.__st = t
    return JSON.stringify({
      scrollTop: t.scrollTop,
      scrollHeight: t.scrollHeight,
      clientHeight: t.clientHeight,
      maxScroll: t.scrollHeight - t.clientHeight,
      cls: String(t.className || '').slice(0, 70),
      tag: t.tagName
    })
  })()`)
  console.log('容器:', setup)

  for (let round = 1; round <= 6; round++) {
    await evaluate(`window.__st.scrollTop = 400`)
    const pre = await evaluate(`window.__st.scrollTop`)

    ps('win-syscommand-minimize.ps1', `-ProcId ${shellPid()}`)
    // 最小化期间连续采样，看是不是在这段时间变的
    const during = []
    for (let i = 0; i < 4; i++) {
      await sleep(600)
      during.push(await evaluate(`window.__st ? window.__st.scrollTop : 'detached'`))
    }
    ps('win-show-window.ps1', `-ProcId ${shellPid()} -Cmd 9`)
    await sleep(400)
    const p1 = await evaluate(`window.__st ? window.__st.scrollTop : 'detached'`)
    await sleep(1200)
    const p2 = await evaluate(`window.__st ? window.__st.scrollTop : 'detached'`)
    await sleep(2000)
    const p3 = await evaluate(`window.__st ? window.__st.scrollTop : 'detached'`)

    console.log(
      `轮${round}: 前=${pre}  最小化期间=[${during.join(',')}]  恢复后 0.4s=${p1} / 1.6s=${p2} / 3.6s=${p3}`
    )
  }
  close()
})()
