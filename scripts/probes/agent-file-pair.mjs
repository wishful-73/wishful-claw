// 主仓 Agent 目录搬迁（S-327）后，按**文件名**配对再比内容。
//
// 用法: node scripts/probes/agent-file-pair.mjs [--detail <文件名>] [--main <主仓路径>] [--work <本仓路径>]
//
// 比对两个目录，**不硬编码绝对路径**（跟其它探针一致）：默认主仓 = 本仓的兄弟目录
// `../wishful-claw`，可用 --main / --work 覆盖，或用环境变量 MAIN_REPO / WORK_REPO。
// 找不到主仓时明确报错并给出怎么指路，而不是静默输出一堆「仅一侧有」。
//
// 比 agent-reorg-diff.mjs 更保守：那个按内容哈希，搬迁+改一行就会两边都对不上，
// 结果是「171 落后 + 174 独有」这种没法用的数字。这里改成按文件名配对，
// 再比内容，才能回答「哪些文件真的不一样」。
//
// 输出三档：
//   同名同内容   已同步（纯搬迁也算）
//   同名异内容   分叉（**这才是要看的**）
//   仅一侧有     搬迁残留或本仓独有
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : null
}

const AGENT_SUB = join('src', 'runtime', 'WishfulClaw.Agent')
const MAIN = resolve(argValue('--main') ?? process.env.MAIN_REPO ?? join(repoRoot, '..', 'wishful-claw'), AGENT_SUB)
const WORK = resolve(argValue('--work') ?? process.env.WORK_REPO ?? repoRoot, AGENT_SUB)

if (!existsSync(MAIN)) {
  console.error(`主仓 Agent 目录不存在：${MAIN}`)
  console.error('用 --main <主仓根> 或设置 MAIN_REPO 指定。')
  process.exit(2)
}

const detailArgIdx = process.argv.indexOf('--detail')
const detailName = detailArgIdx >= 0 ? process.argv[detailArgIdx + 1] : null

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (e.name === 'bin' || e.name === 'obj') continue
      walk(join(dir, e.name), out)
    } else if (e.name.endsWith('.cs')) {
      out.push(join(dir, e.name))
    }
  }
  return out
}

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

/** 文件名（不含目录） -> 绝对路径。同名多份时保留全部。 */
function byBaseName(root) {
  const map = new Map()
  for (const f of walk(root)) {
    const base = f.split(/[\\/]/).pop()
    if (!map.has(base)) map.set(base, [])
    map.get(base).push(f)
  }
  return map
}

const mainMap = byBaseName(MAIN)
const workMap = byBaseName(WORK)

const allNames = [...new Set([...mainMap.keys(), ...workMap.keys()])].sort()

const same = []
const differ = []
const onlyMain = []
const onlyWork = []
const dup = []

for (const name of allNames) {
  const m = mainMap.get(name) || []
  const w = workMap.get(name) || []
  if (m.length > 1 || w.length > 1) dup.push({ name, m: m.length, w: w.length })
  if (m.length && !w.length) {
    onlyMain.push(name)
    continue
  }
  if (!m.length && w.length) {
    onlyWork.push(name)
    continue
  }
  // 两边都有：任一对内容相同即视为已同步
  const mHash = new Set(m.map(sha))
  const matched = w.some((f) => mHash.has(sha(f)))
  if (matched) same.push(name)
  else differ.push(name)
}

if (detailName) {
  const m = (mainMap.get(detailName) || [])[0]
  const w = (workMap.get(detailName) || [])[0]
  if (!m || !w) {
    console.log(`找不到 ${detailName}（主仓 ${m ? '有' : '无'} / 本仓 ${w ? '有' : '无'}）`)
    process.exit(0)
  }
  const ml = readFileSync(m, 'utf8').split(/\r?\n/)
  const wl = readFileSync(w, 'utf8').split(/\r?\n/)
  console.log(`${detailName}  主仓 ${ml.length} 行 / 本仓 ${wl.length} 行`)
  console.log('--- 只有主仓有的行（-）与本仓有的行（+）---')
  const mSet = new Set(ml)
  const wSet = new Set(wl)
  for (const line of ml) if (!wSet.has(line) && line.trim()) console.log(`  - ${line.trim()}`)
  for (const line of wl) if (!mSet.has(line) && line.trim()) console.log(`  + ${line.trim()}`)
  process.exit(0)
}

console.log('Agent 目录按文件名配对（排除 bin/obj）\n')
console.log(`同名同内容（已同步）: ${same.length}`)
console.log(`同名异内容（分叉）  : ${differ.length}`)
console.log(`仅主仓有            : ${onlyMain.length}`)
console.log(`仅本仓有            : ${onlyWork.length}`)
if (dup.length) console.log(`同名多份（需注意）  : ${dup.map((d) => d.name).join(', ')}`)

if (differ.length) {
  console.log('\n=== 分叉文件（按名称，行数差最大的在前）===')
  const rows = differ.map((name) => {
    const m = (mainMap.get(name) || [])[0]
    const w = (workMap.get(name) || [])[0]
    const ml = readFileSync(m, 'utf8').split(/\r?\n/).length
    const wl = readFileSync(w, 'utf8').split(/\r?\n/).length
    return { name, ml, wl, d: Math.abs(ml - wl) }
  })
  rows.sort((a, b) => b.d - a.d)
  for (const r of rows)
    console.log(`  ${r.name.padEnd(52)} 主${String(r.ml).padStart(5)} / 本${String(r.wl).padStart(5)}  差${r.d}`)
}

if (onlyMain.length) {
  console.log('\n=== 仅主仓有（本仓漏搬/漏建）===')
  for (const n of onlyMain) console.log(`  - ${n}`)
}

if (onlyWork.length) {
  console.log('\n=== 仅本仓有（搬迁残留或本仓独有）===')
  for (const n of onlyWork) console.log(`  + ${n}`)
}

console.log(`\n用 --detail <文件名> 看单个文件的行级差异`)
