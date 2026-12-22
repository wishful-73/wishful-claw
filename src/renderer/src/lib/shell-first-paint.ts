/**
 * T-640 刀 3：告诉壳「渲染层已经有第一帧了」。
 *
 * ## 为什么需要这一句
 *
 * 主窗口现在是**先藏、首帧就绪再显示**（`src/tauri/src/first_paint.rs`）。壳不能凭
 * 「webview 建好了」就显示 —— WebView2 建好到能看见东西中间还隔着 bundle 下载、
 * React 挂载，这段亮出来就是一块白板。真正的判据得由渲染层自己给：DOM 里出现东西了，
 * 跨过一帧让浏览器画出来，再报。
 *
 * ## 为什么不走 `window.api.invoke`
 *
 * 那条路统一进 `bridge_invoke` → worker 派发。这一句是**壳自己**的事，worker 没起来、
 * 甚至起崩了也该照常生效，所以直接打 Tauri 的 IPC 层（`__TAURI_INTERNALS__`）。
 * 壳没注册这条命令（回滚到老壳、或纯浏览器里跑前端）时静默忽略。
 */

/** Tauri 注入的 IPC 层；不在 Tauri 里时为 undefined（判据与 `local-media-url.ts` 同一口径）。 */
type TauriInternals = {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
}

const READY_COMMAND = 'renderer_ready'

/**
 * 等 React 首次提交的上限。超时也照样上报：宁可让用户看到一块半成品，
 * 也不要因为一次渲染异常把窗口永远藏起来（壳那边还有 12 s 兜底，这里是第一道）。
 */
const MOUNT_WAIT_MS = 3000

function tauriInternals(): TauriInternals | undefined {
  const globals = globalThis as { __TAURI_INTERNALS__?: TauriInternals }
  const value = globals.__TAURI_INTERNALS__
  return typeof value?.invoke === 'function' ? value : undefined
}

function appMounted(): boolean {
  const root = document.getElementById('root')
  return Boolean(root && root.childElementCount > 0)
}

/** 在 `root.render()` 之后调用一次。 */
export function notifyShellFirstPaint(): void {
  const bridge = tauriInternals()
  if (!bridge?.invoke || typeof requestAnimationFrame !== 'function') return

  const startedAt = performance.now()
  let sent = false
  const send = (): void => {
    if (sent) return
    sent = true
    void bridge.invoke?.(READY_COMMAND, {})?.catch?.(() => {
      /* 壳没装这条命令：不影响页面，什么都不做 */
    })
  }

  const waitForMount = (): void => {
    if (appMounted() || performance.now() - startedAt > MOUNT_WAIT_MS) {
      // 两帧：React 的 commit 和浏览器真正绘制不在同一拍，等一次 paint 再报，
      // 否则可能出现「窗口已经 show 了、画面上还是白的」那半帧。
      requestAnimationFrame(() => requestAnimationFrame(send))
      return
    }
    requestAnimationFrame(waitForMount)
  }

  requestAnimationFrame(waitForMount)
}
