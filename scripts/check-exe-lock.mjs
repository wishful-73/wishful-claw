/*
 * 检查目标 exe 是否正被进程占用（T-267）。
 *
 * ## 为什么需要它
 *
 * 2026-11-11 15:06:02，为了写 `target/debug/wishful-claw.exe`，
 * `Stop-Process` 杀掉了用户正在手动测试的 dev 壳。用户的观感是
 * 「测着测着崩了」。这是**第二次**犯同类错，靠「下次注意」不可靠，
 * 必须变成机器判据。
 *
 * ## 判据
 *
 * 比对**可执行文件完整路径**，不是进程名 —— 正式版是
 * `C:\Program Files\WishfulClaw\WishfulClaw.exe`，dev 是
 * `D:\claw\wishful-claw\src\tauri\target\debug\wishful-claw.exe`。
 *
 * ## 实现上踩过的坑（别再踩）
 *
 * 第一版用 `execSync('powershell.exe -Command "..."')` 把路径**内联进 PowerShell
 * 代码**，再用 `\\` 二次转义 —— 实测**永远返回「未被占用」**：进程明明在，
 * CIM 单独查得到，经这层拼接过就查不到。
 *
 * 现在改成：目标路径通过**环境变量**传（`EXE_LOCK_TARGET`），PowerShell 脚本里
 * `$env:EXE_LOCK_TARGET` 取值。不经过任何字符串拼接 ⇒ 没有转义问题。
 *
 * ## 用法
 *
 * ```
 * node scripts/check-exe-lock.mjs                     # 查 dev 的 debug exe
 * node scripts/check-exe-lock.mjs --path <exe>        # 查指定路径
 * ```
 *
 * 退出码：0 = 没被占用（可以安全编译）；1 = 被占用（不许动）。
 */
import { execFileSync } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const target = resolve(argValue('--path', join(REPO, 'src', 'tauri', 'target', 'debug', 'wishful-claw.exe')))

if (!existsSync(target)) {
  process.stdout.write(`[exe-lock] 目标不存在，无需检查：${target}\n`)
  process.exit(0)
}

// 关键：路径走环境变量，PowerShell 脚本里不做任何拼接。
// `-Filter` 只按名字粗筛（便宜），精确比对在 Where-Object 里做。
const PS = `
$ErrorActionPreference = 'SilentlyContinue'
$want = $env:EXE_LOCK_TARGET
Get-CimInstance Win32_Process |
  Where-Object { $_.ExecutablePath -ieq $want } |
  ForEach-Object { "$($_.ProcessId)" }
`

let holders = []
try {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, EXE_LOCK_TARGET: target }
    }
  )
  holders = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
} catch {
  // 查不到就当没有 —— 不能因为查不动就阻拦正常构建
  holders = []
}

if (holders.length === 0) {
  process.stdout.write(`[exe-lock] 未被占用，可以安全编译：${target}\n`)
  process.exit(0)
}

process.stderr.write(
  `\n[exe-lock] ❌ 目标 exe 正在运行，编译会锁文件、杀进程会毁掉用户正在做的测试：\n` +
    `           ${target}\n\n` +
    holders.map((pid) => `           PID ${pid}\n`).join('') +
    `\n[exe-lock] 改用独立 target 目录，不要杀进程：\n` +
    `           npm run check:rust        # cargo check\n` +
    `           npm run build:rust        # cargo build（.wishful-claw/cargo-check）\n\n` +
    `[exe-lock] 若要重启 dev，由用户自己在终端 Ctrl+C —— 我不杀进程。\n`
)
process.exit(1)
