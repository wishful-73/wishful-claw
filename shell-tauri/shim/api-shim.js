/*
 * Tauri 壳的 window.api / window.electron 注入层。
 *
 * 目标：让主仓 src/renderer 的前端**一行不用改**。
 * 形状严格对齐 src/preload/index.ts（Electron 那边 contextBridge 暴露的对象）。
 *
 * 传输方式与 Electron 不同：
 *   Electron  preload 里 MessagePack 编解码 → ipcRenderer.invoke
 *   Tauri     这里走 JSON（Tauri IPC 原生支持）→ Rust bridge 再转 MessagePack 给 worker
 * 二进制（MessagePack bin）用 `{ __mpBin: base64 }` 过桥，收到时还原成 Uint8Array。
 */
;(function () {
  'use strict'

  /**
   * IPC 底座。
   *
   * 只用 `__TAURI_INTERNALS__`，不用 `__TAURI__`：本脚本是 initialization_script，
   * 在 document 开头执行，那时 `withGlobalTauri` 注入的 `__TAURI__` 还没挂上
   * （挂早了就会 early-return，前端拿不到 window.api，直接白屏）。
   * `__TAURI_INTERNALS__` 是内核自带的 IPC 层，这个时间点一定可用。
   */
  const internals = window.__TAURI_INTERNALS__
  if (!internals || typeof internals.invoke !== 'function') {
    console.error('[shell-shim] __TAURI_INTERNALS__ 不可用，window.api 无法注入')
    return
  }

  const core = {
    invoke: (cmd, args) => internals.invoke(cmd, args)
  }

  /** 复刻 `@tauri-apps/api/event` 的 listen —— 走 event 插件协议。 */
  const eventApi = {
    listen(event, handler) {
      const handlerId = internals.transformCallback(handler)
      return core
        .invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler: handlerId })
        .then((eventId) => () =>
          core.invoke('plugin:event|unlisten', { event, eventId })
        )
        .catch((err) => {
          internals.unregisterCallback?.(handlerId)
          throw err
        })
    }
  }

  /**
   * 把桥上的二进制还原成 Uint8Array；方向反过来时编码成 `{ __mpBin }`。
   *
   * 前端 `ipcClient.invoke` 的真实形态是：
   *   `ipcRenderer.invoke('xxx:msgpack', encodeMessagePackPayload(args))`
   * 也就是**参数本身就是一段 MessagePack 字节**，返回值同样要求是字节
   * （调用方紧接着 `decodeMessagePackPayload`）。所以这里不能把二进制
   * 当普通 JSON 传 —— JSON 会把 Uint8Array 摊成 `{0:...,1:...}`，
   * Rust 侧解出来是垃圾，前端还盼着解 MessagePack，整条链路必挂。
   */
  function revive(value) {
    if (Array.isArray(value)) {
      return value.map(revive)
    }
    if (value && typeof value === 'object') {
      if (typeof value.__mpBin === 'string') {
        const raw = atob(value.__mpBin)
        const bytes = new Uint8Array(raw.length)
        for (let i = 0; i < raw.length; i += 1) {
          bytes[i] = raw.charCodeAt(i)
        }
        return bytes
      }
      const out = {}
      for (const key of Object.keys(value)) {
        out[key] = revive(value[key])
      }
      return out
    }
    return value
  }

  function toBase64(bytes) {
    let bin = ''
    // 0x8000 是 String.fromCharCode.apply 的安全上限，再大就爆栈
    const CHUNK = 0x8000
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
    }
    return btoa(bin)
  }

  /** revive 的逆操作：Uint8Array / ArrayBuffer → `{ __mpBin }`。 */
  function dehydrate(value) {
    if (value instanceof Uint8Array) {
      return { __mpBin: toBase64(value) }
    }
    if (value instanceof ArrayBuffer) {
      return { __mpBin: toBase64(new Uint8Array(value)) }
    }
    if (Array.isArray(value)) {
      return value.map(dehydrate)
    }
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value)) {
        out[key] = dehydrate(value[key])
      }
      return out
    }
    return value
  }

  async function call(channel, payload) {
    const result = await core.invoke('bridge_invoke', {
      channel,
      payload: payload === undefined ? null : dehydrate(payload)
    })
    return revive(result)
  }

  /**
   * 订阅主进程推来的事件。Tauri 的 listen 是异步的，但前端契约要求
   * `on()` 同步返回 unsubscribe —— 所以先记下 dispose 意图，等 listen 落地再决定。
   */
  function subscribe(name, callback) {
    let unlisten = null
    let disposed = false
    eventApi
      .listen(name, (evt) => {
        callback(revive(evt.payload))
      })
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((err) => {
        console.error(`[shell-shim] 订阅 ${name} 失败`, err)
      })

    return function unsubscribe() {
      disposed = true
      if (unlisten) {
        unlisten()
        unlisten = null
      }
    }
  }

  /**
   * dev/生产判定由 Rust 侧在注入本脚本时填好（见 main.rs 的两处 replace）。
   * 不写字面量，是因为同一个 js 文件两套模式共用。
   */
  const PROJECT_DIR_NAME = '__WISHFUL_PROJECT_DIR__'
  const IS_DEV = __WISHFUL_IS_DEV__

  const api = {
    // 渲染层 lib/project-data-dir.ts 同步读这个值决定项目目录（S-223）
    projectDirName: PROJECT_DIR_NAME,

    ping: () => call('worker/ping', {}),

    invoke: (channel, payload) => call(channel, payload),

    workerRequest: (method, params) =>
      call('worker:request', { method, params: params === undefined ? {} : params }),

    workerRequestWithId: (method, params, cancelId) =>
      call('worker:request:with-id', {
        method,
        params: params === undefined ? {} : params,
        cancelId
      }),

    cancelWorkerRequest: (cancelId) => call('worker:request:cancel', { cancelId }),

    on: (channel, callback) => subscribe(channel, callback),

    onAgentStream: (callback) => subscribe('agent/stream', callback),

    openFolderDialog: () => call('dialog:openFolder', {}),

    log: (payload) => call('log:write', payload),

    /**
     * Electron 下这是 preload 里同步取 process.memoryUsage()。
     * Tauri 没有对等物：WebView2 的进程内存要从壳侧读，先返回 0 占位，
     * 调用方（内存诊断面板）会自动降级。
     */
    getProcessMemory: () => ({
      rss: 0,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0
    }),

    readLogs: (maxLines) => call('log:read', { maxLines: maxLines === undefined ? 500 : maxLines }),

    persistChatImage: (args) => call('image:persist-chat', args),

    audio: {
      sources: () => call('plugin-audio:sources', {}),
      start: (options) => call('plugin-audio:start', options),
      append: (sessionId, bytes) => call('plugin-audio:append', { sessionId, bytes }),
      stop: (sessionId) => call('plugin-audio:stop', { sessionId })
    }
  }

  /** 前端有 6 处直接用 `window.electron.ipcRenderer`，形状要一致。 */
  const ipcRenderer = {
    invoke: (channel, ...args) => call(channel, args.length <= 1 ? args[0] : args),
    send: (channel, ...args) => {
      // fire-and-forget：不 await，但异常不能吞成未处理 rejection
      void call(channel, args.length <= 1 ? args[0] : args).catch((err) => {
        console.error(`[shell-shim] send ${channel} 失败`, err)
      })
    },
    on: (channel, handler) => subscribe(channel, (payload) => handler({}, payload)),
    once: (channel, handler) => subscribe(channel, (payload) => handler({}, payload)),
    removeListener: () => {},
    removeAllListeners: () => {}
  }

  window.api = api
  window.electron = {
    ipcRenderer,
    process: {
      platform: 'win32',
      versions: {}
    }
  }

  /**
   * 标题栏拖动。
   *
   * 前端的做法是 CSS `-webkit-app-region: drag`（`assets/main.css` 的 `.titlebar-drag`），
   * 那是 Electron/Chromium 的私有能力，WebView2 不实现。这里按同一套类名语义接管：
   * 命中 `.titlebar-drag` 且不在 `.titlebar-no-drag` 里的 mousedown → 拖动窗口；
   * 双击 → 最大化/还原。前端一个类名都不用改。
   */
  document.addEventListener(
    'mousedown',
    (event) => {
      if (event.button !== 0) {
        return
      }
      const target = event.target
      if (!(target instanceof Element)) {
        return
      }
      if (!target.closest('.titlebar-drag') || target.closest('.titlebar-no-drag')) {
        return
      }
      event.preventDefault()
      if (event.detail >= 2) {
        void core.invoke('bridge_invoke', { channel: 'window:maximize', payload: null })
        return
      }
      void core.invoke('bridge_invoke', { channel: 'window:start-drag', payload: null })
    },
    true
  )

  console.log(`[shell-shim] window.api / window.electron 已注入（${IS_DEV ? 'dev' : '生产'} · ${PROJECT_DIR_NAME}）`)
})()
