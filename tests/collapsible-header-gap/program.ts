// T-604 — 折叠块标题与内容之间的间隔（15px），钉死「间隔长在标题上，不长在内容上」。
//
// 老大 2026-12-07 17:47 原话：
//
//   「就是折叠块下的内容区域一个 padding-top 15px 就可以了。当然需要看你自己的想法」
//
// 想法的分歧只有一处，也是这个套件存在的理由：
//
//   极简档执行中，**唯一的滚动条在最外层 `CappedMessageShell`（40vh）**，而它是：
//     · 滚动内容 —— 上面任何 padding 都属于内容，会跟着一起向上滚出可视区；
//     · 永远贴底 —— 内容顶部那份 padding 根本不在可视区里。
//   所以给内容加 `padding-top: 15px`，滚动时那 15px 一路滚走，内容照样贴着标题字底边被切。
//
// 能形成「滚到某条线就看不见」的，只有包裹在 **sticky 标题自身**上的底色：
// 标题底色向下多盖 15px —— 静止时是留白，滚动时正好在那里挡住内容。
//
// 本套件因此钉两条：
//   1. sticky 标题上有 15px 的向下延伸（after 伪元素 + 同色 + 同 backdrop-blur）；
//   2. 滚动容器上**没有**为这个间隔加的 padding-top（防止后人「更直观地」改回去）。
//
// 以及一条反向保护：这 15px 不许写进标题自身的 padding（那会把文字抬上去，
// 破坏 T-598 已验收的 `py-1` 文字位置）。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 不能用 `import.meta.url`：esbuild 打成 CJS 后它是空的（T-587 踩过）。
// 产物落在 tests/collapsible-header-gap/out/program.cjs，所以要从 out 往上三层才是仓库根。
const ROOT = join(__dirname, '..', '..', '..')

const block = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'chat', 'AssistantMessage', 'execution-process-block.tsx'),
  'utf8'
)
const shell = readFileSync(
  join(ROOT, 'src', 'renderer', 'src', 'components', 'chat', 'AssistantMessage', 'content-renderer.tsx'),
  'utf8'
)

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/** 把 `stickyHeader && (...)` 那一段切出来 —— 只看标题的类名，别的地方的 sticky 无关。 */
function stickyBranch(source: string): string {
  const start = source.indexOf('stickyHeader &&')
  assert.ok(start >= 0, '找不到 stickyHeader 分支 —— 选择器已改名？')
  // 从第一个 `(` 或 `[` 开始做配对，取到与之匹配的闭合符 —— 不猜缩进，也不怕以后加条目。
  const openParen = source.indexOf('(', start)
  const openBracket = source.indexOf('[', start)
  const open = (openParen < 0
    ? openBracket
    : openBracket < 0
      ? openParen
      : Math.min(openParen, openBracket)) as number
  check(open > 0, 'stickyHeader 分支后面找不到括号')
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const ch = source[i]
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  throw new Error('stickyHeader 分支括号不配对')
}

const sticky = stickyBranch(block)

// ── 1. 间隔必须长在 sticky 标题上 ────────────────────────────────
check(/after:h-\[15px\]/.test(sticky), 'sticky 标题必须有 15px 的向下延伸（after:h-[15px]）')
check(/after:top-full/.test(sticky), '延伸块必须从标题底边往下（after:top-full），不能盖住标题文字')
check(/after:inset-x-0/.test(sticky), '延伸块要横向铺满标题宽度，否则下方留白只挡住中间一截')
check(
  /after:bg-background\/85/.test(sticky),
  '延伸块底色必须与标题一致（bg-background/85），否则会在标题下方露一条色差'
)
check(
  /after:backdrop-blur-sm/.test(sticky),
  '延伸块必须同样 backdrop-blur-sm —— 否则渐变/背景图会在这一条断开'
)
check(/after:pointer-events-none/.test(sticky), '延伸块只是遮罩，不许拦截标题的点击（折叠/展开）')
check(/after:absolute/.test(sticky), '延伸块必须 absolute 定位，才能以 sticky 标题为包含块')

// ── 2. 不许把间隔算进标题自己的 padding ──────────────────────────
// T-598 定的文字位置是 `py-1`；改成 pb-[15px] 会把文字往上顶，等于偷偷改了已验收的样子。
check(
  !/(?:^|\s)pb-\[\d+px\]/.test(sticky),
  'sticky 标题的 padding 不许出现 pb-[..px] —— 间隔要盖在下方，不是把标题撑高'
)
check(!/(?:^|\s)mb-\[\d+px\]/.test(sticky), 'sticky 标题不许用 mb-[..px] 当间隔 —— sticky 的外边距会跟着滚')

// ── 2.5. 承载 sticky 的那一层必须满宽，不能是 shrink-to-fit 的元素 ──────
//
// 老大 2026-12-08 08:4x 打回：「元素还是跑到内容还是会滚动到标题背后去」。
//
// 根因不在 15px：15px 色带早在 `a552330` 就渲染了（CDP 实测 `::after` content=""、height=15px）。
// 真正的原因是 sticky 与背景**挂在 `<button>` 上**，而 button 是 shrink-to-fit：
// CDP 实测标题宽 121px、父容器 772px —— 背景只盖住文字那一小段宽，
// 正文从右侧整片透出。所以这一条钉：
//
//   · sticky 分支必须包在一个容器元素上（背景才有整行宽度）；
//   · sticky 分支里不许出现 `flex`、`inline-flex`（那是 button 的 shrink-to-fit 配方）。
const beforeSticky = block.slice(0, block.indexOf('stickyHeader &&'))
const tail = beforeSticky.slice(-400)
check(
  /<div\s*\n?\s*className=\{cn\(\s*$/.test(tail) || /<div[^>]*>\s*$/.test(tail),
  '承载 sticky 的必须是一个满宽容器（<div className={cn(...)}>），不能直接挂在 <button> 上'
)
check(!/flex|inline-flex/.test(sticky), 'sticky 分支里不许出现 flex —— shrink-to-fit 会让背景只有文字那么宽')

// ── 3. 滚动容器不许为这个间隔加 padding-top ──────────────────────
function cappedShell(source: string): string {
  const start = source.indexOf('function CappedMessageShell')
  assert.ok(start >= 0, '找不到 CappedMessageShell —— 滚动容器已改名？')
  // 按区间取：从函数定义到下一个 export 之前。不能用大括号配对 ——
  // 函数的第一个 `{` 是参数解构，配对到那里就停了。
  const end = source.indexOf('export function ContentRenderer', start)
  check(end > start, '无法确定 CappedMessageShell 的结尾')
  return source.slice(start, end)
}

const shellBody = cappedShell(shell)
check(
  !/pt-\[\d+px\]/.test(shellBody),
  'CappedMessageShell 不许有 pt-[..px] —— 那是滚动内容上的 padding，会跟着滚走，形成不了可见间隔'
)
check(
  !/paddingTop/.test(shellBody),
  'CappedMessageShell 不许内联 paddingTop —— 同上，滚动内容上的留白滚起来就没了'
)

// ── 4. 功能侧不许被顺手改掉（T-579 的判据）──────────────────────
check(
  /maxHeight:\s*deriveCapMaxHeight/.test(shellBody),
  'T-579 的封顶必须仍在（maxHeight: deriveCapMaxHeight）'
)
check(
  /el\.scrollTop = el\.scrollHeight/.test(shellBody),
  'T-579 的贴底必须仍在（scrollTop = scrollHeight）'
)

console.log(`passed: ${checks}`)
