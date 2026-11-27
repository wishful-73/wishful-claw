// 主仓 S-327 文件搬迁在本仓的同步状态。
//
// 用法: node scripts/probes/agent-reorg-diff.mjs [--main <主仓根>] [--work <本仓根>]
//
// 路径不硬编码：默认主仓 = 本仓的兄弟目录 `../wishful-claw`，
// 可用 --main / --work 或环境变量 MAIN_REPO / WORK_REPO 覆盖。
//
// 判据：**按内容哈希比对，不按路径**。S-327 是纯搬迁（15 刀，根目录 140 → 24），
// 文件位置变了但内容逐字节应当一致。所以只要本仓某个文件的内容哈希能在主仓里
// 找到对应，就算这个文件「已同步」，哪怕路径不同。
//
// 反过来，本仓有、主仓任何位置都找不到同内容 = 本仓独有改动（可能是我们的优化），
// 主仓有、本仓任何位置都找不到同内容 = 本仓落后（可能漏了重构或修复）。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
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

/** 递归收集 .cs 文件，跳过 bin/obj。 */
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

function index(root) {
  const map = new Map() // hash -> [相对路径]
  for (const f of walk(root)) {
    const h = sha(f)
    const rel = relative(root, f).replace(/\\/g, '/')
    if (!map.has(h)) map.set(h, [])
    map.get(h).push(rel)
  }
  return map
}

const mainIdx = index(MAIN)
const workIdx = index(WORK)

const mainFiles = [...mainIdx.values()].flat()
const workFiles = [...workIdx.values()].flat()

// 主仓有、本仓无同内容 = 本仓落后
const missingInWork = []
for (const [h, paths] of mainIdx) {
  if (!workIdx.has(h)) missingInWork.push(paths[0])
}

// 本仓有、主仓无同内容 = 本仓独有
const onlyInWork = []
for (const [h, paths] of workIdx) {
  if (!mainIdx.has(h)) onlyInWork.push(paths[0])
}

console.log('主仓 S-327 搬迁同步状态（按内容哈希，不按路径）\n')
console.log(`主仓 ${mainFiles.length} 文件（去重哈希 ${mainIdx.size}）`)
console.log(`本仓 ${workFiles.length} 文件（去重哈希 ${workIdx.size}）`)
console.log(`\n本仓落后（主仓有、本仓无同内容）：${missingInWork.length}`)
for (const p of missingInWork.slice(0, 40)) console.log(`  - ${p}`)
if (missingInWork.length > 40) console.log(`  … 另有 ${missingInWork.length - 40} 个`)

console.log(`\n本仓独有（本仓有、主仓无同内容）：${onlyInWork.length}`)
for (const p of onlyInWork.slice(0, 40)) console.log(`  + ${p}`)
if (onlyInWork.length > 40) console.log(`  … 另有 ${onlyInWork.length - 40} 个`)
