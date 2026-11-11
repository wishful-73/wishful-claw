/*
 * T-246 受控实验：一个子 WebView 值几个进程、关掉多久才退、三轮是否累积。
 *
 * ## 为什么必须受控
 *
 * 2026-11-11 08:39:59 那一次观测是 `procCount 9 → 15`、`totalWs 725 → 1068 MB`，
 * 但同一时段还夹着通道探针、5 个 pane 各建一个子 WebView、加载 example.com、
 * 反复 eval —— **增量没法拆**。所以这条只能靠单变量实验定性。
 *
 * ## 四步（每一步都静置采样，其它负载不混入）
 *
 * | # | 步骤 | 采样 | 回答什么 |
 * |---|---|---|---|
 * | 1 | 静置 | 每 30s | 基线 procCount / totalWsMB |
 * | 2 | `pane:create` 一个**静态 file:// 空白页** | 静置采样 | 一个子 WebView 值几个进程 / 多少 MB |
 * | 3 | `pane:close` | 继续采样 | 多久退、退到什么程度、残差多少 |
 * | 4 | 2→3 重复 N 轮 | 同上 | **残差是否累积** |
 *
 * 用空白页而不是 example.com：把「加载真实内容」这个变量摘掉。
 * 空白页的渲染进程内存几乎全是 WebView2 自身开销，正是要量的东西。
 *
 * ## 判据
 *
 * - 最后一轮结束时 totalWsMB 回到第一轮基线 ±20 MB ⇒ 只是迟滞，**不是泄漏**；
 * - 逐轮递增 ⇒ 真泄漏，升级 P0；
 * - 单轮残差 > 50 MB 且不回落 ⇒ 至少要给「不活跃 pane 主动销毁」做兜底。
 *
 * ## 已知干扰（判读时必须带着看）
 *
 * `msedgewebview2` 是**共享进程名**，别的 WebView2 应用也用。脚本不做父进程
 * 链过滤（那要把 PID→PPID 全走一遍，成本高且脆），所以：
 *
 * - 基线阶段必须**平稳**才有意义，飘了就说明有外部干扰，本轮的结论作废；
 * - 同时记录 `wishful-work` 壳进程数做参照，它变说明是自己的壳在动。
 *
 * ## 跑法
 *
 *   node scripts/probes/pane-process-cost.mjs --port 9334
 *   node scripts/probes/pane-process-cost.mjs --baseline-min 1 --create-min 1 --close-min 2 --rounds 2
 *
 * 默认 5/3/10 × 3 轮 ≈ 44 分钟。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, appendFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const num = (flag, dflt) => {
  const i = process.argv.indexOf(flag)
  const v = i > 0 ? Number(process.argv[i + 1]) : NaN
  return Number.isFinite(v) ? v : dflt
}
const CDP = num('--port', 9334)
const BASE_MIN = num('--baseline-min', 5)
const CREATE_MIN = num('--create-min', 3)
const CLOSE_MIN = num('--close-min', 10)
const ROUNDS = num('--rounds', 3)
const INTERVAL_S = num('--interval', 30)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 进程采样 ──────────────────────────────────────────
// 一次 PowerShell 拿全部，避免每 30 秒起好几个进程干扰自己。
//
// ⚠ `msedgewebview2` 是**共享进程名**：SearchHost（Windows 搜索）、微信输入法、
// BingWallpaper 都用它。2026-11-11 实测本机有 31 个，其中只有 15 个是我们的。
// 按进程名统计会把别人的 400 MB 算进基线，结论全废。
//
// 精确判据是命令行里的 `--webview-exe-name=<宿主 exe 名>` —— WebView2 一定会带。
// 再按「父进程是壳 exe」数根进程组：一个根 = 一套独立 WebView2 环境。
const HOST_EXE = process.env.WISHFUL_HOST_EXE || 'wishful-work.exe'
const PS_SCRIPT = `
$wv = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
        Where-Object { $_.CommandLine -like '*--webview-exe-name=${HOST_EXE}*' })
$sh = @(Get-CimInstance Win32_Process -Filter "Name='${HOST_EXE}'")
$shIds = @($sh | ForEach-Object { $_.ProcessId })
$roots = @($wv | Where-Object { $shIds -contains $_.ParentProcessId })
[pscustomobject]@{
  webviewCount = $wv.Count
  webviewRoots = $roots.Count
  webviewWsMB  = [math]::Round((($wv | Measure-Object WorkingSetSize -Sum).Sum / 1MB), 1)
  shellCount   = $sh.Count
  shellWsMB    = [math]::Round((($sh | Measure-Object WorkingSetSize -Sum).Sum / 1MB), 1)
} | ConvertTo-Json -Compress
`

function sampleProcs() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', PS_SCRIPT], {
      encoding: 'utf8',
      timeout: 20000,
    })
    const o = JSON.parse(out.trim())
    return {
      webviewCount: Number(o.webviewCount) || 0,
      // 根进程组数量：1 = 所有 webview 共用一套环境；2 = 多了一套（T-249 就是这个）
      webviewRoots: Number(o.webviewRoots) || 0,
      webviewWsMB: Number(o.webviewWsMB) || 0,
      shellCount: Number(o.shellCount) || 0,
      shellWsMB: Number(o.shellWsMB) || 0,
    }
  } catch (e) {
    return { error: String(e && e.message ? e.message : e) }
  }
}

// ── CDP 连接 ──────────────────────────────────────────
const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /^http:\/\/[^/]+\/?$/.test(t.url))
if (!page) {
  console.error('没找到主窗口 —— 壳没起，或 CDP 端口不对')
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

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlocklistedAPI: true,
  })
  const ex = r.result?.exceptionDetails
  if (ex) return { __error: ex.exception?.value ?? ex.text }
  return r.result?.result?.value
}

async function invoke(ch, args) {
  const out = await evalJs(
    `(async()=>{try{const v=await window.api.invoke(${JSON.stringify(ch)},${JSON.stringify(
      args ?? null
    )});return {ok:true,v}}catch(e){return {ok:false,e:String(e&&e.message?e.message:e)}}})()`
  )
  return out && out.ok ? out.v : { __error: out?.e ?? 'invoke 无回执' }
}

// ── 空白页 ────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), '__pane_cost_'))
const blankHtml = join(dir, 'blank.html')
writeFileSync(
  blankHtml,
  '<!doctype html><meta charset="utf-8"><title>cost-probe</title><body style="margin:0;background:#fff"></body>',
  'utf8'
)
const blankUrl = 'file:///' + blankHtml.replace(/\\/g, '/')

// ── 采样循环 ──────────────────────────────────────────
// T-251：原来只在**跑完**时一次性落盘（见文件末尾），中途壳崩了、脚本被 Ctrl+C
// 就一行数据都不剩。这台机器的壳本来就不稳，把 40 分钟的数据押在「最后一秒不崩」
// 上不划算。改成每采到一个点就 append 一行 —— 崩了也有残表可看。
const outPath = join(process.cwd(), '.wishful-claw', 'tmp', 'pane-process-cost.csv')
const csvHeader = 'time,label,webviewCount,webviewRoots,webviewWsMB,shellCount,shellWsMB'
try {
  writeFileSync(outPath, csvHeader + '\n', 'utf8')
} catch {
  /* 目录不存在之类 —— 末尾还有一次全量写兜底 */
}

function appendRow(r) {
  const line =
    `${r.t},${r.label},${r.webviewCount ?? ''},${r.webviewRoots ?? ''},${r.webviewWsMB ?? ''},` +
    `${r.shellCount ?? ''},${r.shellWsMB ?? ''}`
  try {
    appendFileSync(outPath, line + '\n', 'utf8')
  } catch {
    /* 单行写失败不该把采样中断掉 */
  }
}

const rows = []
function sample(label) {
  const s = sampleProcs()
  const row = { t: new Date().toISOString().slice(11, 19), label, ...s }
  rows.push(row)
  appendRow(row)
  console.log(
    `${row.t}  ${label.padEnd(14)}  wv=${String(row.webviewCount ?? '-').padStart(3)}个/${String(
      row.webviewWsMB ?? '-'
    ).padStart(7)}MB  组=${String(row.webviewRoots ?? '-')}   shell=${String(row.shellCount ?? '-').padStart(
      2
    )}个/${String(row.shellWsMB ?? '-').padStart(6)}MB${row.error ? `  !${row.error.slice(0, 60)}` : ''}`
  )
  return row
}

/** 在 minutes 分钟里每 INTERVAL_S 秒采一次；最后必采一条收尾。 */
async function hold(minutes, label) {
  const end = Date.now() + minutes * 60_000
  while (Date.now() < end) {
    sample(label)
    await sleep(Math.min(INTERVAL_S * 1000, Math.max(0, end - Date.now())))
  }
  return sample(label + ':end')
}

console.log(`T-246 受控实验｜基线 ${BASE_MIN}m ｜ create ${CREATE_MIN}m ｜ close ${CLOSE_MIN}m ｜ ${ROUNDS} 轮`)
console.log(`空白页 ${blankUrl}`)
console.log(`间隔 ${INTERVAL_S}s\n`)

const baseRow = await hold(BASE_MIN, 'baseline')

const perRound = []
for (let r = 1; r <= ROUNDS; r++) {
  const paneId = `cost-probe-${r}`
  const created = await invoke('pane:create', {
    id: paneId,
    url: blankUrl,
    x: 40,
    y: 40,
    width: 360,
    height: 240,
  })
  const createOk = created?.created === true
  console.log(`\n── 第 ${r} 轮 create ${createOk ? 'OK' : 'FAIL ' + JSON.stringify(created).slice(0, 80)}`)
  await sleep(1500) // 让子 WebView 进程起来
  const createdRow = await hold(CREATE_MIN, `r${r}:create`)

  const closed = await invoke('pane:close', { id: paneId })
  console.log(`── 第 ${r} 轮 close ${closed?.closed === true ? 'OK' : 'FAIL'}`)
  const closedRow = await hold(CLOSE_MIN, `r${r}:close`)

  perRound.push({
    round: r,
    createDeltaProc: createdRow.webviewCount - baseRow.webviewCount,
    createDeltaMB: createdRow.webviewWsMB - baseRow.webviewWsMB,
    closeResidualProc: closedRow.webviewCount - baseRow.webviewCount,
    closeResidualMB: closedRow.webviewWsMB - baseRow.webviewWsMB,
  })
  console.log('')
}

console.log('\n== 按轮汇总（相对基线）==')
for (const x of perRound) {
  console.log(
    `  第 ${x.round} 轮  create +${x.createDeltaProc} 进程 / +${x.createDeltaMB.toFixed(
      1
    )} MB   close 残差 ${x.closeResidualProc >= 0 ? '+' : ''}${x.closeResidualProc} 进程 / ${
      x.closeResidualMB >= 0 ? '+' : ''
    }${x.closeResidualMB.toFixed(1)} MB`
  )
}

// ── 判据 ──────────────────────────────────────────────
const last = perRound[perRound.length - 1]
const residuals = perRound.map((x) => x.closeResidualMB)
// 单轮没有「递增」可言 —— `every` 对单元素恒为 true，不拦会误报成泄漏。
const monotonic =
  perRound.length >= 2 && residuals.every((v, i) => i === 0 || v > residuals[i - 1] + 5)

console.log('\n== 判据 ==')
if (monotonic) {
  console.log('  ✗ 残差逐轮递增 ⇒ 真泄漏，升 P0')
} else if (Math.abs(last.closeResidualMB) <= 20) {
  console.log('  ✓ 末轮回到基线 ±20 MB ⇒ 迟滞，不是泄漏')
} else if (last.closeResidualMB > 50) {
  console.log('  ! 末轮残差 > 50 MB 且不回落 ⇒ 需要「不活跃 pane 主动销毁」兜底')
} else {
  console.log(`  · 末轮残差 ${last.closeResidualMB.toFixed(1)} MB，落在 20~50 区间，判定为迟滞但需复查`)
}

// ── 落盘（全量重写一遍，把 append 期间可能漏掉的补全）──────
const header = 'time,label,webviewCount,webviewRoots,webviewWsMB,shellCount,shellWsMB'
const lines = rows.map(
  (r) =>
    `${r.t},${r.label},${r.webviewCount ?? ''},${r.webviewRoots ?? ''},${r.webviewWsMB ?? ''},${
      r.shellCount ?? ''
    },${r.shellWsMB ?? ''}`
)
try {
  writeFileSync(outPath, [header, ...lines].join('\n') + '\n', 'utf8')
  console.log(`\n采样落盘 ${outPath}（${rows.length} 行）`)
} catch (e) {
  console.log(`\n采样落盘失败：${e.message}`)
}

try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  /* 临时目录删不掉不影响结论 */
}
try {
  unlinkSync(blankHtml)
} catch {
  /* 同上 */
}

ws.close()
process.exit(0)
