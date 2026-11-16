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
 * 回显里的**包装尾段**（T-304 判据 8/9，2026-11-16 实测补）。
 *
 * 为什么需要它：交互 shell 会把写进 pty 的**整条命令**回显出来，那条命令里就带着
 * 哨兵代码的字面量（`Write-Output ("__WC_DONE_…:$wcres")`）。它不含 `:数字`，
 * 上面的 SENTINEL_PATTERN 匹配不到，于是原样漏给模型和用户。
 *
 * 为什么不整行删：回显行里可能同时带着用户真敲的命令（`echo hi ; $global:LASTEXITCODE = …`），
 * 整行删会把用户那句一起吞掉。所以只删「从分号开始的包装段」，用户命令原样保留。
 *
 * 两种形态对应 wrapWithSentinel 的两个分支：
 *
 * - PowerShell：`$global:LASTEXITCODE = $null; <cmd> ; $wcok = $?; …; Write-Output ("__WC_DONE_<token>__:$wcres")`
 *   （注意清理段在命令**之前**，`<cmd>` 夹在中间，所以它单独占一条分支）
 * - sh / bash：`(<cmd>) ; echo "__WC_DONE_<token>__:$?"`
 *
 * **护栏**：`tests/terminal-sentinel/program.ts` 拿 wrapWithSentinel 的真实产出过这个正则。
 * 改了包装模板却没改这里，那个测试会红。
 */
const ECHO_WRAPPER_PATTERN =
  /\$global:LASTEXITCODE\s*=\s*\$null;\s*|;\s*(?:\$wcok\s*=\s*\$\?;\s*)?(?:\$wccode\s*=\s*\$LASTEXITCODE;\s*)?(?:if \(\$null -ne \$wccode\) \{ \$wcres = \$wccode \} elseif \(\$wcok\) \{ \$wcres = 0 \} else \{ \$wcres = 1 \};\s*)?(?:Write-Output \("__WC_DONE_[0-9a-f]{16}__:\$wcres"\)|echo "__WC_DONE_[0-9a-f]{16}__:\$\?")/g

/**
 * 剥掉所有哨兵行，返回干净文本。
 *
 * host 侧剥：模型看不见。渲染层剥：终端窗里看不见。两边用这同一个函数。
 * 只删哨兵那一行，不碰周围输出。
 */
export function stripSentinel(text: string): string {
  if (!text.includes(SENTINEL_PREFIX)) return text
  return (
    text
      // ① 哨兵输出行：`__WC_DONE_<token>__:3`
      .replace(SENTINEL_PATTERN, '')
      // ② 回显里的包装尾段（见 ECHO_WRAPPER_PATTERN）。
      .replace(ECHO_WRAPPER_PATTERN, '')
      // 行被删空后留下的行尾空白一并清掉，别让 tail 里多出一串空行。
      .replace(/[ \t]+$/gm, '')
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
