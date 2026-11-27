/*
 * Tauri 壳的一键启动：一条命令把「C# worker + 前端 dev server + Rust 壳」全拉起来。
 *
 * 端口：**5273**（T-057，2026-11-05）。曾经与 electron-vite 共用 5173——
 * 「5173 有服务就复用」的本意是省一份 vite，但实际复用到的可能是**旧实现 /
 * 正式版**的前端服务：同一个 app，别的实例、别的数据目录，加载了它就等于
 * 渲染层连到了别人的 worker。端口分开后，本仓只复用自己 5273 上的服务。
 *   - 5273 上已经有东西在服务 → 直接复用（上次 dev:tauri 的 vite 还在）
 *   - 5273 空着 → 用 src/tauri/vite.renderer.config.mts 起一个
 *
 * 用法：
 *   node scripts/dev-tauri.mjs              构建 worker 后启动
 *   node scripts/dev-tauri.mjs --no-build   跳过 dotnet build（worker 没改时省 20 秒）
 *   node scripts/dev-tauri.mjs -- --hidden  把 --hidden 透传给壳（T-177 静默启动验证）
 *
 * 透传是**白名单**制：只放行 `SHELL_PASSTHROUGH_FLAGS` 里的开关。不开放任意参数，
 * 因为这条路径是唯一带消毒的入口（见 `sanitizeChildEnv`），随手塞参数进来等于
 * 绕开它去起一个「不知道哪个数据目录」的壳。
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const SHELL_DIR = join(REPO, 'src', 'tauri')
// T-057：与旧实现 5173 物理区分。覆盖口 WISHFUL_CLAW_DEV_PORT 保留，但默认不再是 5173。
const PORT = Number(process.env.WISHFUL_CLAW_DEV_PORT ?? 5273)
const DEV_URL = `http://127.0.0.1:${PORT}`

/**
 * T-091：worker 构建配置，**必须和壳实际加载的那一份一致**。
 *
 * 坑在这里：`worker.rs:resolve_worker_path` 自 T-031 起按 `["Release", "Debug"]` 顺序找，
 * 而本脚本原来只跑裸 `dotnet build`（默认 Debug）。于是只要 `bin/Release` 里留着一份
 * 旧产物，壳永远加载 Release，**开发时改的 C# 代码一次都没生效过**——表现为
 * 「改了没反应」「验证脚本测的是旧逻辑」。T-090 的 locator 修复就因此白验了两轮。
 *
 * 现在两边对齐到 Release（与壳的优先级一致），并显式通过 WISHFUL_CLAW_WORKER_PATH
 * 指定绝对路径，避免壳再去猜。想切 Debug 就 `WISHFUL_CLAW_WORKER_CONFIG=Debug`。
 */
const WORKER_CONFIG = process.env.WISHFUL_CLAW_WORKER_CONFIG ?? 'Release'

/** dotnet 不在 PATH 里是常态，先用绝对路径。 */
const DOTNET = [  'C:\\Program Files\\dotnet\\dotnet.exe',
  'C:\\Program Files (x86)\\dotnet\\dotnet.exe'
].find((p) => existsSync(p)) ?? 'dotnet'

const noBuild = process.argv.includes('--no-build')

/**
 * 允许透传给壳的开关白名单（T-177）。
 *
 * 只有 `--hidden` 一个：它是登录项写进注册表那条命令行的另一半，不打到壳上就没法
 * 验证「开机静默启动」这条链到底通没通。加新开关前先想清楚它会不会改变数据目录
 * 决策 —— 那正是本脚本消毒层要防的东西。
 */
const SHELL_PASSTHROUGH_FLAGS = new Set(['--hidden'])

/** 从 `--` 之后的参数里挑出白名单项；没有分隔符或全被过滤时返回空数组。 */
function shellArgs() {
  const sep = process.argv.indexOf('--')
  if (sep < 0) return []
  return process.argv.slice(sep + 1).filter((a) => SHELL_PASSTHROUGH_FLAGS.has(a))
}

/**
 * T-051：**清掉宿主进程继承来的生产数据目录**，再交给壳。
 *
 * 这是本次加固的核心一环，必须落在启动脚本上而不是壳里：
 *
 *   从正在运行的正式版 Wishful Claw 派生出来的终端 ⇒ `process.env` 里带着
 *   `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw` 和
 *   `WISHFULCLAW_PROJECT_DIR=.wishful-claw`。这份环境会原样继承给 cargo → 壳 → worker。
 *   壳侧虽有 T-044 的覆盖 + T-051 的守卫，但**任何一个环节被绕过（比如直接
 *   `cargo run`、跑单个回归 exe、起一次性探针）就立刻穿**。
 *
 *   所以入口统一在这里消毒：凡是「从正式实例派生」的痕迹，一律显式改写成 dev 值。
 *   壳里那层覆盖留着 —— 纵深防御，但第一道闸必须在这里，因为这里是唯一
 *   「知道这次是有意的开发启动」的地方。
 *
 * 注意不要整个删掉：`WISHFUL_CLAW_DEV_DATA_DIR` 是有意的覆盖口，
 * 用户设了就等于明确表态，保留。
 */
function sanitizeChildEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  // 生产数据目录名一旦出现就是继承来的，无条件改写（dev 侧自己有 DEV_DATA_DIR_NAME 兜底）
  delete env.WISHFULCLAW_DATA_DIR
  delete env.WISHFULCLAW_PROJECT_DIR
  delete env.WISHFULCLAW_ALLOW_SHARED_DATA_DIR
  // 身份显式声明：壳和它派生的 worker 都按 dev 处理
  env.WISHFULCLAW_INSTANCE_KIND = 'dev'
  return env
}

/** 启动前的自检：宿主环境里有没有「指向生产库」的痕迹，有就明说一句。 */
function warnInheritedProductionEnv() {
  const inherited = process.env.WISHFULCLAW_DATA_DIR
  if (!inherited) return
  const leaf = inherited.replace(/[\\/]+$/, '').split(/[\\/]+/).pop()
  if (leaf !== '.wishful-claw') return
  log(
    `检测到继承自宿主实例的生产数据目录（${inherited}），已丢弃；` +
      `本次仍用隔离目录 .wishful-claw-dev`
  )
}

let viteProc = null
let shellProc = null
/** 启动前控制台的代码页（`useUtf8Console` 的返回值），退出时还原。null = 无需还原。 */
let restoreCodepage = null
/** T-379：本次收尾是谁触发的。写进日志，下次出事不用再猜。 */
let shutdownReason = '未标注'

/**
 * dev 壳的数据目录。与壳侧 `DEV_DATA_DIR_NAME` 同一份口径，
 * 覆盖口 `WISHFUL_CLAW_DEV_DATA_DIR` 也共享。
 */
const DEV_DATA_DIR =
  process.env.WISHFUL_CLAW_DEV_DATA_DIR ?? join(homedir(), '.wishful-claw-dev')

/** 本地日期（不能直接用 `toISOString`：它按 UTC 切日，东八区会归到前一天）。 */
function localDay() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

let logFilePath = null
function logFilePathOnce() {
  if (!logFilePath) {
    logFilePath = join(DEV_DATA_DIR, 'logs', `dev-tauri-${localDay()}.log`)
  }
  return logFilePath
}

function log(msg) {
  const line = `[dev:tauri] ${msg}\n`
  process.stdout.write(line)
  // T-379：同时落一份到 dev 数据目录。
  //
  // 这条链出事时的现场是「终端里日志干净截断」—— node 被连坐杀掉的那一刻，
  // stdout 随之消失，谁都来不及看。而且这个脚本自己的话（谁关的服务、退出码多少）
  // 在壳的日志里根本不存在，不去落盘就等于没发生过。
  try {
    const target = logFilePathOnce()
    mkdirSync(dirname(target), { recursive: true })
    appendFileSync(target, `${new Date().toISOString()} ${line}`, 'utf8')
  } catch {
    // 落盘失败不能反过来打断启动：控制台那一份已经出来了。
  }
}

/** 壳的互斥锁：`<数据目录>/shell.lock`，内容是 `pid=<n> started=<epoch秒>`。 */
function shellLockPath() {
  return join(DEV_DATA_DIR, 'shell.lock')
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程存在但没权限探它；那也是「活着」。
    return error?.code === 'EPERM'
  }
}

/**
 * T-379：清掉上一条命留下的孤儿 `shell.lock`。
 *
 * ## 为什么必须清
 *
 * 锁是壳启动时写的、正常退出时自己删的。被 `taskkill /F` 摘掉的壳**来不及删**，
 * 于是下一次启动直接扑到「数据目录已被另一个壳实例占用」—— 而那个实例根本不存在。
 * 用户已经撞过多次，现场看起来像「dev 根本启不了」。
 *
 * ## 为什么以 pid 探活为判据，而不是无脑删
 *
 * 无脑删会把**真正在跑的那个实例**的锁拆了，两个壳共写一个 index.db —— 正是
 * 这把锁要防的事。pid 还在就保留，只管确实死透的那些。
 */
function clearStaleShellLock(why) {
  const lockPath = shellLockPath()
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return false
  }
  const pid = Number(raw.match(/pid\s*=\s*(\d+)/)?.[1] ?? NaN)
  if (Number.isFinite(pid) && isPidAlive(pid)) {
    log(`保留 ${lockPath}：壳 pid=${pid} 还在跑（${why}）`)
    return false
  }
  try {
    unlinkSync(lockPath)
    log(`清掉孤儿 shell.lock（pid=${Number.isFinite(pid) ? pid : '未知'} 已不在，${why}）`)
    return true
  } catch (error) {
    log(`清 shell.lock 失败：${error.message}`)
    return false
  }
}

async function isAlive(url) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    const res = await fetch(url, { signal: controller.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isAlive(url)) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`${label} 在 ${timeoutMs / 1000}s 内没起来：${url}`)
}

function killTree(pid) {
  // Windows 上 vite 会再派生子进程，只 kill 父进程会留孤儿
  spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
}

/**
 * 把控制台代码页切到 UTF-8（65001），退出时还原。
 *
 * ## 为什么必须有这一段
 *
 * C# worker 和 Rust 壳都往 stdout 打 **UTF-8**（.NET 的 `Console.Out` 默认 UTF-8，
 * Rust 的 `println!` 也是）。但 Windows 简体中文控制台默认代码页是 **936 (GBK)**，
 * 字节流按 GBK 解释 ⇒ 所有中文变成 `锟斤拷` 一类的乱码，**每一行 worker 日志都读不了**。
 *
 * 日志文件本身是好的（`~/.wishful-claw-dev/logs/*.log` 里正常），
 * 所以这个问题的坑在于：**看上去是程序在吐乱码，实际是终端解码错了**。
 * 不去查 `chcp` 就会去 C# 里翻编码设置，翻一天也找不到。
 *
 * ## 为什么在这里做而不是让用户手动 `chcp 65001`
 *
 * 用户原话：「不能老是认错又犯错，我需要是直接通过脚本或者其它去限制」。
 * 手动 `chcp` 只对当前那个窗口有效，换一个终端 / 重启就没了；
 * 写进启动脚本，**`npm run dev:tauri` 这一条命令永远是好的**。
 *
 * 只在**有控制台**时切（`stdio: 'inherit'` 才有意义）；重定向到文件时不存在这个问题。
 * `chcp` 对非 Windows 是空操作。
 */
function useUtf8Console() {
  if (process.platform !== 'win32') return null
  const probe = spawnSync('cmd', ['/c', 'chcp'], { encoding: 'utf8', windowsHide: true })
  const previous = (probe.stdout || '').match(/(\d+)/)?.[1] ?? null
  if (previous === '65001') return null
  // 只影响本进程及其子进程继承的控制台，不改系统设置、不改注册表。
  spawnSync('cmd', ['/c', 'chcp 65001'], { stdio: 'ignore', windowsHide: true })
  return previous
}

function restoreConsole(previous) {
  if (!previous || process.platform !== 'win32') return
  spawnSync('cmd', ['/c', `chcp ${previous}`], { stdio: 'ignore', windowsHide: true })
}

function shutdown(code) {
  // T-379：先把「谁触发的、退出码是多少」写进日志。
  // 日志截断时最缺的就是这一行 —— 事后只能对着一条干净的尾巴猜。
  log(`收尾：${shutdownReason}（退出码 ${code ?? 0}）`)

  // T-058：壳也要跟着终端一起走。cargo 经 `shell: true` 启动，Ctrl+C / 终端关闭
  // 只能打断 node 与 shell 包装层，壳（wishful-claw.exe）和它派生的 worker 会成为
  // 孤儿 —— 而 T-054 之后壳永不自行退出（点 X 藏托盘、退出只在托盘菜单），孤儿
  // 就永远活着。这里对壳做与 vite 相同的进程树清理。
  if (viteProc && viteProc.pid) {
    log('关闭本次启动的前端服务')
    killTree(viteProc.pid)
    viteProc = null
  }
  if (shellProc && shellProc.pid) {
    log('关闭本次启动的 Tauri 壳（进程树，含 worker）')
    killTree(shellProc.pid)
    shellProc = null
  }
  // T-379：壳被杀之后锁会留下（它是壳写、壳删的；被 /F 掉的来不及删）。
  // 这里现清一次，下一次启动就不会白白扑一个「数据目录被占用」。
  clearStaleShellLock('收尾')
  // 还原代码页放在最后：前面那些 log 还要靠 UTF-8 才读得出来。
  restoreConsole(restoreCodepage)
  process.exit(code ?? 0)
}

process.on('SIGINT', () => {
  shutdownReason = '收到 SIGINT（Ctrl+C / 终端面板关闭）'
  shutdown(0)
})
process.on('SIGTERM', () => {
  shutdownReason = '收到 SIGTERM'
  shutdown(0)
})

async function main() {
  // 0. 控制台编码。**必须最先做** —— 后面每一步都会打中文，
  //    晚一步就有一批日志以乱码进终端（用户看到的那一屏就是）。
  restoreCodepage = useUtf8Console()

  // T-379：上次被强杀留下的锁，这里先清掉，不让人工去摸 `~/.wishful-claw-dev`。
  clearStaleShellLock('启动前检查')

  // ── 1. worker ──
  const workerExe = join(
    REPO, 'src', 'runtime', 'WishfulClaw.Worker', 'bin', WORKER_CONFIG, 'net11.0', 'wishful-claw-worker.exe'
  )
  if (noBuild) {
    log(`跳过 dotnet build（--no-build），worker 用：${workerExe}`)
  } else {
    log(`构建 C# worker（-c ${WORKER_CONFIG}）：${DOTNET} build src/runtime/WishfulClaw.sln`)
    const build = spawnSync(
      DOTNET,
      ['build', join(REPO, 'src', 'runtime', 'WishfulClaw.sln'), '-c', WORKER_CONFIG, '-v', 'quiet', '--nologo'],
      // T-051：编译也走消毒后的环境 —— MSBuild 会跑目标、目标会起 C# 进程
      { cwd: REPO, stdio: 'inherit', env: sanitizeChildEnv() }
    )
    if (build.status !== 0) {
      // 最常见的原因不是代码错，而是上一轮的 worker 还挂在那个 exe 上（Windows 文件锁）。
      throw new Error(
        `worker 构建失败（exit ${build.status}）。若报 MSB3021/MSB3027 之类的文件占用，` +
          `先关掉还在跑的 wishful-claw 实例再重试。`
      )
    }
  }
  if (!existsSync(workerExe)) {
    throw new Error(`找不到 worker 可执行文件：${workerExe}（构建配置 ${WORKER_CONFIG}）`)
  }

  // ── 1b. sidecar 运行时（T-157）──
  //
  // 壳找的是**构建产物** `src/sidecar/dist/runtime.mjs`，不是源码。不重打的话，
  // 改了 `src/sidecar/*.mjs` 或 `src/host/channels/**` 都不会生效，跑的还是旧 bundle ——
  // 症状是「代码明明改了，行为没变，日志里连新方法都没注册」，极难自查。
  // 打一次约 40ms，不值得省。
  if (noBuild) {
    log('跳过 sidecar 构建（--no-build）—— 确认 dist/runtime.mjs 是最新的')
  } else {
    log('构建 sidecar 运行时（src/sidecar/dist/runtime.mjs）')
    const sidecarBuild = spawnSync(
      process.execPath,
      [join(REPO, 'scripts', 'build-sidecar.mjs')],
      { cwd: REPO, stdio: 'inherit', env: sanitizeChildEnv() }
    )
    if (sidecarBuild.status !== 0) {
      throw new Error(`sidecar 构建失败（exit ${sidecarBuild.status}）`)
    }
  }

  // ── 2. 前端服务：有就复用，没有才起 ──
  if (await isAlive(DEV_URL)) {
    log(`复用 ${DEV_URL} 上已有的前端服务`)
  } else {
    log(`启动前端服务 ${DEV_URL}`)
    viteProc = spawn(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['vite', '--config', join(SHELL_DIR, 'vite.renderer.config.mts')],
      {
        cwd: REPO,
        stdio: 'inherit',
        env: sanitizeChildEnv({ WISHFUL_CLAW_DEV_PORT: String(PORT) }),
        shell: process.platform === 'win32'
      }
    )
    viteProc.on('exit', (code) => {
      if (viteProc) {
        shutdownReason = `前端服务自己退出了（退出码 ${code}）`
        log(`前端服务退出（${code}），一并收尾`)
        viteProc = null
        shutdown(code ?? 1)
      }
    })
    await waitFor(DEV_URL, 90_000, '前端服务')
    log('前端服务就绪')
  }

  // ── 3. Rust 壳 ──
  // WISHFUL_CLAW_DEV_URL 让 main.rs 用这个地址，而不依赖 tauri.conf.json 的 devUrl
  // T-060v4：固定开 CDP（9334，与旧实现 9333 区分），验证脚本（curve-scroll.cjs 等）
  // 依赖它。想关掉显式设 WISHFUL_CLAW_CDP_PORT 为空串。
  const cdpPort = process.env.WISHFUL_CLAW_CDP_PORT !== undefined
    ? process.env.WISHFUL_CLAW_CDP_PORT
    : '9334'
  const passthrough = shellArgs()
  log(`启动 Tauri 壳（debug = dev 模式，数据目录 .wishful-claw-dev，CDP=${cdpPort || 'off'}${passthrough.length ? '，壳参数 ' + passthrough.join(' ') : ''}）`)
  const shell = spawn('cargo', ['run', ...(passthrough.length ? ['--', ...passthrough] : [])], {
    cwd: SHELL_DIR,
    stdio: 'inherit',
    env: sanitizeChildEnv({
      WISHFUL_CLAW_DEV_URL: DEV_URL,
      WISHFUL_CLAW_CDP_PORT: cdpPort,
      // T-091：显式钉死 worker 路径，不再依赖 worker.rs 的 Release/Debug 探测顺序。
      WISHFUL_CLAW_WORKER_PATH: workerExe
    }),
    shell: process.platform === 'win32'
  })
  shellProc = shell

  shell.on('exit', (code) => {
    // 正常退出（用户从托盘退出 / 壳崩溃）时把引用清掉，避免 shutdown 再去杀一个已死的 PID
    //（PID 复用风险低但存在；taskkill 对死进程只是报错，无害，这里以清引用为主）。
    if (shellProc === shell) shellProc = null
    shutdownReason = `壳自己退出了（退出码 ${code}）`
    log(`壳退出（${code}）`)
    shutdown(code ?? 0)
  })
}

main().catch((err) => {
  shutdownReason = `启动失败：${err.message}`
  process.stderr.write(`[dev:tauri] ${err.message}\n`)
  shutdown(1)
})
