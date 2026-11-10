/*
 * 打包版真机验证 —— 唯一入口（T-203）。
 *
 * 为什么不能直接跑 release 目录下的 exe
 * ------------------------------------
 * worker 侧 `WishfulClawDataDir` 有一条源码树判据：从程序集目录上溯 12 层找
 * `src/runtime/WishfulClaw.sln`，找到就把身份从 prod 降成 dev，并把
 * `~/.wishful-work` 改写成 `~/.wishful-work-dev`。
 *
 * release 产物在 `.wishful-claw/build-check/release/` 里 —— 正好在源码树内，
 * 于是打包版和 dev 壳**共用同一个库**。后果：
 *   ① 验证结论不可信：测出来的不是装机后的路径
 *   ② 两个 worker 同写一个 SQLite，锁竞争 + 状态互相污染
 *
 * 那个降级本身是对的（源码树里跑出来的不可能是发布版），所以解法不是改判据，
 * 是**把产物拷到源码树外再跑**。装机后的安装目录同样在源码树外，路径一致。
 *
 * 为什么做成脚本而不是写进文档
 * --------------------------
 * 「记得别在源码树里验」是靠人记的规程，本项目已经因此吃过一次亏
 * （T-052 的三层防护就是为「不能靠人的行为」建的）。规程会忘，脚本不会。
 *
 * 用法
 * ----
 *   node scripts/verify-packaged.mjs              拷出 + 启动 + 跑 core 组 + 收工
 *   node scripts/verify-packaged.mjs --full       再加写入组（装 Skill / 定时任务 / 六链）
 *   node scripts/verify-packaged.mjs --only mcp-live,cron-roundtrip   只跑指定探针
 *   node scripts/verify-packaged.mjs --keep       结束后保留临时目录（排查用）
 *   node scripts/verify-packaged.mjs --port 9336  指定 CDP 端口（默认 9336）
 *   node scripts/verify-packaged.mjs --release D:\somewhere\release
 *
 * 前置：先 `node scripts/build-tauri.mjs --skip-worker` 出产物。
 *
 * 侧效应：探针会往 `~/.wishful-work` 写测试数据（那是本仓打包版的正式库，
 * 不是主仓 `.wishful-claw`）。dev 壳可以同时开着，两边库互不相干。
 * 写入组（--full）会真的装 Skill、建定时任务、发消息，跑完自行清理；
 * 中途崩了可能留残留，需要时手工删。
 */

import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DEFAULT_RELEASE = join(REPO, '.wishful-claw', 'build-check', 'release')
const DEST = join(tmpdir(), 'wishful-work-verify')

const argValue = (flag) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const PORT = argValue('--port') || '9336'
const SRC = resolve(argValue('--release') || DEFAULT_RELEASE)
const KEEP = process.argv.includes('--keep')
const FULL = process.argv.includes('--full')
const ONLY = (argValue('--only') || '').split(',').map((s) => s.trim()).filter(Boolean)

const log = (m) => process.stdout.write(`[verify] ${m}\n`)
const fail = (m) => {
  process.stderr.write(`[verify] 失败：${m}\n`)
  process.exit(1)
}

// release 里 cargo 的中间物有几十 GB，只拷运行时真正要的东西。
// 清单必须与 tauri.conf.json 的 bundle.resources 对齐 —— 漏一样就是「界面能开但功能废」。
const ARTIFACTS = ['wishful-work.exe', 'worker', 'sidecar', 'es']

// ── 探针组 ──────────────────────────────────────────────────────────
// 每个探针的端口协议不统一（历史遗留），这里逐个适配，别再让调用方记：
//   位置参数：pkg-functional-check、clipboard-panel-runtime
//   环境变量：memory-runtime-check、aux-window-runtime（读 WISHFUL_CDP_PORT）
//   --port  ：其余全部
// 新增探针时只改这张表，不要去改探针本身。
const CORE_PROBES = [
  // 发消息 → 落库 → 后端建会话。唯一能证明「数据真的写进去了」的一条，必须跑
  { id: 'pkg-functional-check', args: (p) => [p] },
  { id: 'pkg-ui-sweep', args: (p) => ['--port', p] },
  { id: 'subsystem-parity-check', args: (p) => ['--port', p] },
  { id: 'settings-runtime-check', args: (p) => ['--port', p] },
  { id: 'panels-runtime', args: (p) => ['--port', p] },
  { id: 'mcp-live', args: (p) => ['--port', p] },
  // T-207：设备仿真。建 <webview> + CDP Emulation.setDeviceMetricsOverride，
  // 只读不写库，放 core 组。
  { id: 'device-emulation-check', args: (p) => [p] },
  // T-208：远程图片抓取。自起 127.0.0.1 图片服务，不依赖外网；只读不写库。
  { id: 'image-fetch-check', args: (p) => [p] },
  { id: 'memory-runtime-check', args: () => [], env: (p) => ({ WISHFUL_CDP_PORT: p }) },
  // T-209 后续：d.ts 声明 vs 打包版运行时实有 vs 调用方。只读不写库。
  // 放在打包版里而不是 dev 壳里，是因为**用户跑的就是打包版** —— 真值要从这里取。
  { id: 'api-contract-audit', args: (p) => [p] },
  { id: 'aux-window-runtime', args: () => [], env: (p) => ({ WISHFUL_CDP_PORT: p }) }
]

const WRITE_PROBES = [
  { id: 'install-roundtrip', args: (p) => ['--port', p] },
  { id: 'cron-roundtrip', args: (p) => ['--port', p] },
  { id: 'six-chains-runtime', args: (p) => ['--port', p] },
  { id: 'ssh-panel-runtime', args: (p) => ['--port', p] },
  { id: 'terminal-roundtrip', args: (p) => ['--port', p] },
  { id: 'clipboard-panel-runtime', args: (p) => [p] }
]

// 这些探针不依赖 CDP，自己起进程 / 自己找端口
// sidecar-packaged-smoke 接受 `<exe目录>` 位置参数 —— **必须显式喂 DEST**。
// 不喂时它回落到 `.wishful-claw/build-check/release`（源码树内），
// 于是 `--release` 指向别处（比如真实安装目录）时，它验的还是旧的 release 目录，
// 结论对不上被测对象。
const SELF_CONTAINED = [{ id: 'sidecar-packaged-smoke', args: () => [DEST] }]

function pickProbes() {
  const allKnown = [...CORE_PROBES, ...WRITE_PROBES, ...SELF_CONTAINED]
  // --only 从**全量**里找，不受 --full 影响：想单跑写入组的某一条时不该还要记得加 --full
  const chosen = ONLY.length
    ? allKnown.filter((x) => ONLY.includes(x.id))
    : [...CORE_PROBES, ...(FULL ? WRITE_PROBES : []), ...SELF_CONTAINED]
  if (ONLY.length) {
    const unknown = ONLY.filter((n) => !allKnown.some((x) => x.id === n))
    if (unknown.length) fail(`--only 里有不认识的探针：${unknown.join(', ')}`)
  }
  // 文件不在就跳过（探针可能被删或改名），不要因此判整轮失败
  return chosen.filter((x) => {
    if (existsSync(join(HERE, 'probes', `${x.id}.mjs`))) return true
    log(`跳过 ${x.id}：探针文件不存在`)
    return false
  })
}

function runProbe(probe, port) {
  const file = join(HERE, 'probes', `${probe.id}.mjs`)
  if (!existsSync(file)) {
    log(`跳过 ${probe.id}：探针文件不存在`)
    return { id: probe.id, status: null, skipped: true }
  }
  log(`\n${'─'.repeat(60)}\n→ ${probe.id}\n${'─'.repeat(60)}`)
  const started = Date.now()
  const r = spawnSync(process.execPath, [file, ...probe.args(port)], {
    stdio: 'inherit',
    cwd: REPO,
    env: probe.env ? { ...process.env, ...probe.env(port) } : process.env
  })
  const ms = Date.now() - started
  const ok = r.status === 0
  log(`${ok ? '✅' : '❌'} ${probe.id}（exit ${r.status}，${(ms / 1000).toFixed(1)}s）`)
  return { id: probe.id, status: r.status, ok, ms }
}

// Node 的 fs.cpSync 在「中文路径 + \\?\ 前缀」下会抛 EIO/EACCES（实测 2026-11-09），
// robocopy 是 Windows 原生的，长路径和中文都稳。退出码 0-7 都算成功（8+ 才是失败）。
function copyArtifact(name) {
  const src = join(SRC, name)
  const dst = join(DEST, name)
  if (!statSync(src).isDirectory()) {
    copyFileSync(src, dst)
    return
  }
  const r = spawnSync(
    'robocopy.exe',
    [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:2', '/W:1'],
    { encoding: 'utf8' }
  )
  if (r.status === null || r.status > 7) {
    fail(`robocopy 拷贝 ${name} 失败（退出码 ${r.status}）\n${(r.stdout || '').slice(-500)}`)
  }
}

function killTreeUnder(root) {
  const ps = `
    $p = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${root}\\*' }
    foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }
    $p.Count
  `
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8'
  })
  return Number((r.stdout || '0').trim()) || 0
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((t) => t.type === 'page')
      if (page) return page
    } catch {
      // 壳还没监听，继续等
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return null
}

// ── 1. 校验产物 ───────────────────────────────────────────────────────
if (!existsSync(SRC)) fail(`release 目录不存在：${SRC}\n  先跑 node scripts/build-tauri.mjs --skip-worker`)
for (const name of ARTIFACTS) {
  if (!existsSync(join(SRC, name))) fail(`产物缺 ${name}（${SRC}）`)
}
log(`源产物：${SRC}`)

// ── 2. 清场：临时目录里若有上次的实例，先杀干净再删 ─────────────────
if (existsSync(DEST)) {
  const killed = killTreeUnder(DEST)
  if (killed > 0) log(`先关掉上次残留的 ${killed} 个进程`)
  await new Promise((r) => setTimeout(r, 1500))
  rmSync(DEST, { recursive: true, force: true })
}
mkdirSync(DEST, { recursive: true })
for (const name of ARTIFACTS) copyArtifact(name)
log(`已拷到源码树外：${DEST}`)

// ── 3. 启动（stderr 落文件，用来断言没被降级）──────────────────────────
const stderrPath = join(DEST, 'stderr.log')
const stderrFd = openSync(stderrPath, 'w')
const child = spawn(join(DEST, 'wishful-work.exe'), [], {
  cwd: DEST,
  env: { ...process.env, WISHFUL_CLAW_CDP_PORT: PORT },
  stdio: ['ignore', 'ignore', stderrFd],
  windowsHide: false
})
child.on('error', (e) => fail(`启动失败：${e.message}`))
log(`已启动 exe（pid=${child.pid}，CDP ${PORT}）`)

const page = await waitForCdp(PORT, 90_000)
if (!page) {
  killTreeUnder(DEST)
  fail(`90s 内没等到 CDP 页面。看 ${stderrPath}`)
}
log(`页面就绪：${page.title} | ${page.url}`)

// ── 4. 断言：没有被源码树判据降级 ──────────────────────────────────
await new Promise((r) => setTimeout(r, 2000))
const stderrText = existsSync(stderrPath) ? readFileSync(stderrPath, 'utf8') : ''
const demoted = stderrText.includes('实例身份') && stderrText.includes('已改用隔离目录')
if (demoted) {
  log('⚠️ worker 仍被降到隔离目录 —— 说明临时目录还是在源码树内，检查 %TEMP% 指向')
  log(stderrText.split('\n').filter(Boolean).slice(0, 3).join('\n'))
} else {
  log('✅ 身份保持在 prod（stderr 里没有降级 WARN）')
}

// ── 5. 功能链路 ──────────────────────────────────────────────────────
const probes = pickProbes()
const scope = ONLY.length ? `--only ${ONLY.join(',')}` : FULL ? 'core + 写入组' : 'core 组'
log(`→ 跑 ${probes.length} 个探针（${scope}，端口 ${PORT}）`)

const results = []
for (const probe of probes) {
  results.push(runProbe(probe, PORT))
}

// ── 6. 收工 ──────────────────────────────────────────────────────────
const killed = killTreeUnder(DEST)
log(`已关掉 ${killed} 个进程`)
if (!KEEP) {
  try {
    rmSync(DEST, { recursive: true, force: true })
    log('临时目录已清理（--keep 可保留）')
  } catch (e) {
    log(`临时目录清理失败（不影响结论）：${e.message}`)
  }
} else {
  log(`临时目录保留：${DEST}`)
}

// ── 7. 汇总 ──────────────────────────────────────────────────────────
const failed = results.filter((r) => r.ok === false)
const passed = results.filter((r) => r.ok === true)
log(`\n${'═'.repeat(60)}\n打包版验证汇总（${scope}）\n${'═'.repeat(60)}`)
for (const r of results) {
  const mark = r.skipped ? '⏭️ ' : r.ok ? '✅' : '❌'
  const tail = r.skipped ? '（跳过）' : `exit ${r.status}  ${(r.ms / 1000).toFixed(1)}s`
  log(`${mark} ${r.id.padEnd(26)} ${tail}`)
}
log(`\n通过 ${passed.length} / ${results.length - results.filter((r) => r.skipped).length}${failed.length ? `，失败 ${failed.length}` : ''}`)

if (failed.length) {
  fail(`以下探针未通过：${failed.map((r) => r.id).join(', ')}`)
}
if (demoted) fail('打包版被降到隔离目录，这轮结论不能代表装机后的行为')
log('✅ 打包版验证通过')
