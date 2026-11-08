/*
 * Tauri 壳的生产构建入口 —— 唯一入口。
 *
 * 为什么必须有这个脚本
 * --------------------
 * 本仓到 2026-11-07 为止**从来没打出过一次安装包**：所有验证都是
 * `cargo build` 出来的 debug exe。要真装机，有三件事必须按顺序做完，
 * 而且每一件都有坑，手敲必然漏：
 *
 *   1. AOT 编译 worker  → resources/worker/WishfulClaw.Worker.exe（自包含，约 19 MB）
 *      漏了这步，装出来的包启动后找不到 worker，界面能开但一发消息就废。
 *      bundle.resources 会把 `resources/worker/` 打进安装包的 `worker/` 子目录，
 *      正好对上 Rust 侧 `resolve_worker_path()` 找的 `exe同级/worker/`。
 *
 *   2. 编译前端 → src/tauri/dist-renderer（124 文件 / 16.36 MB / 0 map）
 *      由 `build:frontend:tauri` 负责，tauri.conf.json 的 beforeBuildCommand 也会调它。
 *
 *   3. `tauri build` **必须显式带 `--features custom-protocol`**。
 *      ⚠️ 本仓实测：tauri-cli 2.12 不会自动传这个 feature。缺了它 `tauri::is_dev()`
 *      恒为 true，release 二进制照样去连 `devUrl`（127.0.0.1:5273），不开 dev server 就白屏。
 *      Cargo.toml 里 `main.rs:175` 有 compile_error! 兜底，会直接编译失败 ——
 *      这是好事，宁可不编也不能编出一个假生产包。
 *
 *   4. sidecar（渠道运行时）→ resources/sidecar/{runtime.mjs, node.exe}（T-157）
 *      漏了这步，装出来的包**渠道只能配置不能启动** —— `resolve_entry()` 找不到
 *      `sidecar/runtime.mjs` 就回「渠道运行时未安装」，界面一切正常，只是永远收不到消息。
 *      两件东西都要带：
 *        - `runtime.mjs` 是 esbuild 打好的单文件（48 模块 / 约 226 KB），无外部依赖
 *        - `node.exe` 是解释器本身。**不能省** —— 目标机器没装 node 就起不来，
 *          而「用户的电脑上有没有 node」不是我们能假设的事。
 *
 * 用法
 * ----
 *   node scripts/build-tauri.mjs           只出 exe（不打包安装器），用于快速验证
 *   node scripts/build-tauri.mjs --bundle  出 NSIS 安装器
 *   node scripts/build-tauri.mjs --skip-worker  跳过 worker 编译（已确认 worker 是新的）
 *
 * 产物
 * ----
 *   exe        .wishful-claw/build-check/release/wishful-work.exe
 *   安装器     src/tauri/target/release/bundle/nsis/*.exe
 *              （CARGO_TARGET_DIR 被设成 .wishful-claw/build-check 时是同目录下的 bundle/）
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const TAURI_DIR = join(REPO, 'src', 'tauri')
const WORKER_EXE = join(REPO, 'resources', 'worker', 'WishfulClaw.Worker.exe')
const SIDECAR_DIST = join(REPO, 'src', 'sidecar', 'dist', 'runtime.mjs')
const SIDECAR_RES = join(REPO, 'resources', 'sidecar')

// 运行中的 exe 会锁住输出文件。默认把产物挪到 .wishful-claw/build-check，
// 这样 dev 壳开着也能构建（否则 cargo 报「文件正由另一进程使用」）。
const CARGO_TARGET_DIR =
  process.env.CARGO_TARGET_DIR || join(REPO, '.wishful-claw', 'build-check')

const wantBundle = process.argv.includes('--bundle')
const skipWorker = process.argv.includes('--skip-worker')

function log(msg) {
  process.stdout.write(`[build:tauri] ${msg}\n`)
}

function fail(msg) {
  process.stderr.write(`[build:tauri] 失败：${msg}\n`)
  process.exit(1)
}

function run(cmd, args, opts = {}) {
  log(`$ ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, CARGO_TARGET_DIR },
    ...opts
  })
  if (r.status !== 0) fail(`${cmd} 退出码 ${r.status}`)
}

// ── 步骤 1：AOT worker ────────────────────────────────────────────────
if (skipWorker) {
  log('跳过 worker 编译（--skip-worker）')
  if (!existsSync(WORKER_EXE)) fail('--skip-worker 但 resources/worker 里没有产物')
} else {
  log('步骤 1/4：AOT 编译 worker')
  run('node', [join(REPO, 'scripts', 'publish-aot-worker.mjs')], { cwd: REPO })
}

if (!existsSync(WORKER_EXE)) {
  fail(`worker 产物不存在：${WORKER_EXE} —— 检查 publish-aot-worker.mjs 是否真的产出了`)
}
const workerMB = statSync(WORKER_EXE).size / 1024 / 1024
log(`worker 就绪：${workerMB.toFixed(2)} MB`)

// 单个 exe 才说明是自包含 AOT。多文件说明退回了 JIT，装到没装 .NET 的机器上起不来。
if (workerMB < 5) {
  fail(
    `worker 只有 ${workerMB.toFixed(2)} MB，不像 AOT 自包含产物（正常约 19 MB）。\n` +
      '  JIT 版依赖本机 .NET 11 运行时，装到别人电脑上会直接起不来。'
  )
}

// ── 硬校验：resources/ 下每个文件都必须在 bundle.resources 里映射 ──────
//
// T-166（2026-11-08）血的教训：`e_sqlite3.dll` 从来没进过安装包。
// worker 是 AOT 自包含的，exe 本身能起来，但 SQLitePCLRaw 的 **native 库是外置的**，
// 缺了它 DB 初始化会抛 `TypeInitialization_Type_NoTypeAvailable` —— 一句跟「少了个 dll」
// 毫无关系的话。我为这句话查了两轮数据目录，第二次才发现真正原因。
//
// 校验必须放构建期，不能靠装机后发现：装到一半才炸，代价最贵，而且现象会指向错误方向。
const tauriConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
const mapped = Object.keys(tauriConf.bundle?.resources ?? {}).map((k) =>
  k.replace(/\\/g, '/')
)
const uncovered = []
for (const dir of ['worker', 'sidecar']) {
  const abs = join(REPO, 'resources', dir)
  if (!existsSync(abs)) continue
  for (const f of readdirSync(abs)) {
    const rel = `${dir}/${f}`
    if (!mapped.some((k) => k.endsWith(rel))) uncovered.push(rel)
  }
}
if (uncovered.length) {
  fail(
    `bundle.resources 漏了 ${uncovered.length} 个文件：${uncovered.join(', ')}\n` +
      '  这些文件不会进安装包，装机后才会以「跑不起来」的形式暴露。'
  )
}
log(`bundle.resources 覆盖校验通过（${mapped.length} 条映射）`)

// ── 步骤 2：sidecar（渠道运行时）─────────────────────────────────────
// 必须在 tauri build 之前 —— resources 是构建时快照，先打包后补文件不会进安装包。
log('步骤 2/4：构建 sidecar 运行时')
run('node', [join(REPO, 'scripts', 'build-sidecar.mjs')], { cwd: REPO })

if (!existsSync(SIDECAR_DIST)) {
  fail(`sidecar 产物不存在：${SIDECAR_DIST} —— 检查 build-sidecar.mjs`)
}

mkdirSync(SIDECAR_RES, { recursive: true })
copyFileSync(SIDECAR_DIST, join(SIDECAR_RES, 'runtime.mjs'))

// node.exe 是解释器，runtime.mjs 没它跑不起来。用构建机这一份 ——
// 版本不必和目标机器一致，bundle 里只用 `node:` 内置模块。
const nodeExe = process.execPath
const nodeTarget = join(SIDECAR_RES, 'node.exe')
copyFileSync(nodeExe, nodeTarget)

const sidecarKB = statSync(join(SIDECAR_RES, 'runtime.mjs')).size / 1024
const nodeMB = statSync(nodeTarget).size / 1024 / 1024
log(`sidecar 就绪：runtime.mjs ${sidecarKB.toFixed(1)} KB，node.exe ${nodeMB.toFixed(1)} MB`)

// 反证：bundle 里残留 `from "electron"` 的话，纯 Node 一跑就崩，
// 而且崩在渠道启动那一刻 —— 装机后才发现，最贵。
const bundleText = await (await import('node:fs/promises')).readFile(
  join(SIDECAR_RES, 'runtime.mjs'),
  'utf8'
)
if (bundleText.includes('from "electron"')) {
  fail('sidecar bundle 里残留 `from "electron"` —— electron-shim 没生效，装到没 electron 的机器上必崩')
}

// ── 步骤 3 + 4：前端 + tauri build ────────────────────────────────────
// beforeBuildCommand 会调 build:frontend:tauri，所以这里不重复编前端。
log(`步骤 3-4/4：tauri build${wantBundle ? '（含 NSIS 安装器）' : '（仅 exe）'}`)

const tauriArgs = ['tauri', 'build', '--', '--features', 'custom-protocol']
if (!wantBundle) tauriArgs.splice(2, 0, '--no-bundle')

run('npx', tauriArgs, { cwd: TAURI_DIR })

// ── 结果核对 ──────────────────────────────────────────────────────────
const exePath = join(CARGO_TARGET_DIR, 'release', 'wishful-work.exe')
if (!existsSync(exePath)) fail(`构建声称成功但没找到 exe：${exePath}`)
const exeMB = statSync(exePath).size / 1024 / 1024
log(`exe：${exePath}  ${exeMB.toFixed(2)} MB`)

// 装机版必须带着 sidecar：缺了它渠道只能配置不能启动，而界面上看不出区别。
const exeDir = dirname(exePath)
for (const name of ['runtime.mjs', 'node.exe']) {
  const shipped = join(exeDir, 'sidecar', name)
  if (!existsSync(shipped)) {
    fail(
      `exe 旁边没有 sidecar/${name}（期望 ${shipped}）。\n` +
        '  检查 src/tauri/tauri.conf.json 的 bundle.resources 是否含 sidecar 两条。'
    )
  }
}
log('sidecar 已随 exe 落位')

if (wantBundle) {
  const nsisDir = join(CARGO_TARGET_DIR, 'release', 'bundle', 'nsis')
  if (!existsSync(nsisDir)) {
    fail(`--bundle 指定了但没找到安装器目录：${nsisDir}`)
  }
  log(`安装器目录：${nsisDir}`)
}

log('构建完成')
