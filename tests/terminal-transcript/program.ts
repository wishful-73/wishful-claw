/*
 * 终端输出区间切分（T-573 刀 4）。
 *
 * 存在理由：TS 侧（sidecar 后端）给模型看的终端文本，与 C# 侧（worker 后端）必须是同一口径。
 * 两边按设置二选一，模型不该因为后端不同而学到两套直觉。
 *
 * 这一套钉死四件事：
 *   ① 我们写下去的回声行与锚点行不交给模型（含 PSReadLine 用 \r 重绘打散的情况）；
 *   ② **真实输出原样保留** —— 中文 / ESC / \r / 行尾空白一个字节不动；
 *   ③ 用户自己的同形串（长得像锚点但没登记过）**一个字都不许删** —— 这是本实现与
 *      「按形态剥」的根本分界，也是唯一一条能区分新旧实现的反证；
 *   ④ 双锚点、陈旧 token 这些真机踩过的形状都要对。
 *
 * ⚠️ 判据跟 C# 的 `TranscriptChecks.cs` 成对维护：改一边，另一边必须同步，否则两个后端会漂。
 */

import assert from 'node:assert/strict'
import { TerminalTranscript } from '../../src/shared/terminal-transcript'

let checks = 0

function check(condition: unknown, description: string): void {
  checks += 1
  assert.ok(condition, description)
}

const TOKEN = '38bba99e0491c4bf'
const OLD_TOKEN = '1111222233334444'

const MARKER = `__WC_DONE_${TOKEN}__`
const WRITTEN = `Write-Output ("${MARKER}:$wcres")`

/** 造一份登记过的记录流；默认就一条写入。 */
function withWrite(): TerminalTranscript {
  const transcript = new TerminalTranscript()
  transcript.register(TOKEN, WRITTEN)
  return transcript
}

// ── ① 回声行与锚点行都不进模型视图 ─────────────────────────────────────────

{
  const transcript = withWrite()
  const text =
    `\u001b[93m${WRITTEN}\u001b[0m\r\n` + `ECHO-1\r\n` + `${MARKER}\r\n` + `PS C:\\x> `
  const view = transcript.agentView(text)

  check(!view.includes('__WC_DONE_'), '① 回声与锚点都不进模型视图')
  check(view.includes('ECHO-1'), '① 真实输出 ECHO-1 还在')
  check(view.includes('PS C:\\x>'), '① 提示符原样保留')
}

// ── ② 区间外一个字节不动（中文 / ESC / \r / 行尾空白）─────────────────────

{
  const transcript = withWrite()
  const userData = '中文输出   \r\n\u001b[?25h\r\n'
  const text = `${WRITTEN}\r\n${MARKER}\r\n${userData}`
  const view = transcript.agentView(text)

  check(
    view.includes('中文输出   \r\n'),
    '② 中文与行尾空白原样保留（T-340 不得重演）'
  )
  check(view.includes('\u001b[?25h'), '② 用户输出里的 ESC 原样保留')
}

// ── ③ 未登记的同形串：一个字都不许删（新旧实现的分界）───────────────────

{
  const transcript = withWrite()
  const lookalike = `__WC_DONE_0123456789abcdef__`
  const text = `lookalike: ${lookalike}\r\n`
  const view = transcript.agentView(text)

  check(view === text, '③ 没登记过的同形串原样返回（按位置切，不按形态猜）')
}

// ── ④ 双锚点：两个都要清，中间真实输出要留 ────────────────────────────────

{
  const transcript = withWrite()
  const text = `${WRITTEN}\r\nreal-output\r\n${MARKER}\r\n${MARKER}\r\nPS> `
  const view = transcript.agentView(text)

  check(!view.includes('__WC_DONE_'), '④ 双锚点都清干净')
  check(view.includes('real-output'), '④ 双锚点之间夹着的真实输出还在')
}

// ── ⑤ 陈旧 token：复用过的 tab 里躺着上一轮的锚点 ──────────────────────────

{
  const transcript = new TerminalTranscript()
  const oldMarker = `__WC_DONE_${OLD_TOKEN}__`
  const oldWritten = `Write-Output ("${oldMarker}:$wcres")`
  transcript.register(OLD_TOKEN, oldWritten)
  transcript.register(TOKEN, WRITTEN)

  const text =
    `${oldWritten}\r\nT-570-end\r\n${oldMarker}\r\n` +
    `${WRITTEN}\r\nT-570-start\r\n${MARKER}\r\nPS> `
  const view = transcript.agentView(text)

  check(!view.includes('__WC_DONE_'), '⑤ 历史 token 的锚点也清（不只看本轮）')
  check(view.includes('T-570-end') && view.includes('T-570-start'), '⑤ 两句真实输出都还在')
}

// ── ⑥ 没登记过的命令输出不被动（哪怕它长得像命令）──────────────────────────

{
  const transcript = withWrite()
  const dataLine = 'Write-Output T571-A'
  check(transcript.agentView(dataLine) === dataLine, '⑥ 未登记的行原样返回')
}

// ── ⑦ 空登记簿：整段原样（快路径）─────────────────────────────────────────

{
  const transcript = new TerminalTranscript()
  const text = `${WRITTEN}\r\n${MARKER}\r\n`
  check(transcript.agentView(text) === text, '⑦ 没登记任何写入时不动文本')
}

// ── ⑧ 登记上限：超出后丢最早的，不无限增长 ────────────────────────────────

{
  const transcript = new TerminalTranscript()
  for (let i = 0; i < 300; i += 1) {
    const token = i.toString(16).padStart(16, '0')
    transcript.register(token, `Write-Output ("__WC_DONE_${token}__:0")`)
  }
  const view = transcript.agentView(`__WC_DONE_0000000000000000__\r\nPS> `)
  check(view.includes('PS>'), '⑧ 超出上限后仍正常工作')
}

console.log(`terminal transcript checks passed (${checks} assertions).`)
