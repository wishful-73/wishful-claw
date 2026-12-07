// T-544：shell 解析 —— 「用户选了 pwsh」到底能不能翻译成一个真能起起来的路径。
//
// 为什么单独立一份：这条缺陷是在**另一台机器**上露的（2026-12-01 老大真机）——
// 本机装了运行时、PATH 里也有，一切正常；干净机器上 `resolvePwshShell` 只认数据目录，
// 系统装的 7.x 被当成「没有 pwsh」，终端静默落到 5.1。这类「换台机器才露」的判定
// 必须能用假盘锁住，否则下次还是在用户机器上发现。
//
// 两组，对应两刀：
//   A. pwsh 解析（刀 1）：本机已装 → 数据目录 → 原样返回（T-580 翻转了前两级）
//   B. Windows 可执行名解析（刀 2）：裸名拼 PATH + PATHEXT，带目录的直接验
//
// 重点锁的几条：
//   1. 本机已装与数据目录都有 → 用**本机**那份（T-580，老大 2026-12-07）
//   2. 本机没有时 → 用我们托管的那份；两边都没有 → 原样返回
//   3. 7-preview 排在 7 之后（同版本优先稳定版）
//   4. 哪儿都没有 → 原样返回，交给 spawn 走 PATH，不替用户猜
//   5. 不是 pwsh 的名字一律不动（powershell / cmd / 自定义路径）
//   6. 裸名只按 PATH 目录顺序 + PATHEXT 顺序命中第一个，已带扩展名不再拼 PATHEXT

import assert from 'node:assert/strict'
import {
  isPwshCommand,
  resolvePwshShell,
  resolveSystemPwshExe,
  systemPwshCandidates,
  PWSH_EXE_NAME
} from '../../src/host/lib/pwsh-runtime'
import { resolveWindowsExecutable } from '../../src/host/lib/windows-executable'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

/** 假盘：只认集合里的路径。假盘比真 `existsSync` 好，跑测机器的环境不影响断言。 */
function fakeDisk(paths: string[]): (path: string) => boolean {
  const normalized = new Set(paths.map((path) => path.replace(/\//g, '\\').toLowerCase()))
  return (path) => normalized.has(path.replace(/\//g, '\\').toLowerCase())
}

const ENV = {
  ProgramFiles: 'C:\\Program Files',
  LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local'
}
const RUNTIME_ROOT = 'C:\\data\\runtime\\pwsh'
const SYSTEM_7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const SYSTEM_7_PREVIEW = 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe'
const WINDOWS_APPS = 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'

// ── isPwshCommand：只认裸名与以它结尾的路径 ───────────────────────────────

eq(isPwshCommand('pwsh'), true, '裸名 pwsh 算')
eq(isPwshCommand('pwsh.exe'), true, '裸名 pwsh.exe 算')
eq(isPwshCommand('PWSH.EXE'), true, '大小写不敏感')
eq(isPwshCommand('  pwsh  '), true, '前后空白不影响')
eq(isPwshCommand('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), true, '用户手填的绝对路径算')
eq(isPwshCommand('C:/Program Files/PowerShell/7/pwsh.exe'), true, '正斜杠路径也算')
eq(isPwshCommand('mypwsh.exe'), false, 'mypwsh.exe 不算（不能按后缀猜）')
eq(isPwshCommand('powershell.exe'), false, 'powershell.exe 不算 pwsh')
eq(isPwshCommand(''), false, '空串不算')
eq(isPwshCommand(null), false, 'null 不算')
eq(isPwshCommand(undefined), false, 'undefined 不算')

// ── systemPwshCandidates：顺序与来源 ─────────────────────────────────────

const candidates = systemPwshCandidates(ENV)
eq(candidates[0], SYSTEM_7, '系统候选第一位是 Program Files\\PowerShell\\7\\pwsh.exe')
eq(candidates[1], SYSTEM_7_PREVIEW, '7-preview 排在稳定版之后')
eq(candidates[2], WINDOWS_APPS, 'WindowsApps 的别名排在第三')
eq(candidates.every((path) => path.endsWith(PWSH_EXE_NAME)), true, '候选都是 pwsh.exe')

const noLocalAppData = systemPwshCandidates({ ProgramFiles: 'D:\\PF' })
eq(noLocalAppData.length, 2, '没有 LOCALAPPDATA 时不给 WindowsApps 候选')
eq(noLocalAppData[0], 'D:\\PF\\PowerShell\\7\\pwsh.exe', '读 ProgramFiles 而不是写死 C 盘')

// ── resolveSystemPwshExe：第一个存在的 ──────────────────────────────────

eq(resolveSystemPwshExe(ENV, fakeDisk([])), null, '都没有返回 null')
eq(resolveSystemPwshExe(ENV, fakeDisk([SYSTEM_7])), SYSTEM_7, '只有稳定版就用稳定版')
eq(resolveSystemPwshExe(ENV, fakeDisk([WINDOWS_APPS])), WINDOWS_APPS, '只有别名就用别名')
eq(
  resolveSystemPwshExe(ENV, fakeDisk([SYSTEM_7_PREVIEW, SYSTEM_7])),
  SYSTEM_7,
  '两个都在时仍取稳定版（顺序不是字典序）'
)

// ── resolvePwshShell：三级回落 ──────────────────────────────────────────

const runtimeRecord = 'C:\\data\\runtime\\pwsh\\7.7.0\\pwsh.exe'
const runtimeCurrentJson = 'C:\\data\\runtime\\pwsh\\current.json'
/** 假 `current.json`：与真盘同形状，只有 `version` 是解析用的那个字段。 */
const fakeRead = (path: string): string => {
  checks++
  assert.strictEqual(path, runtimeCurrentJson, '只读 current.json')
  return JSON.stringify({ version: '7.7.0' })
}

eq(
  resolvePwshShell('pwsh', {
    runtimeRoot: RUNTIME_ROOT,
    env: ENV,
    exists: fakeDisk([runtimeRecord, SYSTEM_7]),
    read: fakeRead
  }),
  SYSTEM_7,
  'T-580：本机已装与数据目录都有时，用本机那份（老大「常规情况下本机已安装优先」）'
)

eq(
  resolvePwshShell('pwsh', {
    runtimeRoot: RUNTIME_ROOT,
    env: ENV,
    exists: fakeDisk([runtimeRecord]),
    read: fakeRead
  }),
  runtimeRecord,
  '本机没有可用版本时，才用我们托管的那份'
)

eq(
  resolvePwshShell('pwsh.exe', {
    runtimeRoot: RUNTIME_ROOT,
    env: ENV,
    exists: fakeDisk([SYSTEM_7])
  }),
  SYSTEM_7,
  '只有系统安装也能用 —— 这就是老大那台机器缺的一级'
)

eq(
  resolvePwshShell('pwsh', { runtimeRoot: RUNTIME_ROOT, env: ENV, exists: fakeDisk([]) }),
  'pwsh',
  '哪儿都没有时原样返回，不替用户猜（交给 spawn 走 PATH）'
)

eq(
  resolvePwshShell('powershell.exe', {
    runtimeRoot: RUNTIME_ROOT,
    env: ENV,
    exists: fakeDisk([SYSTEM_7])
  }),
  'powershell.exe',
  'powershell（5.1）不被翻译成 pwsh —— 选哪个起哪个'
)

eq(
  resolvePwshShell('cmd.exe', { runtimeRoot: RUNTIME_ROOT, env: ENV, exists: fakeDisk([SYSTEM_7]) }),
  'cmd.exe',
  'cmd 不被翻译'
)

eq(
  resolvePwshShell('C:\\tools\\myshell.exe', {
    runtimeRoot: RUNTIME_ROOT,
    env: ENV,
    exists: fakeDisk([SYSTEM_7])
  }),
  'C:\\tools\\myshell.exe',
  '用户自填的非 pwsh 路径原样保留'
)

// ── Windows 可执行名解析（刀 2）──────────────────────────────

const B = 'C:\\Windows\\System32'
const PROBE_ENV = { PATH: `C:\\Tools;"${B}";`, PATHEXT: '.COM;.EXE;.BAT' }
const probeOf = (paths: string[]) => fakeDisk(paths)

const powershellPath = `${B}\\powershell.exe`
const pwshOnPath = `${B}\\pwsh.exe`

eq(
  resolveWindowsExecutable('powershell.exe', PROBE_ENV, probeOf([powershellPath])),
  powershellPath,
  '裸名拼 PATH 目录后命中，返回绝对路径'
)

eq(
  resolveWindowsExecutable('pwsh.exe', PROBE_ENV, probeOf([`C:\\Tools\\pwsh.exe`, pwshOnPath])),
  'C:\\Tools\\pwsh.exe',
  'PATH 里多处都有时，前面的目录先命中'
)
eq(
  resolveWindowsExecutable('pwsh.exe', PROBE_ENV, probeOf([pwshOnPath])),
  pwshOnPath,
  '前面的目录没有时继续往后找'
)

eq(
  resolveWindowsExecutable('pwsh.exe', PROBE_ENV, probeOf([])),
  null,
  'PATH 里都没有返回 null（调用方据此记日志，而不是静默）'
)
eq(
  resolveWindowsExecutable('pwsh', PROBE_ENV, probeOf([`${B}\\pwsh.exe`])),
  // 拼出来的是 PATHEXT 里的写法（`.EXE`），不是原样保留 `.exe` ——
  // Windows 文件系统不区分大小写，命中的就是同一个文件；别把这条当成 bug 去「修」。
  `${B}\\pwsh.EXE`,
  '没带扩展名时按 PATHEXT 拼（拼的是 .EXE）'
)
eq(
  resolveWindowsExecutable('pwsh.exe', PROBE_ENV, probeOf([`${B}\\pwsh.exe.EXE`])),
  null,
  '已带扩展名不再拼 PATHEXT（不会去找 pwsh.exe.EXE）'
)
eq(
  resolveWindowsExecutable(powershellPath, PROBE_ENV, probeOf([powershellPath])),
  powershellPath,
  '带目录的写法只看文件在不在，不拼 PATH'
)
eq(
  resolveWindowsExecutable('C:\\gone\\pwsh.exe', PROBE_ENV, probeOf([powershellPath])),
  null,
  '带目录但文件不在 → null'
)
eq(
  resolveWindowsExecutable('  powershell.exe  ', PROBE_ENV, probeOf([powershellPath])),
  powershellPath,
  '前后空白被去掉'
)
eq(resolveWindowsExecutable('', PROBE_ENV, probeOf([])), null, '空串返回 null')
eq(
  resolveWindowsExecutable('pwsh.exe', { MATT: '' }, probeOf([])),
  null,
  '没有 PATH 时返回 null，不报错'
)

console.log(`shell resolution checks passed (${checks} assertions).`)
