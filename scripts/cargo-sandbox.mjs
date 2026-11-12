/*
 * 只编译、不产出可执行文件占用的 Rust 检查入口（T-267）。
 *
 * ## 为什么需要它
 *
 * 2026-11-11 15:06:02，dev 壳（PID 23544）正在被测，我为了能写
 * `src/tauri/target/debug/wishful-work.exe`，用 `Stop-Process` 把它杀了。
 * 用户看到的是「测试中突然崩了」，而 cargo 报的 `exit code: 0xffffffff`
 * 是 `TerminateProcess(h, -1)` —— 被杀的进程就是那个退出码。
 *
 * 三条证据：
 *
 * * `crash-live.txt` **0 字节** —— panic hook 与 SEH filter 都没跑（不是崩溃）
 * * 事件日志 15:06 **零条 Error** —— 杀进程不产生 WER 记录
 * * 用户 15:05:54 还在发工具调用，壳死在 15:06:02
 *
 * 本仓以前靠「把 build-tauri.mjs 的产物挪进 `.wishful-claw/build-check`」绕开这个锁，
 * 现在那条路已经撤了：build 用 cargo 默认 target（`src/tauri/target`），成品归集到
 * `<repo>/release/`（T-283），正常打包不会再撞锁。
 * **但手动 `cargo build` 仍然会**撞上 dev 正在运行的 `target/debug/wishful-work.exe` ——
 * 这正是本脚本存在的理由。
 *
 * ## 判据
 *
 * 这个脚本做的事：把 `CARGO_TARGET_DIR` **强制**指到独立目录，
 * 在那儿编译。产物路径与 dev 运行的 exe 不同 ⇒ 永远不会抢文件锁 ⇒
 * **不需要、也绝不允许杀任何进程**。
 *
 * ## 用法
 *
 * ```
 * npm run check:rust          # cargo check，最快
 * npm run build:rust          # cargo build（独立目录，不碰 dev 的 exe）
 * npm run test:rust           # cargo test
 * ```
 *
 * 需要的额外参数原样转发：`npm run check:rust -- --message-format short`
 */
import { spawnSync } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const TAURI_DIR = join(REPO, 'src', 'tauri')

// 与 build-tauri.mjs 同一个目录，语义一致：这里的东西都是「构建检查产物」，
// 不是给用户跑的那份 exe。
const TARGET_DIR = join(REPO, '.wishful-claw', 'cargo-check')

// 第一个参数是 cargo 子命令（check / build / test / clippy），其余原样转发
const [subcommand = 'check', ...rest] = process.argv.slice(2)

const ALLOWED = new Set(['check', 'build', 'test', 'clippy', 'tree', 'metadata'])
if (!ALLOWED.has(subcommand)) {
  process.stderr.write(
    `[rust] 不支持的子命令：${subcommand}\n` +
      `[rust] 允许：${[...ALLOWED].join(' / ')}\n` +
      `[rust] 例：npm run check:rust -- --message-format short\n`
  )
  process.exit(1)
}

const args = [subcommand, ...rest]

process.stdout.write(`[rust] cargo ${args.join(' ')}\n`)
process.stdout.write(`[rust] CARGO_TARGET_DIR=${TARGET_DIR}\n`)
process.stdout.write('[rust] 独立 target 目录 —— 不会锁住 dev 正在运行的 exe，也不会杀任何进程\n')

const result = spawnSync('cargo', args, {
  cwd: TAURI_DIR,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: TARGET_DIR },
  shell: process.platform === 'win32'
})

if (result.error) {
  process.stderr.write(`[rust] 启动 cargo 失败：${result.error.message}\n`)
  process.exit(1)
}

process.exit(result.status ?? 1)
