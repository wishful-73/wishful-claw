/**
 * 渲染层可见的宿主桥契约（原 `src/preload/index.d.ts`）。
 *
 * 为什么搬到这里：`src/preload` 是 Electron 的预加载脚本目录，本仓已不再构建 Electron 壳。
 * 但 `window.api` 这份契约渲染层有 176 处调用点，是壳与渲染层之间的真实接口，不能跟着删。
 * 放在 `src/renderer/src/` 下而不是 `src/shared/`，因为它只服务渲染层：`window` 是 DOM 概念，
 * 塞进 `src/shared` 会被 `tsconfig.node.json` 一并 include，把 DOM 类型带进 sidecar 的类型检查。
 *
 * `window.electron` 的声明是**自足的**，不再 import `@electron-toolkit/preload`。
 * 它保留只为让 `src/renderer` 里 13 处历史调用点编译通过 —— Tauri 壳下该对象不存在，
 * 裸用的那几处是潜在崩溃点（已登记待办，不在本次 Electron 退场范围内处理）。
 */

declare global {
  interface Window {
    /** Electron 壳遗留桥。Tauri 壳下为 undefined，调用点必须可选链。 */
    electron: {
      ipcRenderer: {
        invoke(channel: string, ...args: unknown[]): Promise<unknown>
        send(channel: string, ...args: unknown[]): void
        /**
         * `any[]` 而不是 `unknown[]`：调用点传的是具体签名的回调
         * （如 `(_event, bytes: ArrayBuffer) => void`），参数位置逆变，`unknown` 收不住。
         */
        on(channel: string, listener: (...args: any[]) => void): () => void
        once(channel: string, listener: (...args: any[]) => void): () => void
        removeListener(channel: string, listener: (...args: any[]) => void): void
        removeAllListeners(channel: string): void
      }
      process: {
        platform: string
        env: Record<string, string | undefined>
      }
      webUtils?: {
        getPathForFile(file: File): string
      }
    }
    api: {
      /** 项目级数据目录名（S-223）；辅助窗口不带该参数时为 undefined。 */
      projectDirName?: string
      ping: () => Promise<{ ok: boolean; pid: number }>
      invoke: <T = unknown>(channel: string, payload: unknown) => Promise<T>
      workerRequest: <T = unknown>(method: string, params?: unknown) => Promise<T>
      workerRequestWithId: <T = unknown>(method: string, params?: unknown, cancelId?: string) => Promise<T>
      cancelWorkerRequest: (cancelId: string) => Promise<{ cancelled: boolean }>
      on: <T = unknown>(channel: string, callback: (payload: T) => void) => () => void
      onAgentStream: (callback: (payload: unknown) => void) => () => void
      /** Open a native folder selection dialog. Returns { folderPath, canceled }. */
      openFolderDialog: () => Promise<{ folderPath: string | null; canceled: boolean }>
      /** Write a log entry to the log file (forwarded to main process). */
      log: (payload: {
        level: string
        message: string
        stack?: string
        extra?: Record<string, unknown>
      }) => Promise<void>
      /** S-247：渲染进程内存构成（E 维度），单位字节。 */
      getProcessMemory: () => {
        rss: number
        heapTotal: number
        heapUsed: number
        external: number
        arrayBuffers: number
      }
      /** Read recent log lines from today's log file. */
      readLogs: (maxLines?: number) => Promise<string>
      /** S-224：聊天图片落盘，返回 `{ dataRoot }/images/{yyyy-MM}/` 下的磁盘路径。 */
      persistChatImage: (args: {
        data: string
        mediaType?: string
      }) => Promise<{ filePath?: string; mediaType?: string; error?: string }>
      fetchImageBase64: (url: string | { url: string }) => Promise<{
        error?: string
        data?: string
        mimeType?: string
      }>
      downloadImage: (url: string | { url: string; defaultName?: string }) => Promise<{
        error?: string
        canceled?: boolean
      }>
      // Team runtime IPC stubs
      teamRuntimeCreate: <T = unknown>(args: Record<string, unknown>) => Promise<T>
      teamRuntimeDelete: (args: Record<string, unknown>) => Promise<{ success: true }>
      teamRuntimeAppendMessage: (args: Record<string, unknown>) => Promise<{ success: true }>
      teamRuntimeGetSnapshot: <T = unknown>(args: Record<string, unknown>) => Promise<T | null>
      teamRuntimeUpdateMember: (args: Record<string, unknown>) => Promise<{ success: true }>
      teamRuntimeUpdateManifest: (args: Record<string, unknown>) => Promise<{ success: true }>
      shell: {
        openExternal: (url: string) => Promise<void>
        showItemInFolder: (path: string) => Promise<void>
      }
      /**
       * S-243：录音采集。采集与重采样在渲染端（`AudioContext({ sampleRate: 16000,
       * channelCount: 1 })`），主进程只落 wav。分段缺省 30 s，每落满一段经
       * `on('plugin-audio:segment')` 推送 `{ sessionId, path }`。
       */
      audio: {
        sources: () => Promise<{ id: string; name: string; kind: 'system' }[]>
        start: (options: {
          format: { sampleRate: number; channels: number }
          segmentSeconds?: number
        }) => Promise<{ sessionId: string; directory: string }>
        append: (sessionId: string, bytes: Uint8Array) => Promise<{ segments: string[] }>
        stop: (sessionId: string) => Promise<{ wavPaths: string[] }>
      }
      teamRuntimeConsumeMessages: <T = unknown[]>(args: Record<string, unknown>) => Promise<T>
    }
  }
}

export {}
