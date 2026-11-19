/**
 * T-376 — 滚动抖动常驻探针。
 *
 * 为什么要有它：这个抖**有随机性**，靠一次采样去撞等于赌。所以改成低开销常驻，撞上才落盘。
 * 落盘通道复用 `error-logger` 的 `console.warn` patch（主进程写 `logs/YYYY-MM-DD.log`），
 * 不需要新增 IPC、不需要 devtools。
 *
 * 它要回答的不是「抖了多少 px」，而是**「回收是不是拿一个偏高的假底在做判断」**。判据见
 * `evaluate()`，三条各自对应一个可证伪的假设：
 *
 * ① 假底：`floor - 实测内容底 > shrinkEpsilon` 持续 ≥ `refloorHoldMs`，**期间还发生了回收**。
 *    这正是并发场景该有的指纹 —— 一边收（实测底下降，但 floor 要 hold 才认）、一边涨
 *    （floor 立即被抬高），于是 floor 悬在真实内容底之上，`remaining` 被系统性算大。
 * ② 节拍：相邻两次回收间隔落在冷却窗 ±40ms（180~320ms）。冷却一过就再收一次，才是
 *    「一直在收、收不干净」那种羊癫疯节奏，而不是一次跳。
 * ③ 反向往返：1 秒内 `scrollTop` 方向翻转 ≥3 次。单次回跳不算抖，来回才算。
 *
 * 三条全不中时什么都不写；中了才 `console.warn` 一次（30 秒限流），报告含最近 240 帧。
 *
 * 开关：默认开。`localStorage.setItem('wc.jitterProbe', '0')` 可关掉（正式包也认这个开关）。
 * 开销：只挂在 `scrollToBottomImmediate` 这一条跟进入口上，不另起 rAF；每帧 push 一个
 * 8 字段的小对象进环形缓冲，满了复用槽位，不增长。
 */

/** 与 `scroll-watermark.ts` 的 `WATERMARK_CONFIG` 保持一致；这里独立定义，避免探针反向依赖跟随层。 */
const SHRINK_EPSILON = 24
const REFLOOR_HOLD_MS = 48

/** 冷却窗 240ms ± 40ms 视作「贴着节拍」。 */
const RHYTHM_MIN_MS = 180
const RHYTHM_MAX_MS = 320

const RING_SIZE = 240
const DUMP_COOLDOWN_MS = 30_000

export interface JitterFrameInput {
  /** 外层滚动容器的 scrollTop / scrollHeight / clientHeight。 */
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** `observeFloor` 之后的下界（跟随与回收共用的基准）。 */
  floor: number
  /** 本帧实测内容底（`measureContentBottom().bottom`）。 */
  measuredBottom: number
  /** 本帧是否发生了回收；是则给出 scrollTop 跳变量。 */
  reclaimDelta?: number
  /** 本帧是否走了悬空救援。 */
  rescue?: boolean
}

interface JitterFrame extends JitterFrameInput {
  t: number
}

interface ProbeState {
  ring: JitterFrame[]
  head: number
  filled: number
  lastDumpAt: number
  /** `floor - 实测底` 连续超阈的起始时刻；未超阈为 null。 */
  falseFloorSince: number | null
  /** 该段假底期间是否已经发生过回收——只有发生过才值得报。 */
  falseFloorSawReclaim: boolean
  /** 最近一次回收时刻，用于测节拍。 */
  lastReclaimAt: number
  /** 最近一次 scrollTop 变化方向：1 增、-1 减、0 无。 */
  lastDirection: number
  /** 1 秒滑窗内的方向翻转时刻。 */
  flips: number[]
}

const state: ProbeState = {
  ring: new Array<JitterFrame>(RING_SIZE),
  head: 0,
  filled: 0,
  lastDumpAt: Number.NEGATIVE_INFINITY,
  falseFloorSince: null,
  falseFloorSawReclaim: false,
  lastReclaimAt: Number.NEGATIVE_INFINITY,
  lastDirection: 0,
  flips: []
}

let lastScrollTop: number | null = null

export function isJitterProbeEnabled(): boolean {
  try {
    return window.localStorage.getItem('wc.jitterProbe') !== '0'
  } catch {
    return true
  }
}

/** 一次跟随/回收的采样。调用点见 `useMessageListScroll.ts` 的 `scrollToBottomImmediate`。 */
export function sampleJitterFrame(input: JitterFrameInput): void {
  if (!isJitterProbeEnabled()) return
  const now = window.performance.now()
  const frame: JitterFrame = { ...input, t: now }

  state.ring[state.head] = frame
  state.head = (state.head + 1) % RING_SIZE
  if (state.filled < RING_SIZE) state.filled += 1

  // ── 判据 ③：scrollTop 方向翻转（只在容器自己动过时算） ──
  if (lastScrollTop !== null && Math.abs(input.scrollTop - lastScrollTop) > 0.5) {
    const direction = input.scrollTop > lastScrollTop ? 1 : -1
    if (state.lastDirection !== 0 && direction !== state.lastDirection) {
      state.flips.push(now)
      while (state.flips.length > 0 && now - state.flips[0] > 1000) state.flips.shift()
    }
    state.lastDirection = direction
  }
  lastScrollTop = input.scrollTop

  // ── 判据 ①：假底持续（floor 悬在实测底之上） ──
  const gap = input.floor - input.measuredBottom
  if (gap > SHRINK_EPSILON) {
    if (state.falseFloorSince === null) {
      state.falseFloorSince = now
      state.falseFloorSawReclaim = false
    }
  } else {
    state.falseFloorSince = null
    state.falseFloorSawReclaim = false
  }

  if (input.reclaimDelta !== undefined) {
    if (state.falseFloorSince !== null) state.falseFloorSawReclaim = true
    state.lastReclaimAt = now
  }

  evaluate(now, input)
}

function evaluate(now: number, input: JitterFrameInput): void {
  const reasons: string[] = []
  const detail: Record<string, unknown> = {}

  // ① 假底：持续够久，且这段时间真的用它做过回收
  if (
    state.falseFloorSince !== null &&
    state.falseFloorSawReclaim &&
    now - state.falseFloorSince >= REFLOOR_HOLD_MS
  ) {
    reasons.push('false-floor')
    detail.falseFloorMs = Math.round(now - state.falseFloorSince)
    detail.floorMinusMeasured = Math.round(input.floor - input.measuredBottom)
  }

  // ② 节拍：紧贴着 240ms 冷却窗再来一次
  if (input.reclaimDelta !== undefined) {
    const previous = previousReclaimFrame()
    if (previous !== null) {
      const delta = now - previous.t
      if (delta >= RHYTHM_MIN_MS && delta <= RHYTHM_MAX_MS) {
        reasons.push('rhythm')
        detail.reclaimIntervalMs = Math.round(delta)
      }
    }
  }

  // ③ 反向往返
  if (state.flips.length >= 3) {
    reasons.push('reverse')
    detail.flipsInLastSecond = state.flips.length
  }

  if (reasons.length === 0) return
  if (now - state.lastDumpAt < DUMP_COOLDOWN_MS) return
  state.lastDumpAt = now
  dumpJitterReport(reasons, detail)
}

/** 环形缓冲里最近一次发生回收的帧（不含当前帧——当前帧刚写进 ring，所以从 head-2 往回找）。 */
function previousReclaimFrame(): JitterFrame | null {
  const count = state.filled
  for (let offset = 2; offset <= count; offset += 1) {
    const index = (state.head - offset + RING_SIZE * 2) % RING_SIZE
    const frame = state.ring[index]
    if (frame && frame.reclaimDelta !== undefined) return frame
  }
  return null
}

function dumpJitterReport(reasons: string[], detail: Record<string, unknown>): void {
  const frames: JitterFrame[] = []
  const count = state.filled
  for (let offset = count; offset >= 1; offset -= 1) {
    const index = (state.head - offset + RING_SIZE * 2) % RING_SIZE
    const frame = state.ring[index]
    if (frame) frames.push(frame)
  }
  const report = {
    reasons,
    detail,
    capturedAt: new Date().toISOString(),
    frames: frames.map((f) => ({
      t: Math.round(f.t),
      st: Math.round(f.scrollTop),
      sh: Math.round(f.scrollHeight),
      ch: Math.round(f.clientHeight),
      floor: Math.round(f.floor),
      measured: Math.round(f.measuredBottom),
      gap: Math.round(f.floor - f.measuredBottom),
      reclaim: f.reclaimDelta === undefined ? undefined : Math.round(f.reclaimDelta),
      rescue: f.rescue ? 1 : undefined
    }))
  }
  // 单行 JSON：日志按行追加，多行会被拆碎、难以 grep。
  // 前缀固定为 `[jitter]`，取证时直接按它捞。
  console.warn(`[jitter] ${JSON.stringify(report)}`)
}

/** 手动导出（devtools 里 `__wcJitter.dump()`），返回最近缓冲的 JSON 字符串。 */
export function dumpBufferedJitter(): string {
  const frames: JitterFrame[] = []
  const count = state.filled
  for (let offset = count; offset >= 1; offset -= 1) {
    const index = (state.head - offset + RING_SIZE * 2) % RING_SIZE
    const frame = state.ring[index]
    if (frame) frames.push(frame)
  }
  return JSON.stringify({ capturedAt: new Date().toISOString(), frames })
}

/** 清空缓冲（会话切换、重新开测时用）。 */
export function resetJitterProbe(): void {
  state.head = 0
  state.filled = 0
  state.falseFloorSince = null
  state.falseFloorSawReclaim = false
  state.lastReclaimAt = Number.NEGATIVE_INFINITY
  state.lastDirection = 0
  state.flips.length = 0
  lastScrollTop = null
}

/**
 * 挂到 `window.__wcJitter`：dev 带 `--remote-debugging-port`，可以直接从调试口读，
 * 不必等一次落盘。正式包不挂，免得给渲染进程留个可写入口。
 */
if (typeof window !== 'undefined' && import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__wcJitter = {
    dump: dumpBufferedJitter,
    reset: resetJitterProbe,
    sample: sampleJitterFrame
  }
}
