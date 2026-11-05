/*
 * 诊断类型（S-247）：主进程采样、渲染端展示，两边共用一份。
 *
 * 单位统一为**字节**。`app.getAppMetrics()` 原生报 KB，转换只在主进程做一次 ——
 * 渲染端再除一遍就是"两处换算两处可能写错"。
 */

/**
 * 进程角色。
 *
 * - `main`    应用主进程（Electron 的 Browser 进程 / Tauri 的壳进程）
 * - `browser` WebView2 的**浏览器进程**。Tauri 下它与壳是两个进程，必须分开：
 *   Electron 的 Browser 进程自己就是浏览器，Tauri 的壳只是宿主，真正的渲染引擎
 *   在 WebView2 浏览器进程里。混进 `main` 会让内存面板把两者合并统计。
 * - `renderer` 页面渲染进程
 * - `gpu`     GPU 进程
 * - `utility` 网络 / 存储 / 崩溃处理等辅助进程
 * - `other`   未识别
 */
export type MemoryProcessKind = 'main' | 'browser' | 'renderer' | 'gpu' | 'utility' | 'other'

export interface MemoryProcessRow {
  kind: MemoryProcessKind
  /** Electron 报的原始类型（Browser / Tab / GPU…），排查时比分类值有用 */
  electronType: string
  pid: number
  workingSetBytes: number
  peakWorkingSetBytes: number
}

export interface WorkerMemoryRow {
  pid: number
  managedBytes: number
  heapBytes: number
  fragmentedBytes: number
  workingSetBytes: number
}

export interface MemorySnapshot {
  capturedAt: number
  processes: MemoryProcessRow[]
  /** Worker 没起、超时或报错时为 null —— 采样失败不该让整个面板空白 */
  worker: WorkerMemoryRow | null
  totalWorkingSetBytes: number
  warnings: string[]
}
