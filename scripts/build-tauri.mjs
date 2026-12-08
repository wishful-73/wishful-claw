/*
 * Tauri 壳的生产构建入口 —— 唯一入口。
 *
 * 超标待拆分（2026-11-12，行数以实际为准）：T-283 的发布物归集把它推过了 500 行。
 * 拆分方向 —— 它是**线性步骤脚本**，每步之间只靠 `log/fail/run` 共享，拆开不需要新增中间层，
 * 所以不算豁免，属「拆得动、这轮没排上」：
 *   scripts/build/lib.mjs      log / fail / run / dirSize / collect / cpSyncSize
 *   scripts/build/worker.mjs   步骤 1（AOT worker）+ resources 映射硬校验
 *   scripts/build/sidecar.mjs  步骤 2 / 2b（sidecar + node-pty 原生载荷）+ bare import 黑名单校验
 *   scripts/build/bundle.mjs   步骤 3 / 4（tauri build + NSIS + 归集到 release/）
 *   本文件只剩参数解析（--bundle / --skip-worker）与按序调用。
 *
 * 为什么必须有这个脚本
 * --------------------
 * 本仓到 2026-11-07 为止**从来没打出过一次安装包**：所有验证都是
 * `cargo build` 出来的 debug exe。要真装机，有三件事必须按顺序做完，
 * 而且每一件都有坑，手敲必然漏：
 *
 *   1. AOT 编译 worker  → resources/worker/wishful-claw-worker.exe（自包含，约 19 MB）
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
 * 全部归集到**项目根目录的 `release/`** —— 那就是本仓的发布目录：
 *   release/wishful-claw.exe                       壳本体
 *   release/worker/ + sidecar/ + es/               运行时要的整套资源
 *   release/<产品名>-<版本>-x64-setup.exe           NSIS 安装器（--bundle 时）
 *   release/latest.yml                              发版清单（--bundle 时必有）
 *   release/release-notes-<版本>.md                 更新说明（`release-notes/<版本>.md` 存在时才拷）
 *
 * 安装器在 target 里是下划线（Tauri 写死 `{产品名}_{版本}_{arch}-setup.exe`），
 * 归集时改成连字符（T-296）；`release/` 里不属于本次构建的旧安装包会被删掉（T-295）。
 *
 * 编译中间物在 cargo 的默认位置 `src/tauri/target`（已 gitignore）——
 * 那是几万个增量文件的产物堆，**不是**发布目录，别混。
 */

import { renderBlockMap } from './lib/blockmap.mjs'
import { installerDigest, renderLatestManifest } from './lib/latest-manifest.mjs'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { builtinModules } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// T-547：--nsis-only 绕过 tauri，必须自己把仓库里的 NSIS 模板（含 handlebars 占位）渲染成
// makensis 能吃的纯文本。
import { RENDER_MARKER, renderNsisFromDisk } from './render-nsis-template.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const TAURI_DIR = join(REPO, 'src', 'tauri')
const WORKER_EXE = join(REPO, 'resources', 'worker', 'wishful-claw-worker.exe')
const SIDECAR_DIST = join(REPO, 'src', 'sidecar', 'dist', 'runtime.mjs')
// T-545：`runtime.mjs` 在运行时用 `new URL('./dsh-loader.mjs', import.meta.url)`
// 起 ESM resolve hook（`dsh-platform.ts:98`）。它是个**独立的文件**，不是 bundle 的一部分
// —— 漏拷的话，装到真机上就是一条 `Cannot find module ...\sidecar\dsh-loader.mjs`，
// 然后所有 dsh 插件的服务端半全灭、出口全 404、市场报「已停止运行」。
// dev 永远复现不了：dev 的 sidecar 路径就指向 `src/sidecar/dist/`，那里本来就有。
const SIDECAR_LOADER_DIST = join(REPO, 'src', 'sidecar', 'dist', 'dsh-loader.mjs')
const SIDECAR_RES = join(REPO, 'resources', 'sidecar')

// 编译中间物放 cargo 的**默认位置** `<src/tauri>/target`。
//
// 曾经为了绕开「运行中的 exe 锁住输出文件」把它挪进 `.wishful-claw/build-check`，
// 结果长出一个怪东西：发布物躺在「检查目录」里的 `release/` 子目录下（T-283 用户原话
// 「不能给我的发布还放到检查里面去」）。
//
// 现在那个权宜之计不需要了：成品由 collect() 拷到 `<repo>/release/`，用户从 release/
// 启动，`target/release/wishful-claw.exe` 就没人占用 —— 锁的问题从源头消失。
// 于是中间物回标准位置，发布物只认 `release/`，两个概念不再打架。
const CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR || join(TAURI_DIR, 'target')

// T-324：只重打安装器。改一行 NSIS 模板也要等 cargo 编 6m49s，纯浪费。
// 实现方式是**替换掉 tauri build 那一步**，前后流程（worker 检查、exe/sidecar 校验、
// 归集、旧产物清理）全部照旧 —— 尤其是归集不能绕过，否则又回到「手工 makensis 的
// 产物进不了 release/」那个坑。
const wantNsisOnly = process.argv.includes('--nsis-only')
const skipWorker = process.argv.includes('--skip-worker')
const skipClean = process.argv.includes('--skip-clean')
// --nsis-only 天然是「要安装包」，后面的签名判定与归集都由这一个标志驱动。
const wantBundle = process.argv.includes('--bundle') || wantNsisOnly

// ── NSIS 自定义 include 落位（T-301）────────────────────────────────────
//
// `src/tauri/nsis/installer.nsi` 用了 `!include "utils.nsh"`，但 makensis 的
// `!include` 只认 `%LOCALAPPDATA%\tauri\NSIS\Include\` —— tauri 自带的那个目录里
// 没有 utils.nsh（它是品牌模板私有的），于是 bundler 在生成 installer.nsi 阶段
// 直接抛 `os error 3`（系统找不到指定的路径），整轮打包失败且报错位置极具误导性
// （看起来像 tauri 内部坏了）。
//
// 解决：打包前把仓库里的 `src/tauri/nsis/*.nsh` 拷进那个 Include 目录。
// 放在这里而不是让人手工拷：换机器 / CI 上重装 NSIS 都会丢，一旦丢了又是同一个
// 谜语报错。只在 --bundle 时做，普通 exe 构建无关。
function installNsisIncludes() {
  const srcDir = join(TAURI_DIR, 'nsis')
  if (!existsSync(srcDir)) return
  const includes = readdirSync(srcDir).filter((f) => f.toLowerCase().endsWith('.nsh'))
  if (includes.length === 0) return

  const nsisIncludeDir = join(
    process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    'tauri',
    'NSIS',
    'Include'
  )
  if (!existsSync(nsisIncludeDir)) {
    fail(
      `NSIS Include 目录不存在：${nsisIncludeDir}\n` +
        '  tauri 的 NSIS 工具链还没下载过。先跑一次 `npx tauri build` 让它自动下载，再重试。'
    )
  }
  for (const name of includes) {
    copyFileSync(join(srcDir, name), join(nsisIncludeDir, name))
  }
  log(`NSIS include 已落位：${includes.join('、')} → ${nsisIncludeDir}`)
}

// 位图**不需要**落位：tauri 每次 bundle 都会清空 `target/release/nsis/<arch>/`，
// 拷进去必被删。模板直接从仓库 `src/tauri/nsis/branding/` 取（见 installer.nsi 的
// BRANDINGDIR），所以这里什么都不用做。



// ── 发布目录 ──────────────────────────────────────────────────────────
//
// `release/` 是**唯一的发布出口**：可直接运行的目录树 + 安装器都在这里。
// 中间物在 `src/tauri/target`，两者不混。
const RELEASE_DIR = join(REPO, 'release')
const collected = []

// 单件收集：文件直接拷，目录整棵替换（避免上一次构建的残留混进新发布）。
function collect(src, name) {
  const dst = join(RELEASE_DIR, name)
  try {
    if (statSync(src).isDirectory()) {
      rmSync(dst, { recursive: true, force: true })
      cpSync(src, dst, { recursive: true })
    } else {
      copyFileSync(src, dst)
    }
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
      fail(
        `release/${name} 正被占用（多半是它正开着）。\n` +
          '  先关掉 release/ 里跑着的那个实例再打包 —— 本脚本不替你杀进程（T-267）。'
      )
    }
    fail(`拷贝 ${name} 到 release/ 失败：${err.message}`)
  }
  const bytes = statSync(dst).isDirectory() ? dirSize(dst) : statSync(dst).size
  collected.push(`${name}${statSync(dst).isDirectory() ? '/' : ''}  ${(bytes / 1024 / 1024).toFixed(2)} MB`)
}

function dirSize(dir) {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    total += e.isDirectory() ? dirSize(p) : statSync(p).size
  }
  return total
}

// 交付文件名（T-296）—— `WishfulClaw_1.0.6_x64-setup.exe` → `WishfulClaw-1.0.6-x64-setup.exe`。
//
// Tauri 的 NSIS 产物名在 bundler/nsis 里是 `format!("{product_name}_{version}_{arch}-setup.exe")`，
// **写死的，没有任何配置项**（`bundle.windows.nsis` 那十几个键里没有 filename）。
// 所以只能在这一步改名 —— 好在 `release/` 才是用户拿到的东西，target 里叫什么无所谓。
//
// 只把前两个下划线换成连字符，不用全局替换：productName 里将来若带下划线（`Wishful_Work`）
// 不该被动到。匹配不上就原样返回，绝不擅自改一个看不懂的名字。
function deliveryInstallerName(tauriName) {
  const m = /^(.+?)_([^_]+)_([^_]+-setup\.exe)$/i.exec(tauriName)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : tauriName
}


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
if (skipWorker || wantNsisOnly) {
  log(
    wantNsisOnly
      ? '跳过 worker 编译（--nsis-only 复用上一次的产物）'
      : '跳过 worker 编译（--skip-worker）'
  )
  if (!existsSync(WORKER_EXE)) {
    fail(
      `--${wantNsisOnly ? 'nsis-only' : 'skip-worker'} 但 resources/worker 里没有产物\n` +
        '  它本该由上一次完整构建产出的。先跑一次 `npm run build:tauri:bundle`。'
    )
  }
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
    // 目录（如 sidecar/node_modules）算已覆盖，只要映射里有它下面的东西 ——
    // Tauri 的目录映射会递归拷，不必逐个文件列出。
    // T-545 刀 4：目录映射（`../../resources/sidecar` → `sidecar`）也算覆盖其下全部。
    const covered =
      mapped.some((k) => k.endsWith(rel)) ||
      mapped.some((k) => k.includes(`${rel}/`)) ||
      mapped.some((k) => k.endsWith(`/${dir}`))
    if (!covered) uncovered.push(rel)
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

// T-545：loader 是 resolve hook 的实体文件，必须和 runtime.mjs 同目录同行。
if (!existsSync(SIDECAR_LOADER_DIST)) {
  fail(`sidecar 的 resolve hook 不存在：${SIDECAR_LOADER_DIST} —— 检查 build-sidecar.mjs`)
}
copyFileSync(SIDECAR_LOADER_DIST, join(SIDECAR_RES, 'dsh-loader.mjs'))

// node.exe **不再随包**（T-526 刀 1）：解释器改由数据目录里的按需运行时提供
// （`<数据目录>/runtime/node/<版本>/node.exe`，见 `runtime_node.rs` / `node_fetch.rs`）。
// 安装包因此少 87 MB，代价是首次启用渠道 / 插件市场要先「一键准备运行时」——
// 那道门在 `channel-store.startChannel` 与市场弹窗前已经接上了。
//
// 这里顺手清掉旧构建留下的孤儿：它不进 `bundle.resources`（tauri.conf 已不映射），
// 留着只会让「覆盖校验」每次都报「漏了 sidecar/node.exe」。
rmSync(join(SIDECAR_RES, 'node.exe'), { force: true })

const sidecarKB = statSync(join(SIDECAR_RES, 'runtime.mjs')).size / 1024
const loaderKB = statSync(join(SIDECAR_RES, 'dsh-loader.mjs')).size / 1024
log(`sidecar 就绪：runtime.mjs ${sidecarKB.toFixed(1)} KB + dsh-loader.mjs ${loaderKB.toFixed(1)} KB（node.exe 不随包，T-526）`)

// T-545 刀 4：`installer.nsi` 对**不存在的映射目标不会报错，而是默默跳过那条 File 指令**。
// 上游的「resources 里有文件没被映射」校验只盖了一个方向；反方向缺失时构建链路全绿，
// 装到机器上才以「插件全 404」暴露（2.0.11 就是这么发出去的）。
// 修在打包前，不靠装机后发现。
const resourceMap = Object.entries(tauriConf.bundle?.resources ?? {})
const missingRes = resourceMap
  .map(([src, dst]) => [join(TAURI_DIR, src.replace(/\\/g, '/')), dst])
  .filter(([abs]) => !existsSync(abs))
if (missingRes.length) {
  fail(
    `bundle.resources 有 ${missingRes.length} 条映射指向不存在的文件：\n` +
      missingRes.map(([abs, dst]) => `  ${dst}  ←  ${abs}`).join('\n') +
      '\n  nsi 会默默跳过它们；装到机器上就是插件全 404。先让上游步骤把它们生成出来。'
  )
}
log(`bundle.resources 映射目标全部就位（${resourceMap.length} 条）`)

// ── 步骤 2b：node-pty 的原生载荷（T-221）────────────────────────────
//
// sidecar bundle 里唯一的 external 依赖是 `node-pty` —— 它带 `.node`，打不进单文件。
// 装到真机上 `import 'node-pty'` 解析不到就是**整条终端链废掉**：
//
//   Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'node-pty'
//
// 只拷运行时真正需要的子集。`node-pty/lib/utils.js:17` 的 `loadNativeModule`
// 按 `['build/Release', 'build/Debug', 'prebuilds/<platform>-<arch>']`
// 相对 `lib/` 的 `..` 和 `.` 找 .node，所以 **lib/ 和 prebuilds/<plat>-<arch>/ 必须同构**。
//
// `prebuilds/win32-x64/` 里 27 MB 是 pdb 调试符号，装给用户的包里不需要 —— 剔掉，
// 剩下 1.3 MB（.node ×3 + winpty.dll + winpty-agent.exe）。
const PTY_SRC = join(REPO, 'node_modules', 'node-pty')
const PTY_DST = join(SIDECAR_RES, 'node_modules', 'node-pty')
const PTY_PLATFORM = `prebuilds/${process.platform === 'win32' ? 'win32' : process.platform}-${process.arch}`

function copyNodePty() {
  if (!existsSync(PTY_SRC)) {
    fail(
      `找不到 node-pty：${PTY_SRC}\n` +
        '  装机版终端要它，缺了装出来一开终端就 ERR_MODULE_NOT_FOUND。先 npm ci。'
    )
  }
  // 每次重建，避免上一次构建残留的旧 .node 混进去
  rmSync(PTY_DST, { recursive: true, force: true })
  mkdirSync(join(PTY_DST, 'lib'), { recursive: true })

  copyFileSync(join(PTY_SRC, 'package.json'), join(PTY_DST, 'package.json'))
  cpSync(join(PTY_SRC, 'lib'), join(PTY_DST, 'lib'), { recursive: true })

  const platDir = join(PTY_SRC, PTY_PLATFORM)
  if (!existsSync(platDir)) {
    fail(`node-pty 没有 ${PTY_PLATFORM} 的预编译产物：${platDir}\n  跑 npm rebuild node-pty 或检查安装平台。`)
  }
  const dstPlat = join(PTY_DST, PTY_PLATFORM)
  mkdirSync(dstPlat, { recursive: true })
  let copied = 0
  for (const entry of readdirSync(platDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.pdb$/i.test(entry.name)) continue // 调试符号，不进包
    cpSync(join(platDir, entry.name), join(dstPlat, entry.name), { recursive: true })
    copied += 1
  }
  // 只留 pty / conpty 两套原生模块，别的平台的 prebuilds 一个字节都不带
  const natives = readdirSync(dstPlat).filter((n) => n.endsWith('.node'))
  if (natives.length === 0) fail(`${dstPlat} 里一个 .node 都没有 —— node-pty 装坏了`)
  const ptyMB = (cpSyncSize(PTY_DST) / 1024 / 1024).toFixed(2)
  log(`node-pty 就绪：${copied} 个文件 / ${ptyMB} MB（${natives.join(', ')}）`)
}

/** 目录递归字节数 —— 只用于打日志，不追求性能。 */
function cpSyncSize(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    total += entry.isDirectory() ? cpSyncSize(p) : statSync(p).size
  }
  return total
}

copyNodePty()

// 反证：bundle 里残留 `from "electron"` 的话，纯 Node 一跑就崩，
// 而且崩在渠道启动那一刻 —— 装机后才发现，最贵。
const bundleText = await (await import('node:fs/promises')).readFile(
  join(SIDECAR_RES, 'runtime.mjs'),
  'utf8'
)
if (bundleText.includes('from "electron"')) {
  fail('sidecar bundle 里残留 `from "electron"` —— electron-shim 没生效，装到没 electron 的机器上必崩')
}

// 反证 2（T-221）：bundle 里除 node-pty 外不许有裸模块 import。
//
// 2026-11-10 实测的教训：`build-sidecar.mjs` 原先把**所有**第三方包标 external，
// 装机包只带 runtime.mjs + node.exe ⇒ 真机上第一行 import 就 ERR_MODULE_NOT_FOUND，
// 渠道/终端/MCP 全废。开发机测不出来，因为 cwd 在仓库根能解析 node_modules。
// 所以这条检查必须放在**打包时**，且只放行 node-pty。
const BUILTINS = new Set(builtinModules)
const bareImports = [
  ...new Set(
    [...bundleText.matchAll(/^\s*import\s+[^'"]*from\s+['"]([^'".][^'"]*)['"]/gm)].map(
      (m) => m[1]
    )
  )
].filter((spec) => !spec.startsWith('node:') && !BUILTINS.has(spec))
const illegal = bareImports.filter((spec) => spec !== 'node-pty' && !spec.startsWith('node-pty/'))
if (illegal.length) {
  fail(
    `sidecar bundle 里还有未随包发布的裸模块依赖：${illegal.join(', ')}\n` +
      '  装机版没有 node_modules，这些 import 会 ERR_MODULE_NOT_FOUND。\n' +
      `  要么在 build-sidecar.mjs 里把它们打进 bundle，要么在 build-tauri.mjs 里补拷贝。`
  )
}
log(`sidecar 裸模块自检通过（外部依赖只有：${bareImports.join(', ') || '无'}）`)

// 换壳前这段是 `tauri-plugin-updater` 的 minisign 私钥逻辑：找私钥 → tauri CLI
// 产 `.sig` + `latest.json`。刀 4 之后整条链改读 `latest.yml`
// （`scripts/lib/latest-manifest.mjs` 产、`src/tauri/src/updater/manifest.rs` 读），
// `bundle.createUpdaterArtifacts` 也从 `tauri.conf.json` 删掉了 ——
// 于是「私钥在但没给口令 ⇒ CLI 交互式打印 Password: 原地死等」（T-240）这个
// 坑连触发条件都不存在了。

// ── --nsis-only：跳过 cargo，直接重打安装器（T-324）────────────────────
//
// 为什么值得单独做一条路径：改 NSIS 模板一行（T-323 收高度、T-326 去边框这种）
// 走完整 `--bundle` 要等 cargo 链路 6m49s，其中 6 分半跟安装器毫无关系。
//
// 为什么不自己拼一条 `makensis` 短命令而要走这个脚本：手工跑 makensis 的产物落在
// `target/release/nsis/x64/nsis-output.exe`，**归集逻辑收不到** ⇒ `release/` 里是
// 上一版，用户装到旧的还以为是新改的。所以这里必须把产物按 bundler 的形状
// 落到 `bundle/nsis/<productName>_<version>_<arch>-setup.exe`，让下面那段归集原样复用。
function buildNsisOnly() {
  const nsisWorkDir = join(CARGO_TARGET_DIR, 'release', 'nsis', 'x64')
  const generatedNsi = join(nsisWorkDir, 'installer.nsi')
  const simpChinese = join(nsisWorkDir, 'SimpChinese.nsh')

  // 这两样都是**上一次完整 bundle 的产物**（tauri 生成的语言文件等）。
  // 缺了说明从没跑过完整构建，直接说清楚，别让 makensis 报谜语错。
  if (!existsSync(generatedNsi) || !existsSync(simpChinese)) {
    fail(
      `--nsis-only 需要上一次完整构建留下的工作目录：${nsisWorkDir}\n` +
        '  缺 installer.nsi 或 SimpChinese.nsh。先跑一次 `npm run build:tauri:bundle`。'
    )
  }

  // 模板以仓库为准渲染进工作目录：--nsis-only 的价值就在「改完模板立刻看到效果」，
  // 用 target 里那份旧的等于什么都没改。
  //
  // T-547：仓库里那份是**真模板**（含 {{#each resources}} 之类的占位），不能直接拷给
  // makensis —— 它不认识 handlebars，会报 `Invalid command: {{#each`。走 --bundle 时
  // 由 tauri-cli 自己渲染；这条路径绕过了 tauri，所以由我们的渲染器补上同一份上下文。
  const conf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
  writeFileSync(
    generatedNsi,
    // 打上缝：这个文件从此是**我们**渲染的，不再是 tauri 的产物。
    // check-nsis-template.mjs 靠它区分「跳过了跳过的跨实现对账」与「真的比过」。
    `${RENDER_MARKER}\n${renderNsisFromDisk({
      templatePath: join(TAURI_DIR, 'nsis', 'installer.nsi'),
      tauriDir: TAURI_DIR,
      cargoTargetDir: CARGO_TARGET_DIR,
      conf,
      localAppData: process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    })}`,
    'utf8'
  )

  // 上一次的产物占着输出路径 ⇒ `os error 32`（T-324 的成因之一）。
  // 不静默续跑：占着就是占着，让兄弟去关掉那个安装器窗口。
  const rawOutput = join(nsisWorkDir, 'nsis-output.exe')
  if (existsSync(rawOutput)) {
    try {
      rmSync(rawOutput)
    } catch {
      fail(
        `${rawOutput} 被占用，删不掉（多半是上一次的安装器窗口还开着）。\n` +
          '  关掉它再重试 —— 本脚本不替你杀进程（T-267）。'
      )
    }
  }

  const makensis = join(
    process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    'tauri',
    'NSIS',
    'makensis.exe'
  )
  if (!existsSync(makensis)) {
    fail(`找不到 makensis：${makensis}\n  先跑一次 \`npx tauri build\` 让它下载 NSIS 工具链。`)
  }

  run(makensis, ['/V2', '/INPUTCHARSET', 'UTF8', 'installer.nsi'], { cwd: nsisWorkDir })

  if (!existsSync(rawOutput)) fail(`makensis 声称成功但没产出 ${rawOutput}`)

  // 落到归集认的位置与命名（deliveryInstallerName 负责再改成发行名）。
  const bundleNsisDir = join(CARGO_TARGET_DIR, 'release', 'bundle', 'nsis')
  mkdirSync(bundleNsisDir, { recursive: true })
  const staged = join(bundleNsisDir, `${conf.productName}_${conf.version}_x64-setup.exe`)
  copyFileSync(rawOutput, staged)
  log(`安装器已重打：${staged}`)
}

// ── 步骤 3 + 4：前端 + tauri build ────────────────────────────────────
// beforeBuildCommand 会调 build:frontend:tauri，所以这里不重复编前端。
if (wantNsisOnly) {
  // T-337：`--nsis-only` 的名字容易被读成「只出安装包」，实际是「**只重打安装器**」——
  // 它跳过前端与 cargo，复用上一次的 exe 与 dist-renderer。2026-11-16 就这么出过一次包：
  // 版本号升到 2.0.1，装进去的却是 11-13 的二进制和 11-13 的前端，左侧面板还显示旧版本号。
  // 改一行 NSIS 模板时它是对的（省 6 分半），但**源码或版本号改了就必须走 --bundle**。
  log('⚠️  --nsis-only：只重封安装器，不重建前端与 Rust。')
  log('    本次产物**不含任何源码改动**。改了代码或版本号请改跑 npm run build:tauri:bundle。')
}
log(
  wantNsisOnly
    ? '步骤 3-4/4：--nsis-only 直接重打安装器（跳过前端与 cargo）'
    : `步骤 3-4/4：tauri build${wantBundle ? '（含 NSIS 安装器）' : '（仅 exe）'}`
)

// NSIS 的 include 必须在 tauri 调 makensis **之前**落位。之前 installNsisIncludes
// 只定义、从没被调用过 —— 典型的「写了但没人跑」，于是 T-301 那条 include 落位
// 一直靠本机手工拷贝撑着（T-310 接上）。
if (wantBundle) {
  installNsisIncludes()
}

// ⚠️ 顺序有讲究（T-240）：`--` 之后是**原样转发给 cargo** 的参数，tauri CLI 不解析。
// 所以 `--no-bundle` / `--config` 必须排在 `--` **前面**，否则 CLI 会把
// `--config {bundle:{…}}` 当成 cargo 参数，回你一句
// `failed to parse value from --config argument as a dotted key expression`，
// 整个构建直接失败。2026-11-10 实测撞到：这一条让「不带签名」路径从来没跑通过。
const tauriArgs = ['tauri', 'build']
if (!wantBundle) tauriArgs.push('--no-bundle')
// `--features custom-protocol` 必须在 `--` 之后，它本来就是要交给 cargo 的。
tauriArgs.push('--', '--features', 'custom-protocol')

if (wantNsisOnly) {
  // 不碰 cargo：exe/sidecar/worker 全部复用上一次的产物，
  // 只把安装器按仓库里的 NSIS 模板重打一遍。
  buildNsisOnly()
} else {
  run('npx', tauriArgs, { cwd: TAURI_DIR })
}

// ── 步骤 4b：安装器一律用**本仓渲染器**重打（2026-12-08）────────────────
//
// 为什么 --bundle 也要重打一次：tauri-cli 用**真 Handlebars** 渲染 installer.nsi，
// 而 Handlebars 把 `\{{` 当作「转义一个 mustache」。模板里那句
//     CreateDirectory "$INSTDIR\{{this}}"
// 于是被渲染成
//     CreateDirectory "$INSTDIR{{this}}"
// —— 反斜杠被吃掉、`{{this}}` 留成字面量。**51 个资源全被装进 `$INSTDIR{{this}}\`**，
// 安装根目录下只剩 exe 和 uninstall.exe。用户看到的是：装好了、有桌面图标、
// 双击毫无反应。（2.0.17 / 2.0.18 都是这个包，2.0.18 线上已下架重发。）
//
// 本仓的 render-nsis-template.mjs 是**朴素扫描**，不认反斜杠转义，输出是对的。
// 所以正确做法不是改编排去迎合 Handlebars，而是让两条构建路径共用同一个渲染器：
// `--nsis-only` 本来就走它，这里让 `--bundle` 也对齐。
//
// 代价是 makensis 多跑一遍（几秒，复用 cargo/前端的成品），换来「两种构建不可能分叉」。
if (wantBundle && !wantNsisOnly) {
  log('步骤 4b：用本仓渲染器重打安装器（绕开 tauri-cli 的 Handlebars 转义）')
  buildNsisOnly()
}

// ── 结果核对 ──────────────────────────────────────────────────────────
const exePath = join(CARGO_TARGET_DIR, 'release', 'wishful-claw.exe')
if (!existsSync(exePath)) fail(`构建声称成功但没找到 exe：${exePath}`)
const exeMB = statSync(exePath).size / 1024 / 1024
log(`exe：${exePath}  ${exeMB.toFixed(2)} MB`)

// 装机版必须带着 sidecar：缺了它渠道只能配置不能启动，而界面上看不出区别。
//
// T-535：清单里**只有 runtime.mjs**。`node.exe` 自 T-526 起就按需下载（落在
// `<数据目录>/runtime/node/<版本>/`），装机包里**没有**它 —— 这张门禁原先还写着
// node.exe，等于「要求一个被同一脚本主动删掉的文件存在」，出包必然 exit 1，
// 而报错文案还把人往 `bundle.resources` 上引，照它去加映射会把 87 MB 解释器背回来。
const exeDir = dirname(exePath)
for (const name of ['runtime.mjs']) {
  const shipped = join(exeDir, 'sidecar', name)
  if (!existsSync(shipped)) {
    fail(
      `exe 旁边没有 sidecar/${name}（期望 ${shipped}）。\n` +
        '  sidecar 由 scripts/build-sidecar.mjs 产出；检查它这次是否真的跑过，' +
        '以及 tauri.conf.json 的 bundle.resources 里 sidecar 那两条映射还在不在。\n' +
        '  注意：node.exe 不在这张清单里（按需下载，T-526）—— 别再把它加回 tauri.conf。'
    )
  }
}
// T-221：node-pty 的原生载荷也必须随包落位，否则装机版一开终端就崩
const ptyShipped = join(exeDir, 'sidecar', 'node_modules', 'node-pty', PTY_PLATFORM)
if (!existsSync(join(ptyShipped, 'pty.node')) && !existsSync(join(ptyShipped, 'conpty.node'))) {
  fail(
    `exe 旁边没有 sidecar/node_modules/node-pty/${PTY_PLATFORM}/*.node（期望 ${ptyShipped}）。\n` +
      '  检查 src/tauri/tauri.conf.json 的 bundle.resources 是否含 node-pty 目录映射。'
  )
}
log('sidecar 已随 exe 落位（含 node-pty 原生载荷）')

// ── 归集成品到 release/ ───────────────────────────────────────────────
//
// release/ 不做「只放个 exe」的半成品目录 —— 那会让人以为能直接跑，实际缺
// worker / sidecar / es 就一开就废。整棵运行时目录一起过去，`release/` 才真是
// 「能直接双击运行的那份」，`verify-packaged.mjs` 也能直接以它为源做真机验证。
mkdirSync(RELEASE_DIR, { recursive: true })

// T-531：`target/release/sidecar` 是 tauri 把 `bundle.resources` **逐次覆盖写**进去的目录，
// **从不清理** —— 上一版留在里面的 `node.exe` 会跟着整棵拷进免装树，而安装包里并没有它
// （那样 setup 不可能是 15.8 MB）。T-526 刀 1 承诺的「不再随包」必须在归集前落实一次，
// 否则 `release/sidecar/node.exe` 永远躺着一份 87 MB 解释器。
// 删在归集前而不是 :305 附近：:305 跑在 tauri build 之前，那时这个目录还是上一版的。
// T-535：这里同时是「node.exe 不该随包」唯一的落点。真被拷进来了就说一声再清掉，
// 不 fail —— 那是上一版留下的孤儿，不是本次构建的缺陷（T-531 已定「删掉继续」）。
if (existsSync(join(exeDir, 'sidecar', 'node.exe'))) {
  log('清掉 sidecar/node.exe 孤儿：解释器按需下载，不随包（T-526 / T-535）')
}
rmSync(join(exeDir, 'sidecar', 'node.exe'), { force: true })

const RUNTIME_ARTIFACTS = ['wishful-claw.exe', 'worker', 'sidecar', 'es']
for (const name of RUNTIME_ARTIFACTS) {
  const src = join(exeDir, name)
  if (!existsSync(src)) {
    // es/ 是可选的（内置 Everything 命令行，缺了只是那个功能没有）
    if (name === 'es') continue
    fail(`target 里缺 ${name}（期望 ${src}）—— 打包不完整，拒绝产出半成品。`)
  }
  collect(src, name)
}

if (wantBundle) {
  const nsisDir = join(CARGO_TARGET_DIR, 'release', 'bundle', 'nsis')
  if (!existsSync(nsisDir)) {
    fail(`--bundle 指定了但没找到安装器目录：${nsisDir}`)
  }

  // ── 只认「本次 productName + version」那一个（T-295）──────────────────
  //
  // `bundle/nsis/` 里的旧产物 **Tauri 从不清理**：改过 productName 或版本号之后，
  // 目录里会同时躺着历史包。照单全收就又回到老毛病 —— `release/` 里出现一个
  // 「名字很像、内容却是上一版」的安装包，用户装错。
  //
  // 实测（2026-11-12）：改名前那次留下的 `Wishful Claw_1.0.6_x64-setup.exe` 一直在，
  // 归集时会被一起拷走并改名成 `Wishful Claw-1.0.6-x64-setup.exe`，于是「不是本次
  // 产物」这条清理判据自己也失效了 —— 它在名单里。所以判据必须收在**归集入口**。
  const bundleConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
  const expectedPrefix = `${bundleConf.productName}_${bundleConf.version}_`
  const allInstallers = readdirSync(nsisDir).filter((name) => name.toLowerCase().endsWith('.exe'))
  const installers = allInstallers.filter((name) => name.startsWith(expectedPrefix))

  if (installers.length === 0) {
    // 硬失败，不 fallback 到「全量收」—— 静默兜底正是上面这个坑的成因。
    fail(
      `安装器目录里没有匹配 \`${expectedPrefix}\` 的 .exe：${nsisDir}\n` +
        `  目录里现有：${allInstallers.join('、') || '（空）'}\n` +
        '  Tauri 的产物名模板是 <productName>_<version>_<arch>-setup.exe；' +
        '若上游改了规则，要同步改 build-tauri.mjs 这段与 deliveryInstallerName()。'
    )
  }

  // latest.yml 只有一个 `files` 位。多架构是另一个需求（要按 arch 分支出多份清单），
  // 不是「多写几条」能解决的 —— 现在只出 x64，多了就明确失败。
  if (installers.length > 1) {
    fail(
      `bundle 产出了多个安装器：${installers.join('、')}\n` +
        '  latest.yml 只支持单平台条目，壳侧的解析器也只取第一条。'
    )
  }

  // ── 发版清单（S-362 / S-364）────────────────────────────────────────
  //
  // 每次 `--bundle` 都产，没有任何签名前置条件 —— 这是刀 4 换掉 minisign 之后
  // 最直接的好处：本地打包不再可能因为「私钥在但没给口令」卡在交互式提示上（T-240）。
  //
  // `url` 写**发行后的文件名**（与 `release/` 里那一份同形），客户端按
  // 「清单所在目录 + 文件名」拼下载地址，所以官网只要把 `latest.yml` 与安装包
  // 放进同一个目录就成立。
  const version = bundleConf.version
  const installer = installers[0]
  const installerName = deliveryInstallerName(installer)
  const digest = await installerDigest(join(nsisDir, installer))

  const notesSource = join(REPO, 'release-notes', `${version}.md`)
  let notesName
  if (existsSync(notesSource)) {
    notesName = `release-notes-${version}.md`
    copyFileSync(notesSource, join(nsisDir, notesName))
    log(`更新说明：${notesSource}`)
  } else {
    log(`没有 release-notes/${version}.md，本次清单不带更新说明`)
  }

  const manifestPath = join(nsisDir, 'latest.yml')
  writeFileSync(
    manifestPath,
    renderLatestManifest({
      version,
      url: installerName,
      sha512: digest.sha512,
      size: digest.size,
      releaseNotesFile: notesName
    }),
    'utf8'
  )
  log(`发版清单：${manifestPath}（${version}，${digest.size} 字节）`)

  // 安装器本体 + 更新说明 + 清单一起归集：只拷 .exe 会留下一个
  // 「清单指向的包不在本地」的目录，官网同步时会静默漏文件。
  const deliveredInstallers = []
  for (const name of installers) {
    const delivered = deliveryInstallerName(name)
    collect(join(nsisDir, name), delivered)
    deliveredInstallers.push(delivered)
  }
  if (notesName) collect(join(nsisDir, notesName), notesName)
  collect(manifestPath, 'latest.yml')

  // ── 差分块表（S-364，刀 8）────────────────────────────────────────
  //
  // 产在安装器旁边：`<setup>.exe.blockmap`。客户端拿**已安装版本的原包**重算块，
  // 只请求缺的那些，升级包从 37 MB 降到几 MB（实测：改 16 KiB 能复用 70% 以上）。
  //
  // 为什么每次都产：块表是对「下一个版本」的投资。不产的那一版，用户从它升级时
  // 只能走全量——而且**当时不会有人发现**，因为降级是静默的。
  const blockMapName = `${installerName}.blockmap`
  const blockMapPath = join(nsisDir, blockMapName)
  const blockMapBytes = renderBlockMap(readFileSync(join(nsisDir, installer)), installerName)
  writeFileSync(blockMapPath, blockMapBytes)
  log(`差分块表：${blockMapName}（${blockMapBytes.length} 字节）`)
  collect(blockMapPath, blockMapName)

  // 清掉 release/ 里不属于本次构建的安装包（T-295）。
  //
  // 起因：改 `productName` 后 `release/` 里新旧两个包并存（`Wishful Claw_1.0.6...` 和
  // `WishfulClaw_1.0.6...`），**用户装了错的那个**。根子是 `bundle/nsis/` 里上一次的产物
  // Tauri 不清理，上面的 readdirSync 照单全拷，只增不减。
  //
  // 只删 `*-setup.exe` 和它的 `.sig` / `.blockmap`：那是纯产物，删了零风险。不碰
  // `wishful-claw.exe` / `worker/` / `sidecar/` / `es/` —— 那些是覆盖写，天然幂等，
  // 而且用户可能正开着。
  //
  // `.blockmap` 从刀 8 起是**正式产物**（差分更新的输入）。所以它必须进白名单 ——
  // 清理判据只认 `deliveredInstallers`（.exe 名单），块表不在此列就会被刚写出来的
  // 那一份自己删掉。2026-11-28 实测撞到：日志是「清理旧产物：…-setup.exe.blockmap」，
  // 而 `release/` 里最终没有块表，客户端于是永远静默退成全量。
  for (const f of readdirSync(RELEASE_DIR)) {
    if (!/[-_]setup\.exe(\.(sig|blockmap))?$/i.test(f)) continue
    if (deliveredInstallers.includes(f) || f === blockMapName) continue
    rmSync(join(RELEASE_DIR, f), { force: true })
    log(`清理旧产物：${f}`)
  }

  log(`安装器目录：${nsisDir}`)

  // ── 收尾：清掉 target 里的历史分叉（T-364）─────────────────────────────
  //
  // cargo 给每个编译单元一个 `<crate>-<hash>` 目录，hash 一变就多一份，而**旧的它不回收**。
  // 实测 2026-11-17：`debug/incremental` 19.6 GB，同一个 crate 存了 5 份、每份 ≈1.2 GB；
  // `bundle/nsis` 里 4 个旧安装包也没人删。
  //
  // 这里显式传 `--apply`（脚本默认 dry-run）。本次刚写的产物 mtime 最新，会被判为「留下」的
  // 那一份，删的只是历史分叉。
  //
  // 不用 `run()`：它带 `shell: true`，而 node 自身路径常带空格（Program Files），
  // 拼成命令行会被拆开。也没有把失败算成构建失败 —— 清理是附加价值，不该阻断发包。
  //
  // `--drop-incremental`：dev profile 已关增量编译（T-364-A），`incremental/` 里剩下的
  // 对 cargo 全是死数据（实测 2 GB，含退役 crate 的），整目录丢。
  if (!skipClean) {
    log('收拾 target 历史分叉（每 crate 只留最新一份；增量目录整丢）')
    const clean = spawnSync(
      process.execPath,
      [join(HERE, 'clean-cargo-junk.mjs'), '--apply', '--drop-incremental', '--target', CARGO_TARGET_DIR],
      { stdio: 'inherit' }
    )
    if (clean.status !== 0) {
      log('⚠️  清理历史分叉未完成（不影响本次产物）；可手动跑 `npm run clean:target` 查原因')
    }
  }
}

log(`产物已归集到 ${RELEASE_DIR}`)
for (const row of collected) log(`  ${row}`)

log('构建完成')
