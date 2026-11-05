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
   *
   * ## 为什么要先做一次「有没有二进制」的预扫描（T-017）
   *
   * 原实现无条件深拷贝：即使 payload 只是 `{path: '...'}`、返回值只是一个
   * 纯字符串，也要把整棵对象树重建一遍。实测 3000 次 `fs:read-file` 产生
   * 约 84 MB 短命垃圾（≈28 KB/次），主因就是这两次无谓的全树重建
   * （见 `docs/tauri-memory-report.md` §3.1）。
   *
   * 现在的做法：先用 `containsBinary` 走一遍只读扫描，
   * **没有二进制就原样返回，一次分配都不做**。绝大多数 IPC 都走这条路。
   * 只有真的带 `Uint8Array` / `ArrayBuffer`（MessagePack 载荷）时才进深拷贝分支。
   *
   * 为什么不缓存“上次有没有二进制”：payload 形状每次都可能不同，缓存命中率低，
   * 反而增加状态。扫描是 O(n) 且不分配，够快。
   */
  function containsBinary(value, depth) {
    // 深度保护：IPC 载荷理论上不深，但错误对象可能带循环引用。
    // 超过 32 层直接认为「可能有二进制」，交给深拷贝分支去处理。
    if (depth > 32) {
      return true
    }
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      return true
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (containsBinary(value[i], depth + 1)) {
          return true
        }
      }
      return false
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value)
      for (let i = 0; i < keys.length; i += 1) {
        if (containsBinary(value[keys[i]], depth + 1)) {
          return true
        }
      }
    }
    return false
  }

  /** 桥上是否有 `{ __mpBin }` 包装（回程方向）。 */
  function containsMpBin(value, depth) {
    if (depth > 32) {
      return true
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (containsMpBin(value[i], depth + 1)) {
          return true
        }
      }
      return false
    }
    if (value && typeof value === 'object') {
      if (typeof value.__mpBin === 'string') {
        return true
      }
      const keys = Object.keys(value)
      for (let i = 0; i < keys.length; i += 1) {
        if (containsMpBin(value[keys[i]], depth + 1)) {
          return true
        }
      }
    }
    return false
  }

  function revive(value) {
    // 快速路径：整棵树里没有 `{ __mpBin }` 就原样返回。
    // 这一步省掉的是「为每个 IPC 调用重建整棵返回对象树」。
    if (!containsMpBin(value, 0)) {
      return value
    }
    return reviveDeep(value)
  }

  function reviveDeep(value) {
    if (Array.isArray(value)) {
      return value.map(reviveDeep)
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
        out[key] = reviveDeep(value[key])
      }
      return out
    }
    return value
  }

  function toBase64(bytes) {
    // 0x8000 是 String.fromCharCode.apply 的安全上限，再大就爆栈。
    //
    // 原实现用 `bin += ...` 累加，是 O(n²)：每次 `+=` 都要把已有内容再拷一遍，
    // 大 payload（`image:persist-chat`、`plugin-audio:append`）上会明显卡顿，
    // 且中途产生的临时串全是短命垃圾。改成先收集到数组、最后一次 join ——
    // 只分配一次最终串（T-017）。
    const CHUNK = 0x8000
    const parts = []
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)))
    }
    return btoa(parts.join(''))
  }

  /** revive 的逆操作：Uint8Array / ArrayBuffer → `{ __mpBin }`。 */
  function dehydrate(value) {
    // 快速路径，同 `revive`：没有二进制就不重建对象树。
    // 这是 T-017 的主要收益点 —— 绝大多数 IPC 载荷是纯 JSON 对象。
    if (!containsBinary(value, 0)) {
      return value
    }
    return dehydrateDeep(value)
  }

  function dehydrateDeep(value) {
    if (value instanceof Uint8Array) {
      return { __mpBin: toBase64(value) }
    }
    if (value instanceof ArrayBuffer) {
      return { __mpBin: toBase64(new Uint8Array(value)) }
    }
    if (Array.isArray(value)) {
      return value.map(dehydrateDeep)
    }
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value)) {
        out[key] = dehydrateDeep(value[key])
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
     * Electron 下这是 preload 里同步取 `process.memoryUsage()`。
     *
     * ## 为什么不能返回全 0（T-017）
     *
     * 原实现返回 `{rss:0, heapTotal:0, ...}` 占位，注释说「调用方会自动降级」。
     * 实测 `docs/tauri-memory-report.md` §2.4：**renderer 的 RSS 在强制 GC 前后
     * 能从 328 MB 掉到 198 MB**，这 130 MB 全是未回收垃圾。如果内存面板只看
     * RSS，就会把一个健康进程报成持续泄漏 —— 我自己第一次就这么误判了。
     *
     * `performance.memory` 是 Chromium 提供的渲染侧真实数据（本壳运行在 WebView2
     * 上，一定有）。它给的是**活对象**，和 `workingSetBytes`（含垃圾）放在一起看，
     * 才能区分「GC 延迟」和「真泄漏」。
     *
     * ## 字段映射
     *
     * Electron 的 `process.memoryUsage()` 五个字段里，`rss` / `external` /
     * `arrayBuffers` 在渲染侧**没有对等物**，保留 0 并在注释里说明，
     * 而不是编一个数字出来 —— 编数字比缺字段更危险。
     */
    getProcessMemory: () => {
      const mem = typeof performance !== 'undefined' ? performance.memory : undefined
      return {
        // ⚠️ 渲染侧拿不到真实 RSS。要 RSS 请用 `diagnostics:memory`（走壳侧 sysinfo）。
        rss: 0,
        heapTotal: mem ? mem.totalJSHeapSize : 0,
        heapUsed: mem ? mem.usedJSHeapSize : 0,
        // ⚠️ 同上：external / arrayBuffers 在渲染侧无对等 API。
        external: 0,
        arrayBuffers: 0
      }
    },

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
