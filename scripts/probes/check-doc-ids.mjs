// 核对：文档里引用的 T-### 编号，是否都有对应的登记落点。
//
// 用法：
//   node scripts/probes/check-doc-ids.mjs            # 默认口径（docs）
//   node scripts/probes/check-doc-ids.mjs --all      # 连代码注释里的编号一起核
//
// ── 编号有两套登记方式，判据必须都认 ──
// 1. **独立需求文件**：`docs/plans/*/requirements/T-###.md`
//    用于 t3-iter-1 之后按需求推进的批次（T-129 起）。
// 2. **台账表格**：`docs/PROGRESS.md` 里 `| T-0xx | 状态 | 说明 |` 的行
//    T-001 ~ T-128 都是这么登记的 —— 那时还没有 requirements/ 目录。
//    只认文件会把这 120 多条全部误报成「悬空引用」。
//
// 另外 `docs/iteration-naming.md` 是在**举例讲格式**（`T-234`、`T-999` 都不是真需求），
// 该文件里出现的编号不参与核对。
//
// ── 为什么改成动态扫 ──
// 2026-11-07 之前的版本是**硬编码 37 个编号的白名单**，corpus 只读
// PROGRESS.md + t3-iter-1/2 三个文件。后果：t3-iter-1 下 21 个需求量全部扫不到
// （那是当时正在干活的地方），新登记的需求也不会被核。
// 量具漏报比没有量具更糟 —— 它会让人以为核对过了。
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const checkCode = process.argv.includes('--all')

/** 递归收集指定后缀的文件。 */
function walk(dir, exts, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      walk(p, exts, out)
    } else if (exts.some((x) => e.name.endsWith(x))) {
      out.push(p)
    }
  }
  return out
}

/** 只用于举例格式的文档，里面的编号不当引用算。 */
const SPEC_ONLY_DOCS = new Set(['docs/iteration-naming.md'])

/**
 * 文档里**明确声明为不存在**的编号 —— 提及它是为了说「这里没有」。
 *
 * 这类必须显式登记：新增一条就等于承认「我知道这个号是空的」，
 * 比默默加白名单可靠。登记时写清出处，别凭印象。
 * 出自 `docs/archive/snapshots/project-overview-2026-11-07.md` §5.3：全 docs 递归 0 命中、
 * `git log --all --grep=T-120` 0 条 ⇒ 编号被跳过，不是漏登记。
 */
const DECLARED_GAPS = new Set(['T-120'])

/**
 * 被当作**举例**引用的编号 —— 提及它是为了讲格式或讲量具本身，不是在引用需求。
 *
 * 与 DECLARED_GAPS 的区别：GAPS 是「这个号真的空着」，这里是「这个号从来就只是例子」。
 * `iteration-naming.md` 整个文件都在举例，由 SPEC_ONLY_DOCS 挡掉；但 changelog 在
 * **叙述量具行为**时会把同样的例子再抄一遍（「`docs/iteration-naming.md` 是在举例讲格式
 * （`T-234`、`T-999`）」），那一行在 changelog 里，于是漏过 SPEC_ONLY_DOCS。
 * `T-777` 同理：它是我做反向验证时往 PROGRESS.md 植的假号，事后已还原，
 * changelog 记录这件事就必须写出这个号。
 *
 * 为什么不改成「跳过行内代码」：需求编号在正文里本来就常写进反引号
 * （`T-142`、`T-148` 到处都是），那样改等于把量具废掉。
 */
const SPEC_EXAMPLE_IDS = new Set(['T-234', 'T-777', 'T-999'])

const rel = (p) => path.relative(root, p).replace(/\\/g, '/')

// 1) 独立需求文件
const registered = new Map() // 编号 -> 落点
const reqDirRoot = path.join(root, 'docs', 'plans')
for (const planDir of fs.existsSync(reqDirRoot) ? fs.readdirSync(reqDirRoot) : []) {
  const reqDir = path.join(reqDirRoot, planDir, 'requirements')
  if (!fs.existsSync(reqDir)) continue
  for (const f of fs.readdirSync(reqDir)) {
    const m = /^(T-\d{3})\.md$/.exec(f)
    if (m) registered.set(m[1], `docs/plans/${planDir}/requirements/${f}`)
  }
}

// 2) PROGRESS.md 台账行（早期批次没有独立文件）
const progressPath = path.join(root, 'docs', 'PROGRESS.md')
if (fs.existsSync(progressPath)) {
  for (const line of fs.readFileSync(progressPath, 'utf8').split(/\r?\n/)) {
    // 必须是表格行且编号在首列：`| T-001 | ✅ | ...`
    const m = /^\|\s*(T-\d{3})\s*\|/.exec(line.trim())
    if (m && !registered.has(m[1])) registered.set(m[1], 'docs/PROGRESS.md（台账行）')
  }
}

// 3) 被引用的编号
const docExts = ['.md']
const codeExts = ['.ts', '.tsx', '.cs', '.mjs', '.js', '.rs']
const scanDirs = [path.join(root, 'docs')]
if (checkCode) scanDirs.push(path.join(root, 'src'), path.join(root, 'tests'), path.join(root, 'scripts'))

const referenced = new Map()
for (const dir of scanDirs) {
  for (const file of walk(dir, checkCode ? [...docExts, ...codeExts] : docExts)) {
    if (SPEC_ONLY_DOCS.has(rel(file))) continue
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const m of text.matchAll(/T-(\d{3})/g)) {
      const id = `T-${m[1]}`
      if (!referenced.has(id)) referenced.set(id, rel(file))
    }
  }
}

const missing = [...referenced.keys()]
  .filter((id) => !registered.has(id) && !DECLARED_GAPS.has(id) && !SPEC_EXAMPLE_IDS.has(id))
  .sort()
const orphan = [...registered.keys()].filter((id) => !referenced.has(id)).sort()
const declared = [...referenced.keys()].filter((id) => DECLARED_GAPS.has(id) && !registered.has(id)).sort()

console.log(`口径：${checkCode ? 'docs + 代码' : '仅 docs'}`)
console.log(`已登记：${registered.size} 个（独立文件 + PROGRESS 台账）`)
console.log(`被引用：${referenced.size} 个`)

if (missing.length) {
  console.log(`\n缺失（引用了但没有任何登记）：${missing.length} 个`)
  for (const id of missing) console.log(`  ${id}   首次出现于 ${referenced.get(id)}`)
} else {
  console.log('\n缺失：无')
}

if (declared.length) {
  console.log(`\n已知空号（文档明确声明过不存在，不算缺失）：${declared.join(' ')}`)
}

const examples = [...referenced.keys()].filter((id) => SPEC_EXAMPLE_IDS.has(id)).sort()
if (examples.length) {
  console.log(`\n举例用编号（讲格式/讲量具，不是需求）：${examples.join(' ')}`)
}

if (orphan.length) {
  console.log(`\n提示（已登记但未被引用）：${orphan.join(' ')}`)
}

console.log(`\n核对 ${referenced.size} 个编号；缺失 ${missing.length} 个`)
process.exit(missing.length ? 1 : 0)

