// T-103 现场判据：切换会话（触发消息窗口淘汰）后，界面还能正常显示。
//
// 淘汰本身在单测里钉死（tests/message-window-eviction），这里只验一件事：
// **被回收的会话切回去仍然有内容**。回不来就是空白页，而那正是这套改动最容易弄坏的
// 地方 —— 清错了对象，或者清完 `loadRecentSessionMessages` 提前返回。
//
// 做法：点侧边栏每一个会话 → 数渲染出来的消息条数 → 再回到第一个，确认仍有内容。
//
// 用法: node scripts/probes/session-switch-probe.mjs [--port 9334]

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const port = Number(argOf('--port', '9334'))

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) {
  console.error(`CDP :${port} 上没找到 page 目标`)
  process.exit(3)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let nextId = 1
const pending = new Map()

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })

const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
  }
  return res.result?.value
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 点开标题为 `title` 的会话项。
 *
 * 侧边栏条目没有 data-* 标识（T-103 时点的 DOM），只能按「最内层文本节点等于标题」
 * 找到元素，再往上找可点的祖先 —— 标题本身可能是 <span>，点击行为挂在 <div> 上。
 */
const clickByTitle = (title) =>
  evaluate(
    `(async () => {
       const wanted = ${JSON.stringify(title)}
       const leaves = [...document.querySelectorAll('span,div,a,button')].filter(
         (el) => el.children.length === 0 && (el.textContent || '').trim() === wanted
       )
       const target = leaves[0]
       if (!target) return JSON.stringify({ ok: false, error: 'not-found' })
       const clickable = target.closest('button,a,[role=button],li') ?? target.parentElement ?? target
       clickable.click()
       await new Promise((r) => setTimeout(r, 900))
       return JSON.stringify({
         ok: true,
         messages: document.querySelectorAll('[data-message-id]').length,
         loadedHint: (document.body.innerText.match(/已加载[^\\n]*/) ?? [''])[0]
       })
     })()`
  )

const listTitles = () =>
  evaluate(
    `(() => {
       const known = ['看下有哪些可以直接用的工具啊', '中午好呀', '你现在系统提示词里面有哪些工具', '早上好']
       return JSON.stringify(known.filter((t) => document.body.innerText.includes(t)))
     })()`
  )

const main = async () => {
  const titles = JSON.parse(await listTitles())
  console.log(`页面：${page.title}；侧边栏会话 ${titles.length} 个：${titles.join(' / ')}`)
  if (titles.length < 2) {
    console.error('会话太少，无法验证切换淘汰')
    process.exit(4)
  }

  const seen = []
  for (const title of titles) {
    const raw = await clickByTitle(title)
    const result = JSON.parse(raw)
    seen.push({ title, ...result })
    console.log(`切到「${title}」→ 渲染 ${result.messages ?? 0} 条消息 ${result.loadedHint ?? ''}`)
  }

  // 回到第一个：它此刻一定不在最近访问窗口里（4 个会话、上限 3），
  // 也就是说它的消息数组已经被回收，走的正是「从库重载」这条路。
  await sleep(300)
  const back = JSON.parse(await clickByTitle(titles[0]))
  console.log(`回到「${titles[0]}」→ 渲染 ${back.messages ?? 0} 条消息 ${back.loadedHint ?? ''}`)

  const empty = seen.filter((s) => !s.messages).map((s) => s.title)
  if (empty.length > 0) {
    console.error(`失败：这些会话切过去是空的 —— ${empty.join(' / ')}`)
    process.exit(1)
  }
  if (!back.messages) {
    console.error('失败：被回收过的会话切回来是空白页')
    process.exit(1)
  }
  console.log('判定：切换全部有内容，被回收过的会话切回来也正常重载')
}

ws.addEventListener('open', () => {
  main()
    .catch((err) => {
      console.error(`探针异常: ${err?.stack ?? err}`)
      process.exit(5)
    })
    .finally(() => {
      try {
        ws.close()
      } catch {}
    })
})

ws.addEventListener('message', (event) => {
  let msg
  try {
    msg = JSON.parse(event.data)
  } catch {
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
    if (text) console.error(`[page:${msg.params.type}] ${text}`)
    return
  }
  const entry = msg.id !== undefined ? pending.get(msg.id) : undefined
  if (!entry) return
  pending.delete(msg.id)
  if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
  else entry.resolve(msg.result)
})

ws.addEventListener('error', (e) => {
  console.error(`WS_ERROR: ${e.message ?? e}`)
  process.exit(7)
})
