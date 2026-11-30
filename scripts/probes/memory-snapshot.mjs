#!/usr/bin/env node
/**
 * T-521 / T-522：内存快照采集 —— 按「根进程」归类，别再把两套实例混在一起算。
 *
 * 用法：
 *   node scripts/probes/memory-snapshot.mjs            # 打表
 *   node scripts/probes/memory-snapshot.mjs --json     # 只出 JSON（喂给对比脚本 / 贴单据）
 *   node scripts/probes/memory-snapshot.mjs --json out.json
 *
 * 为什么要有它：t3-iter-11 那份基线只有一句「36 进程 3141 MB」，
 * 而当时正式版和 dev 壳同时在跑、WebView2 子进程类型也没分 —— 数字既不能归因，
 * 也不能证明改动有没有收益。口径定死在这里：
 *   1. 每个 `wishful-work.exe` 算一个「根」，它和它的全部后代算一组；
 *   2. WebView2 子进程按命令行 `--type=` 归类（browser / renderer / gpu-process / utility / crashpad-handler）；
 *   3. 不落在任何 wishful 根下面的进程单独列「游离」，不混进任何一组的合计。
 *
 * 只读：不杀进程、不动任何配置。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const wantJson = args.includes('--json')
const jsonOut = (() => {
  const i = args.indexOf('--json')
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null
})()

/** 一次 PowerShell 拿全：进程树 + 内存。WMI 的 WorkingSetSize 单位不统一，统一走 Get-Process 的值。 */
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$proc = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
$mem = @{}
foreach ($p in Get-Process) {
  $mem[[int]$p.Id] = @{ ws = [int64]$p.WorkingSet64; pb = [int64]$p.PrivateMemorySize64 }
}
$rows = foreach ($p in $proc) {
  $m = $mem[[int]$p.ProcessId]
  [pscustomobject]@{
    pid     = [int]$p.ProcessId
    parent  = [int]$p.ParentProcessId
    name    = $p.Name
    cmd     = $p.CommandLine
    ws      = if ($m) { $m.ws } else { 0 }
    private = if ($m) { $m.pb } else { 0 }
  }
}
$rows | ConvertTo-Json -Compress -Depth 3
`

function collect() {
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : [parsed]
}

/** 从 WebView2 命令行里抠出子进程类型；没有 `--type=` 的就是浏览器主进程。 */
function webviewKind(cmd) {
  const m = /--type=([a-zA-Z-]+)/.exec(cmd || '')
  return m ? m[1] : 'browser'
}

const MB = (bytes) => Math.round(bytes / 1048576)

function build(rows) {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const childrenOf = new Map()
  for (const r of rows) {
    const list = childrenOf.get(r.parent)
    if (list) list.push(r.pid)
    else childrenOf.set(r.parent, [r.pid])
  }

  /** 一个应用实例里真正「用户能感觉到」的进程。其余（powershell / cargo / esbuild / cmd / conhost）
   *  是 dev 构建链拉起的，算进来只会让内存数字看着吓人，改善它们毫无意义。 */
  const APP_PROCESS = /^(wishful-work|wishful-work-worker|msedgewebview2)\.exe$/i

  /** 根 = wishful-work.exe；它的后代可能挂在 worker 或 WebView2 中间层上，所以走整棵子树。 */
  const roots = rows.filter((r) => /^wishful-work\.exe$/i.test(r.name))
  const rootPids = new Set(roots.map((r) => r.pid))
  const claimed = new Set()
  const groups = roots.map((root) => {
    const stack = [root.pid]
    const members = []
    while (stack.length) {
      const pid = stack.pop()
      if (claimed.has(pid)) continue
      const node = byPid.get(pid)
      if (!node) continue
      /*
       * **不许跨过另一个实例**。
       *
       * 实测坑（2026-11-27 19:33）：dev 壳是我们自己用 shell 起来的，它的父链因此挂在
       * 正在跑的客户端进程树里 —— 按父链无脑 DFS，会把「两套实例」当成一套算成 3242 MB，
       * 比 T-521 当初想修的那个混算错得一模一样。碰到别的根就在那里停下。
       */
      if (pid !== root.pid && rootPids.has(pid)) break
      claimed.add(pid)
      members.push(node)
      for (const kid of childrenOf.get(pid) ?? []) stack.push(kid)
    }
    const app = members.filter((m) => APP_PROCESS.test(m.name))
    const tool = members.filter((m) => !APP_PROCESS.test(m.name))
    const webview = {}
    for (const m of members) {
      if (!/^msedgewebview2\.exe$/i.test(m.name)) continue
      const kind = webviewKind(m.cmd)
      const bucket = (webview[kind] ??= { count: 0, ws: 0 })
      bucket.count += 1
      bucket.ws += m.ws
    }
    const byName = {}
    for (const m of members) {
      const bucket = (byName[m.name] ??= { count: 0, ws: 0, private: 0 })
      bucket.count += 1
      bucket.ws += m.ws
      bucket.private += m.private
    }
    return {
      rootPid: root.pid,
      rootParent: root.parent,
      // dev 壳带 --remote-debugging-port=9334；正式版没有。标一下，省得每次靠猜。
      flavor: /--remote-debugging-port/.test(root.cmd || '') ? 'dev' : 'release',
      processes: members.length,
      wsMB: MB(members.reduce((n, m) => n + m.ws, 0)),
      privateMB: MB(members.reduce((n, m) => n + m.private, 0)),
      /** 应用本体占用（壳 + worker + WebView2）—— 优化目标就看这一行。 */
      appProcesses: app.length,
      appWsMB: MB(app.reduce((n, m) => n + m.ws, 0)),
      appPrivateMB: MB(app.reduce((n, m) => n + m.private, 0)),
      /** 构建/工具链噪音，单列，不进「应用占用」。 */
      toolProcesses: tool.length,
      toolWsMB: MB(tool.reduce((n, m) => n + m.ws, 0)),
      webview,
      byName
    }
  })

  const stray = rows.filter(
    (r) => !claimed.has(r.pid) && /^(msedgewebview2|node|dotnet|wishful-work-worker)\.exe$/i.test(r.name)
  )

  return {
    at: new Date().toISOString(),
    groups,
    stray: {
      count: stray.length,
      wsMB: MB(stray.reduce((n, r) => n + r.ws, 0)),
      byName: stray.reduce((acc, r) => {
        const b = (acc[r.name] ??= { count: 0, ws: 0 })
        b.count += 1
        b.ws += r.ws
        return acc
      }, {})
    }
  }
}

const snapshot = build(collect())

if (wantJson) {
  const text = JSON.stringify(snapshot, null, 2)
  if (jsonOut) {
    writeFileSync(jsonOut, text)
    console.log(`已写入 ${jsonOut}`)
  } else {
    console.log(text)
  }
} else {
  const lines = []
  lines.push(`# 内存快照 ${snapshot.at}`)
  for (const g of snapshot.groups) {
    lines.push('')
    lines.push(
      `## 根 PID ${g.rootPid}（${g.flavor}）  应用 ${g.appProcesses} 进程 · WS ${g.appWsMB} MB · Private ${g.appPrivateMB} MB`
    )
    if (g.toolProcesses) {
      lines.push(`   （另有构建/工具链 ${g.toolProcesses} 进程 · WS ${g.toolWsMB} MB，不计入应用占用）`)
    }
    const names = Object.entries(g.byName).sort((a, b) => b[1].ws - a[1].ws)
    for (const [name, v] of names) {
      lines.push(`  - ${name.padEnd(24)} ×${String(v.count).padStart(2)}  WS ${String(MB(v.ws)).padStart(5)} MB  Private ${String(MB(v.private)).padStart(5)} MB`)
    }
    const kinds = Object.entries(g.webview).sort((a, b) => b[1].ws - a[1].ws)
    if (kinds.length) {
      lines.push('  WebView2 明细：')
      for (const [kind, v] of kinds) {
        lines.push(`    - ${kind.padEnd(18)} ×${String(v.count).padStart(2)}  WS ${String(MB(v.ws)).padStart(5)} MB`)
      }
    }
  }
  lines.push('')
  lines.push(
    `## 游离（不属于任何 wishful 根）  ${snapshot.stray.count} 进程 · WS ${snapshot.stray.wsMB} MB`
  )
  for (const [name, v] of Object.entries(snapshot.stray.byName).sort((a, b) => b[1].ws - a[1].ws)) {
    lines.push(`  - ${name.padEnd(24)} ×${String(v.count).padStart(2)}  WS ${String(MB(v.ws)).padStart(5)} MB`)
  }
  console.log(lines.join('\n'))
}
