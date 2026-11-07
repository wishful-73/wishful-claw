// 主仓 11-04 15:08 之后的 fix 提交涉及的文件，逐个判断本仓是否已同步该改动
// 用法: node sync-audit.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const MAIN = 'D:/claw/wishful-claw'
const WORK = 'D:/claw/wishful-work'
const SINCE = '2026-11-04 15:08'

const git = (root, args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

// 1. 主仓 11-04 15:08 之后所有 fix/refactor/chore 提交
const logRaw = git(MAIN, ['log', `--since=${SINCE}`, '--format=%H%x1f%h%x1f%ad%x1f%s', '--date=format:%m-%d %H:%M'])
const commits = logRaw
  .split('\n')
  .filter(Boolean)
  .map((l) => {
    const [sha, short, date, subject] = l.split('\x1f')
    return { sha, short, date, subject }
  })
  .filter((c) => /^(fix|refactor|chore|perf)/.test(c.subject))

// 2. 每个提交改了哪些文件
const rows = []
for (const c of commits) {
  const files = git(MAIN, ['show', '--name-only', '--format=', c.sha])
    .split('\n')
    .filter(Boolean)
  rows.push({ ...c, files })
}

// 3. 判断本仓是否已有该提交的效果：抽文件路径（去掉 S-327 目录重组的影响）
//    方法：主仓该提交后，这些文件的最新内容 vs 本仓同名文件
//    对每个提交，看它的「特征行」是否出现在本仓
const norm = (p) => p.replace(/\\/g, '/')

function findWorkFile(mainPath) {
  // 先试原路径；再试同名文件（S-327 把 Agent 根目录分簇了）
  const direct = `${WORK}/${mainPath}`
  if (existsSync(direct)) return direct
  const base = mainPath.split('/').pop()
  if (!base) return null
  try {
    const found = execFileSync('git', ['ls-files', `*${base}`], { cwd: WORK, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
    if (found.length === 1) return `${WORK}/${found[0]}`
    if (found.length > 1) return `${WORK}/${found[0]}` // 取第一个，后面人工核
  } catch { /* ignore */ }
  return null
}

// 取该提交对某文件的「新增行」作为特征
function addedLines(c, file) {
  const diff = git(MAIN, ['show', c.sha, '--format=', '--', file])
  return diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1).trim())
    .filter((l) => l.length > 25 && !/^[{}()\/\/*]/.test(l) && !/^\s*$/.test(l))
}

console.log(`主仓 ${SINCE} 之后 fix/refactor/chore/perf 提交 ${rows.length} 个\n`)

for (const c of rows) {
  const srcFiles = c.files.filter((f) => /\.(ts|tsx|cs)$/.test(f))
  let checked = 0
  let missing = 0
  const missingFiles = []

  for (const f of srcFiles.slice(0, 6)) {
    const workPath = findWorkFile(norm(f))
    if (!workPath) continue
    const workSrc = readFileSync(workPath, 'utf8')
    const feats = addedLines(c, f).slice(0, 5)
    if (feats.length === 0) continue
    checked++
    const hit = feats.filter((l) => workSrc.includes(l)).length
    if (hit === 0) {
      missing++
      missingFiles.push(norm(f).split('/').pop())
    }
  }

  if (checked > 0) {
    const verdict = missing === 0 ? 'SYNCED' : missing === checked ? 'MISSING' : 'PARTIAL'
    console.log(`${verdict.padEnd(8)} ${c.short} ${c.date}  ${c.subject.slice(0, 70)}`)
    if (missing) console.log(`         ^ 本仓可能缺: ${missingFiles.join(', ')}`)
  }
}
