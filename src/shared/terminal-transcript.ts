/**
 * 「这一段输出，是不是因为**我们**写了点什么才出现的」—— 终端输出区间的切分（T-573 刀 4）。
 *
 * C# 侧同名实现：`src/runtime/WishfulClaw.Worker/Terminal/TerminalTranscript.cs`。
 * 两份代码**不是重复劳动**：worker（AOT）与 sidecar（node）是两条并行后端，按设置二选一，
 * 给模型看的文本必须同口径 —— 否则同一个工具在两个后端下行为不同，模型会学出两套直觉。
 *
 * ## 本模块不剥任何东西，也不猜任何形态
 *
 * 判据是**位置**：我们写下去的那一串字符（`written`）和它带的锚点
 * （`__WC_DONE_<token>__`）都是确定字符串，不是猜出来的形态。
 * 它们在输出流里出现的位置就是区间的两端；区间外一个字节不动。
 *
 * ## 为什么不能继续只靠 `stripSentinel`
 *
 * `stripSentinel` 的判据是形态（这行长什么样），已经为它加过五轮规则
 * （T-304 / T-336 / T-340 / T-346 / T-365）。形态这条路的代价是**每来一种新情况就得再加一条**，
 * 而规则之间会互相盖住（T-340 就是被前一条规则顺手削掉了用户的行尾空格）。
 *
 * ## 与 `stripSentinel` 的分工
 *
 * - **本模块**：认出「我们制造的」区间，按位置切掉。判据来自登记，不来自长相。
 * - **`stripSentinel`**：仍留在模型出口之后跑一遍，只处理「token 被 PSReadLine 折行重绘整段盖掉、
 *   按位置已经认不出」的残留（T-365）。那种残留仍然是我们自己的包装碎片，不是用户数据。
 * - **渲染层**（`LocalTerminal.tsx`）继续只用 `stripSentinel`：面板本来就该原样显示，
 *   区间切分是给模型看的那一份才需要（T-573 §六：不动渲染层）。
 */

/** 哨兵前缀，与 `terminal-sentinel.ts` 的 `SENTINEL_PREFIX` 同字。 */
const SENTINEL_PREFIX = '__WC_DONE_'

/** 登记上限：一条会话的缓冲只有 64 KB，256 轮命令的锚点早被挤出去了。 */
const MAX_WRITES = 256

interface Write {
  /** 锚点全文 `__WC_DONE_<token>__`。 */
  readonly marker: string
  /** 实际写进 shell 的那一整行（含包装后的锚点，不含末尾回车）。 */
  readonly written: string
}

interface Zone {
  readonly start: number
  readonly end: number
}

/** 锚点是不是「独占一行」：前一个是行首 / `\r` / `\n`，后一个是 `\r` / `\n` / ESC / 末尾。 */
function isMarkerOnItsOwnLine(text: string, index: number, length: number): boolean {
  const beforeOk = index === 0 || text[index - 1] === '\n' || text[index - 1] === '\r'
  if (!beforeOk) return false

  const after = index + length
  if (after >= text.length) return true

  // ANSI 序列可能紧跟其后（不同 shell 不保证 CRLF 先到）。
  const next = text[after]
  return next === '\r' || next === '\n' || next === '\u001b'
}

/** 这一行的行首（上一个 `\n` 之后）；已经在行首时回 0。 */
function lineStart(text: string, index: number): number {
  const previousBreak = text.lastIndexOf('\n', Math.max(index - 1, 0))
  return previousBreak < 0 ? 0 : previousBreak + 1
}

/** 找**第一个**独占一行的锚点。 */
function firstStandaloneMarker(text: string, marker: string, from: number): number {
  let at = from
  for (;;) {
    const index = text.indexOf(marker, at)
    if (index < 0) return -1
    if (isMarkerOnItsOwnLine(text, index, marker.length)) return index
    at = index + marker.length
  }
}

/**
 * 找**最后一个**独占一行的锚点。
 *
 * 同一 token 在缓冲里会出现多次（回显一次、执行输出一次）。取最后一个是因为
 * 两个锚点之间夹着真实输出 —— 取第一个会把那段一起切掉。
 */
function lastStandaloneMarker(text: string, marker: string, from: number): number {
  let found = -1
  let at = from
  for (;;) {
    const index = text.indexOf(marker, at)
    if (index < 0) return found
    if (isMarkerOnItsOwnLine(text, index, marker.length)) found = index
    at = index + marker.length
  }
}

/**
 * 把 `from`..`to` 之间每一行「独占一行的锚点」各自成区。
 *
 * 只包锚点那一行，不包中间的字节 —— 两行之间可能是真实输出。
 */
function addMarkerLineZones(
  text: string,
  marker: string,
  from: number,
  to: number,
  zones: Zone[]
): void {
  if (from < 0 || to <= from) return

  let at = from + marker.length
  while (at < to) {
    const index = text.indexOf(marker, at)
    if (index < 0 || index >= to) return
    if (isMarkerOnItsOwnLine(text, index, marker.length)) {
      const start = lineStart(text, index)
      const lineEnd = text.indexOf('\n', index + marker.length)
      zones.push({ start, end: lineEnd >= 0 ? lineEnd + 1 : index + marker.length })
    }
    at = index + marker.length
  }
}

export class TerminalTranscript {
  private readonly writes: Write[] = []

  /**
   * 登记一段我们刚写进 shell 的文本。
   *
   * 没包上锚点的命令（多行、cmd.exe）不必登记 —— 那种命令本来就没有可切分的两端。
   */
  register(token: string, written: string): void {
    if (!token || !written) return

    this.writes.push({
      marker: `${SENTINEL_PREFIX}${token}__`,
      written: written.trim()
    })

    if (this.writes.length > MAX_WRITES) this.writes.shift()
  }

  /** 给模型看的那一份：把我们自己的回声区与锚点区摘掉，其余一字不动。 */
  agentView(text: string): string {
    if (!text) return text
    if (this.writes.length === 0) return text

    // 快路径：一个锚点前缀都没有 → 这段输出跟我们任何一次写入都没关系。
    if (!text.includes(SENTINEL_PREFIX)) return text

    const zones = this.findZones(text)
    if (zones.length === 0) return text

    let output = ''
    let cursor = 0
    for (const zone of zones) {
      if (zone.start > cursor) output += text.slice(cursor, zone.start)
      if (zone.end > cursor) cursor = zone.end
    }
    if (cursor < text.length) output += text.slice(cursor)

    return output
  }

  /** 找出所有「我们自己造成的」区间，按起点排序、已合并重叠。 */
  private findZones(text: string): Zone[] {
    const zones: Zone[] = []

    for (const write of this.writes) {
      // 见证点：我们写下去的那一行最早出现在哪。认不到整行时只认锚点
      // （回显被 `\r` 重绘打散时整行可能凑不齐）。
      const whole = text.indexOf(write.written)
      const witness = whole >= 0 ? whole : text.indexOf(write.marker)
      if (witness < 0) continue

      const close = lastStandaloneMarker(text, write.marker, witness)
      const first = firstStandaloneMarker(text, write.marker, witness)

      // 回声区：见证点所在**整行** → 其后第一个换行（含）。
      // 起点回退到行首：PSReadLine 的 inline prediction 会把前半截画在见证点之前。
      // 无换行说明回声还没写完，不能凭空造终点 —— 交给下一次 read。
      const lineEnd = text.indexOf('\n', witness)
      if (lineEnd >= 0 && (close < 0 || lineEnd < close)) {
        const start = whole >= 0 ? lineStart(text, witness) : witness
        zones.push({ start, end: lineEnd + 1 })
      }

      // 首尾之间的其它锚点行各自成区（同一信号吐了不止一次）。
      addMarkerLineZones(text, write.marker, first, close, zones)

      // 首个锚点行本身也要清（上面的循环从 first 之后开始找）。
      if (first >= 0 && first !== close) {
        const firstEnd = text.indexOf('\n', first + write.marker.length)
        zones.push({
          start: lineStart(text, first),
          end: firstEnd >= 0 ? firstEnd + 1 : first + write.marker.length
        })
      }

      // 末个锚点区：连它那一行的换行一起去掉，别给模型留一条空行。
      if (close >= 0) {
        const markerEnd = close + write.marker.length
        const afterMarker = text.indexOf('\n', markerEnd)
        zones.push({
          start: close,
          end:
            afterMarker >= 0 && afterMarker - markerEnd <= 2 ? afterMarker + 1 : markerEnd
        })
      }
    }

    return merge(zones)
  }
}

/** 按起点排序，并把重叠/相邻的区间并成一段（多次写入的区间可能交叉）。 */
function merge(zones: Zone[]): Zone[] {
  if (zones.length <= 1) return zones

  const sorted = [...zones].sort((a, b) => a.start - b.start)

  const merged: Zone[] = []
  let current = sorted[0]
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]
    if (next.start <= current.end) {
      current = { start: current.start, end: Math.max(current.end, next.end) }
      continue
    }
    merged.push(current)
    current = next
  }
  merged.push(current)

  return merged
}
