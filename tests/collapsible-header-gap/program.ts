// T-605 — 折叠块标题与内容的层次关系（替代 T-604 的 sticky 遮罩方案）。
//
// ── 方案沿革（为什么现在是这个样子）─────────────────────────────
//
// T-604 曾要求标题 `sticky`，于是需要外层满宽遮罩来挡从标题背后滚过的正文，
// 而满宽 + 底色把标题从「贴着文字的圆角药丸」变成一条横跨到底的浅色带，
// 四轮补丁互相牺牲（老大 2026-12-08 09:45「背景色圆角这些都搞坏了」）。
//
// T-605（老大 2026-12-08 10:36）彻底拆开：闸门搬进**折叠块内容盒**，
// 正文也一起进盒，于是标题永远在流内 —— **不需要 sticky，也就不需要遮罩**。
// 标题回到 T-598 验收时的模样：一层药丸，没有外层横条。
//
// 本套件钉：
//   1. 标题外层不用 sticky（它不再在一个被抽高的滚动容器里）；
//   2. 标题与内容之间仍有 15px 间隔；
//   3. 药丸外观在 button 上（圆角 + 半透明底 + 模糊 + py-1）；
//   4. 渲染层把正文接进内容盒，并且 transcript 不得被误合；
//   5. T-579 的封顶 / 跟底不被顺手改掉。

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
// T-611：三处盒内跟底都换成了同一个 hook（跟随改靠 `ResizeObserver` 盯几何，
// 不再靠 `children` 引用变化 + 「距离 < 24」判据）。断言跟着看 hook 本体。
const stickHook = stripComments(
  readFileSync(
    join(
      ROOT,
      'src',
      'renderer',
      'src',
      'components',
      'chat',
      'AssistantMessage',
      'use-stick-to-bottom.ts'
    ),
    'utf8'
  )
)

let checks = 0
function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

/** 标题外层 `<div className="pb-[15px]">` 的 className 字串。 */
function headerWrapperClass(source: string): string {
  const anchor = source.indexOf('onClick={handleToggle}')
  assert.ok(anchor >= 0, '找不到标题 button（onClick={handleToggle}）—— 结构已改名？')
  const open = source.lastIndexOf('<div', anchor)
  assert.ok(open >= 0, '标题 button 上面找不到外层 <div> —— 15px 留白层被删了？')
  const segment = source.slice(open, anchor)
  const match = /className="([^"]*)"/.exec(segment)
  assert.ok(match, '外层 <div> 上没有 className 字串')
  return match[1]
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

const headerOuter = headerWrapperClass(block)
const pill = stripComments(pillBranch(block))
// 注释里会反复提到“sticky”（讲清楚为什么不用它是必要的），断言只该看真的代码。
const blockCode = stripComments(block)

// ── 1. 标题外层：只负责 15px 留白，不 sticky、不遮罩 ───────────────
// T-605（老大 2026-12-08 10:36）：闸门搬进内容盒后标题永远在流内，
// sticky 及其配套的满宽遮罩一起被删 —— 那条分支不该再以任何形式回来。
check(
  !/sticky/.test(blockCode),
  'T-605：闸门已在内容盒里，标题永远在流内 —— 代码里不该再有 sticky（这就是 T-604 四轮遮罩的起因）'
)
check(
  /pb-\[15px\]/.test(headerOuter),
  '外层必须带 pb-[15px] —— 这是标题与内容之间的 15px 留白（老大 2026-12-07 17:47）'
)
check(
  !/(?:^|[\s'"`])bg-background/.test(headerOuter),
  '外层必须完全透明：不许挂底色 —— 否则又变成一条横跨到底的浅色带（老大 2026-12-08 09:45 打回的就是这个）'
)
check(
  !/backdrop-blur/.test(headerOuter),
  '外层必须完全透明：不许挂 backdrop-blur —— 模糊范围是满宽的，一样会显出横条'
)
check(
  !/rounded-/.test(headerOuter),
  '外层必须完全透明：不许挂圆角 —— 圆角是药丸（标题 button）的属性，透明的层要圆角只会让人以为它本可以有底色'
)

// ── 2. 标题 button：完全透明，只留文字与箭头 ──────────────────────
// 老大 2026-12-08 11:26：「完全透明，执行前和执行结束都是，不需要去研究其它乱七八糟」。
// 所以底色不许有任何不透明度、不许靠模糊凑 —— 只要一上 `bg-*` 或 `backdrop-blur-*`，
// 背景图上就会出现一块色块，无论多透都显突兀。
check(/rounded-md/.test(pill), '标题 button 保留 rounded-md —— 悬停时的观感仍按药丸处理')
check(
  !/bg-background/.test(pill),
  '标题 button 必须完全透明：不许挂底色（老大 2026-12-08 11:26）'
)
check(
  !/backdrop-blur/.test(pill),
  '标题 button 必须完全透明：不许挂 backdrop-blur —— 模糊范围会显成一块色块'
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

// ── 3. 渲染层：正文真的进了内容盒，且 transcript 不被误合 ──────────
check(
  renderDensityToOutputInside(shell),
  'T-605：极简档执行中要把 finalItems 渲染进 ExecutionProcessBlock 的内容盒'
)
check(
  /renderMode !== 'transcript'/.test(shell),
  'transcript 不渲染折叠块 —— 正文不能标成“已进盒”，否则整段消失'
)
check(
  !/stickyHeader/.test(shell),
  'T-605：stickyHeader 参数已删除（闸门在内容盒里，标题不再需要常驻）—— 渲染层不该再传'
)

function renderDensityToOutputInside(source: string): boolean {
  const idx = source.indexOf('const outputInsideProcessBlock')
  if (idx < 0) return false
  const slice = source.slice(idx, idx + 400)
  return /renderDensity === 'text'/.test(slice) && /hasProcessContent/.test(slice)
}

// ── 4. 滚动容器不许为这个间隔加 padding-top ──────────────────────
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

// ── 5. 功能侧不许被顺手改掉（T-579 的判据）──────────────────────
check(
  /maxHeight:\s*deriveCapMaxHeight/.test(shellBody),
  'T-579 的封顶必须仍在（maxHeight: deriveCapMaxHeight）'
)
// T-611：跟底从壳内联 effect 换到 `useStickToBottom` —— 但「跟到底」这件事本身不能被弄丢。
check(
  /useStickToBottom/.test(shellBody),
  'T-579 / T-611：CappedMessageShell 的跟底必须仍在（现在走 useStickToBottom）'
)
check(
  /el\.scrollTop = target/.test(stickHook),
  'T-579 的贴底必须仍在：hook 里必须真的写 scrollTop（目标由 resolveStickTarget 给出）'
)
check(
  /resolveStickTarget/.test(stickHook),
  'T-611：写出目标必须来自 resolveStickTarget（物理底），不许在 hook 里另算一个带提前量的目标'
)
check(
  !/\b24\b/.test(stickHook),
  'T-611：hook 里不许再出现「距离 < 24」当跟随判据 —— 内容长高时它必假，就是「跑着跑着就掉」的根因'
)

console.log(`passed: ${checks}`)
