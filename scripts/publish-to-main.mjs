#!/usr/bin/env node
// 把 sync 分支的「树」搬到公开分支 main，压成一条提交。
//
// 关键：main 不带任何上游提交作为祖先 —— 用的是 `git commit-tree` 直接造提交，
// 父提交只有 main 自己那一条。这样推到 GitHub 时，私有仓的历史一个字节都不外泄。
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const push = argv.includes('--push')

const run = (cmd, args, opt = {}) =>
  spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...opt })
const git = (...args) => {
  const r = run('git', args)
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}\n${r.stdout}\n${r.stderr}`)
  return (r.stdout ?? '').trim()
}
const die = (msg) => {
  console.error(`\n[publish] ${msg}`)
  process.exit(1)
}

const current = git('branch', '--show-current')
if (current === 'sync' && git('status', '--porcelain')) {
  die('sync 分支有未提交改动。先提交再发布。')
}

const syncTree = git('rev-parse', 'sync^{tree}')
const mainTree = git('rev-parse', 'main^{tree}')

if (syncTree === mainTree) {
  console.log('[publish] main 与 sync 内容一致，无需发布。')
  process.exit(0)
}

// 差异概览
const stat = run('git', ['diff', '--stat', 'main', 'sync']).stdout ?? ''
const lines = stat.trim().split('\n')
console.log('[publish] main ← sync 的改动：')
console.log(lines.slice(0, 20).map((l) => '  ' + l).join('\n'))
if (lines.length > 20) console.log(`  …另有 ${lines.length - 20} 行`)

// 版本号与上游末端，拼一条能人读的提交信息
const pkg = JSON.parse(git('show', 'sync:package.json'))
// 「上游末端」取**合并提交的第二父** —— 那才是这次真正同步进来的上游提交。
// 不能取 `sync` 自身的末端：合并之后它是我们自己补的提交（剔除内部台账、
// 修文档），标题里往往带着内部迭代代号，写进公开 main 的提交信息就等于发布出去。
// 所以这里只用两种不含内部信息的写法：上游 tag，退而求其次用上游版本号。
const upstream = (() => {
  try {
    const parents = git('log', '-1', '--merges', '--format=%P', 'sync')
      .split(/\s+/)
      .filter(Boolean)
    if (parents.length < 2) return null
    const sha = parents[1]
    let version = ''
    try {
      version = JSON.parse(git('show', `${sha}:package.json`)).version ?? ''
    } catch {
      // 上游那个提交没有 package.json，版本留空
    }
    let tag = ''
    try {
      tag = git('describe', '--tags', '--exact-match', sha)
    } catch {
      // 没打 tag 就退回版本号
    }
    return { version, label: tag || (version ? `${version}（未打 tag）` : '') }
  } catch {
    return null
  }
})()

// 标题里的版本号取上游的：这句话说的是「上游同步到了哪」。
// 本仓版本号跟随上游（末位可因本仓单独修复而不同），相同就不重复写。
const body = [
  '上游此次改动已由 sync 分支合并完成，本提交只带内容，不带上游历史。',
  upstream?.version && upstream.version !== pkg.version
    ? `本仓版本为 ${pkg.version}，上游为 ${upstream.version}。`
    : '',
  upstream?.label ? `上游末端：${upstream.label}` : ''
].filter(Boolean)

const message = `chore(sync): 同步上游至 ${upstream?.version || pkg.version}\n\n${body.join('\n\n')}`

if (dryRun) {
  console.log('\n[publish] --dry-run：将生成的提交信息 ——')
  console.log(message)
  process.exit(0)
}

// 用 commit-tree 造提交：父只有 main，不带上游
const commitSha = run('git', ['commit-tree', syncTree, '-p', 'main', '-m', message]).stdout.trim()
git('update-ref', 'refs/heads/main', commitSha)

console.log(`\n[publish] main → ${commitSha.slice(0, 8)}（父提交只有 main，无上游祖先）`)
console.log(`  公开仓历史：${git('rev-list', '--count', 'main')} 个提交`)

if (push) {
  console.log('\n[publish] 推送…')
  const r = run('git', ['push', 'origin', 'main'], { stdio: 'inherit' })
  if (r.status !== 0) die('推送失败')
} else {
  console.log('\n[publish] 未推送。确认无误后：npm run sync:publish -- --push')
}
