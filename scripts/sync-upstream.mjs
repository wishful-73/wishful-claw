// 上游同步：把上游仓库的一棵 checkout 按文件级 overlay 铺进本仓。
//
// 为什么需要它：两个仓**不共享 git 历史**（上游当年是新建仓铺文件，不是 fork），
// 所以 `git merge` / `subtree` 这条路根本走不通。同步只能按文件走，而按文件走
// 就意味着「排除哪些、保留哪些、哪几处身份要改回来」每次都得重新判断一遍 ——
// 靠人记必然出错。这个脚本把那套判断固化下来，以后同步 = 跑一条命令 + 过门禁。
//
// 用法：
//   node scripts/sync-upstream.mjs --source <上游 checkout>            # 试跑（默认，只报告不写盘）
//   node scripts/sync-upstream.mjs --source <上游 checkout> --apply    # 落盘
//   node scripts/sync-upstream.mjs --source <上游 checkout> --apply --prune   # 连「上游已删」也删
//
// 改造补丁与删除清单**不入库**（patches/*.patch / *.delete.txt 在 .gitignore 里）：
// 它们必然含被下架的旧代码原文，而本仓是公开仓。只在本机持有。
// 找不到补丁时 `--apply` 会直接失败 —— 缺了它们同步会让公开版退回上游原样，
// 这比报错严重得多。确实要只看 overlay 效果时加 `--allow-missing-patches`。
//
// 铁律（写死在这里，不要临时改）：
//   1. **只用源树的 git 跟踪文件**，不扫它的工作区 —— 工作区里有构建产物和开发中改动。
//   2. **源树必须钉在一个提交上**（建议 `git -C <源> checkout <tag>` 后再同步），
//      否则你同步的是「那一刻的上游」，且无法复现。
//   3. 本仓独有目录（site/ docs/ experiments/）**不参与任何判断** —— 源树里有没有都不动。
//   4. 身份真源（数据目录名、窗口标题、产品名、exe 名、包名）同步完**必须改回本仓值**，
//      否则一次同步就把公开版变成了上游的另一个镜像。脚本自动施加（见 IDENTITY）。
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join, resolve, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IDENTITY } from './sync-identity.mjs'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const sourceArg = argv.indexOf('--source')
const source = sourceArg >= 0 ? resolve(argv[sourceArg + 1] ?? '') : null
const apply = argv.includes('--apply')
const prune = argv.includes('--prune')
const force = argv.includes('--force')
const skipCompliance = argv.includes('--skip-compliance')
const allowMissingPatches = argv.includes('--allow-missing-patches')

// ── 规则表 ──────────────────────────────────────────────────────────────────
// 源树里命中这些前缀/文件，一律不铺（本仓不需要，或铺进来就是内部信息外泄）。
const EXCLUDE_PREFIXES = [
  'docs/',
  // 上游把需求单做成了一套可校验的索引（docs/REQUIREMENTS.md + scripts/requirements-index.mjs
  // + 两份对拍测试）。本仓不同步 docs/，索引没有输入，这套机制在本仓无从落地，连同测试一起排除。
  'tests/requirements-index-dispatch/',
  'tests/requirements-index-eol/'
]
const EXCLUDE_FILES = [
  'dev-app-update.yml', // electron-updater 的残留配置，本仓更新链读 latest.yml
  'README.md', // 本仓门面，用自己那份
  'README.product.md', // 上游产品说明，含内部定位表述
  'AGENTS.md', // 上游那份写的是内部协作规则（带内部仓名）；本仓自己维护一份
  'scripts/requirements-index.mjs', // 需求总览生成器，同上：本仓无 docs/ 索引输入
  'scripts/requirements-index.d.mts'
]

// 本仓独有、上游从来没有的文件。它们不属于「上游删了」那一类，`--prune` 绝不能动：
// 删掉 `scripts/lib/blockmap.mjs` 就产不出块表，删掉 `updater/manifest.rs` 直接编不过 ——
// 自写的更新链有一半在这几个文件里，而同步只认上游的文件清单（缺了就当成多余）。
const OWN_FILES = [
  'scripts/lib/blockmap.mjs',
  'scripts/lib/blockmap.d.mts',
  'scripts/lib/latest-manifest.mjs',
  'scripts/lib/latest-manifest.d.mts',
  'scripts/sync-identity.mjs',
  'scripts/sync-roundtrip.mjs', // 往返验证：同步一次必须逐字回到 HEAD（S-373）
  'scripts/set-version.mjs', // 一条命令改齐各处的版本号（上游没有，本仓自有的发布工具）
  'src/tauri/nsis/utils.nsh',
  'src/tauri/src/updater/manifest.rs',
  'src/tauri/src/updater/diff.rs',
  'src/tauri/src/updater/blockmap.rs',
  'src/tauri/src/updater/blockmap_tests.rs',
  'tests/blockmap/program.ts',
  'tests/latest-manifest/program.ts'
]
// 同上，按目录：块表对拍的 fixture 是生成端与本仓共用的字节，不走上游。
const OWN_PREFIXES = ['src/tauri/src/updater/testdata/']

// 本仓独有：源树里有没有都不动，同步也不删。
// `release-notes/` 是发布说明，每版一份，上游没有 —— 漏了它 `--prune` 会把发出去的说明一起删掉。
const KEEP_PREFIXES = ['site/', 'docs/', 'experiments/', 'scripts/probes/', 'patches/', 'release-notes/', ...OWN_PREFIXES]
const KEEP_FILES = [
  '.gitignore', // 本仓这份多两层守护（运行数据目录），合并而非覆盖
  '.github/workflows/ci.yml', // 两边同名，取并集，不整体覆盖
  // 本仓自有的门禁与同步工具：上游根本没有这两个文件，同步时不能被当成「上游已删」。
  'scripts/check-compliance.mjs',
  'scripts/sync-upstream.mjs',
  ...OWN_FILES
]



// ── 工具 ────────────────────────────────────────────────────────────────────
function die(msg) {
  console.error(`[sync] ${msg}`)
  process.exit(1)
}

function gitTracked(cwd) {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (res.status !== 0) return null
  return res.stdout.split('\0').filter(Boolean)
}

function toPosix(p) {
  return p.split(sep).join('/')
}

function matchesAny(rel, prefixes, files) {
  return prefixes.some((p) => rel.startsWith(p)) || files.includes(rel)
}

// ── 参数校验 ────────────────────────────────────────────────────────────────
if (!source) die('缺 --source <上游 checkout 路径>。同步的目标必须显式给出，不猜。')
if (!existsSync(source) || !statSync(source).isDirectory()) die(`--source 不是目录：${source}`)
if (resolve(source) === projectRoot) die('--source 指向本仓自己，不能同步自己')

const sourceFiles = gitTracked(source)
if (!sourceFiles) die(`--source 不是 git 仓库（或没有跟踪文件）：${source}`)

const localFiles = gitTracked(projectRoot)
if (!localFiles) die('取不到本仓的 git 跟踪清单')

// 工作区必须干净：同步会大范围覆盖文件，脏工作区会让「改坏了」和「本来就脏」分不开。
const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: projectRoot, encoding: 'utf8' })
  .stdout.trim()
if (apply && dirty && !force) {
  die('工作区有未提交改动。先提交或 stash（确实要硬来就加 --force）。')
}

// ── 计算动作 ────────────────────────────────────────────────────────────────
const incoming = sourceFiles
  .map(toPosix)
  .filter((rel) => !matchesAny(rel, EXCLUDE_PREFIXES, EXCLUDE_FILES))
  .filter((rel) => !matchesAny(rel, KEEP_PREFIXES, KEEP_FILES))

const localSet = new Set(localFiles.map(toPosix))
const add = []
const update = []

for (const rel of incoming) {
  const dst = join(projectRoot, rel)
  if (!localSet.has(rel)) add.push(rel)
  else {
    const same = readFileSync(dst).equals(readFileSync(join(source, rel)))
    if (!same) update.push(rel)
  }
}

// 本仓有、源树没有：只可能是「上游删了」或「本仓自己加的」。
// 默认不删（误删 site/ 这类独有文件代价太大），--prune 才动手，且打印全量清单。
const incomingSet = new Set(incoming)
const orphans = localFiles
  .map(toPosix)
  .filter((rel) => !incomingSet.has(rel))
  .filter((rel) => !matchesAny(rel, EXCLUDE_PREFIXES, EXCLUDE_FILES))
  .filter((rel) => !matchesAny(rel, KEEP_PREFIXES, KEEP_FILES))
  .filter((rel) => !sourceFiles.map(toPosix).includes(rel))

// 自检：本仓保留的路径若**上游也有同名文件**，说明本仓在盖住上游的一份实现。
// 不是错误（发布链本来就本仓独有），但每次同步都得看见它 —— 否则上游改了同一路径，
// 本仓只会静默落后，而「静默」正是这套脚本要消灭的东西。
const shadowed = [...KEEP_FILES].filter(
  (rel) => !EXCLUDE_FILES.includes(rel) && sourceFiles.map(toPosix).includes(rel)
)
if (shadowed.length > 0) {
  console.log('[sync] 本仓保留、上游同名被跳过（确认这些不该跟上游走）：')
  for (const rel of shadowed) console.log(`  = ${rel}`)
}

console.log(`[sync] 源树 ${source}`)
console.log(`[sync] 源跟踪 ${sourceFiles.length} ｜ 排除后铺入 ${incoming.length}`)
console.log(`[sync] 新增 ${add.length} ｜ 更新 ${update.length} ｜ 本仓多余 ${orphans.length}`)
for (const rel of add.slice(0, 20)) console.log(`  + ${rel}`)
if (add.length > 20) console.log(`  …另有 ${add.length - 20} 个新增`)
for (const rel of update.slice(0, 20)) console.log(`  ~ ${rel}`)
if (update.length > 20) console.log(`  …另有 ${update.length - 20} 个更新`)
for (const rel of orphans.slice(0, 20)) console.log(`  - ${rel}`)
if (orphans.length > 20) console.log(`  …另有 ${orphans.length - 20} 个多余`)

if (!apply) {
  console.log('\n[sync] 试跑结束（未写盘）。确认无误后加 --apply 落盘。')
  if (orphans.length > 0) console.log('[sync] 多余项默认不删；要跟着上游删就加 --prune。')
  process.exit(0)
}

// ── 落盘 ────────────────────────────────────────────────────────────────────
for (const rel of [...add, ...update]) {
  const dst = join(projectRoot, rel)
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(join(source, rel), dst)
}

if (prune) {
  for (const rel of orphans) rmSync(join(projectRoot, rel), { force: true })
}

// ── 品牌归一 ────────────────────────────────────────────────────────────────
// 上游代码里到处是它自己的仓名、数据目录名、crate 名 —— 注释、字符串、测试断言里都有。
// 身份表（sync-identity.mjs）只改「常量赋值那一行」，改不到这些；而它们有两百多个文件，
// 靠逐文件的补丁跟不上上游的改动量（上游一动那行上下文，补丁就贴不上）。
// 所以这一层必须走全仓机械替换，规则表在 `patches/*.json`（不入库，理由同补丁：里面写着上游的仓名）。
//
// 顺序不能变：铺文件 → 身份表 → 归一 → 下架 → 补丁。
// 归一排第二，是因为它必须跑在身份表之后：身份表的 pattern 认上游原文，先归一会让它们匹配不上。
// 它又必须跑在补丁之前 —— 补丁的 preimage 就是「上游 + 身份 + 归一」。
function normalizeBrand(files) {
  const dir = join(projectRoot, 'patches')
  if (!existsSync(dir)) return { rules: 0, touched: 0, skipped: 0 }
  const ruleFiles = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  if (ruleFiles.length === 0) return { rules: 0, touched: 0, skipped: 0 }

  const rules = []
  for (const f of ruleFiles) {
    const parsed = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    for (const r of parsed) {
      if (r && typeof r.from === 'string' && r.from && typeof r.to === 'string') rules.push(r)
    }
  }
  // 长规则优先：`.wishful-work` 必须先于 `wishful-work` 命中，否则点前缀会被拆坏。
  rules.sort((a, b) => b.from.length - a.from.length)

  let touched = 0
  let skipped = 0
  for (const rel of files) {
    const abs = join(projectRoot, rel)
    let buf
    try {
      buf = readFileSync(abs)
    } catch {
      continue
    }
    if (buf.includes(0)) {
      skipped += 1 // 二进制（图标、fixture）不参与
      continue
    }
    const text = buf.toString('utf8')
    let next = text
    for (const r of rules) next = next.split(r.from).join(r.to)
    if (next !== text) {
      writeFileSync(abs, next, 'utf8')
      touched += 1
    }
  }
  return { rules: rules.length, touched, skipped }
}

// ── 本仓改造重放 ────────────────────────────────────────────────────────────
// 同步会把「本仓对源码做的改造」整片覆盖回上游原样（合规剔除、入口下架、品牌位……）。
// 这些改造不能靠人记得重做，必须存下来，每次同步后自动重放。
//
// 分两件东西存（都不入库，见文件头）：
//   patches/*.delete.txt  纯路径清单：整文件/整目录下架。**不存内容** ——
//                         这是关键约束，补丁里的「整文件删除」段会把被下架实现的
//                         源码原文完整地写进去，那等于把删掉的东西又公开发布一遍。
//   patches/*.patch       其余修改，preimage = 「上游原样 + 身份已改回」。
function applyDeleteLists() {
  const dir = join(projectRoot, 'patches')
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.delete.txt')).sort()) {
    const entries = readFileSync(join(dir, name), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    let removed = 0
    for (const rel of entries) {
      const abs = join(projectRoot, rel)
      if (!existsSync(abs)) continue // 上游本来就没有这个文件，跳过不是错误
      rmSync(abs, { recursive: true, force: true })
      removed += 1
    }
    console.log(`[sync] 下架清单已执行：${name}（列出 ${entries.length} 项，实际删 ${removed} 项）`)
  }
}

function replayPatches() {
  const dir = join(projectRoot, 'patches')
  if (!existsSync(dir)) return []
  const list = readdirSync(dir)
    .filter((f) => f.endsWith('.patch'))
    .sort()

  applyDeleteLists()

  if (list.length === 0) {
    if (!allowMissingPatches) {
      return [
        'patches/ 里没有任何 .patch —— 改造补丁不入库，必须由维护者在本机持有。\n' +
          '  继续同步会让公开版退回上游原样（数据目录、品牌位、合规下架全丢）。\n' +
          '  确实只想看 overlay 效果：加 --allow-missing-patches。生成方法见 patches/README.md。',
      ]
    }
    console.log('[sync] 警告：没有任何改造补丁（--allow-missing-patches），公开版未施加改造。')
    spawnSync('git', ['add', '-A'], { cwd: projectRoot, encoding: 'utf8' })
    return []
  }

  // 先把同步结果 stage 进去，`--3way` 才有 base 可合并。
  spawnSync('git', ['add', '-A'], { cwd: projectRoot, encoding: 'utf8' })

  // 补丁重放失败时 `--3way` 留下的冲突标记不能进仓库状态，所以先 `--check` 试：
  // `git apply` 在 3way 部分冲突时可能已经写进去一部分才返回非 0，直接试错会把
  // 工作区搞成半应用状态，后面再 apply 一次就重复了。
  const failed = []
  for (const name of list) {
    const full = join(dir, name)
    const attempts = [['--3way'], ['-C1']]
    let ok = false
    let detail = ''
    for (const flags of attempts) {
      const check = spawnSync('git', ['apply', '--check', ...flags, full], {
        cwd: projectRoot,
        encoding: 'utf8'
      })
      if (check.status !== 0) {
        detail = (check.stderr || check.stdout || '').trim().split(/\r?\n/)[0] ?? '未知错误'
        continue
      }
      const res = spawnSync('git', ['apply', ...flags, full], { cwd: projectRoot, encoding: 'utf8' })
      if (res.status === 0) {
        ok = true
        break
      }
      detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] ?? '未知错误'
    }
    if (!ok) failed.push(`${name}：${detail}`)
    else console.log(`[sync] 补丁已重放：${name}`)
  }
  spawnSync('git', ['add', '-A'], { cwd: projectRoot, encoding: 'utf8' })
  return failed
}

// ── 身份真源先改回来，再归一，最后重放改造补丁 ────────────────────
// 顺序很要紧，三段都有依赖：
//   1. 身份表：pattern 认的是**上游原文**（如 `description = "Wishful Work ...`）。
//      它必须最先跑 —— 归一先把上游原文改掉，这条就永远匹配不上（踩过一次）。
//   2. 归一：把身份表管不到的几百处品牌词改掉（注释、字符串、测试断言）。
//      它必须在补丁之前 —— 补丁的 preimage 就是「上游 + 身份 + 归一」。
//   3. 补丁：以第 1、2 步结果为上下文，贴不上就是硬失败。
// 任何一条没打上都是硬失败 —— 少打一条，公开版就冒出上游的名字。
const identityFailures = []
for (const item of IDENTITY) {
  const path = join(projectRoot, item.file)
  if (!existsSync(path)) {
    identityFailures.push(`${item.file}：文件不存在（上游改名了？）`)
    continue
  }
  const text = readFileSync(path, 'utf8')
  if (!item.pattern.test(text)) {
    identityFailures.push(`${item.file}：找不到要替换的那一行（${item.why}）`)
    continue
  }
  writeFileSync(path, text.replace(item.pattern, item.value), 'utf8')
}

const brand = normalizeBrand([...add, ...update])
if (brand.rules === 0) {
  console.log('[sync] ⚠ 没有品牌归一规则（patches/*.json 缺失）—— 上游仓名会原样留在代码里')
} else {
  console.log(`[sync] 品牌归一：${brand.rules} 条规则，改到 ${brand.touched} 个文件（跳过二进制 ${brand.skipped}）`)
}

const patchFailures = replayPatches()

console.log(`\n[sync] 已落盘：写 ${add.length + update.length} 个文件${prune ? `，删 ${orphans.length} 个` : ''}`)
if (patchFailures.length > 0) {
  console.error('[sync] 本仓改造补丁重放失败（多半是上游改了同一块代码）：')
  for (const f of patchFailures) console.error(`  - ${f}`)
  console.error(
    '处理：按 `git diff` 看冲突处，手工把本仓口径补回去，然后重新生成那份补丁（见 scripts/patches.md）。'
  )
  process.exit(1)
}

if (identityFailures.length > 0) {
  console.error('[sync] 身份补丁失败：')
  for (const f of identityFailures) console.error(`  - ${f}`)
  console.error('改完再跑一次，或手工按身份映射表逐条核对。')
  process.exit(1)
}

// 合规闸门必须在这里跑一次：同步最容易把已下架的接入整片带回来，
// 而这一步发现得越早越好 —— 等到提交时才发现，就得从一屏 diff 里排查。
//
// 唯一例外是「生成补丁」：那一轮的产物是 preimage（上游 + 身份 + 归一 + 下架，**还没打补丁**），
// 被下架入口的注释引用自然还在，闸门必然不过。所以给了 `--skip-compliance`，
// 它只给生成补丁用 —— 真实同步绝不要加。
if (skipCompliance) {
  console.log('[sync] 已跳过合规闸门（--skip-compliance：仅用于生成 preimage/补丁，真实同步不要加）')
} else {
  const compliance = spawnSync('node', [join(projectRoot, 'scripts/check-compliance.mjs')], {
    cwd: projectRoot,
    encoding: 'utf8'
  })
  if (compliance.status !== 0) {
    process.stdout.write(compliance.stdout ?? '')
    process.stderr.write(compliance.stderr ?? '')
    console.error('[sync] 合规闸门未过：上面列出的就是这次同步带回来的受限接入，删掉再提交。')
    process.exit(1)
  }
}

console.log('[sync] 身份真源已改回本仓值，合规闸门已过。接下来必做：')
console.log('  npm run ci:checks        # 合规闸门 / 乱码 / 类型 / 回归')
console.log('  npm run test:rust        # 壳侧；改过 Rust 必跑')
console.log('  git status --short       # 看一眼动了哪些文件再提交')
