/*
 * 装机版 / dev 壳 界面巡检：把主要面板逐个点开，收 console 错误与白屏。
 *
 * 为什么要它
 * ----------
 * T-166 之前所有装机验证都只验「能起 + 能发消息」。但「电脑能用打包版」
 * 意味着设置页 18 个 tab、搜索、扩展、免费对话、浏览器面板都得能用。
 * IPC 缺口的静态扫描（ipc-gap-scan.mjs）只能告诉你「通道没实现」，
 * 告诉不了你「点了之后界面上是什么样」—— 有的通道缺了界面上只是空白，
 * 不报错、不提示，静态扫描和日志都看不见。
 *
 * 判据
 * ----
 *   ① 每步之后主内容区 innerText 长度 > 30（空白面板会被抓出来）
 *   ② 该步期间新增的 console error / 未捕获异常（按步归属，不是全局计数）
 *   ③ 步骤本身点到了（找不到按钮就记 missing，不静默跳过）
 *
 * 用法
 * ----
 *   node scripts/probes/pkg-ui-sweep.mjs --port 9340
 *   node scripts/probes/pkg-ui-sweep.mjs --port 9334 --verbose
 *
 * ⚠️ 只点「视图切换」类入口，不碰新建项目 / 删除会话这类会改数据的按钮。
 */

const argv = process.argv.slice(2)
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const PORT = arg('port', '9340')
const VERBOSE = argv.includes('--verbose')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── CDP 连接 ──────────────────────────────────────────────────────────
let seq = 0
const pending = new Map()
let ws

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('没有 page target')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('ws 连接失败'))
  })
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
      return
    }
    onEvent(m)
  }
  console.log('URL', page.url)
}

function send(method, params = {}) {
  return new Promise((res, rej) => {
    const i = ++seq
    const timer = setTimeout(() => {
      pending.delete(i)
      rej(new Error(`${method} 超时`))
    }, 20000)
    pending.set(i, (m) => {
      clearTimeout(timer)
      res(m)
    })
    ws.send(JSON.stringify({ id: i, method, params }))
  })
}

async function evaluate(expression, awaitPromise = true) {
  const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
  if (m.result?.exceptionDetails) {
    throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300))
  }
  return m.result?.result?.value
}

// ── 事件收集（按步归属）────────────────────────────────────────────────
let bucket = []

function onEvent(m) {
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails
    bucket.push({ kind: 'exception', text: (d.exception?.description || d.text || '').split('\n')[0].slice(0, 220) })
    return
  }
  if (m.method === 'Runtime.consoleAPICalled') {
    const t = m.params.type
    if (t !== 'error' && t !== 'warning') return
    const text = m.params.args
      .map((a) => a.value ?? a.description ?? a.unserializableValue ?? '')
      .join(' ')
      .slice(0, 220)
    bucket.push({ kind: t === 'error' ? 'console.error' : 'console.warn', text })
    return
  }
  if (m.method === 'Log.entryAdded') {
    const e = m.params.entry
    if (e.level !== 'error') return
    bucket.push({ kind: 'log', text: `${e.source}: ${e.text}`.slice(0, 220) })
  }
}

// 稳定的 IPC 失败特征：壳侧显式 Err 会被渲染层 catch 后必然打出来
const IPC_FAIL = /没有实现|Unsupported method|is not a function|invoke.*fail|channel .*壳侧/i

// ── 动作定义 ──────────────────────────────────────────────────────────
// click：按文本点按钮；返回是否点到
const clickFn = (label) => `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, '')
  const want = ${JSON.stringify(label)}.replace(/\\s+/g, '')
  const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
  const hit = btns.find((b) => {
    const r = b.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return false
    const txt = norm(b.innerText || '') || norm(b.getAttribute('aria-label') || '')
    return txt.startsWith(want)
  })
  if (!hit) return false
  hit.click()
  return true
})()`

const contentLen = `(() => {
  // 主内容区优先按 role=main 找，退到 body
  const main = document.querySelector('main, [role="main"]') || document.body
  return (main.innerText || '').trim().length
})()`

const SETTINGS_TABS = [
  '主题外观',
  '快捷键',
  '人格管理',
  '终端与SSH',
  'AI 服务商',
  '授权 AI 服务商',
  '模型管理',
  '运行与性能',
  '记忆',
  '用量统计',
  '渠道配置',
  '插件',
  '网络搜索',
  '自定义扩展',
  'Skills',
  'MCP',
  '日志',
  '资源与诊断',
  '关于'
]

// 每项：名称 / 动作（点哪个文本）/ 之后要不要额外动作
const STEPS = [
  { name: '打开设置页', label: '设置', wait: 2500 },
  ...SETTINGS_TABS.map((t) => ({ name: `设置 · ${t}`, label: t, wait: 1500 })),
  { name: '设置页 → 返回', escape: true, wait: 1500 },
  { name: '主界面 · 搜索', label: '搜索', wait: 1500 },
  { name: '关搜索', escape: true, wait: 800 },
  { name: '主界面 · 扩展', label: '扩展', wait: 1800 },
  { name: '主界面 · 免费对话', label: '免费对话', wait: 2500 },
  { name: '主界面 · 关于', label: '关于', wait: 1500 },
  { name: '主界面 · 浏览器', label: '浏览器', wait: 2500 },
  { name: '收起右侧面板', label: '切换右侧面板', wait: 1200 }
]

// ── 主流程 ────────────────────────────────────────────────────────────
await connect()
await send('Runtime.enable')
await send('Log.enable')

const results = []
let totalErr = 0

for (const step of STEPS) {
  bucket = []
  let hit = true
  if (step.escape) {
    await evaluate(
      `(() => {
        const el = document.querySelector('[contenteditable="true"]') || document.body
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }))
        return true
      })()`
    )
  } else {
    hit = await evaluate(clickFn(step.label))
  }
  await sleep(step.wait)
  let len = null
  try {
    len = await evaluate(contentLen, false)
  } catch {
    len = null
  }

  const errs = bucket.filter((b) => b.kind !== 'console.warn')
  const warns = bucket.filter((b) => b.kind === 'console.warn')
  const ipcErrs = errs.filter((e) => IPC_FAIL.test(e.text))
  totalErr += errs.length

  const blank = len != null && len <= 30
  let verdict = '✅'
  if (!hit) verdict = '⚠️ 未点到'
  else if (blank) verdict = '❌ 空白'
  else if (ipcErrs.length) verdict = '❌ IPC'
  else if (errs.length) verdict = '⚠️ 有错误'

  results.push({ name: step.name, verdict, len, errs, warns, hit })
  console.log(
    `${verdict}  ${step.name.padEnd(22)} 内容 ${String(len ?? '—').padStart(5)} 字符` +
      `  错误 ${errs.length}  警告 ${warns.length}`
  )
  if (VERBOSE) {
    for (const e of errs.slice(0, 4)) console.log(`      · [${e.kind}] ${e.text}`)
  }
}

// ── 汇总 ──────────────────────────────────────────────────────────────
const bad = results.filter((r) => r.verdict.startsWith('❌'))
const soft = results.filter((r) => r.verdict.startsWith('⚠️'))

console.log('\n=== 汇总 ===')
console.log(`  步数        ${results.length}`)
console.log(`  通过        ${results.length - bad.length - soft.length}`)
console.log(`  有问题      ${bad.length}`)
console.log(`  需人工看    ${soft.length}`)
console.log(`  错误总数    ${totalErr}`)

if (bad.length || soft.length) {
  console.log('\n明细（不通过的步）：')
  for (const r of [...bad, ...soft]) {
    console.log(`\n  ${r.verdict}  ${r.name}  内容 ${r.len ?? '—'} 字符`)
    for (const e of r.errs.slice(0, 6)) console.log(`    · [${e.kind}] ${e.text}`)
  }
}

if (bad.length) {
  console.log('\n❌ 巡检发现界面级问题，见上')
  process.exit(1)
}
console.log('\n✅ 巡检通过：主要面板均可渲染，无 IPC 失败的界面级表现')
process.exit(0)
