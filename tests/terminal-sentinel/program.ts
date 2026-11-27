/*
 * 常驻终端哨兵过滤（T-304 判据 8/9）。
 *
 * 存在理由：交互 shell 会把写进 pty 的**整条命令**回显出来，那条命令里带着哨兵代码的
 * 字面量。2026-11-16 实测，`tail` 里能看到：
 *
 *   $wcok = $?; $wccode = $LASTEXITCODE; … ; Write-Output ("__WC_DONE_26197178eb48d882__:$wcres")
 *
 * 原来 `stripSentinel` 只认 `__WC_DONE_<token>__:<数字>`，这行不含 `:数字`，于是漏给模型
 * 和用户 —— 判据 8/9 一直没达成，而单据写着「已实施」。
 *
 * 这一套钉死四件事：
 *   ① PowerShell / sh 两种包装形态的回显都能被清干净；
 *   ② **用户真敲的命令本体要留下** —— 回显行里用户命令与包装段在同一条线上，
 *      整行删会把用户那句一起吞掉，这是本测试最重要的一条；
 *   ③ 真正的哨兵输出行也不能漏；
 *   ④ 不含哨兵的普通输出**一个字节都不动**（过滤不能变成「顺手改输出」）。
 *
 * ⚠️ 这些模板与 `terminal-handlers.ts` 的 `wrapWithSentinel` 是**同一份契约**。
 * 改了包装模板，这里会红 —— 那是提醒你去同步 ECHO_WRAPPER_PATTERN，不是让你改模板常量。
 */

import assert from 'node:assert/strict'
import { stripSentinel, extractSentinelCode } from '../../src/shared/terminal-sentinel'

let checks = 0

function check(condition: unknown, description: string): void {
  checks += 1
  assert.ok(condition, description)
}

function eq(actual: unknown, expected: unknown, description: string): void {
  checks += 1
  assert.strictEqual(actual, expected, description)
}

// 16 位十六进制，与 wrapWithSentinel 的 randomBytes(8).toString('hex') 同形。
const TOKEN = '26197178eb48d882'
const OTHER = 'b0b2cc06bb1f7de6'

// ── 包装模板（契约副本，见文件头 ⚠️） ──────────────────────────────────────

/** PowerShell 分支：`$global:LASTEXITCODE = $null; <cmd> ; <取码并打印哨兵>` */
function psWrapper(cmd: string, token: string): string {
  return (
    `$global:LASTEXITCODE = $null; ${cmd} ; ` +
    `$wcok = $?; $wccode = $LASTEXITCODE; ` +
    `if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; ` +
    `Write-Output ("__WC_DONE_${token}__:$wcres")`
  )
}

/** sh 分支：`(<cmd>) ; echo "__WC_DONE_<token>__:$?"` */
function shWrapper(cmd: string, token: string): string {
  return `(${cmd}) ; echo "__WC_DONE_${token}__:$?"`
}

// ── ① 两种形态的回显都要清干净 ────────────────────────────────────────────

const psEcho = stripSentinel(psWrapper('echo hi', TOKEN))
check(!psEcho.includes('__WC_DONE_'), '① PowerShell 回显：不含 __WC_DONE_')
check(!psEcho.includes('$wcok'), '① PowerShell 回显：取码代码被删掉')
check(psEcho.includes('echo hi'), '① PowerShell 回显：用户命令本体保留')

const shEcho = stripSentinel(shWrapper('ls -la', TOKEN))
check(!shEcho.includes('__WC_DONE_'), '① sh 回显：不含 __WC_DONE_')
check(shEcho.includes('ls -la'), '① sh 回显：用户命令本体保留')

// ── ② 用户命令与包装段同行时，只删包装段 ──────────────────────────────────

// 真实场景：回显是「用户命令 ; 包装段」一整行，前面还有提示符。
const psLine = `PS D:\\claw\\wishful-claw> ${psWrapper('git status', TOKEN)}\r\n`
const psStripped = stripSentinel(psLine)
check(!psStripped.includes('__WC_DONE_'), '② 同行：哨兵字面量被删')
eq(psStripped.trim(), 'PS D:\\claw\\wishful-claw> git status', '② 同行：提示符 + 用户命令原样留下')

// 带分号的用户命令：用户自己那句里的分号不能被误当成包装起点。
const semi = `PS D:\\x> ${psWrapper('echo a; echo b', OTHER)}`
const semiStripped = stripSentinel(semi)
check(semiStripped.includes('echo a; echo b'), '② 用户命令自带分号：整句保留')
check(!semiStripped.includes('__WC_DONE_'), '② 用户命令自带分号：哨兵仍被删')

// ── ③ 真正的哨兵输出行 ────────────────────────────────────────────────────

// T-340：期望从 `'ok\n\n'` 改成 `'ok\n'`。
// 旧行为把哨兵行删成**空行**留在那里，以前靠 `/[ \t]+$/gm` 收尾——
// 而那一条会连用户输出的行尾空格一起削（本单要修的缺陷）。
// 现在哨兵独占一行时连行尾换行一起删，不再留空行。
eq(stripSentinel(`ok\n__WC_DONE_${TOKEN}__:3\n`), 'ok\n', '③ 哨兵行整行删除，不留空行')
eq(stripSentinel(`a\n__WC_DONE_${TOKEN}__:0\nb`), 'a\nb', '③ 哨兵行夹在中间：上下文接上，不留空行')
eq(stripSentinel(`a\n__WC_DONE_${TOKEN}__:0\r\nb`), 'a\nb', '③ CRLF 下同样整行删除')
eq(extractSentinelCode(`__WC_DONE_${TOKEN}__:3`), 3, '③ 退出码取得出来')
eq(extractSentinelCode('no sentinel here'), undefined, '③ 没有哨兵 ⇒ undefined')

// 一段输出里挂了两条历史哨兵：取最后一次。
eq(
  extractSentinelCode(`__WC_DONE_${TOKEN}__:1\n__WC_DONE_${OTHER}__:0`),
  0,
  '③ 多条哨兵取最后一次'
)

// ── ④ 不含哨兵的普通输出一个字节不动 ──────────────────────────────────────

const plain = 'hello\nworld\r\nPS D:\\claw> '
eq(stripSentinel(plain), plain, '④ 普通输出未变（含 CRLF）')

// 用户自己打印的普通文本里恰好有 $? 之类，不能被当成包装段。
const lookalike = 'the answer is $wcok = $?; nothing else'
check(stripSentinel(lookalike).includes('the answer is'), '④ 形似但不是包装：保留')

// ── ④b T-340：文本里**有**哨兵时，用户输出仍然一个字节不动 ────────────────
//
// 上面那条④之所以过，只因为输入里没有哨兵、走了早返回——
// 从来没在「有哨兵」的前提下验过，是假通过。下面这几条补上。
const withSentinel = `col1   col2   \n|---|---|  \n__WC_DONE_${TOKEN}__:0\nhard break  `
eq(
  stripSentinel(withSentinel),
  'col1   col2   \n|---|---|  \nhard break  ',
  '④b 有哨兵时：行尾空格、表格对齐、硬换行全部保留'
)
// 末尾就是行尾空格的最后一行（没有换行收尾）
eq(
  stripSentinel(`x\n__WC_DONE_${TOKEN}__:0\ntrailing   `),
  'x\ntrailing   ',
  '④b 最后一行的行尾空格也不能动'
)
// Tab 也不动
eq(stripSentinel(`a\t\t\n__WC_DONE_${TOKEN}__:0\n`), 'a\t\t\n', '④b 行尾 Tab 保留')

// ── ⑤ T-336：折行重绘把包装尾巴截断（2026-11-16 实测形态） ────────────────
//
// 上面 ①② 用的是**理想形态**：一行 224 字符宽宽松松地留在缓冲里。
// 真实 pty 里它不是这样：PSReadLine 按列宽折行，折行处会插入光标定位，
// 并且在滚动时**从头重画一遍**，于是缓冲里留下「画到一半的残缺尾巴 + 整行重画」。
//
// 2026-11-16 实测 6 轮里 4 轮漏出，形态固定为下面两种（残缺处不带 `:数字`，
// 所以 SENTINEL_PATTERN 匹配不到，只能靠 ECHO_WRAPPER_PATTERN 兜）。

// 形态 1：尾巴被打断成 `$wcre>`（`s`、`s"`、`)` 三个字符丢了）。
const broken1 = `Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`
check(!stripSentinel(broken1).includes('__WC_DONE_'), '⑤ 残缺尾巴 $wcre> 被删')

// 形态 2：尾巴被换行切断在 token 后面。
const broken2 = `Write-Output ("__WC_DONE_${TOKEN}__
> `
check(!stripSentinel(broken2).includes('__WC_DONE_'), '⑤ 尾巴被换行切断时被删')

// 形态 3：整条回显行（带取码代码）—— 真实命令里这一段一定在前面。
const broken3 = `$wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`
const b3 = stripSentinel(broken3)
check(!b3.includes('__WC_DONE_'), '⑤ 完整前缀 + 残缺尾巴：哨兵字面量被删')
check(!b3.includes('$wcok'), '⑤ 完整前缀 + 残缺尾巴：取码代码被删')

// 用户命令本体必须仍然活着（这是 ② 在残缺形态下的同一判据）。
const brokenWithCmd = `$global:LASTEXITCODE = $null; npm run build ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`
const b4 = stripSentinel(brokenWithCmd)
check(!b4.includes('__WC_DONE_'), '⑤ 残缺形态：哨兵被删')
check(b4.includes('npm run build'), '⑤ 残缺形态：用户命令本体保留')

// ── ⑦ T-345 重绘残影 `$> ` 落在行首（2026-11-16 自查，构造四形态） ──────────
//
// dev 报的「第二次 start 漏出哨兵，还带个 `$>` 残渣」，用项目自己的 stripSentinel
// 四种形态一测就定了：决定因素**不是尾巴残不残缺**，而是回显里有没有那截残影。
// 尾巴**完整**的那种也漏 —— 因为残影在行首，分支 B 的 `^` 落不到包装字面量上。
check(
  !stripSentinel(`$> Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`).includes('__WC_DONE_'),
  '⑦ 残影 + 残缺尾巴：被删'
)
check(
  !stripSentinel(`$> Write-Output ("__WC_DONE_${TOKEN}__:$wcres")`).includes('__WC_DONE_'),
  '⑦ 残影 + 完整尾巴：被删（决定因素是残影，不是尾巴）'
)
// 40 列下残影更长（T-339 实测是 `$g>`），也必须是同一条路
check(
  !stripSentinel(`$g> Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`).includes('__WC_DONE_'),
  '⑦ 40 列的 `$g>` 残影：被删'
)
// 行中残影（用户命令回显在前）—— 用户命令本体必须活着
const midGhost = stripSentinel(`echo hi ; $> Write-Output ("__WC_DONE_${TOKEN}__:$wcre>`)
check(!midGhost.includes('__WC_DONE_'), '⑦ 行中残影：哨兵被删')
check(midGhost.includes('echo hi'), '⑦ 行中残影：用户命令本体保留')

// ── ⑧ T-346 提示符行里的假提示符 `>$> ` ────────────────────────────────
//
// T-345 把哨兵剥干净后，dev 那句「还带个 `$> ` 残渣」还在：假定符后面留着一截重绘孤儿。
// 限定「行首是 `PS …>`」才剥，所以边界是「不误删用户输出」——下面两条反向用例就是钉它。
const ghostPs = stripSentinel(`PS D:\\claw\\wishful-claw>$> echo wc-reuse-A\n__WC_DONE_${TOKEN}__:0\n`)
check(!ghostPs.includes('$> '), '⑧ 提示符行里的 `$>` 被剥')
check(ghostPs.includes('echo wc-reuse-A'), '⑧ 命令本体仍在')
check(ghostPs.includes('PS D:\\claw\\wishful-claw>'), '⑧ 真提示符保留')

// 40 列的残影是 `$g>`（T-339 实测），同一路
check(
  !stripSentinel(`PS D:\\ws>$g> echo x\n__WC_DONE_${TOKEN}__:0\n`).includes('$g> '),
  '⑧ 40 列的 `$g>` 假定符被剥'
)

// 反向：用户自己打印的 `$>` 不许动（没带 `PS …>` 前缀就不剥）
const userDollar = stripSentinel(`a > b $> c\n__WC_DONE_${TOKEN}__:0\n`)
check(userDollar.includes('$> c'), '⑧ 用户输出里的 `$>` 不删（没 PS 提示符就不碰）')

// ── ⑥ T-336 真机抽取（40 列 pty，2026-11-16 第三轮取证） ───────────────────
//
// 下面两段是从真实 pty 缓冲里原样拷出来的（`.wishful-claw/notes/t336-raw2.json`），
// 不是手写构造的。第 5、6 轮漏出的就是它们。
//
// 关键：`Write-Output` 自己被折成了 `Wri` + 换行 + `te-Output`。
// 只要重画/折行的断点落在字面量内部，逐字匹配就永远追不上 —— 这就是 T-336 的根因，
// 不是「尾巴截断」而是「字面量自身被切开」。因此 `loosely()` 必须承担这一层。

const real1 =
  `$wcres = $wccode } elseif ($wcok)\n) { $wcres = 0 } else { $wcres = 1 }; Wri\nite-Output ("__WC_` +
  `DONE_${TOKEN}__\n> `
const r1 = stripSentinel(real1)
check(!r1.includes('__WC_DONE_'), '⑥ 真机：折行处字符重复 → 哨兵被删')
check(!r1.includes('$wcres'), '⑥ 真机：折行处字符重复 → 取码代码被删')

// 干净折行（断点处的字符不重复）也必须能处理 —— 两种都会出现，不能只顾一种。
const real1b =
  `$wcres = $wccode } elseif ($wcok)\n) { $wcres = 0 } else { $wcres = 1 }; Wri\nte-Output ("__WC_` +
  `DONE_${TOKEN}__\n> `
check(!stripSentinel(real1b).includes('__WC_DONE_'), '⑥ 真机：干净折行 → 哨兵被删')

// 同一份缓冲前面还带着用户命令：`echo hi` 必须留。
const real2 =
  `PS D:\\claw> $global:LASTEXITCODE = $null; echo hi ; $wcok = $?; $wccode = $LASTEXITCODE; ` +
  `if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok)\n) { $wcres = 0 } else { $wcres = 1 }; ` +
  `Wri\nite-Output ("__WC_DONE_${TOKEN}__\n> `
const r2 = stripSentinel(real2)
check(!r2.includes('__WC_DONE_'), '⑥ 真机：带用户命令 → 哨兵被删')
check(r2.includes('echo hi'), '⑥ 真机：带用户命令 → 命令本体保留')

// ── ⑦ T-339 真机：重绘残影把提示符 `>` 插进了命令头部 ───────────────────
//
// 输入取自 `.wishful-claw/notes/t336b-dollar-raw.json` 的 `toPlainText` 产出，
// 不是手写。原始字节（80 列）是：
//   `<ESC>[93m$` `<ESC>[?25l<ESC>[1;24H` `> ` `<ESC>[92m$global:LASTEXITCODE …`
// 即：先画命令头一个字符，再回退把提示符的 `>` 重画，最后从头整条重画。
// 剥离时从完整字面量处才匹配得上，留下的就是 `$> ` 那截孤儿。

// 80 / 60 / 120 列的形态：孤儿只有 `$`。
const residue1 = `$> $global:LASTEXITCODE = $null; echo dollar-probe-80 ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; Write-Output ("__WC_DONE_${TOKEN}__:$wcres")\ndollar-probe-80\n`
const a1 = stripSentinel(residue1)
check(!a1.includes('$>'), '⑦ 80 列：不以 $> 开头')
check(a1.startsWith('echo dollar-probe-80'), '⑦ 80 列：剥完直接从用户命令开始')

// 40 列：孤儿长到 `$g`（折行点更靠前）。
const residue2 = `$g> $global:LASTEXITCODE = $null; echo dollar-probe-40 ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 }; Write-Output ("__WC_DONE_${TOKEN}__:$wcres")\ndollar-probe-40\n`
const a2 = stripSentinel(residue2)
check(!a2.includes('$g>'), '⑦ 40 列：不以 $g> 开头')
check(a2.startsWith('echo dollar-probe-40'), '⑦ 40 列：剥完直接从用户命令开始')

// 反证：用户自己写重定向符号 `>` 时不能被误吃（判据 3）。
const redirect = 'echo "a > b"\nls > out.txt\nPS D:\\claw> '
check(stripSentinel(redirect) === redirect, '⑦ 反证：普通输出里的 > 一个字节不动')

// 再一层反证：形如 `$x> ` 但不是我们包装的文本，不得被删。
const notOurs = '$x> hello there\n'
check(stripSentinel(notOurs).includes('hello there'), '⑦ 反证：形似残影但不是包装：保留')

// ── ⑨ T-365：token 被重绘整段吃掉后的包装残段 ─────────────────────────
//
// 下面两帧是从 dev 壳（2026-11-17，同一个 session 连发四次 `Terminal start`）的 `tail`
// **逐字拷出来的**（`docs/plans/t3-iter-7/dev-feedback.md` §4.3）。第 3、4 次复现。
//
// 关键：`__WC_DONE_` 那段在缓冲区里**已经不存在了**（折行重绘把它整段盖掉），
// 所以 T-336 的锤点正则一个前缀都吃不到 —— 但包装变量自己漏了出来。
// 这条判据同时是对 T-336 判据 1 的**补丁**：只问「有没有 `__WC_DONE_`」会假通过。
const leakThird = [
  'echo reused-probe-A ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif (',
  'echo reused-probe-A :LASTEXITCODE = $null; echo reused-probe-A ',
  'reused-probe-A',
  'PS D:\\claw\\wishful-claw>',
  ''
].join('\n')
const third = stripSentinel(leakThird)
for (const bad of ['$wcok', '$wccode', '$wcres', '$LASTEXITCODE', '__WC_DONE_']) {
  check(!third.includes(bad), `⑨ 第三次 start 的帧：不含包装内部量 ${bad}`)
}
check(third.split('\n')[0] === 'echo reused-probe-A', '⑨ 第三次 start 的帧：回显里的用户命令留下')
check(third.includes('\nreused-probe-A'), '⑨ 第三次 start 的帧：真正的输出行保留')
check(third.includes('PS D:\\claw\\wishful-claw>'), '⑨ 第三次 start 的帧：提示符保留')

const leakFourth = [
  'echo reused-probe-A ; $wcok = $?; $wccode = $LASTEXITCODE; if ($null -ne $wccode) { $wcres = $wccode } elseif (',
  'echo reused-probe-A > echo reused-probe-A ',
  'reused-probe-A',
  'PS D:\\claw\\wishful-claw>',
  ''
].join('\n')
const fourth = stripSentinel(leakFourth)
for (const bad of ['$wcok', '$wccode', '$wcres', '$LASTEXITCODE', '__WC_DONE_']) {
  check(!fourth.includes(bad), `⑨ 第四次 start 的帧：不含包装内部量 ${bad}`)
}
check(fourth.split('\n')[0] === 'echo reused-probe-A', '⑨ 第四次 start 的帧：回显里的用户命令留下')
// 第二行 `echo X > echo X` 不去重：两份逐字相同归 PSReadLine 重绘，但 T-346 §6.4 已裁定
// 不做「同行重绘去重」（可能误伤真实输出），而且它本就不含包装变量，不污染退出码。
check(fourth.includes('reused-probe-A'), '⑨ 第四次 start 的帧：输出行保留')

// 反向：用户自己打印的包装变量名不许动。
const userExit = stripSentinel(`echo 'code=$LASTEXITCODE'\n__WC_DONE_${TOKEN}__:0\n`)
check(userExit.includes('code=$LASTEXITCODE'), '⑨ 用户自己打印的 $LASTEXITCODE 不删')
// 单个特征（判定阈是 ≥2）
const oneMarker = stripSentinel(`the answer is $wcok = $?; nothing else\n__WC_DONE_${TOKEN}__:0\n`)
check(oneMarker.includes('nothing else'), '⑨ 同行只有一个包装特征：整行都不动')

// ── ⑩ T-365：③b 补上「只多画一个 `>`、不画 `$`」的形态 ──────────────────
check(
  !stripSentinel(`PS D:\\claw\\wishful-claw>> echo reused-probe-A \n__WC_DONE_${TOKEN}__:0\n`).includes('>>'),
  '⑩ `PS …>> echo`（中间没 `$`）：多出的 `>` 被剥'
)
check(
  stripSentinel(`PS D:\\claw\\wishful-claw>> echo reused-probe-A \n__WC_DONE_${TOKEN}__:0\n`).includes(
    'PS D:\\claw\\wishful-claw>echo reused-probe-A'
  ),
  '⑩ `PS …>>`：命令本体紧接真提示符保留'
)
// 反向：正常提示符后面跟重定向（`PS C:\> echo x > a.txt`）不能被削
const redirect2 = `PS C:\\ws> echo x > a.txt\n__WC_DONE_${TOKEN}__:0\n`
check(stripSentinel(redirect2).includes('echo x > a.txt'), '⑩ 提示符后的重定向不受影响')

// ── 收尾 ──────────────────────────────────────────────────────────────────

console.log(`terminal sentinel checks passed: ${checks}`)
