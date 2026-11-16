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
const psLine = `PS D:\\claw\\wishful-work> ${psWrapper('git status', TOKEN)}\r\n`
const psStripped = stripSentinel(psLine)
check(!psStripped.includes('__WC_DONE_'), '② 同行：哨兵字面量被删')
eq(psStripped.trim(), 'PS D:\\claw\\wishful-work> git status', '② 同行：提示符 + 用户命令原样留下')

// 带分号的用户命令：用户自己那句里的分号不能被误当成包装起点。
const semi = `PS D:\\x> ${psWrapper('echo a; echo b', OTHER)}`
const semiStripped = stripSentinel(semi)
check(semiStripped.includes('echo a; echo b'), '② 用户命令自带分号：整句保留')
check(!semiStripped.includes('__WC_DONE_'), '② 用户命令自带分号：哨兵仍被删')

// ── ③ 真正的哨兵输出行 ────────────────────────────────────────────────────

eq(stripSentinel(`ok\n__WC_DONE_${TOKEN}__:3\n`), 'ok\n\n', '③ 哨兵输出行被删，前后输出保留')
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

// ── 收尾 ──────────────────────────────────────────────────────────────────

console.log(`terminal sentinel checks passed: ${checks}`)
