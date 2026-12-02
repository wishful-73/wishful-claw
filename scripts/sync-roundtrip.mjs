// 往返验证：把「同步一遍」的结果与当前 HEAD 逐字比对。
//
// 为什么需要它：同步本身跑绿不算数 —— 门禁只覆盖它检查的地方，被覆盖坏的注释、
// 文案、以及「恰好也能编过」的实现都是盲区。唯一的硬判据是**幂等**：
// 拿当前 HEAD 克隆一份，对它跑完整的同步链路（铺文件 → 身份 → 归一 → 下架 → 补丁），
// 跑完必须一个字节都不差。差一个文件，就是机制漏了一条规则，而不是「这次上游改动大」。
//
// 用法：
//   node scripts/sync-roundtrip.mjs --source <上游 checkout 或 tag 的 worktree>
//   node scripts/sync-roundtrip.mjs --source <...> --keep    # 留现场（差异里的文件在临时目录）
//
// 前置：`patches/` 必须在**本机**持有（*.patch / *.json / *.delete.txt 都不入库）。
// 临时目录固定在 `.wishful-claw/roundtrip`（已 gitignore），不污染工作区。
//
// 它验证的是**已提交状态**：工作区有未提交改动时会先警告 —— 那时往返结果里
// 会带上「你还没提交的那些」之外的一切，别把警告当噪声。
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const srcArg = argv.indexOf('--source')
const keep = argv.includes('--keep')

function die(msg) {
  console.error(`[roundtrip] ${msg}`)
  process.exit(1)
}

function git(cwd, args, opts = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts })
}

// ── 参数 ────────────────────────────────────────────────────────────────────
if (srcArg < 0) die('缺 --source <上游 checkout 路径>。要验证哪棵树，必须显式给出。')
const source = resolve(argv[srcArg + 1] ?? '')
if (!existsSync(source)) die(`--source 不存在：${source}`)
if (source === projectRoot) die('--source 指向本仓自己')

const patchDir = join(projectRoot, 'patches')
if (!existsSync(patchDir)) die('patches/ 不存在 —— 改造补丁必须在维护者本机持有，否则同步会退回上游原样。')
const ruleFiles = readdirSync(patchDir).filter((f) => /\.(patch|json|delete\.txt)$/.test(f))
if (!ruleFiles.some((f) => f.endsWith('.patch'))) {
  die('patches/ 里没有任何 .patch。先生成改造补丁（见 patches/README.md），再跑往返验证。')
}

const dirty = git(projectRoot, ['status', '--porcelain']).stdout.trim()
if (dirty) {
  console.warn('[roundtrip] ⚠ 工作区有未提交改动。往返验证只能证明「已提交的状态」可复现：')
  console.warn(dirty.split('\n').slice(0, 10).map((l) => `    ${l}`).join('\n'))
}

// ── 克隆 —— 只带已提交状态的干净副本 ────────────────────────────────────────
const work = join(projectRoot, '.wishful-claw', 'roundtrip')
rmSync(work, { recursive: true, force: true })
mkdirSync(dirname(work), { recursive: true })

const clone = git(projectRoot, ['clone', '--no-hardlinks', '--quiet', projectRoot, work])
if (clone.status !== 0) die(`克隆失败：${(clone.stderr || '').trim()}`)
const head = git(work, ['rev-parse', '--short', 'HEAD']).stdout.trim()

// 补丁不入库，克隆里没有 —— 必须从维护者本机搬进去。只搬规则文件，README 是入库的、不动。
mkdirSync(join(work, 'patches'), { recursive: true })
for (const f of ruleFiles) copyFileSync(join(patchDir, f), join(work, 'patches', f))

console.log(`[roundtrip] 克隆 ${head} → ${work}`)
console.log(`[roundtrip] 带入补丁 ${ruleFiles.length} 件：${ruleFiles.join('、')}`)

// ── 跑完整同步链路 ──────────────────────────────────────────────────────────
const sync = spawnSync(
  process.execPath,
  [join(work, 'scripts', 'sync-upstream.mjs'), '--source', source, '--apply', '--prune'],
  { cwd: work, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
)
process.stdout.write(sync.stdout ?? '')
if (sync.status !== 0) {
  process.stderr.write(sync.stderr ?? '')
  die('同步链路本身失败 —— 先修掉上面那几行（补丁贴不上 / 身份位找不到），往返验证才有意义。')
}

// ── 判据：必须与 HEAD 逐字相同 ──────────────────────────────────────────────
const after = git(work, ['status', '--porcelain']).stdout.trim()
if (!after) {
  console.log(`\n[roundtrip] ✅ 往返差异 0 —— 机制能逐字复原 ${head}`)
  if (keep) console.log(`[roundtrip] 现场保留在 ${work}`)
  else rmSync(work, { recursive: true, force: true })
  process.exit(0)
}

const files = after.split('\n')
console.error(`\n[roundtrip] ❌ 往返差异 ${files.length} 个 —— 机制漏了规则，下面每一条都是一条缺口：`)
for (const line of files.slice(0, 40)) console.error(`  ${line}`)
if (files.length > 40) console.error(`  …另有 ${files.length - 40} 个`)

const stat = git(work, ['diff', '--stat']).stdout.trim()
if (stat) console.error(`\n${stat.split('\n').slice(-1)[0]}`)
console.error('\n处理方向：')
console.error('  ?? 未跟踪 → 多半是本仓自有文件漏进 OWN_FILES / KEEP_FILES（--prune 之后又冒出来）')
console.error('   M 已修改 → 该文件的本仓口径没被身份表 / 归一规则 / 补丁覆盖')
console.error('   D 已删除 → 本仓自有文件被当成「上游已删」清掉了')
console.error(`\n现场保留在 ${work}（--keep 可复现）`)
process.exit(1)
