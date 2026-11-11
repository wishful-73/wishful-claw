/*
 * 长挂机采样器：连续采「装机版 / dev 壳」进程树内存 + worker 托管指标，落 CSV。
 *
 * 为什么单独写一个
 * ----------------
 * 现有 `mem-snapshot.mjs` 找页面用 `url.includes('5273')`（dev server 端口），
 * 装机版的 URL 是 `http://tauri.localhost/`，一条都匹配不上。
 * 而且它只采瞬时一点，没法回答「挂 8 小时会不会涨」这种问题 ——
 * 那是 T-040（闲置淘汰）和 T-045/049（放大链路）唯一还没验过的维度。
 *
 * 采什么（每轮一行 CSV）
 * ---------------------
 *   进程树    rootPid / procCount / totalWs / totalPrivate（按父链递归，不按进程名，
 *             否则会把正式版 WishfulClaw 的 msedgewebview2 算进来）
 *   worker    workingSet / managed / heap / frag / loh / allocTotal / sessionCount
 *             —— 全来自 `diagnostics:memory`，字段是 bytes，缺字段写空而不是 0
 *   renderer  jsHeapUsed / jsHeapTotal（CDP Runtime.getHeapUsage）
 *
 * 用法
 * ----
 *   node scripts/probes/long-run-sampler.mjs --port 9340 --interval 60 --hours 8
 *   node scripts/probes/long-run-sampler.mjs --port 9334 --interval 30 --hours 1 --out .wishful-claw/tmp/mem-dev.csv
 *
 * 默认 --hours 8、--interval 60，CSV 写到 .wishful-claw/tmp/long-run-<port>.csv。
 *
 * 设计要点
 * -------
 *   ① 单轮失败不退出：CDP 断了就重连，进程查询失败就记空行 —— 长跑器崩了等于白挂一夜。
 *   ② CSV 逐行 flush：进程被杀也能拿到已采的部分。
 *   ③ 每 10 轮打一行人类可读摘要，方便人在终端上扫。
 */

import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

// ── 参数 ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const PORT = arg('port', '9340')
const INTERVAL = Number(arg('interval', '60'))
const HOURS = Number(arg('hours', '8'))
const OUT = arg('out', `.wishful-claw/tmp/long-run-${PORT}.csv`)
// 装机版主进程的 exe 路径特征；不给就自动挑第一个非 debug 的 wishful-work
const EXE_HINT = arg('exe', '')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mb = (v) => (v == null || v === '' ? '' : (v / 1048576).toFixed(1))

// ── 进程树 ────────────────────────────────────────────────────────────
// 按父链递归，不按进程名匹配：正式版的 msedgewebview2 会混进来。
const PS_PROCS = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, WorkingSetSize
$all | ConvertTo-Json -Compress -Depth 3
`

let rootPid = null

function snapshotTree() {
  let all
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', PS_PROCS], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true
    })
    const parsed = JSON.parse(raw)
    all = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return null
  }

  const byParent = new Map()
  for (const p of all) {
    const k = p.ParentProcessId
    if (!byParent.has(k)) byParent.set(k, [])
    byParent.get(k).push(p)
  }

  // 第一次运行钉住 rootPid；之后只跟这一棵树。
  //
  // ⚠️ 壳重启会换 pid，原来这里只是**静默**重新挑一个 —— 于是一份 CSV 里可能
  // 混着两个不同进程的数据，事后看着像「连续挂了 4 小时」。2026-11-11 补上
  // `rootChangedFrom`：换根时必须落进 note，否则「崩了没有」这个问题永远答不上。
  let rootChangedFrom = null
  if (rootPid && !all.some((p) => p.ProcessId === rootPid)) {
    rootChangedFrom = rootPid
    rootPid = null
  }
  if (!rootPid) {
    const cands = all.filter((p) => (p.ExecutablePath || '').toLowerCase().endsWith('wishful-work.exe'))
    const pick =
      (EXE_HINT && cands.find((p) => (p.ExecutablePath || '').includes(EXE_HINT))) ||
      cands.find((p) => !(p.ExecutablePath || '').toLowerCase().includes('target\\debug')) ||
      cands[0]
    if (!pick) return null
    rootPid = pick.ProcessId
  }

  const ids = []
  const stack = [rootPid]
  while (stack.length) {
    const id = stack.pop()
    ids.push(id)
    for (const c of byParent.get(id) || []) stack.push(c.ProcessId)
  }

  let ws = 0
  let priv = 0
  const workers = []
  for (const p of all) {
    if (!ids.includes(p.ProcessId)) continue
    ws += p.WorkingSetSize || 0
    if (/WishfulClaw\.Worker/i.test(p.Name || '')) workers.push(p.ProcessId)
  }
  // 私有提交要单独查（Win32_Process 只给工作集）
  if (ids.length) {
    try {
      const q = ids.join(',')
      const raw = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$s=0; foreach($p in (Get-Process -Id ${q} -ErrorAction SilentlyContinue)){ $s += $p.PrivateMemorySize64 }; $s`
        ],
        { encoding: 'utf8', windowsHide: true }
      )
      priv = Number(String(raw).trim()) || 0
    } catch {
      priv = null
    }
  }

  return { rootPid, rootChangedFrom, count: ids.length, ws, priv, workerPids: workers }
}

// ── CDP ───────────────────────────────────────────────────────────────
let conn = null

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  // 装机版 URL 是 http://tauri.localhost/，dev 是 vite —— 一律取第一个 page
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('没有 page target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('ws error'))
  })
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  const send = (method, params) =>
    new Promise((res, rej) => {
      const i = ++id
      const timer = setTimeout(() => {
        pending.delete(i)
        rej(new Error(`${method} 超时`))
      }, 15000)
      pending.set(i, (m) => {
        clearTimeout(timer)
        res(m)
      })
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  const evaluate = async (expression, awaitPromise = false) => {
    const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300))
    return m.result?.result?.value
  }
  return { send, evaluate, close: () => ws.close(), url: page.url }
}

async function snapshotCdp() {
  if (!conn) {
    try {
      conn = await connect()
    } catch {
      return { err: 'connect' }
    }
  }
  try {
    const raw = await conn.evaluate(
      `window.api.invoke('diagnostics:memory').then(r => JSON.stringify(r)).catch(e => 'ERR:' + (e && e.message))`,
      true
    )
    const heap = await conn.send('Runtime.getHeapUsage', {})
    let worker = null
    if (typeof raw === 'string' && !raw.startsWith('ERR:')) {
      try {
        worker = JSON.parse(raw).worker
      } catch {
        worker = null
      }
    }
    return { worker, heap: heap.result }
  } catch {
    try {
      conn.close()
    } catch {}
    conn = null
    return { err: 'eval' }
  }
}

// ── 主循环 ────────────────────────────────────────────────────────────
const HEADER = [
  'time',
  'iso',
  'rootPid',
  'procCount',
  'totalWsMB',
  'totalPrivateMB',
  'workerWsMB',
  'workerManagedMB',
  'workerHeapMB',
  'workerFragMB',
  'workerLohMB',
  'workerAllocTotalMB',
  // 已回收量 = 累计分配 − 当前存活(managed)。
  // 这是判泄漏最稳的一列：无泄漏时它只随「分配规模」变化，有泄漏时它会被
  // 「越漏越多、回收不掉」的存活对象拉低。实测 2026-11-09 21:30→21:56 恒定 45.8，
  // 而 managed 从 4.0 爬到 14.1 —— 光看 managed 会误判成泄漏。
  'workerRecycledMB',
  'workerSessions',
  'jsHeapUsedMB',
  'jsHeapTotalMB',
  'note'
].join(',')

mkdirSync(dirname(OUT), { recursive: true })
if (!existsSync(OUT)) writeFileSync(OUT, HEADER + '\n', 'utf8')

const started = Date.now()
const endAt = started + HOURS * 3600 * 1000
let round = 0
let baseline = null

console.log(`[sampler] port=${PORT} interval=${INTERVAL}s hours=${HOURS} out=${OUT}`)

// 连续采不到数据的轮数。见文件底部 WARN_AT / GIVE_UP_AT 的说明。
let consecutiveFailures = 0
const WARN_AT = 3 // 连续 3 轮（默认 3 分钟）就够说明被测进程可能没了
const GIVE_UP_AT = 30 // 连续 30 轮直接收工：再写下去只是拿空行填满 CSV

while (Date.now() < endAt) {
  round++
  // 单轮失败不许结束整条采样：一次 CDP 抖动不该让 4 小时窗口清零。
  // 但 try/catch 只是防御，真正防止「假数据」的是下面 gotData + consecutiveFailures
  // 那一段 —— 采不到时 CSV 照样每行都写，光看行数分不出「跑满了」和「早死了」。
  try {
    const tree = snapshotTree()
    const cdp = await snapshotCdp()
    const w = cdp.worker || {}
    const h = cdp.heap || {}
    const now = new Date()
    const notes = []
    if (!tree) notes.push('no-tree')
    if (tree?.rootChangedFrom) notes.push(`root-changed:${tree.rootChangedFrom}`)
    if (cdp.err) notes.push(cdp.err)
    if (!cdp.worker && !cdp.err) notes.push('no-worker')

    if (tree?.rootChangedFrom) {
      console.log(
        `[sampler] ⚠ 壳换根了：${tree.rootChangedFrom} → ${tree.rootPid}。` +
          `上一棵树已经消失（崩溃或重启），CSV 前后的数据不是同一个进程，别连起来看趋势。`
      )
    }

    const row = [
      now.toTimeString().slice(0, 8),
      now.toISOString(),
      tree?.rootPid ?? '',
      tree?.count ?? '',
      mb(tree?.ws),
      mb(tree?.priv),
      mb(w.workingSetBytes),
      mb(w.managedBytes),
      mb(w.heapBytes),
      mb(w.fragmentedBytes),
      mb(w.largeObjectHeapBytes),
      mb(w.totalAllocatedBytes),
      w.totalAllocatedBytes != null && w.managedBytes != null
        ? mb(w.totalAllocatedBytes - w.managedBytes)
        : '',
      w.sessionCount ?? '',
      mb(h.usedSize),
      mb(h.totalSize),
      notes.join('|')
    ].join(',')
    appendFileSync(OUT, row + '\n', 'utf8')

    // 采到了才算成功。tree 为 null（进程不在）或 CDP 连不上，都是「这轮没数据」——
    // 但它照样会往 CSV 写一行，看起来和正常行一样。2026-11-10 的教训就在这：
    // 18:34 被测进程没了，采样器安安静静又写了 218 行空数据，事后看 CSV 像「跑满了 4 小时」。
    const gotData = Boolean(tree) && !cdp.err
    consecutiveFailures = gotData ? 0 : consecutiveFailures + 1
    if (consecutiveFailures === WARN_AT) {
      console.log(
        `[sampler] ⚠ 连续 ${WARN_AT} 轮没采到数据（${notes.join('|')}）——被测进程可能已经退出，` +
          `这一份 CSV 的有效行停在上面了。`
      )
    }
    if (consecutiveFailures >= GIVE_UP_AT) {
      console.log(
        `[sampler] 连续 ${GIVE_UP_AT} 轮没数据，停止采样（CSV 里最后一段是空行，不要当有效数据）。`
      )
      break
    }

    if (round === 1) baseline = { ws: tree?.ws, managed: w.managedBytes, loh: w.largeObjectHeapBytes, recycled: w.totalAllocatedBytes != null && w.managedBytes != null ? w.totalAllocatedBytes - w.managedBytes : null }

    if (round % 10 === 1 || round <= 3) {
      const dWs = baseline?.ws && tree?.ws ? ` Δtree=${mb(tree.ws - baseline.ws)}MB` : ''
      const dMg = baseline?.managed != null && w.managedBytes != null ? ` Δmanaged=${mb(w.managedBytes - baseline.managed)}MB` : ''
      const recycled = w.totalAllocatedBytes != null && w.managedBytes != null ? w.totalAllocatedBytes - w.managedBytes : null
      const dRc = baseline?.recycled != null && recycled != null ? ` Δrecycled=${mb(recycled - baseline.recycled)}MB` : ''
      console.log(
        `[${now.toTimeString().slice(0, 8)}] #${round} tree=${mb(tree?.ws) ?? '—'}MB(${tree?.count ?? '—'}p)` +
          ` priv=${mb(tree?.priv) || '—'}MB worker managed=${mb(w.managedBytes) || '—'}MB` +
          ` recycled=${mb(recycled) || '—'}MB` +
          ` loh=${mb(w.largeObjectHeapBytes) || '—'}MB sessions=${w.sessionCount ?? '—'}` +
          ` jsHeap=${mb(h.usedSize) || '—'}MB${dWs}${dMg}${dRc}${notes.length ? ' [' + notes.join('|') + ']' : ''}`
      )
    }
  } catch (e) {
    // 记一行 ERR 占位，把「这一轮真的采过但失败了」和「进程早就死了」区分开。
    const now = new Date()
    const row = new Array(17).fill('')
    row[0] = now.toTimeString().slice(0, 8)
    row[1] = now.toISOString()
    row[16] = 'ERR:' + String((e && e.message) || e).replace(/[,\r\n]/g, ' ')
    try {
      appendFileSync(OUT, row.join(',') + '\n', 'utf8')
    } catch {}
    // 断连后必须清掉 conn，下一轮才会重连；留着它每轮都会撞同一个坏连接。
    try {
      conn?.close()
    } catch {}
    conn = null
    consecutiveFailures++
    console.log(`[sampler] #${round} 单轮失败（连续 ${consecutiveFailures} 轮），已记 ERR 行并继续：${row[16]}`)
    if (consecutiveFailures >= GIVE_UP_AT) {
      console.log(`[sampler] 连续 ${GIVE_UP_AT} 轮失败，停止采样。`)
      break
    }
  }

  await sleep(INTERVAL * 1000)
}

try {
  conn?.close()
} catch {}
console.log(`[sampler] 结束：${round} 轮，CSV ${OUT}`)
