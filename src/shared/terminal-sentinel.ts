/**
 * T-304：常驻终端的命令结束哨兵。
 *
 * 背景：终端里的"命令跑完了"从前不是可判定的事实。`exitCode` 指的是 pty 里那个
 * **shell 进程**，而交互 shell 跑完 `echo hi` 并不退出；`interrupted` 只认 Ctrl+C。
 * 于是模型的第二次 `start` 只会 attach 到一个已经空转的 tab，拿回一片空白 ——
 * 这就是"常驻终端执行完命令后不能二次使用"。
 *
 * 解法：提交命令时在它后面挂一句 `echo "__WC_DONE_<token>__:$?"`。输出里出现这个
 * token 就是命令结束的铁证；长驻命令（`npm run dev`）永远不出 token，因此仍判为在跑。
 *
 * 这个文件被**两侧**引用（host 侧与渲染层），为的是过滤只有一份实现：
 * 各写一份正则迟早会漂，而漂掉的那一侧正是模型看得见的那一侧。
 */

/** 哨兵行的前缀。命令自己打印同名文本时靠 token 的随机性区分。 */
export const SENTINEL_PREFIX = '__WC_DONE_'

/**
 * 完整哨兵行。`<token>` 是 16 位十六进制随机串，`<code>` 是退出码（可为负）。
 *
 * 带 `g` 标志，所以调用方用完必须把 `lastIndex` 归零 —— 下面两个函数都这么做了。
 */
const SENTINEL_PATTERN = /__WC_DONE_([0-9a-f]{16})__:(-?\d+)/g

/**
 * 把一个字面量转成「容忍内部空白（含换行）」的正则片段。
 *
 * 为什么需要：包装后的命令约 224 字符，在 40~80 列下 PSReadLine 必然折行，折点落在
 * 哪个字符之间是随机的。实测碰到过 `Wri` + 换行 + `te-Output`，也碰到过 `$wc` +
 * 换行 + `res`。逐字匹配遇到这种就整个失手，而它偏偏是最常见的形态。
 *
 * **字面空格要写死**。天真的做法是「每个字符之间插 `\\s*`」，遇到空格就会变成
 * `\\s*` + 空格 + `\\s*` —— 它要求**至少两个空格**，而模板里只有 1 个，于是
 * 整条分支恒不命中（实测：`RE=...O\s*D\s*E\s* \s*=\s* \s*\$...` 匹配永远为 null）。
 * 所以空格直接输出为 `\\s+`（一个或多个），其它字符之间才插可缺省的 `\\s*`。
 *
 * 只用在**我们自己写进 pty 的包装模板**上，不拿它匹配用户内容。
 */
function loosely(literal: string): string {
  const escape = (ch: string) => (/[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch)

  // 每个字面字符后面跟一个「允许折行 + 允许该字符再重复一次」的尾巴。
  //
  // PSReadLine 在折行处会重绘，实测真实缓冲里出现的是 `Wri` + 换行 + `ite-Output`：
  // 断点那个字符 `i` **前后各出现一次**。所以不能写成 `i+\s*t+`（那样 `i+` 会
  // 吃光换行前的 `i`，`\s*` 吃掉换行，`t+` 就撞上多余的那个 `i` 失败），
  // 而要把「空白与重复字符」当成一个可交替的整体尾巴：`i[\s]*i?`。
  //
  // 尾已存在的空白用 `[\s]*` 覆盖，所以不需要再单独插 `\s*`。
  return literal
    .split('')
    .map((ch) => {
      if (ch === ' ') return '[\\s]+'
      const e = escape(ch)
      return `${e}[\\s]*${e}?`
    })
    .join('')
}

/**
 * 回显里的**包装尾段**（T-304 判据 8/9；T-336 定为「token 锚点 + 向左回溯」）。
 *
 * 为什么需要它：交互 shell 会把写进 pty 的**整条命令**回显出来，那条命令里就带着
 * 哨兵代码的字面量（`Write-Output ("__WC_DONE_…:$wcres")`）。它不含 `:数字`，
 * 上面的 SENTINEL_PATTERN 匹配不到，于是原样漏给模型和用户。
 *
 * 为什么不整行删：回显行里可能同时带着用户真敲的命令（`echo hi ; $global:LASTEXITCODE = …`），
 * 整行删会把用户那句一起吐掉。所以只删包装段，用户命令原样保留。
 *
 * ── 为什么不用「固定前缀链」而用「向左回溯」────────────────────────────
 *
 * 原来写的是「`$global:…` 或 `;` + `$wcok…` + `if…` + `Write-Output (\"` + token」，
 * 要求包装段**每一环都在**。实测 40 列 pty 里这前提不成立：折行重绘后缓冲里
 * 留下的是**从半截开始的碎片** —— 比如
 *
 *   `$wcres = $wccode } elseif ($wcok)\n) { $wcres = 0 } … Wri\nte-Output ("__WC_DONE_<token>__\n> `
 *
 * 开头根本没有 `if (`，`Write-Output` 还被折断；甚至只剩 `Write-Output ("__WC_DONE_<token>__:`。
 * 固定链路对每一种断点都要加一条分支，永远追不完。
 *
 * 改用**唯一的确定锚点**：`__WC_DONE_<token>__`。这个 30 字符中 token 是
 * `randomBytes(8).toString('hex')`，用户输出恰好撞上的概率可以忽略，所以拿它定位安全。
 * 它前面那些包装碎片（`$wcok = $?`、`$wccode = $LASTEXITCODE`、`if ($null -ne …`、
 * `Write-Output ("`、`echo "`）逐个写成**可选**，以「向左尽量多吃」的方式套在前面。
 *
 * 为什么这样不会吃坏用户输出：这些碎片都带着 `$wc` 前缀或 `Write-Output ("` /
 * `echo "` + 哨兵字面量这种形状，普通输出里不会出现；而整段必须**紧贴着** token
 * 才成立（不是「整行里有就删」），所以 `echo hi` 这类用户命令不会被吞。
 *
 * **尾巴不参与判定**：`:$wcres` / `:$?` 可能被截成 `:$wcre>` 或整个丢失（实测 6 轮中 4 轮），
 * 所以尾巴只允许「至多 12 个非换行非引号字符」，不作区分依据。
 *
 * **护栏**：`tests/terminal-sentinel/program.ts` 拿 wrapWithSentinel 的真实产出过这个正则，
 * 并包含 T-336 从 40 列 pty 缓冲里**原样拷出来**的残缺 / 折行形态（判据⑤⑥）。
 */
const ECHO_WRAPPER_PATTERN = new RegExp(
  '(' +
    // 分支 A：命令**之前**的清理段，与命令之间隔着用户命令，所以必须单独成支。
    //
    // T-339：前面可能还挂着一截「重绘残影」。PSReadLine 画长命令时是两遍：
    // 先把命令头几个字符画出来（黄色 `$` / `$g`），再把光标退回提示符处把 `>`
    // 重画一遍，最后从头整条重画。明文于是变成 `$> $global:LASTEXITCODE …`，
    // 而正则从完整字面量处才匹配得上，留下的正好是 `$> ` 那截孤儿。
    // 实测原始字节（80 列，`.wishful-work/notes/t336b-raw-probe.mjs`）：
    //   `<ESC>[93m$` `<ESC>[?25l<ESC>[1;24H` `> ` `<ESC>[92m$global:LASTEXITCODE …`
    // 列宽越窄孤儿越长（40 列是 `$g`），所以允许 0~3 个字母。
    // 安全：它必须**紧贴**完整字面量才成立，用户输出撞不出这种形状。
    `(?:\\$[A-Za-z]{0,3}>\\s*)?${loosely('$global:LASTEXITCODE = $null;')}\\s*` +
    '|' +
    // 分支 B：命令**之后**的尾段。各碎片全部可选 —— 真机残缺时可能从任意一截开始。
    //
    // T-345：起点原来只有 `(?:\s*|;\s*)`。而残影 `$> ` 是重绘的**第一笔**，几乎总落在行首，
    // 只要它在，下面那些从字面量起的可选碎片就对不齐 ⇒ 整段漏给模型。
    // 实测（`.wishful-work/notes/probe-t345.ts`）四形态里三种漏，包括尾巴**完整**的那种 ——
    // 所以决定因素是残影，不是尾巴残缺。
    //
    // 注意别把起点收窄成 `(?:^\s*|;\s*)`：那个 `\s*` 独占一支是故意宽松的，
    // 收窄后 `tests/terminal-sentinel` 的①立刻就红（实测）。改法只是把「可缺省的残影」挂到原有起点之后。
    '(?:;\\s*|\\s*)(?:\\$[A-Za-z]{0,3}>\\s*)?' +
    `(?:${loosely('$wcok = $?;')}\\s*)?` +
    `(?:${loosely('$wccode = $LASTEXITCODE;')}\\s*)?` +
    `(?:${loosely('if ($null -ne $wccode) { $wcres = $wccode } elseif ($wcok) { $wcres = 0 } else { $wcres = 1 };')}\\s*)?` +
    // 残缺时可能从 if 内部某一截开始（实测 `$wcres = $wccode } elseif ($wcok)`）——
    // 这些字面量同样用 loosely，容忍内部折行；`\s*` 补上尾部空白。
    `(?:${loosely('$wcres = $wccode } elseif ($wcok)')}\\s*)?` +
    `(?:${loosely(') { $wcres = 0 } else { $wcres = 1 };')}\\s*)?` +
    `(?:${loosely('Write-Output ("')}|${loosely('echo "')})?` +
    '__WC_DONE_[0-9a-f]{16}__' +
    '(?::[^\\r\\n"]{0,12})?' +
    '"?\\)?' +
    ')',
  'gim'
)

/**
 * 包装段里 **token 之外** 的独有特征（T-365）。
 *
 * T-336 把 `__WC_DONE_<token>__` 当唯一锚点、前面碎片全靠「向左吃」。可 PSReadLine 折行
 * 重绘有时把 token **整段覆盖掉**（2026-11-17 dev 第三/四次 `start` 实测），锚点不存在时
 * 一个可选前缀都吃不到，整段包装回显漏给模型 —— 而 T-336 判据 1 只问「有没有
 * `__WC_DONE_`」，于是字面通过。F面这些特征不依赖 token。
 *
 * 为什么要求**同一行 ≥2 个**：单个 `$wcok` 完全可能是用户在打印或调试（判据④那条
 * 「形似但不是包装」的用例就是它）。真正的包装回显一行里至少同时出现 `$wcok` 与
 * `$wccode`（或 `if ($null -ne` 与 `$wcres`），所以门槛 2 足够区分。
 */
const WRAPPER_MARKERS = ['$wcok', '$wccode', '$wcres', 'if ($null -ne', '} elseif (', 'elseif ($wcok)']

/** 早返回用的粗判：这段文本里到底有没有包装痕迹（不靠 token）。 */
const WRAPPER_TRACE = /\$wc(?:ok|code|res)\b/

/**
 * `$global:LASTEXITCODE = $null;` 被吃掉前半截后剩下的形状（帧A 第二行）。
 * 带冒号 + `= $null` 这个组合是包装独有的，正常输出里不会出现。
 */
const ORPHAN_LASTEXITCODE = /\s*:LASTEXITCODE\s*=\s*\$null\b.*$/

/** 去掉一行里的包装残段；不属于包装就原样返回。 */
function stripWrapperResidue(line: string): string {
  const orphan = ORPHAN_LASTEXITCODE.exec(line)
  if (orphan) return line.slice(0, orphan.index)

  let cut = -1
  for (const marker of WRAPPER_MARKERS) {
    const at = line.indexOf(marker)
    if (at >= 0 && (cut < 0 || at < cut)) cut = at
  }
  if (cut < 0) return line

  let hits = 0
  for (const marker of WRAPPER_MARKERS) if (line.includes(marker)) hits += 1
  if (hits < 2) return line

  // 回显里包装段前面挂着 ` ; `，分号属包装起点，一起带走（用户命令本体保留）。
  return line.slice(0, cut).replace(/[ \t]*;[ \t]*$/, '')
}

/**
 * 剥掉所有哨兵行，返回干净文本。
 *
 * host 侧剥：模型看不见。渲染层剥：终端窗里看不见。两边用这同一个函数。
 * 只删哨兵那一行，不碰周围输出。
 *
 * ── T-340：为什么要窄到「整行」而不是「行尾空白」────────────────────
 *
 * 原来收尾有一句 `/[ \t]+$/gm`（理由：「行被删空后留下的行尾空白一并清掉」）。
 * 它没有范围 —— `m` 下会匹配**每一行**的行尾，而只要文本里出现过一处哨兵，
 * 整段就必然过这一关。于是用户输出的行尾空格全被削平：
 * `git diff` 区分增删靠的就是行尾空格，Markdown 行尾两空格是硬换行，
 * 对齐表格靠它撑列 —— 全部静默失效，而模型看不出被改过。
 *
 * 判据④（「普通输出一字不动」）当时能过，只因为那条用例的输入里没有哨兵、
 * 走了下面那个早返回 —— 从来没在有哨兵的前提下验过，是**假通过**。
 *
 * 现在改成两件事，都不惠及有内容的行：
 *   ① 哨兵独占一行时，连行尾换行一起删（不留下空行）；
 *   ② 空白行压成空行（兜底，基本用不上）。
 */
export function stripSentinel(text: string): string {
  // T-365：不能只看 token。token 被 PSReadLine 重绘整段盖掉时，`ECHO_WRAPPER_PATTERN`
  // 的锤点不存在，一个可选前缀都吃不到 —— 但包装变量还在。
  if (!text.includes(SENTINEL_PREFIX) && !WRAPPER_TRACE.test(text)) return text

  // ① 哨兵独占一行：「行首空白 + 哨兵 + 行尾空白 + 换行」整行删。
  // 必须先于下面那条跑，否则先删掉哨兵文本就只剩空行了。
  // 兼容 CRLF（`\r?\n`），末尾无换行的最后一行也吃（`|$`）。
  const wholeLine = new RegExp(
    `^[ \\t]*${SENTINEL_PREFIX}[0-9a-f]{16}__:-?\\d+[ \\t]*(?:\\r?\\n|$)`,
    'gm'
  )

  return (
    text
      .replace(wholeLine, '')
      // ② 哨兵输出行：`__WC_DONE_<token>__:3`（背在用户输出同一行里的那部分）
      .replace(SENTINEL_PATTERN, '')
      // ③ 回显里的包装尾段（见 ECHO_WRAPPER_PATTERN）。
      .replace(ECHO_WRAPPER_PATTERN, '')
      // ③b 提示符行里的假提示符 `>$> ` （T-346）。
      //
      // PSReadLine 画长命令时会先画 `$`、再退回把 `>` 重画一遍，于是真提示符 `>` 后面
      // 留下一截孤儿。T-339 的残影判据只管「紧贴包装字面量」的位置，这里残影后面跟的是
      // 用户命令，两条分支都够不着 —— dev 报的「还带个 `$> ` 残渣」就是它。
      //
      // 为什么限定 `^PS `：要求行首是一看就认得的 PowerShell 提示符。
      // 不写成「行里任意 `>$> `」—— 那会把用户输出里的 `a > b $> c` 削掉。
      // 自定义提示符不带 `PS ` 时就不剥：宁可不剥，也不误删用户输出（T-340 刚为这个出过事）。
      //
      // T-365：`$` 变成**可选**。实测 `PS D:\claw\wishful-work>> echo …` —— PSReadLine 有时
      // 只多画一个 `>`、不画 `$`，旧写法要求中间有 `$`，这种路径整条够不着。
      .replace(/^(PS [^\r\n]*?>)(?:\$[A-Za-z]{0,3})?> /gm, '$1')
      // ③c T-365：token 被整段吃掉时的包装残段（不依赖锤点）。
      //
      // 逐行做，因为奇偶索引是「内容 / 换行符」，不碰行尾换行也就能保住 CRLF 与行尾空白。
      .split(/(\r?\n)/)
      .map((part, i) => (i % 2 === 0 ? stripWrapperResidue(part) : part))
      .join('')
      // ④ 只把**纯空白行**压成空行（T-340）。不能写 `[ \t]+$`：
      //    那会连用户输出的行尾空格一起削 —— 正是本单要修的缺陷。
      .replace(/^[ \t]+$/gm, '')
  )
}

/**
 * 从输出里取哨兵的退出码。没有哨兵返回 `undefined`。
 *
 * 取**最后一次**：同一段输出里可能同时挂着一串历史哨兵。
 */
export function extractSentinelCode(text: string): number | undefined {
  if (!text.includes(SENTINEL_PREFIX)) return undefined
  let last: number | undefined
  SENTINEL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SENTINEL_PATTERN.exec(text)) !== null) {
    const code = Number.parseInt(match[2], 10)
    if (Number.isFinite(code)) last = code
  }
  SENTINEL_PATTERN.lastIndex = 0
  return last
}

/** 本行是不是哨兵行（供需要逐行处理的调用方用）。 */
export function isSentinelLine(line: string): boolean {
  return line.includes(SENTINEL_PREFIX)
}
