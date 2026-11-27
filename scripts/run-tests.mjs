// 一键跑完本地全部回归测试（TypeScript + C#）。
//
// 约定见 docs/dev-workflow.md 的「测试怎么跑」一节。
//
// 用法：
//   npm test                    全部（先编译 tests.sln，再跑两个面）
//   npm test -- --ts-only       只跑 TS 侧
//   npm test -- --csharp-only   只跑 C# 侧
//   npm test -- --no-build      跳过 C# 编译，复用现有 exe
//   npm test -- --filter <子串> 只跑名字含该子串的
//   npm test -- --keep-artifacts 保留套件产物（默认跑完就删，失败的那一个除外）
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve, join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const filterIdx = argv.indexOf('--filter')
const filter = filterIdx >= 0 ? argv[filterIdx + 1] : null

const tsOnly = has('--ts-only')
const csOnly = has('--csharp-only')
const skipBuild = has('--no-build')
const keepArtifacts = has('--keep-artifacts')

const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'))
const tsTests = Object.keys(pkg.scripts)
  .filter((k) => k.startsWith('test:') && k !== 'test:clean')
  .filter((k) => !filter || k.includes(filter))

const csTests = readdirSync(join(projectRoot, 'tests'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^WishfulClaw\..+RegressionTests$/.test(d.name))
  .map((d) => d.name)
  .filter((n) => !filter || n.includes(filter))
  .sort()

const failures = []
let passed = 0
let cleaned = 0

/**
 * T-051：**测试进程一律不许碰生产库**。
 *
 * 为什么必须在这里做 —— 回归测试的 exe 是直接在宿主 shell 里跑的，而宿主 shell
 * 常常是从正在运行的正式版 Wishful Claw 派生的，`WISHFULCLAW_DATA_DIR` 就指着
 * `C:\Users\<user>\.wishful-claw`（838 MB 真实会话库）。照搬过去就是拿测试写生产数据。
 *
 * C# 侧 `WishfulClawDataDir` 现在也有守卫（源码树构建强制按 dev 处理 + 生产库改写），
 * 但那是第二道。第一道在这里：入口知道「我现在是在跑测试」，就该把身份钉死，
 * 而不是靠下游每个进程自己猜。
 *
 * ── 用 `dev` 而不是 `test` 作为身份的理由 ──
 * 需要隔离库的测试本来就会自己设 `WISHFULCLAW_DATA_DIR` 到临时目录（那是显式的、
 * 局部生效的）；这里要治的是「没设、于是继承到生产路径」那种。把它们统一导到
 * `.wishful-claw-dev`（与 `npm run dev` 同一条开发链路）既隔离又不会散出一堆孤库。
 * C# 侧守卫同样把 `test` 当非 prod 处理，两条口径不冲突。
 */
function sanitizedTestEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  const inherited = env.WISHFULCLAW_DATA_DIR
  if (inherited) {
    const leaf = inherited.replace(/[\\/]+$/, '').split(/[\\/]+/).pop()
    if (leaf === '.wishful-claw') {
      // 只在第一次提醒，避免 90 个套件刷屏
      if (!sanitizedTestEnv.warned) {
        sanitizedTestEnv.warned = true
        console.log(
          `  [隔离] 检测到继承自宿主的生产数据目录 ${inherited}，测试一律改用开发库。\n`
        )
      }
      delete env.WISHFULCLAW_DATA_DIR
    }
  }
  delete env.WISHFULCLAW_PROJECT_DIR
  env.WISHFULCLAW_INSTANCE_KIND = 'dev'

  // node_modules/.bin 必须进 PATH。
  // 套件脚本里直接调 esbuild（`esbuild tests/x/main.ts --bundle ...`），走 `npm run` 时
  // npm 会替我们把 .bin 塞进 PATH；直接 `node scripts/run-tests.mjs` 不会，于是 93 个
  // TS 套件全部报 `'esbuild' is not recognized` —— 假红，跟代码无关。
  // 这类「换个入口跑就全红」的问题只能在这里堵死，不能靠记得用哪个入口。
  const binDir = join(projectRoot, 'node_modules', '.bin')
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') delete env[key]
  }
  env.PATH = `${binDir}${delimiter}${process.env.PATH || process.env.Path || ''}`
  return env
}

// 一律传「整条命令字符串」而不是 argv 数组：数组 + shell:true 会触发 DEP0190
// （参数不转义），而 Windows 下跑 .cmd / npm 又必须经 shell。
//
// T-148：套件产物默认删掉。
// `TestOutputRoot` 把产物统一收在 `.wishful-claw/tmp/`（设计正确，删一个目录就干净），
// 但**从来没有人删** —— 2026-11-07 一天下来攒了 434 个临时库 / 151 MB，只增不减。
// 收口放在这里而不是各个套件里：套件不知道自己是不是最后一个跑的，入口知道。
// 失败的那个留着 —— 查挂掉的用例要能翻它的库。
const artifactRoot = join(projectRoot, '.wishful-claw', 'tmp')

/** 套件跑之前先记下产物根目录里已有什么，跑完只删新增的部分。 */
function snapshotArtifacts() {
  try {
    return new Set(readdirSync(artifactRoot))
  } catch {
    return new Set()
  }
}

/** 删掉本次新增的产物。失败套件调用时传 true 则全部保留。 */
function pruneArtifacts(before, { keep = false } = {}) {
  if (keepArtifacts || keep) return
  let entries
  try {
    entries = readdirSync(artifactRoot)
  } catch {
    return // 目录不存在 = 没有产物，正常
  }
  let removed = 0
  for (const name of entries) {
    if (before.has(name)) continue
    try {
      rmSync(join(artifactRoot, name), { recursive: true, force: true })
      removed++
    } catch {
      // 被句柄占着（套件没关干净）就留到下次，不因为清理失败把整轮测试判红
    }
  }
  if (removed) cleaned++
}

function runOne(label, command) {
  const t0 = Date.now()
  const before = snapshotArtifacts()
  const r = spawnSync(command, {
    cwd: projectRoot,
    encoding: 'utf8',
    shell: true,
    env: sanitizedTestEnv()
  })
  const sec = ((Date.now() - t0) / 1000).toFixed(1)
  const out = `${r.stdout || ''}${r.stderr || ''}`
  // 套件自己打的计数行，有就带上
  const count = (out.match(/passed[:\s]+(\d+)/i) || [])[1]
  if (r.status === 0) {
    passed++
    pruneArtifacts(before)
    console.log(`  ok   ${label.padEnd(44)} ${sec.padStart(6)}s${count ? `  ${count} assertions` : ''}`)
  } else {
    failures.push(label)
    pruneArtifacts(before, { keep: true })
    console.log(`  FAIL ${label.padEnd(44)} ${sec.padStart(6)}s`)
    console.log(out.split('\n').slice(-20).join('\n'))
    console.log(`  （产物已保留在 .wishful-claw/tmp/ 供排查）`)
  }
}

// 先编译：跑旧 exe 等于验的不是当前代码
if (!tsOnly && !skipBuild) {
  console.log('== 编译 tests/WishfulClaw.Tests.sln ==')
  const t0 = Date.now()
  const r = spawnSync('dotnet build tests/WishfulClaw.Tests.sln --nologo -v q', {
    cwd: projectRoot,
    encoding: 'utf8',
    shell: true,
    env: sanitizedTestEnv()
  })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  if (r.status !== 0) {
    console.log(out.split('\n').slice(-25).join('\n'))
    if (/MSB3021|MSB3027/.test(out)) {
      console.log('\n编译被开发实例锁住了 —— 见 docs/dev-workflow.md 的「编译环境」节（关掉 dev 实例再编）。')
    }
    process.exit(1)
  }
  console.log(`  ok   编译通过                                    ${((Date.now() - t0) / 1000).toFixed(1)}s\n`)
}

if (!csOnly) {
  // T-100：静态守卫先行。这类判据坏掉的表现是「功能没反应」，套件全绿也发现不了，
  // 所以必须在套件之前跑，且不跟着 --filter 跳过（0.6 s，没有一个套件会因此变慢）。
  console.log('== 静态守卫 ==')
  runOne('守卫:事件方向', 'node scripts/check-event-direction.mjs')
  // 版本号四处一致性。坏了的表现是界面显示 v1.0.5、装出来的包是 1.0.6，
  // 功能测试一条都不会因此变红，所以同样必须在套件之前断言。
  runOne('守卫:版本号', 'node scripts/check-version.mjs')
  // T-068：IPC 覆盖率量具自检。这个脚本前三版全是「看起来对」但结论假的
  // （分母静默截断、调用方扫不到、常量表被跳过，live 一路报 0）。
  // 坏掉的量具比没有量具更糟 —— 它会让人去补不存在的能力、或漏掉真实缺口。
  runOne('守卫:IPC量具自检', 'node scripts/probes/ipc-gap-verify.mjs')
  // T-132：shim 的 ipcRenderer 必须与 Electron **行为**一致，不只是形状一致。
  // once 退化成 on、removeListener 变空函数都不会报错，只会让监听器只增不减 ——
  // 内存缓慢上涨且症状离病因很远，人肉审不出来。
  runOne('守卫:shim-ipc对齐', 'node scripts/check-shim-ipc-compat.mjs')
  console.log('')

  console.log(`== TypeScript（${tsTests.length}）==`)
  for (const name of tsTests) runOne(name, pkg.scripts[name])
  console.log('')
}

if (!tsOnly) {
  console.log(`== C# 回归套件（${csTests.length}）==`)
  for (const name of csTests) {
    const label = name.replace(/^WishfulClaw\./, '').replace(/RegressionTests$/, '')
    const exe = join(projectRoot, 'tests', name, 'bin', 'Debug', 'net11.0', `${name}.exe`)
    if (!existsSync(exe)) {
      failures.push(label)
      console.log(`  FAIL ${label.padEnd(44)}  （exe 不存在，先编译）`)
      continue
    }
    runOne(label, `"${exe}"`)
  }
  console.log('')
}

const total = passed + failures.length
console.log('== 汇总 ==')
console.log(`  ${passed}/${total} 通过${failures.length ? `，${failures.length} 个失败` : ''}`)
if (cleaned) console.log(`  已清理 ${cleaned} 个套件产物（.wishful-claw/tmp，失败套件的除外）`)
if (failures.length) {
  console.log(`  失败：${failures.join(', ')}`)
  process.exit(1)
}
