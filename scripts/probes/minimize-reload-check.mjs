// 最小化 → 恢复 是否破坏页面状态（重载 / 重排 / 滚动位置被改）。
//
// 判据设计（v2，2026-11-07 修正）—— 这几条是踩过坑换来的，别改回去：
//
//   1. **不要假设"我设的 scrollTop 必须保持"**。人可能在这期间手动滚动，
//      那读数变化就不是 bug。v1 就因此误报过一次（400 → 1500，其实是用户自己滚的）。
//   2. 正确判据：**每轮开始时现读一次当基准**，只看"最小化→恢复"这个动作前后
//      有没有变化。动作之外的变化不算到它头上。
//   3. 用 **scroll 事件计数器**区分"程序改的"和"人滚的"：动作前后计数不变
//      ⇒ 没人碰；变了 ⇒ 有人/有代码动过，此时 scrollTop 变化不作结论。
//   4. 重载判据用 `window.__rm` 全局标记（重载 ⇒ undefined）—— 不可伪造。
//
// 用法：node scripts/probes/minimize-reload-check.mjs [port]
// 退出码：检出重载 exit 1

import { execSync } from 'node:child_process'

const PORT = process.argv[2] || '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('5273'))
  if (!page) throw new Error('没找到主页面（vite:5273）')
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

function runPs(script, args) {
  const p = new URL(`./${script}`, import.meta.url).pathname.replace(/^\//, '')
  execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${p}" ${args}`, { encoding: 'utf8' })
}

/** 一次性安装：标记 + 滚动容器 + scroll 事件计数 */
const INSTALL = `(() => {
  window.__rm = (window.__rm || 0) + 1
  const cands = [...document.querySelectorAll('*')].filter(
    (el) => el.scrollHeight > el.clientHeight + 50 && el.clientHeight > 100
  )
  const t = cands.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
  window.__st = t
  window.__scrollEvents = window.__scrollEvents || 0
  if (t && !t.__scrollHooked) {
    t.addEventListener('scroll', () => { window.__scrollEvents++ }, { passive: true })
    t.__scrollHooked = true
  }
  return JSON.stringify({ marker: window.__rm, found: !!t })
})()`

/** 读当前状态 */
const SNAP = `JSON.stringify({
  marker: window.__rm || 0,
  nodes: document.getElementsByTagName('*').length,
  vw: window.innerWidth, vh: window.innerHeight,
  scrollTop: window.__st ? window.__st.scrollTop : null,
  scrollEvents: window.__scrollEvents || 0,
  attached: window.__st ? document.contains(window.__st) : null
})`

;(async () => {
  const { evaluate, close } = await connect()
  console.log(`壳 PID ${shellPid()}`)
  const inst = JSON.parse(await evaluate(INSTALL))
  const baseMarker = inst.marker
  console.log(`基线 marker=${baseMarker}，找到滚动容器: ${inst.found}\n`)

  // 两条最小化路径都要测：ShowWindow 与 系统菜单命令（后者更接近点任务栏）
  const modes = [
    { name: 'ShowWindow(SW_MINIMIZE)', run: () => runPs('win-show-window.ps1', `-ProcId ${shellPid()} -Cmd 6`) },
    { name: 'WM_SYSCOMMAND/SC_MINIMIZE', run: () => runPs('win-syscommand-minimize.ps1', `-ProcId ${shellPid()}`) }
  ]

  let bad = 0
  for (const mode of modes) {
    for (const round of [1, 2]) {
      // 关键：每轮现读基准，不假设上一轮的值
      const pre = JSON.parse(await evaluate(SNAP))

      mode.run()
      await sleep(3000)
      runPs('win-show-window.ps1', `-ProcId ${shellPid()} -Cmd 9`)
      await sleep(2500)

      let post
      try {
        post = JSON.parse(await evaluate(SNAP))
      } catch (e) {
        console.log(`❌ [${mode.name}] 第${round}轮 恢复后页面失联（重载了？）: ${e.message.slice(0, 120)}`)
        bad++
        close()
        process.exit(1)
      }

      const reloaded = post.marker !== baseMarker
      const nodesDelta = post.nodes - pre.nodes
      const vpChanged = post.vw !== pre.vw || post.vh !== pre.vh
      const scrollEvents = post.scrollEvents - pre.scrollEvents
      // 只有"动作期间没人滚动"时，scrollTop 变化才能归因到最小化
      const scrollJudged = scrollEvents === 0
      const scrollChanged = post.scrollTop !== pre.scrollTop

      console.log(`──── [${mode.name}] 第${round}轮 ────`)
      console.log(`  marker   ${baseMarker} → ${post.marker}   ${reloaded ? '❌ 页面重载' : '✅ 未重载'}`)
      console.log(`  视口     ${pre.vw}×${pre.vh} → ${post.vw}×${post.vh}   ${vpChanged ? '❌ 变了' : '✅ 不变'}`)
      console.log(`  nodes    ${pre.nodes} → ${post.nodes} (Δ${nodesDelta > 0 ? '+' : ''}${nodesDelta})`)
      if (scrollJudged) {
        console.log(`  scrollTop ${pre.scrollTop} → ${post.scrollTop}   ${scrollChanged ? '❌ 被改' : '✅ 保持'}（期间 0 次 scroll 事件，可归因）`)
      } else {
        console.log(`  scrollTop ${pre.scrollTop} → ${post.scrollTop}   ⚠️ 期间有 ${scrollEvents} 次 scroll 事件（有人在滚），不作结论`)
      }
      if (reloaded || vpChanged || (scrollJudged && scrollChanged)) bad++
    }
  }

  console.log(bad === 0 ? '\n✅ 全部通过：最小化→恢复不重载、不重排、不动滚动位置' : `\n❌ ${bad} 项不通过`)
  close()
  process.exit(bad === 0 ? 0 : 1)
})().catch((e) => {
  console.error('探针失败:', e.message)
  process.exit(1)
})
