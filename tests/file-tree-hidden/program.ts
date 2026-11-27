// T-362 · 文件树：「隐藏」与「贵目录」是两条规则，这条用例把分界线钉死。
//
// 老毛病（本需求的起因）：`IGNORED_DIRS` 把 `.git` / `.vscode` / `.idea` 和
// `node_modules` / `target` 混在一个名单里，`tree-item.tsx` 一命中就：
//   - 置灰，
//   - 点击走 `onPreview` 而不是 `onToggle` ⇒ 点「展开」弹出预览，只显示个「1」，
//   - 右键菜单丢掉「展开 / 新建 / 刷新」。
// 结果是 `.git` 点不开、`.wishful-claw` 点得开，两个都是隐藏目录却两种行为。
//
// 现在的口径：**以 `.` 开头 = 隐藏**，归「显示隐藏文件」勾选管（默认不列）；
// `IGNORED_DIRS` 只留不以 `.` 开头但很贵的目录。
//
// 这里不碰 React 组件，只锁纯函数与名单本身 —— 组件层的接线靠真机验。

import assert from 'node:assert/strict'
import {
  IGNORED_DIRS,
  filterHiddenEntries,
  isHiddenName
} from '../../src/renderer/src/components/cowork/file-tree-hidden'

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.strictEqual(actual, expected, message)
}

// ── 判据 1：`.github` 这类工作区里真在用的隐藏目录，不该再被钉死 ────────────
for (const name of ['.git', '.github', '.vscode', '.idea', '.cache', '.wishful-claw']) {
  check(!IGNORED_DIRS.has(name), `${name} 不该留在 IGNORED_DIRS：它是隐藏目录，归开关管`)
}

// ── 判据 2：贵目录继续置灰（列出来就是几百上千个子项，读一次界面就卡） ──────
for (const name of ['node_modules', 'target', 'dist', 'build', 'out', 'coverage']) {
  check(IGNORED_DIRS.has(name), `${name} 必须留在 IGNORED_DIRS：列出来太贵`)
}

// ── 判据 3：名单里不许出现以 `.` 开头的名字（两条规则混一起就是老 bug） ─────
for (const name of IGNORED_DIRS) {
  check(!isHiddenName(name), `IGNORED_DIRS 里不该有隐藏名字：${name}`)
}

// ── 判据 4：isHiddenName 只看前缀，不看别的 ────────────────────────────────
eq(isHiddenName('.git'), true, '.git 是隐藏')
eq(isHiddenName('.env.local'), true, '.env.local 是隐藏')
eq(isHiddenName('src'), false, 'src 不隐藏')
eq(isHiddenName('my.git'), false, '点不在开头就不算隐藏')
eq(isHiddenName(''), false, '空名字不算隐藏')

// ── 判据 5：默认（showHidden=false）整层以 `.` 开头的条目消失，顺序不动 ──────
const rootEntries = [
  { name: 'src', type: 'directory' },
  { name: '.git', type: 'directory' },
  { name: 'README.md', type: 'file' },
  { name: '.gitignore', type: 'file' },
  { name: 'node_modules', type: 'directory' },
  { name: '.wishful-claw', type: 'directory' }
]
const visible = filterHiddenEntries(rootEntries, false)
eq(visible.length, 3, '默认只留 3 个非隐藏条目')
eq(
  visible.map((entry) => entry.name).join(','),
  'src,README.md,node_modules',
  '过滤只删隐藏项，不重排'
)

// ── 判据 6：勾上后原样返回（.git / .wishful-claw 能被列出来去展开） ─────────
eq(filterHiddenEntries(rootEntries, true), rootEntries, '勾上时是同一个数组，一个都不删')

// ── 判据 7：排序不因过滤而错乱（目录优先仍由 sortEntries 负责，这里只验不删非隐藏）
const onlyHidden = [{ name: '.git' }, { name: '.vscode' }]
eq(filterHiddenEntries(onlyHidden, false).length, 0, '整层都是隐藏项时返回空')
eq(filterHiddenEntries(onlyHidden, true).length, 2, '勾上后两个都在')

// ── 判据 8：空列表不炸 ────────────────────────────────────────────────────
eq(filterHiddenEntries([], false).length, 0, '空列表默认返回空')
eq(filterHiddenEntries([], true).length, 0, '空列表勾上也返回空')

console.log(`file-tree-hidden: ${checks} 项检查通过`)
