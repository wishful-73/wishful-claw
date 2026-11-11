/*
 * T-274 §5.5 根因判定：`Terminal` 首次 `read` 出现的「同一行吐 N 遍」到底是
 * 「读游标回放了历史」还是「PTY 里真的有 N 份」。
 *
 * ## 为什么要这个 probe
 *
 * dev 报的现象是 `v24.14.1` 出现 4 次、二次 `read` 空。当时的判读是「首次读取
 * 回放了历史缓冲」—— 那个判读只解释了「为什么多」，没解释「为什么正好是 4/5 份」。
 *
 * 真正可疑的是 `LocalTerminal.tsx` 里 fit 的触发源数量：创建一次组件会走
 *
 *   scheduleFit() 首次 + setTimeout 100ms + setTimeout 350ms
 *   + ResizeObserver + IntersectionObserver + window resize
 *   + visualViewport resize + document.fonts.ready
 *
 * 而 `fitTerminal()` 是「fit() + notifyResize()」无条件成对执行，`term.onResize`
 * 自己还会再发一条 ⇒ 每次 fit 最多两条 `terminal:resize`。Windows 上 PSReadLine
 * 收到 resize 会把**当前输入行**重画一遍，而命令在 create 阶段已经打进 PTY 了，
 * 于是每份重画都带着 prompt + 已输入的命令 —— 这正是「同一行吐 N 遍」的形状。
 *
 * ## 这个 probe 怎么判
 *
 * 同一个会话、同一条命令，两种跑法对比「探测标记出现几次」：
 *
 *   A. 建完直接读          —— 基准，应该是 1
 *   B. 建完后 resize 5 次再读 —— 若标记变成 5 份 ⇒ resize 就是根因
 *
 * 判据用「唯一标记出现在 PTY 原始字节里的次数」，不用 `read` 的返回，
 * 这样绕开游标本身 —— 游标是什么行为都能看出来 PTY 里到底有几份。
 *
 * A 段若本身就 >1，说明重绘不只由 resize 触发（还有别的源），如实报出来。
 *
 * ## 安全
 *
 * - PTY 起在 `os.tmpdir()`，不碰用户 cwd
 * - 只跑 `echo`，不写文件
 * - 结尾无条件 kill，并复查残留
 *
 * 跑法：node scripts/probes/terminal-resize-echo.mjs [--port 9334]
 */
import { tmpdir } from 'node:os'

const portArg = process.argv.indexOf('--port')
const CDP = portArg > 0 ? process.argv[portArg + 1] : '9334'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口')
  process.exit(2)
}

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
await send('Runtime.enable')

async function invoke(ch, args) {
  const r = await send('Runtime.evaluate', {
    expression: `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(args ?? null)});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlockedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { ok: false, e: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

let fail = 0
const check = (ok, label, detail = '') => {
  if (!ok) fail++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '  ' + detail : ''}`)
}

/** 从 `terminal:get` 的会话快照里拼出 PTY 原始字节。 */
function rawBuffer(session) {
  const b = session?.buffer
  if (!Array.isArray(b)) return ''
  return b.map((c) => (typeof c === 'string' ? c : (c?.data ?? ''))).join('')
}

/** 标记在原始字节里出现几次。 */
function countOf(text, needle) {
  if (!needle) return 0
  let n = 0
  let i = 0
  for (;;) {
    const at = text.indexOf(needle, i)
    if (at === -1) return n
    n++
    i = at + needle.length
  }
}

const cwd = tmpdir()

/** 起一个干净会话，跑一条只回标记的命令。 */
async function runOnce(label) {
  const marker = `__rz_${label}_${Date.now().toString(36)}__`
  const created = await invoke('terminal:create', {
    cwd,
    cols: 100,
    rows: 30,
    command: `echo ${marker}`,
    title: `__probe__ resize-${label}`,
  })
  const id = created?.v?.id
  if (!id) {
    console.error(`  ✗ ${label}: terminal:create 失败 ${JSON.stringify(created)?.slice(0, 200)}`)
    fail++
    return null
  }
  return { id, marker }
}

const beforeList = await invoke('terminal:list', null)
const beforeActive = (Array.isArray(beforeList?.v) ? beforeList.v : []).filter(
  (s) => s.exitCode === undefined
).length
console.log(`起始活动终端 ${beforeActive} 个\n`)

// ── A. 基准：建完不动，直接等输出 ────────────────────────
console.log('A. 基准（不额外 resize）')
const a = await runOnce('a')
let aCount = 0
if (a) {
  await sleep(2500)
  const snap = await invoke('terminal:get', { id: a.id })
  const raw = rawBuffer(snap?.v?.session)
  aCount = countOf(raw, a.marker)
  console.log(`   PTY 原始字节里标记出现 ${aCount} 次（应为 1）`)
  if (process.env.PROBE_RAW) {
    console.log('   --- A RAW ---')
    console.log(JSON.stringify(raw))
    console.log('   --- /A RAW ---')
  }
  await invoke('terminal:kill', { id: a.id })
}
// A 段基准的判据是「2 次」而不是 1 次：`\u001b[93mecho\u001b[37m __rz_a__` 是
// PSReadLine 自己打的命令回显，紧跟的 `__rz_a__` 才是 echo 的真实输出。两次都是应有内容，
// 从 3 次起才是重复重画。
check(aCount >= 1, 'A. 命令确实执行了（标记 ≥1 次）', `${aCount} 次`)
check(aCount === 2, 'A. 基准正好 2 次（回显 + 输出，无重画）', `${aCount} 次`)

await sleep(400)

// ── B. 同尺寸 resize 连发 5 次（应该一次都进不去 pty）────────
//
// 这是修复后的判据形态。修复前这一段会吐 12 次，修复后应该还是 2 次 ——
// 「回显 + 输出」，与 A 段完全一致。同尺寸 resize 是**纯浪费**：PSReadLine
// 收到就重画当前行，尺寸一点没变却凭空多出一份 prompt + 命令。
console.log('\nB. 同尺寸 resize 连发 5 次（应被闸拦下）')
const b = await runOnce('b')
let bCount = 0
let unchanged = 0
if (b) {
  // 与 `LocalTerminal` 的 fit 形状一致：7 个触发源，尺寸一个都没变。
  // 修复前 `fitTerminal` 无条件 notifyResize，每条都会真的 resize pty。
  for (let i = 0; i < 5; i++) {
    const r = await invoke('terminal:resize', { id: b.id, cols: 100, rows: 30 })
    if (r?.v?.unchanged) unchanged++
    await sleep(90)
  }
  await sleep(2500)
  const snap = await invoke('terminal:get', { id: b.id })
  const raw = rawBuffer(snap?.v?.session)
  bCount = countOf(raw, b.marker)
  console.log(`   PTY 原始字节里标记出现 ${bCount} 次（同尺寸 5 次，应为 2）`)
  console.log(`   其中 ${unchanged}/5 条被 sidecar 闸拦下（返回 unchanged:true）`)
  if (process.env.PROBE_RAW) {
    console.log('   --- B RAW ---')
    console.log(JSON.stringify(raw))
    console.log('   --- /B RAW ---')
  }
  await invoke('terminal:kill', { id: b.id })
}
check(unchanged === 5, 'B. 同尺寸 resize 被 sidecar 全部拦下', `${unchanged}/5`)
check(bCount === aCount, 'B. 同尺寸 resize 不产生重绘（与基准一致）', `A=${aCount} B=${bCount}`)

// ── C. 真改尺寸 5 次（该重绘，但不超过 resize 次数）────────
console.log('\nC. 真改尺寸 5 次（应当重绘）')
const c = await runOnce('c')
let cCount = 0
if (c) {
  const sizes = [
    [98, 29],
    [100, 30],
    [99, 28],
    [100, 30],
    [97, 27],
  ]
  for (const [cols, rows] of sizes) {
    await invoke('terminal:resize', { id: c.id, cols, rows })
    await sleep(90)
  }
  await sleep(2500)
  const snap = await invoke('terminal:get', { id: c.id })
  const raw = rawBuffer(snap?.v?.session)
  cCount = countOf(raw, c.marker)
  console.log(`   PTY 原始字节里标记出现 ${cCount} 次（真改 5 次）`)
  await invoke('terminal:kill', { id: c.id })
}
check(cCount > aCount, 'C. 真改尺寸仍然重绘（闸没把功能挡死）', `A=${aCount} → C=${cCount}`)

// ── 结论 ────────────────────────────────────────────────
console.log('')
if (bCount === aCount && cCount > aCount) {
  console.log('== 结论 ==  闸生效：同尺寸不重绘，真改尺寸照常重绘。T-274 §5.5 修复。')
} else if (bCount > aCount) {
  console.log('== 结论 ==  同尺寸仍然重绘 —— 闸没起作用，检查 sidecar 是否已重启。')
} else if (cCount <= aCount) {
  console.log('== 结论 ==  真改尺寸也不重绘 —— 闸把功能挡死了，过头了。')
} else {
  console.log('== 结论 ==  数据异常，见上面各段回执。')
}

// ── 复查残留 ────────────────────────────────────────────
await sleep(600)
const afterList = await invoke('terminal:list', null)
const afterActive = (Array.isArray(afterList?.v) ? afterList.v : []).filter(
  (s) => s.exitCode === undefined
).length
check(afterActive <= beforeActive, '活动会话数回到起点', `${beforeActive} → ${afterActive}`)

console.log(`\n== 汇总 ==  失败 ${fail} 条`)

ws.close()
process.exitCode = fail ? 1 : 0
