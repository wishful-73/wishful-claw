/**
 * Dev-only guard for the browser Performance timeline.
 *
 * Why this exists
 * ---------------
 * React 19's development build emits a `performance.measure()` for every
 * component render / mount / unmount (`logComponentRender`,
 * `logComponentTrigger`) so that the DevTools "Component Render" track works.
 * Those entries are appended to the browser's performance timeline and are
 * **never** removed by React.
 *
 * Each rendered component in our tree produces roughly a dozen of these
 * (Radix primitives wrap their children in several layers:
 * `HoverCard` → `Popper` → `Primitive.div` → `Primitive.div.Slot` …).
 * Measured on this project: ~765–1090 new measures per session switch.
 *
 * They are not free: measured on the Tauri/WebView2 renderer,
 * 499,372 accumulated measures held **418 MB** of private memory
 * (783.5 MB → 365.4 MB after `clearMeasures()`), and clearing them dropped the
 * per-session-switch growth from ~1.3 MB/次 to noise (R² 0.23).
 *
 * Production builds do not contain those calls, so this guard is a no-op there.
 *
 * What it does
 * ------------
 * Samples the timeline on idle and clears it once it exceeds a small cap.
 * `clearMarks()` is cleared too — React re-creates the marks it needs. The only
 * visible effect is that the DevTools "Timings" track keeps scrolling instead
 * of holding the whole session history.
 *
 * See docs/tauri-memory-report.md §5.13 for the measurement that led here.
 */

/**
 * Cap on retained timeline entries.
 *
 * Sizing matters, so here is the arithmetic. A retained entry costs ~0.84 KB
 * (499,372 entries ≈ 418 MB, measured). The guard only trims when the cap is
 * crossed, so memory is a **sawtooth**: it climbs to `cap × 0.84 KB` and drops
 * back. Cap 20,000 → a ~17 MB swing, which is enough to make a slope-based
 * regression gate (scripts/memory-regression.mjs) red when nothing is actually
 * leaking — a flaky gate trains people to ignore it.
 *
 * 8,000 → ~6.7 MB swing, and at ~420 measures per session switch it trims
 * roughly every 19 switches. Trimming is O(entries) over a small array, so the
 * cost is irrelevant next to a render pass.
 */
const MAX_TIMELINE_ENTRIES = 8_000

/** Safety valve: how often to sample, at most. */
const SAMPLE_INTERVAL_MS = 3000

let installed = false

/** Read-only diagnostics, exposed on window for CDP verification. */
let marker: Record<string, number> = { cap: MAX_TIMELINE_ENTRIES, lastLength: 0, trims: 0 }

function timelineLength(): number {
  // getEntries() is O(1)-ish for the count; browsers keep the length cheap.
  return performance.getEntries().length
}

function trim(): void {
  const len = timelineLength()
  marker.lastLength = len
  if (len < MAX_TIMELINE_ENTRIES) return
  try {
    performance.clearMarks()
    performance.clearMeasures()
    marker.trims += 1
  } catch {
    // Never let a dev-only memory guard break the app.
  }
}

export function installPerformanceTimelineGuard(): void {
  if (installed) return
  installed = true

  // Only React's dev build produces the unbounded stream.
  if (!import.meta.env.DEV) return

  // Read-only marker so the guard can be verified from CDP.
  marker = { cap: MAX_TIMELINE_ENTRIES, installedAt: Date.now(), lastLength: 0, trims: 0 }
  ;(window as unknown as Record<string, unknown>).__perfTimelineGuard = marker

  let lastSample = 0

  const onIdle = (): void => {
    const now = Date.now()
    if (now - lastSample < SAMPLE_INTERVAL_MS) return
    lastSample = now
    trim()
  }

  if (typeof requestIdleCallback === 'function') {
    const loop = (): void => {
      onIdle()
      requestIdleCallback(loop, { timeout: SAMPLE_INTERVAL_MS })
    }
    requestIdleCallback(loop, { timeout: SAMPLE_INTERVAL_MS })
  } else {
    window.setInterval(onIdle, SAMPLE_INTERVAL_MS)
  }
}
