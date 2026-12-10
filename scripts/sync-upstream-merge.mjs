#!/usr/bin/env node
// 上游同步：一条命令走完「fetch → merge → 归一 → 合规 → 门禁 → 搬主分支」。
//
// 定位：本仓不产功能，功能全在上游。本仓只有三处差异 ——
//   1. 品牌身份（wishful-claw / .wishful-claw / AUMID / exe 名 / 安装器品牌）
//   2. 合规裁剪（上游有、公开仓不能放的三方接入）
//   3. 发布链（官网、latest.yml、差分块表 —— 上游没有）
//
// 分支模型：
//   sync  本地专用，带上游祖先。合并在这里发生，冲突在这里解决。
//   main  公开，不带任何上游提交。每次同步从 sync 的树压一条 squash 提交上去。
//
// 为什么分两条：main 要推到 GitHub，带上游祖先＝把私有仓的全部历史公开。
// sync 只活在本地，clone 不带它 —— 换机时按 docs/upstream-sync.md 重建。
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const skipChecks = argv.includes('--skip-checks')
const resume = argv.includes('--resume')

const run = (cmd, args, opt = {}) =>
  spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    // -c core.quotepath=false：docs/ 下有中文文件名，不关掉 ls-tree 会把路径加引号并
    // 转成 \346\217... 八进制，之后 update-index 全找不到文件。
    ...opt
  })
const git = (...args) => {
  const r = run('git', ['-c', 'core.quotepath=false', ...args])
  if (r.status !== 0 && !args.includes('--dry-run')) {
    throw new Error(`git ${args.join(' ')}\n${r.stdout}\n${r.stderr}`)
  }
  return (r.stdout ?? '').trim()
}
const gitRaw = (...args) => run('git', ['-c', 'core.quotepath=false', ...args])
const die = (msg) => {
  console.error(`\n[sync] ${msg}`)
  process.exit(1)
}

// ── 0. 前置检查 ────────────────────────────────────────────────────────────────
const branch = git('branch', '--show-current')
if (branch !== 'sync') {
  die(`当前在 ${branch || '(游离 HEAD)'}，同步必须在 sync 分支上跑。\n  切换：git switch sync`)
}

// 断点续跑：上一次跑到「有冲突要人裁决」就停了（exit 2），此刻冲突文件正躺在工作区。
//
// 所以「工作区必须干净」这条**对续跑不成立** —— 它必须在这里先分叉出去，而不是在参数解析里
// 顺手加个开关。这也是以前 --resume 一直是个假参数的原因：脚本压根没解析它，任何人照着
// 提示跑都会先撞上下面这条干净检查直接 die（docs/upstream-sync.md 3.7 记着这次踩坑）。
if (resume) {
  const mergeHead = gitRaw('rev-parse', '--verify', '-q', 'MERGE_HEAD')
  if (mergeHead.status !== 0) {
    die(
      '--resume 只在「合并进行到一半」时有意义，但当前没有未完成的合并。\n' +
        '  已经跑完就直接看：git log -1\n  想重新开始：直接跑 npm run sync:upstream'
    )
  }
  const leftovers = git('diff', '--name-only', '--diff-filter=U')
    .split('\n')
    .filter(Boolean)
  if (leftovers.length > 0) {
    console.error(`\n[sync] 还有 ${leftovers.length} 处冲突没标为已解决：`)
    for (const f of leftovers.slice(0, 20)) console.error('  ! ' + f)
    if (leftovers.length > 20) console.error(`  …另有 ${leftovers.length - 20} 个`)
    die('先逐个 git add 标记为已解决，再重跑 --resume。')
  }
}

if (!resume && git('status', '--porcelain')) {
  die('工作区有未提交改动。同步会覆盖文件，先提交或 stash。')
}
if (!gitRaw('remote', 'get-url', 'upstream').stdout) {
  die('没有 upstream 远端。先跑：git remote add upstream <上游路径>')
}

console.log('[sync] 1/6 拉取上游…')
const fetch = gitRaw('fetch', '--prune', 'upstream')
if (fetch.status !== 0) die(`fetch 失败：${fetch.stderr}`)

const target = resume ? null : (argv.find((a) => !a.startsWith('--')) ?? 'upstream/main')
const targetSha = git('rev-parse', '--short', resume ? 'MERGE_HEAD' : target)
const targetLabel = resume ? `MERGE_HEAD(${targetSha})` : target
if (!resume) {
  const baseSha = git('merge-base', 'sync', target).slice(0, 8)
  console.log(`  目标 ${target} (${targetSha})｜共同祖先 ${baseSha || '（无！血缘断了）'}`)
  if (!baseSha) {
    die(
      'sync 与上游没有共同祖先 —— 血缘锚点丢了。\n' +
        '  换机后需要重建，见 docs/upstream-sync.md「血缘锚点」一节。'
    )
  }

  // 已有多少提交待同步
  const incoming = git('rev-list', '--count', `sync..${target}`)
  console.log(`  上游领先 ${incoming} 个提交`)
  if (incoming === '0') {
    console.log('\n[sync] 已是最新，无需同步。')
    process.exit(0)
  }

  // 上游版本号守规：上游占本位号，末位必须留给本仓。
  //
  // 定这套规矩的原因是旧账：以前末位两边各推一格，导致本仓的号跟上游撞名
  // （v2.1.0~v2.11.0 十个 tag 就是这么来的，详见 docs/version-follow-upstream.md 5.4）。
  // 上游一旦用掉末位（发了 2.1.1），本仓就没有号可发 —— 那时需要人决定，
  // 而不是脚本默默把本仓抬成 2.1.1 或 2.1.2、把规矩再弄乱一次。
  const upstreamVersion = git('show', `${target}:src/tauri/tauri.conf.json`)
  try {
    const v = JSON.parse(upstreamVersion).version ?? ''
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
    if (!m) {
      die(`上游 src/tauri/tauri.conf.json 的 version 不是 x.y.z：“${v}”`)
    }
    if (m[3] !== '0') {
      die(
        `上游本轮已用到末位：${v}。\n` +
          '  规矩是末位留给本仓（上游 2.1.0 → 本仓 2.1.1），末位非 0 时本仓没有号可发。\n' +
          '  请先与上游对齐取号，再回来同步。取号表见 docs/upstream-sync.md 二节。'
      )
    }
    console.log(`  上游版本 ${v}（末位为 0，符契约）`)
  } catch (e) {
    if (e instanceof SyntaxError) die(`上游 tauri.conf.json 解析失败：${e.message}`)
    throw e
  }

  // 先看冲突面：docs/ 等 merge=ours 的路径不算
  const preview = run('git', ['merge-tree', '--write-tree', '--name-only', 'sync', target])
  const previewLines = (preview.stdout ?? '').split('\n')
  const conflicts = previewLines
    .slice(1)
    .filter((l) => l.trim() && !/^(Auto-merging|CONFLICT)/.test(l))

  if (conflicts.length > 0) {
    console.log(`\n[sync] 预演：${conflicts.length} 处需要合并（下列路径将进入真实 merge）`)
    for (const c of conflicts.slice(0, 30)) console.log('  ~ ' + c.trim())
    if (conflicts.length > 30) console.log(`  …另有 ${conflicts.length - 30} 个`)
  } else {
    console.log('  预演：无冲突')
  }

  if (dryRun) {
    console.log('\n[sync] --dry-run：到此为止。')
    process.exit(0)
  }
} else {
  console.log(`  续跑上次未完成的合并：${targetLabel}`)
}

// ── 2. merge ───────────────────────────────────────────────────────────────────
if (resume) {
  console.log('\n[sync] 2/6 合并 —— 续跑，跳过（上次已合到一半）')
  git('commit', '-q', '--no-edit')
  console.log('  合并完成（冲突已由人裁决）')
} else {
console.log('\n[sync] 2/6 合并…')
const merge = gitRaw('merge', '--no-edit', target)
if (merge.status !== 0) {
  // 自动解决「本仓不跟的路径」上的冲突。
  //
  // merge driver 只在「双方都改了同一文件」时被调用；而本仓删掉了 docs/ 这类目录，
  // 上游还在往里写，git 报的是 modify/delete 与 rename/delete —— 这两种**绕过 driver**。
  // 处理原则很明确：本仓不跟的路径，一律以「删除」为准，这是本仓的既定口径。
  const NO_TRACK = [/^docs\//, /^scripts\/probes\//, /^release-notes\//]
  const unresolved = git('diff', '--name-only', '--diff-filter=U')
    .split('\n')
    .filter(Boolean)

  const autoResolved = []
  const needHuman = []
  for (const rel of unresolved) {
    if (NO_TRACK.some((re) => re.test(rel))) {
      gitRaw('rm', '-q', '-f', '--ignore-unmatch', '--', rel)
      autoResolved.push(rel)
    } else {
      needHuman.push(rel)
    }
  }

  if (autoResolved.length > 0) {
    console.log(`  自动解决「本仓不跟」的路径 ${autoResolved.length} 个（以删除为准）`)
    for (const f of autoResolved.slice(0, 10)) console.log('    - ' + f)
    if (autoResolved.length > 10) console.log(`    …另有 ${autoResolved.length - 10} 个`)
  }

  if (needHuman.length > 0) {
    console.error('\n[sync] 这些冲突需要人裁决：')
    for (const f of needHuman) console.error('  ! ' + f)
    console.error(
      '\n修完冲突后重跑：npm run sync:upstream -- --resume\n' + '  放弃本次同步：git merge --abort'
    )
    process.exit(2)
  }

  // 全部自动解决完了，提交这次合并
  const still = git('diff', '--name-only', '--diff-filter=U')
  if (still) die('仍有未解决的冲突，见上。')
  git('commit', '-q', '--no-edit')
  console.log('  合并完成（含自动解决）')
} else {
  console.log('  合并完成')
}
}

// ── 3. 把「本仓独有、与上游同名但无关」的目录恢复到 merge 前 ────────────────────
//
// docs/ 是典型：本仓有一整套自己的文档（139 个文件，讲公开仓的发布/开发/迭代），
// 上游也有一套（讲私仓的需求台账）。两边同名但内容互不相干，任何自动合并都是错的。
//
// merge driver 管不了这种情况：driver 只在「双方改同一文件」时运行，上游**新增**
// 的 docs/ 文件 git 会直接接受。所以这里取 merge 前的树，整体还原这几个目录。
console.log('\n[sync] 3/6 还原本仓独有目录…')
const PRE_MERGE = git('rev-parse', 'HEAD^1') // 本次 merge 的第一父 = 合并前的 sync
const OWN_DIRS = ['docs', 'scripts/probes', 'release-notes']
let restored = 0
for (const dir of OWN_DIRS) {
  // 先把 merge 带进来的这个目录整个从索引与工作区删掉
  const inTree = git('ls-tree', '-r', '--name-only', 'HEAD', '--', dir + '/')
    .split('\n')
    .filter(Boolean)
  if (inTree.length > 0) {
    for (const rel of inTree) gitRaw('rm', '-q', '-f', '--ignore-unmatch', '--', rel)
  }
  // 再从 merge 前的树整体检出（git checkout <commit> -- <dir> 会同时更新索引与工作区）
  const r = gitRaw('checkout', PRE_MERGE, '--', dir)
  if (r.status === 0) {
    restored +=
      git('ls-tree', '-r', '--name-only', PRE_MERGE, '--', dir + '/').split('\n').filter(Boolean)
        .length
  }
}
console.log(`  还原 ${restored} 个文件（docs/ scripts/probes/ release-notes/）`)
// 工作区与索引对齐
gitRaw('checkout', '--', '.')
console.log(`  还原 ${restored} 个文件（docs/ scripts/probes/ release-notes/）`)
const normFile = resolve(ROOT, 'patches/0001-identity-normalize.json')
if (existsSync(normFile)) {
  const rules = JSON.parse(readFileSync(normFile, 'utf8')).sort((a, b) => b.from.length - a.from.length)
  const changed = git('diff', '--name-only', 'HEAD')
    .split('\n')
    .filter(Boolean)
    .filter((rel) => !rel.startsWith('docs/') && !rel.startsWith('site/'))
  let touched = 0
  for (const rel of changed) {
    const p = resolve(ROOT, rel)
    if (!existsSync(p)) continue
    const buf = readFileSync(p)
    if (buf.includes(0)) continue // 二进制
    const text = buf.toString('utf8')
    let next = text
    for (const r of rules) next = next.split(r.from).join(r.to)
    if (next !== text) {
      writeFileSync(p, next, 'utf8')
      touched += 1
    }
  }
  console.log(`  ${rules.length} 条规则，改到 ${touched} 个文件`)
} else {
  console.log('  跳过（无归一规则表）')
}

// ── 4. 合规裁剪 ────────────────────────────────────────────────────────────────
console.log('\n[sync] 5/6 合规裁剪…')
const delFile = resolve(ROOT, 'patches/0001-public-fork-baseline.delete.txt')
if (existsSync(delFile)) {
  const list = readFileSync(delFile, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  let removed = 0
  for (const rel of list) {
    const p = resolve(ROOT, rel)
    if (existsSync(p)) {
      gitRaw('rm', '-q', '-r', '--ignore-unmatch', '--', rel)
      removed += 1
    }
  }
  console.log(`  ${list.length} 项清单，实际移除 ${removed} 项`)
} else {
  console.log('  跳过（无下架清单）')
}

const dirty = git('status', '--porcelain')
if (dirty) {
  git('add', '-A')
  git('commit', '-q', '-m', `chore(sync): 品牌归一与合规裁剪 —— 同步 ${targetLabel} (${targetSha})`)
  console.log('  已提交本仓口径修正')
}

// ── 5. 门禁 ────────────────────────────────────────────────────────────────────
// 先跑锚点检查：它只花 0.02 s，而它拦的是「本仓改造被静默吃掉」这类
// 几十秒门禁**永远看不见**的问题 —— 代码照样 typecheck 过、测试照样绿，
// 只是某个修复不在文件里了（S-375）。放全量门禁之前，坏了先报它。
console.log('\n[sync] 5.5/6 改造锚点…')
const anchors = run('node', ['scripts/check-sync-anchors.mjs'], { stdio: 'inherit' })
if (anchors.status !== 0) {
  die(
    '改造锚点丢了。这是静默回退，不是普通冲突 —— 逐条加回去再重跑。\n' +
      '  清单与理由：node scripts/check-sync-anchors.mjs --list'
  )
}

if (!skipChecks) {
  console.log('\n[sync] 6/6 门禁…')
  const ci = run('npm', ['run', 'ci:checks'], { stdio: 'inherit' })
  if (ci.status !== 0) {
    die(
      '门禁没过。修好后重跑本脚本（已合并的部分在 sync 分支上，安全）。\n' +
        '  实在要跳过门禁：npm run sync:upstream -- --skip-checks'
    )
  }
}

console.log('\n[sync] 完成。sync 分支已更新，接下来把树搬到公开分支：')
console.log('  npm run sync:publish')
