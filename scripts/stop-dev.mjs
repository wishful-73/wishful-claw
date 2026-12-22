/*
 * 停掉 dev 壳（T-405 / T-695）。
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
 * 只有 `<仓库>/src/tauri/target/debug/wishful-claw.exe` 才算 dev 壳。
 *
 * - 正式包 `D:\tools\WishfulClaw\wishful-claw.exe`（agent 往往就跑在它里面）——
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
 * ## T-695：不再 `/T` 整棵树连坐
 *
 * 旧做法对壳 `taskkill /PID <shell> /T /F`：dev 壳下面除了 worker / sidecar /
 * WebView2，还可能挂着用户自己开的微信 / Chrome（现场 `Weixin.exe` 就是壳直属
 * 子进程），`/T` 会一起退掉。现在由 `lib/dev-process-tree.mjs` 只选 dev 自有进程，
 * 按子先父后逐个 `/PID <pid> /F`，**绝不带 `/T`**。
 *
 * ## 为什么直接 `/F`，没有「优雅关闭」这一步
 *
 * T-054 之后壳点 X 只是**藏托盘**，`WM_CLOSE` 不会让它退出（`taskkill` 不带 `/F`
 * 正是发 `WM_CLOSE`）。也就是说对壳而言「优雅」这条路是堵死的，能停就是 `/F`。
 *
 * ## 收尾谁做
 *
 * 正常流程（`npm run dev:full` → `cargo run`）下，壳一死 `dev-tauri.mjs` 的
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
 * 退出码：0 = 停干净了 / 本来就没跑；1 = 有 dev 没有停掉；2 = 拒绝执行（会杀到自己）。
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isPidAlive } from './lib/pid.mjs'
import {
  DEV_SHELL_EXE,
  REPO_ROOT,
  collectAncestorPids,
  findDevShellProcesses,
  killDevProcesses,
  planDevProcessCleanup,
  readProcessSnapshot
} from './lib/dev-process-tree.mjs'

/** 唯一被认作 dev 壳的可执行文件。改构建目录要连着 lib/dev-process-tree.mjs 一起改。 */
const DEV_EXE = DEV_SHELL_EXE

/** dev 数据目录：`shell.lock` 在这里（见 `dev-tauri.mjs`）。 */
const DEV_DATA_DIR = process.env.WISHFUL_CLAW_DEV_DATA_DIR ?? join(homedir(), '.wishful-claw-dev')

const DRY_RUN = process.argv.includes('--dry-run')

function log(line) {
  process.stdout.write(`[stop-dev] ${line}\n`)
}

/** 同步 sleep。停壳是短流程，用不上事件循环。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 兜底清孤儿锁。
 *
 * 只在**确认没有任何 dev 壳存活**之后调用，且锁里记的 pid 也必须探活为假。
 * 无脑删会把真正在跑的实例的锁拆掉 —— 两个壳共写一个 `index.db`，正是这把锁防的事
 * （理由同 `dev-tauri.mjs`）。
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

  const snapshot = readProcessSnapshot()
  const shells = findDevShellProcesses(snapshot, { devExePath: DEV_EXE })
  if (!shells.length) {
    log('没有正在跑的 dev 壳')
    clearOrphanLock()
    process.exit(0)
  }

  const ancestors = collectAncestorPids(snapshot, process.pid)
  for (const shell of shells) {
    if (shell.pid === process.pid || ancestors.has(shell.pid)) {
      log(
        `拒绝执行：dev 壳 pid=${shell.pid} 是当前进程的祖先 —— 停它等于把自己带走。\n` +
          '请先在终端面板里 Ctrl+C 结束 dev，或换一个不跑在 dev 壳里的 agent 再执行。'
      )
      process.exit(2)
    }
  }

  log(`找到 ${shells.length} 个 dev 壳：${shells.map((s) => s.pid).join(', ')}`)
  const plan = planDevProcessCleanup(snapshot, {
    repoRoot: REPO_ROOT,
    devExePath: DEV_EXE,
    devDataDir: DEV_DATA_DIR,
    protectedPids: [process.pid, ...ancestors]
  })

  if (DRY_RUN) {
    log(`--dry-run：命中 ${plan.length} 个 dev 自有进程（只选白名单，不用 /T）`)
    for (const item of plan) {
      log(`  - pid=${item.pid} ${item.name}（${item.kind}）`)
    }
    log('--dry-run：只看不动手')
    process.exit(0)
  }

  if (!plan.length) {
    log('没有可清理的 dev 自有进程（未用 /T 连坐）')
    process.exit(1)
  }

  log(`清理 dev 自有进程（子先父后，不用 /T）：`)
  for (const item of plan) {
    log(`  - pid=${item.pid} ${item.name}（${item.kind}）`)
  }
  const { terminated, failures } = killDevProcesses(plan)
  for (const failure of failures) {
    log(`停 pid=${failure.pid}（${failure.kind}）失败：${failure.reason}`)
  }

  let failed = failures.length > 0
  // 给壳一点时间真的消失，别在它还没退干净时就去动锁。
  for (const shell of shells) {
    for (let i = 0; i < 25 && isPidAlive(shell.pid); i += 1) {
      sleepSync(120)
    }
    if (isPidAlive(shell.pid)) {
      log(`pid=${shell.pid} 仍在运行，未按预期退出`)
      failed = true
    }
  }

  if (failed) process.exit(1)
  clearOrphanLock()
  log(`dev 已停止（清理 ${terminated.length} 个 dev 自有进程，含 ${shells.length} 个 dev 壳）`)
  process.exit(0)
}

main()
