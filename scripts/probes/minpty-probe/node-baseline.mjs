// T-539 刀 0：对照组 —— 用现有 node-pty 1.1.0 跑与 C# 探针完全相同的判据。
//
// 为什么必须有这个文件：单边「FAIL」不是结论。历史上几次「新方案看起来更好」
// 最后都是因为没有一个同判据的旧实现对比例，白改一遍。双轨的意义就在这条对照。
//
// 用法（仓库根目录）：
//   node scripts/probes/minpty-probe/node-baseline.mjs            # latency 30 + behavior
//   node scripts/probes/minpty-probe/node-baseline.mjs 50         # latency 50 次
//
// 判据与 Program.cs 一一对应，输出格式也刻意对齐，方便并排看。

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'

const require = createRequire(import.meta.url)
let pty
try {
  pty = require('node-pty')
} catch (e) {
  console.error('[baseline] 加载 node-pty 失败：' + e.message)
  process.exit(2)
}

const count = Number(process.argv[2] ?? 30)

function resolveShell() {
  if (process.platform !== 'win32') return { file: '/bin/sh', args: [] }
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    `${process.env.LOCALAPPDATA}\\Microsoft\\WindowsApps\\pwsh.exe`
  ]
  for (const c of candidates) if (existsSync(c)) return { file: c, args: ['-NoLogo', '-NoProfile'] }
  return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] }
}

const shell = resolveShell()
console.log(`[probe] backend = node-pty ${require('node-pty/package.json').version}`)
console.log(`[probe] shell   = ${shell.file}`)

const child = pty.spawn(shell.file, shell.args, {
  name: 'xterm-256color',
  cols: 120,
  rows: 30,
  cwd: process.cwd(),
  env: process.env
})

let buffer = ''
let lastChange = Date.now()
child.onData((d) => {
  buffer += d
  lastChange = Date.now()
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(needle, timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (buffer.includes(needle)) return true
    await sleep(2)
  }
  return buffer.includes(needle)
}

async function waitQuiet(quietMs, timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (buffer.length > 0 && Date.now() - lastChange >= quietMs) return
    await sleep(25)
  }
}

await waitQuiet(250, 15000)
console.log('[probe] 首个提示符就位')

// ---------------------------------------------------------------- latency

const samples = []
for (let i = 0; i < count; i++) {
  const marker = `MK${7000 + i}`
  const expr = `Write-Output ('M'+'K'+'${7000 + i}')`
  const t0 = process.hrtime.bigint()
  child.write(expr + '\r')
  const ok = await waitFor(marker, 10000)
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  if (!ok) {
    console.log(`[latency] 第 ${i + 1} 次超时`)
    continue
  }
  samples.push(ms)
}

samples.sort((a, b) => a - b)
const pct = (p) => samples[Math.min(samples.length - 1, Math.round((p / 100) * (samples.length - 1)))]
if (samples.length) {
  console.log('')
  console.log(`[latency] n=${samples.length}  最慢=${samples.at(-1).toFixed(1)}  最快=${samples[0].toFixed(1)}`)
  console.log(`[latency] P50=${pct(50).toFixed(1)} ms  P90=${pct(90).toFixed(1)} ms  P95=${pct(95).toFixed(1)} ms`)
}

// --------------------------------------------------------------- behavior

console.log('')
console.log('[behavior] 与 C# 探针同一套判据')

// 1. 中文输出
buffer = ''
child.write("Write-Output ('中'+'文'+'测试')\r")
const cnOk = await waitFor('中文测试', 10000)
console.log(`[behavior] 1 中文输出      ${cnOk ? 'ok' : 'FAIL'}（期待「中文测试」）`)

// 2. Tab 补全
buffer = ''
child.write('Get-Chi')
await sleep(300)
child.write('\t')
const tabOk = await waitFor('Get-ChildItem', 5000)
console.log(`[behavior] 2 Tab 补全      ${tabOk ? 'ok' : 'FAIL'}（Get-Chi + Tab → Get-ChildItem）`)
child.write('\u001b')
await sleep(200)
child.write('\r')
await waitQuiet(300, 5000)

// 3. 历史回溯：↑ 后回车重跑（判据：输出里真的出现了上一条命令的结果）
buffer = ''
child.write("Write-Output ('H'+'I'+'ST9')\r")
await waitFor('HIST9', 10000)
await waitQuiet(200, 5000)
buffer = ''
child.write('\u001b[A')
await sleep(400)
child.write('\r')
const histOk = await waitFor('HIST9', 5000)
console.log(`[behavior] 3 历史回溯      ${histOk ? 'ok' : 'FAIL'}（↑ + 回车应重跑上一条命令）`)
await waitQuiet(300, 5000)

// 4. Ctrl+C：判据 = 中断后 3 秒内新命令能跑通（中断失败的话要等 Start-Sleep 的 30 秒）
buffer = ''
child.write('Start-Sleep -Seconds 30\r')
await sleep(500)
const t0 = Date.now()
child.write('\u0003')
await sleep(200)
const sawMarker = buffer.includes('^C') || buffer.includes('Cancel')
buffer = ''
child.write("Write-Output ('A'+'L'+'IVE1')\r")
const alive = await waitFor('ALIVE1', 3000)
console.log(
  `[behavior] 4 Ctrl+C        ${alive ? 'ok' : 'FAIL'}（中断后 ${Date.now() - t0} ms 内新命令可跑；输出里有 ^C/Cancel：${sawMarker}）`
)

child.write('exit\r')
await sleep(300)
try {
  child.kill()
} catch {}
process.exit(0)
