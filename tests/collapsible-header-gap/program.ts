// T-604 — 折叠块标题与内容之间的间隔（15px），以及「两层分工」的观感约束。
//
// ── 方案沿革（为什么现在是这个样子）──────────────────────────────
//
// 老大 2026-12-07 17:47：「就是折叠块下的内容区域一个 padding-top 15px 就可以了」
//
// 那 15px 一开始挂在 sticky 标题的 `::after` 上（向下延伸一条同色遮罩）。但那个做法
// 要求「承载 sticky 的必须是满宽层，否则正文从标题右侧整片透出」—— 而满宽 + 底色，
// 就把标题从「贴着文字的圆角药丸」变成一条横跨到底的浅色带。
//
// 老大 2026-12-08 09:45：「高度可以了，但是背景色圆角这些都搞坏了」
// 老大 2026-12-08 10:07：「当前折叠块标题，增加一个外层 完全透明，然后标题本身处理圆角
//                        这些不可以么？」
//
// 于是定案为**两层分工**：
//
//   · 外层 `<div>`：只管 `sticky` 定位和标题下方 15px 留白，**完全透明**
//     （无底色、无 backdrop-blur、无圆角）—— 它不参与观感，所以不会变成一条横条；
//   · 标题 `<button>`：药丸外观全在这里（`rounded-md` + `bg-background/85`
//     + `backdrop-blur-sm`），宽度随文字，与 T-598 验收时一致。
//
// 15px 用外层 div 的 `pb-[15px]`：透明层上留白天然不显形，不需要给自己算宽度。
//
// 本套件钉：
//   1. 外层是透明的（没有底色 / 模糊 / 圆角），且带 sticky + 15px 留白；
//   2. 药丸外观在 button 上（圆角 + 半透明底 + 模糊 + py-1 文字位置）；
//   3. 滚动容器上**没有**为这个间隔加的 padding-top（防止后人「更直观地」改回去）；
//   4. T-579 的三条功能（封顶 / 跟底 / 标题常驻）不被顺手改掉。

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

/** 把 `stickyHeader && (...) | '...'` 那一段切出来 —— 它是外层透明层。 */
function stickyBranch(source: string): string {
  const start = source.indexOf('stickyHeader &&')
  assert.ok(start >= 0, '找不到 stickyHeader 分支 —— 选择器已改名？')
  // 先跳过 `&&` 与空白，看第一个字符是什么：
  //   · 字符串（`'sticky top-0 ...'`）—— 取到引号闭合；
  //   · 括号（`(...)` / `[...]`）—— 做深度配对。
  // 不能直接“找第一个 ( 或 [”：字符串里的 `pb-[15px]` 会被当成数组开头（踩过）。
  let i = start + 'stickyHeader &&'.length
  while (i < source.length && /\s/.test(source[i])) i++
  const first = source[i]
  if (first === "'" || first === '"' || first === '`') {
    const quote = first
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === '\\') {
        j++
        continue
      }
      if (source[j] === quote) return source.slice(i, j + 1)
    }
    throw new Error('stickyHeader 分支的字符串没有闭合')
  }
  if (first !== '(' && first !== '[') {
    throw new Error(`stickyHeader 分支后面不是字符串也不是括号（实际是 ${JSON.stringify(first)}）`)
  }
  let depth = 0
  for (let j = i; j < source.length; j++) {
    const ch = source[j]
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') {
      depth--
      if (depth === 0) return source.slice(i, j + 1)
    }
  }
  throw new Error('stickyHeader 分支括号不配对')
}

/** 标题 `<button>` 的 className 分支（药丸外观都在这里）。 */
function pillBranch(source: string): string {
  const anchor = source.indexOf('onClick={handleToggle}')
  assert.ok(anchor >= 0, '找不到标题 button（onClick={handleToggle}）—— 结构已改名？')
  const start = source.indexOf('className={cn(', anchor)
  assert.ok(start > 0, '标题 button 上找不到 className={cn(...)}')
  let depth = 0
  for (let i = start + 'className='.length; i < source.length; i++) {
    const ch = source[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error('标题 button 的 className 括号不配对')
}

const sticky = stickyBranch(block)
const pill = stripComments(pillBranch(block))

/** 去掉注释 —— 断言只该看真的类名，不该被注释里的历史字样绊倒。 */
function stripComments(source: string): string {
  return (
    source
      // 块注释 `/* ... */`（含注释里的 `-mx-2` 这种说明）
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      // 行注释：本仓 JSX 里的注释都是整行 `// ...`，避免误删 `http://`
      .split('\n')
      .map((line) => (/^\s*\/\//.test(line) ? ' ' : line))
      .join('\n')
  )
}

// ── 1. 外层：透明，只负责定位与留白 ──────────────────────────────
check(/sticky/.test(sticky), '外层必须有 sticky —— 否则标题会跟着内容一起滚走（T-579）')
check(/top-0/.test(sticky), '外层必须 sticky top-0')
check(
  /pb-\[15px\]/.test(sticky),
  '外层必须带 pb-[15px] —— 这是标题与内容之间的 15px 留白（T-604 的正文要求）'
)
check(
  !/(?:^|[\s'"`])bg-background/.test(sticky),
  '外层必须完全透明：不许挂底色 —— 否则又变成一条横跨到底的浅色带（老大 2026-12-08 09:45 打回的就是这个）'
)
check(
  !/backdrop-blur/.test(sticky),
  '外层必须完全透明：不许挂 backdrop-blur —— 模糊范围是满宽的，一样会显出横条'
)
check(
  !/rounded-/.test(sticky),
  '外层必须完全透明：不许挂圆角 —— 圆角是药丸（标题 button）的属性，透明的层要圆角只会让人以为它本可以有底色'
)

// ── 2. 药丸外观在标题 button 上（T-598 验收过的样子）──────────────
check(/rounded-md/.test(pill), '标题 button 必须保留 rounded-md —— 用药丸观感（T-598）')
check(
  /bg-background\/85/.test(pill),
  '标题 button 必须带半透明底（bg-background/85）—— 遮住从它背后滚过的内容'
)
check(
  /backdrop-blur-sm/.test(pill),
  '标题 button 必须带 backdrop-blur-sm —— 与 SessionTodoPanel / 贴底按钮同一套浮层观感（T-598）'
)
check(/py-1/.test(pill), '标题 button 的文字位置必须仍是 py-1（T-598 已验收）')
check(
  /px-2/.test(pill),
  '标题 button 必须带 px-2：文字缩进 8px，且不能靠 -mx-2 横向外推（否则左圆角会被 overflow 裁平，T-598）'
)
check(
  !/-mx-2/.test(pill),
  '标题 button 不许出现 -mx-2 —— 横向外推会让左圆角被 overflow-y-auto 裁平（T-598 左侧无圆角的根因）'
)

// ── 2.5. 承载 sticky 的必须是容器元素，不是 button ────────────────
const beforeSticky = block.slice(0, block.indexOf('stickyHeader &&'))
const tail = beforeSticky.slice(-400)
check(
  /<div\s*\n?\s*className=\{cn\(\s*$/.test(tail) || /<div[^>]*>\s*$/.test(tail),
  '承载 sticky 的必须是一个容器 <div>，不能直接挂在 <button> 上'
)
check(!/flex|inline-flex/.test(sticky), '外层透明分支里不许出现 flex —— 那会让它 shrink-to-fit，留白只盖住文字宽度')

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
