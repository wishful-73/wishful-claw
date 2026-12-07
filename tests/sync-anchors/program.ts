/*
 * 改造锚点检查的回归（S-375 根因）。
 *
 * 钉三件事：
 *   1. 真的会失败 —— 把某条锚点从文件里抹掉，检查必须退出码 1 并指名道姓地点出那条；
 *      这个测试是本文件存在的主要理由，「检查永远通过」比没有检查更糟。
 *   2. 整个文件不见了也要报（同步把路径弄错时会这样）。
 *   3. 成功时不吵 —— 退出码 0，且只打一行。
 *
 * 做法：把 `scripts/`「`src/` 的相关文件抄到一个临时仓，跑真脚本。
 * 不 mock —— mock 掉的正是「读真实文件」这件事，而那正是被测行为。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

// 测试都从仓库根跑（`npm run test:sync-anchors`）。不用 `import.meta.url`：
// esbuild 打成 cjs 后它是 undefined，本项目其它套件也踩过这个坑。
const projectRoot = resolve(process.cwd())

let checks = 0
function ok(condition: boolean, message: string): void {
  checks++
  assert.ok(condition, message)
}

/** 建一个只含被测脚本与其依赖的最小仓，返回根目录。 */
function makeSandbox(): string {
  const root = mkdtempSync(join(tmpdir(), 'anchors-'))
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true })
  cpSync(join(projectRoot, 'scripts/check-sync-anchors.mjs'), join(root, 'scripts/check-sync-anchors.mjs'))
  cpSync(join(projectRoot, 'scripts/lib/sync-anchors.mjs'), join(root, 'scripts/lib/sync-anchors.mjs'))

  // 锚点清单里提到的文件，一律照当前仓的真实内容铺进去。
  const anchorsSrc = readFileSync(join(projectRoot, 'scripts/lib/sync-anchors.mjs'), 'utf8')
  const files = [...anchorsSrc.matchAll(/file: '([^']+)'/g)].map((m) => m[1])
  for (const rel of new Set(files)) {
    const dst = join(root, rel)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(join(projectRoot, rel), dst)
  }
  return root
}

function runCheck(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(root, 'scripts/check-sync-anchors.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8'
  })
}

// ── 1. 原样一份：必须通过且只打一行 ──────────────────────────────────
{
  const root = makeSandbox()
  const r = runCheck(root)
  ok(r.status === 0, `未改动时应通过，实际退出码 ${r.status}：${r.stderr}`)
  const lines = r.stdout.trim().split('\n').filter(Boolean)
  ok(lines.length === 1, `通过时只打一行，实际 ${lines.length} 行`)
  ok(lines[0].includes('改造锚点都在'), '通过时的文案要说清楚是什么在')
  rmSync(root, { recursive: true, force: true })
}

// ── 2. 抹掉一条锚点：必须失败并点名 ──────────────────────────────────
{
  const root = makeSandbox()
  const target = join(root, 'src/tauri/nsis/installer.nsi')
  const text = readFileSync(target, 'utf8')
  const needle = 'RmDir /r "$PROFILE\\.wishful-claw"'
  ok(text.includes(needle), '前置：这条锚点本来在文件里')

  // 这正是 S-375 在真实世界里发生的样子：整行凭空消失，没有冲突标记。
  writeFileSync(target, text.replace(needle, ''), 'utf8')

  const r = runCheck(root)
  ok(r.status === 1, `抹掉锚点后应退出 1，实际 ${r.status}`)
  ok(r.stderr.includes('src/tauri/nsis/installer.nsi'), '报错里要有文件名')
  ok(r.stderr.includes('RmDir'), '报错里要点出缺的是哪一行')
  ok(r.stderr.includes('1/'), `报错里要有计数，实际：${r.stderr.split('\n')[0]}`)
  rmSync(root, { recursive: true, force: true })
}

// ── 3. 整个文件不见了：也要报，且文案不同 ────────────────────────────
{
  const root = makeSandbox()
  rmSync(join(root, 'src/shared/data-dir.ts'), { force: true })
  const r = runCheck(root)
  ok(r.status === 1, `文件消失后应退出 1，实际 ${r.status}`)
  ok(r.stderr.includes('整个不见了'), `要能区分「文件没了」与「行没了」：${r.stderr}`)
  ok(r.stderr.includes('src/shared/data-dir.ts'), '报错里要有消失的文件名')
  rmSync(root, { recursive: true, force: true })
}

// ── 4. --list 不检查、只列清单（同步脚本报错后让人照着加回来）──────────
{
  const root = makeSandbox()
  rmSync(join(root, 'src/shared/data-dir.ts'), { force: true })
  const r = runCheck(root, '--list')
  ok(r.status === 0, `--list 不该因为文件缺失而失败，实际 ${r.status}`)
  ok(r.stdout.includes('←'), '--list 每条都要带理由，用 ← 引出')
  rmSync(root, { recursive: true, force: true })
}

console.log(`改造锚点：${checks} 条断言通过`)
