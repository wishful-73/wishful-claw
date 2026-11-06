// 进程树内存清点：只算「我起的那个壳」+ 它派生的 WebView2 子进程。
//
// 关键（踩过的坑，别再犯）：
//   - 不要 `Get-Process msedgewebview2` —— 会混进 Edge / 微信 / BingWallpaper / Electron 生产版
//   - 认亲靠父进程链，不靠进程名
//   - 真实采集交给 proc-tree.ps1（PowerShell 嵌套引号会被 node 吞掉）
//   - 判泄漏看 Private Bytes，WorkingSet 含共享页会误导
//
// 用法: node proc-tree.mjs [--pid 2820] [--json]
//   --pid 省略时自动找 ws 最大的 wishful-work.exe

import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ps1 = join(here, 'proc-tree.ps1')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const rootPid = Number(argOf('--pid', '0'))

/** 采样一次进程树。返回 { rootPid, count, wsTotalMB, privTotalMB, rows[] } */
export function sampleTree(pid = 0) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1]
  if (pid) args.push('-RootPid', String(pid))
  let raw
  try {
    raw = execFileSync('powershell.exe', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  } catch (e) {
    raw = e.stdout ?? ''
    if (!raw.trim()) throw new Error('proc-tree.ps1 执行失败：' + (e.stderr ?? e.message))
  }
  const data = JSON.parse(raw)
  if (data.error) throw new Error('没找到 wishful-work.exe，请用 --pid 指定')
  data.rows = Array.isArray(data.rows) ? data.rows : [data.rows]
  return data
}

function aggregate(rows) {
  const agg = new Map()
  for (const r of rows) {
    const cur = agg.get(r.role) ?? { count: 0, ws: 0, priv: 0 }
    cur.count++
    cur.ws = +(cur.ws + r.wsMB).toFixed(1)
    cur.priv = +(cur.priv + r.privMB).toFixed(1)
    agg.set(r.role, cur)
  }
  return [...agg.entries()].sort((a, b) => b[1].priv - a[1].priv)
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || argv.includes('--run')) {
  const data = sampleTree(rootPid)
  if (argv.includes('--json')) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    const pad = (s, n) => String(s).padEnd(n)
    const padL = (s, n) => String(s).padStart(n)
    console.log(`根进程 PID ${data.rootPid}  →  ${data.rows.length} 个进程`)
    console.log(`  WorkingSet 合计 ${data.wsTotalMB} MB   Private 合计 ${data.privTotalMB} MB（判泄漏看这列）\n`)
    console.log(pad('角色', 26) + padL('数量', 6) + padL('WS/MB', 10) + padL('Private/MB', 12) + padL('占比', 8))
    console.log('-'.repeat(62))
    for (const [role, v] of aggregate(data.rows)) {
      const pct = ((v.priv / data.privTotalMB) * 100).toFixed(1) + '%'
      console.log(pad(role, 26) + padL(v.count, 6) + padL(v.ws, 10) + padL(v.priv, 12) + padL(pct, 8))
    }
    console.log('-'.repeat(62))
    console.log(pad('合计', 26) + padL(data.rows.length, 6) + padL(data.wsTotalMB, 10) + padL(data.privTotalMB, 12))
    console.log('\n逐进程：')
    for (const r of data.rows) {
      console.log(`  ${pad(r.role, 24)} pid=${padL(r.pid, 6)}  WS=${padL(r.wsMB, 8)}  Private=${padL(r.privMB, 8)}`)
    }
  }
}
