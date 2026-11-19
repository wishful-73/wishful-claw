/*
 * 停掉 dev 壳（T-405）。
 *
 * ## 为什么要有这个脚本
 *
 * 「停 dev」原来是一句口头约定：agent 想验证改动用不着重启 dev 时，就自己
 * `Stop-Process` / `taskkill` 一下。这条路出过两次事（`check-exe-lock.mjs` 头注释里
 * 记着第一次）：杀错对象、或者把**跑着自己的那个壳**一起带走。
 *
 * 用户的裁定是：**停止 dev 也要走固定脚本**，别让「注意点」当安全措施。
 *
 * ## 判据只有一条：可执行文件完整路径
 *
 * 只有 `<仓库>/src/tauri/target/debug/wishful-work.exe` 才算 dev 壳。
 *
 * - 正式包 `D:\tools\WishfulWork\wishful-work.exe`（agent 往往就跑在它里面）——
 *   **不在白名单，永远跳过**；
 * - 用户从别处复制的 exe、release 构建 —— 同样跳过，脚本只认仓库里那份 debug。
 *
 * 按路径而不是按进程名，与 `check-exe-lock.mjs` 同一个理由：三者同名。
 *
 * ## 还要挡住「杀自己」
 *
 * 万一 agent 正好跑在 dev 壳里，脚本会发现自己处在目标的祖先链上 —— 这时候
 * 拒绝执行（退出码 2），而不是先把宿主杀了再报错。
 *
 * ## 为什么直接 `/F`，没有「优雅关闭」这一步
 *
 * T-054 之后壳点 X 只是**藏托盘**，`WM_CLOSE` 不会让它退出（`taskkill` 不带 `/F`
 * 正是发 `WM_CLOSE`）。也就是说对壳而言「优雅」这条路是堵死的，能停就是 `/F /T`。
 * `/T` 必须带 —— worker 是壳的子进程，漏掉就留孤儿。
 *
 * ## 收尾谁做
 *
 * 正常流程（`npm run dev:full` → `cargo run`）下，壳一死 `dev-tauri.mjs:411` 的
 * `shell.on('exit')` 就会跑它自己的 `shutdown()`：关 vite、按 pid 探活清
 * `shell.lock`。所以本脚本**不去碰 vite**，只做兜底：清那次来不及清掉的孤儿锁。
 *
 * ## 用法
 *
 * ```
 * node scripts/stop-dev.mjs            # 停 dev 壳
 * node scripts/stop-dev.mjs --dry-run  # 只看谁在跑，不动手
 * ```
 *
 * 退出码：0 = 停干净了 / 本来就没跑；1 = 有 dev 壳没停掉；2 = 拒绝执行（会杀到自己）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

/** 唯一被认作 dev 壳的可执行文件。改构建目录要连着这里一起改。 */
const DEV_EXE = resolve(REPO, 'src', 'tauri', 'target', 'debug', 'wishful-work.exe')

/** dev 数据目录：`shell.lock` 在这里（见 `dev-tauri.mjs:158`）。 */
const DEV_DATA_DIR = join(homedir(), '.wishful-work-dev')

const DRY_RUN = process.argv.includes('--dry-run')

function log(line) {
  process.stdout.write(`[stop-dev] ${line}\n`)
}

/**
 * 跑一段 PowerShell，返回 stdout。
 *
 * 目标路径一律走**环境变量**传，绝不拼进脚本 —— `check-exe-lock.mjs` 头注释里
 * 记着第一次踩这个坑：内联加二次转义之后，进程明明在也查不到。
 */
function ps(script) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, STOP_DEV_TARGET: DEV_EXE },
      maxBuffer: 16 * 1024 * 1024
    }
  )
}

/** `pid ppid` 全量快照，用来算祖先链。 */
function processTree() {
  const out = ps(
    `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`
  )
  const parent = new Map()
  for (const line of out.split(/\r?\n/)) {
    // 空行不能直接 Number('') —— 那正好是 0，会凭空造出一个 pid=0 的进程。
    if (!line.trim()) continue
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (Number.isFinite(pid)) parent.set(pid, ppid)
  }
  return parent
}

/** 正在跑的 dev 壳：`[{ pid, ppid, path }]`。 */
function findDevShells() {
  const out = ps(
    `$want = $env:STOP_DEV_TARGET
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process |
  Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $want) } |
  ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`
  )
  const found = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (Number.isFinite(pid)) found.push({ pid, ppid, path: DEV_EXE })
  }
  return found
}

/** 同步 sleep。停壳是短流程，用不上事件循环。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程在但没权限探它；那也是活着。
    return error?.code === 'EPERM'
  }
}

/** 从当前进程往上爬，看 `pid` 是不是自己的祖辈。 */
function isAncestorOfSelf(pid, parent) {
  let cursor = process.pid
  for (let hops = 0; cursor && hops < 64; hops += 1) {
    if (cursor === pid) return true
    cursor = parent.get(cursor)
  }
  return false
}

/**
 * 兜底清孤儿锁。
 *
 * 只在**确认没有任何 dev 壳存活**之后调用，且锁里记的 pid 也必须探活为假。
 * 无脑删会把真正在跑的实例的锁拆掉 —— 两个壳共写一个 `index.db`，正是这把锁防的事
 * （理由同 `dev-tauri.mjs:181-185`）。
 */
function clearOrphanLock() {
  const lockPath = join(DEV_DATA_DIR, 'shell.lock')
  if (!existsSync(lockPath)) return
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return
  }
  const pid = Number(raw.match(/pid\s*=\s*(\d+)/)?.[1] ?? NaN)
  if (Number.isFinite(pid) && isPidAlive(pid)) {
    log(`保留 shell.lock：pid=${pid} 还在跑，不拆它的锁`)
    return
  }
  try {
    unlinkSync(lockPath)
    log(`清掉孤儿 shell.lock（pid=${Number.isFinite(pid) ? pid : '未知'} 已不在）`)
  } catch (error) {
    log(`清 shell.lock 失败：${error.message}`)
  }
}

function main() {
  if (!existsSync(DEV_EXE)) {
    log(`本机没有 dev 构建（${DEV_EXE}），没什么可停的`)
    process.exit(0)
  }

  const shells = findDevShells()
  if (!shells.length) {
    log('没有正在跑的 dev 壳')
    clearOrphanLock()
    process.exit(0)
  }

  const parent = processTree()
  for (const shell of shells) {
    if (shell.pid === process.pid || isAncestorOfSelf(shell.pid, parent)) {
      log(
        `拒绝执行：dev 壳 pid=${shell.pid} 是当前进程的祖先 —— 停它等于把自己带走。\n` +
          '请先在终端面板里 Ctrl+C 结束 dev，或换一个不跑在 dev 壳里的 agent 再执行。'
      )
      process.exit(2)
    }
  }

  log(`找到 ${shells.length} 个 dev 壳：${shells.map((s) => s.pid).join(', ')}`)
  if (DRY_RUN) {
    log('--dry-run：只看不动手')
    process.exit(0)
  }

  let failed = 0
  for (const shell of shells) {
    // `/T` 连 worker 一起；`/F` 是唯一能停壳的方式（见文件头）。
    const killed = spawnSync(
      'taskkill',
      ['/PID', String(shell.pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true }
    )
    if (killed.status !== 0) {
      log(`停 pid=${shell.pid} 失败（taskkill 退出码 ${killed.status}），可能权限不足`)
      failed += 1
      continue
    }
    // 给壳一点时间真的消失，别在它还没退干净时就去动锁。
    for (let i = 0; i < 25 && isPidAlive(shell.pid); i += 1) {
      sleepSync(120)
    }
    if (isPidAlive(shell.pid)) {
      log(`pid=${shell.pid} 仍在运行，未按预期退出`)
      failed += 1
    } else {
      log(`已停 pid=${shell.pid}`)
    }
  }

  if (failed) process.exit(1)
  clearOrphanLock()
  log('dev 壳已全部停止')
  process.exit(0)
}

main()
