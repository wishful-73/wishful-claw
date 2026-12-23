// 500 行豁免（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 5 条）：注入脚本，必须单文件。`shim.rs::script()` 用 `include_str!` 整体读入后替换三个占位符，再由 `initialization_script(&shim)` 一次性注入 WebView2 —— 拆成多文件就得在 Rust 侧拼装执行顺序，
// 而各段共享同一个 IIFE 闭包（`window.api` 对象、`__mpBin` 与 base64 的 revive 规则、invoke 的 ctx 参数），拆出去只能靠往 window 上挂中间对象，
// 等于给「谁能持有 window.api」新开一个跨文件口子 —— 这正是第 5 条第 4 类说的「新增中间层」。
/*
 * Tauri 壳的 window.api / window.electron 注入层。
 *
 * 目标：让旧实现 src/renderer 的前端**一行不用改**。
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

  /**
   * T-687：带上一份本帧 origin 作为 IPC 请求头。
   *
   * Tauri 的 custom protocol 路径由浏览器强制带 Origin；但一次 fetch 失败会永久切到
   * postMessage 回退，而回退只把 `options.headers` 交给 Rust、没有浏览器 Origin。
   * T-670 的来源校验会因此拒掉整窗所有 IPC（插件市场报 rejected IPC）。这里显式补头，
   * 让回退路径也能通过校验；沙箱 iframe 的 origin 是 `null`，不带，仍由 T-670 拒掉。
   */
  const ipcOptions = () => {
    const origin = window.location.origin
    return origin && origin !== 'null' ? { headers: { origin } } : undefined
  }
  const core = {
    invoke: (cmd, args) => internals.invoke(cmd, args, ipcOptions())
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

  /**
   * 壳侧命令白名单（T-330）。
   *
   * 本 shim 的 `call()` 会把**所有** `ipcClient.invoke` 转给 `bridge_invoke`
   * （→ worker）。但 `shortcut_capture_start` / `_stop` 是挂在壳上的
   * `#[tauri::command]`，worker 不认识这两个名字。
   *
   * 原来的后果：录制快捷键时 `shortcut-capture-start` 进了 worker 并报错，
   * 而渲染层那句 `.catch(() => {})` 把它吞了 —— 表现为「钩子没开、
   * `Alt+Space` 被系统吃掉弹菜单、什么都没录到」。
   */
  const SHELL_COMMANDS = new Set(['shortcut-capture-start', 'shortcut-capture-stop'])

  async function call(channel, payload) {
    // T-330：壳侧命令直连 Tauri，不经 worker。
    if (SHELL_COMMANDS.has(channel)) {
      return core.invoke(channel.replace(/-/g, '_'), undefined)
    }
    const result = await core.invoke('bridge_invoke', {
      channel,
      payload: payload === undefined ? null : dehydrate(payload)
    })
    return revive(result)
  }

  /**
   * 需要 `:msgpack` 后缀的事件名（T-131）。
   *
   * ## 为什么必须在这里映射
   *
   * 壳侧转发 worker 事件时用的是 `events.rs::to_renderer_event()`：
   * 名单内的事件会**加 `:msgpack` 后缀**（`plugin-asset/progress` →
   * `plugin-asset:progress:msgpack`）。
   *
   * Electron 下渲染端 `ipcClient.on()` 自己会做这层映射
   * （`shouldUseMessagePackEvent` → `toMessagePackChannel`），所以调用方
   * 传基础名 `plugin-asset:progress` 就能收到。
   *
   * 但 Tauri 下 `ipcClient` 用的是这个 shim 提供的 `window.api.on`，
   * 而 `subscribe()` 原来**把名字原样丢给 Tauri**。结果：壳去发带后缀的，
   * 渲染端订的是不带后缀的，**永远收不到**。表现就是「下载进度条不动」。
   *
   * 名单必须与 `src/tauri/src/events.rs::MESSAGEPACK_EVENTS` 同源。
   * 这里只收渲染端真的会订阅的那批，其余不列也能工作（只是不加后缀）。
   */
  const MESSAGEPACK_EVENT_NAMES = new Set([
    'session-control:sync',
    'agent-runtime:sync',
    'window:maximized',
    'fs:file-changed',
    'fs:dir-changed',
    'codegraph:index-progress',
    'codegraph:download-progress',
    'extension:install-progress',
    'extension:install-log',
    'shell:started',
    'shell:output',
    'process:output',
    'terminal:created',
    'terminal:output',
    'terminal:exit',
    // T-587
    'terminal:show',
    // T-656
    'terminal:task-end',
    'ssh:output',
    'ssh:exec-output',
    'cron:run-started',
    'cron:run-progress',
    'cron:run-log-appended',
    'cron:run-finished',
    'cron:job-removed',
    'sync:status-changed',
    'sync:run-progress',
    'sync:run-finished',
    'sync:conflict-found',
    'ssh:fs:upload:events',
    'ssh:fs:transfer:events',
    'ssh:status',
    'ssh:connect:log',
    'ssh:config:changed',
    'cron:fire',
    'session-follow-up:fire',
    'plugin:incoming-message',
    'plugin:session-task',
    'plugin:session-cancel',
    'plugin:session-deleted',
    'plugin-asset:progress',
    'notify:session-message',
    'chat:session-updated',
    'chat:session-deleted',
    'goal:updated',
    'goal:event-added',
    'goal:run-state',
    'goal:continue-requested',
    'api:quota-update',
    'api:account-rate-limited',
    'sidecar:lifecycle',
    // update:* 故意不在名单内：更新链路由壳侧 updater 直接发裸 JSON，
    // 渲染层用 window.api.on 裸名接收；加进名单只会把订阅名改成 :msgpack。
    'memory-organization:run',
    'global:task-changed',
    'global:dispatch-changed',
    'agent:compression-delta'
  ])

  /** 渲染端的基础事件名 → 壳实际发出的名字（需要加 `:msgpack` 的加上）。 */
  function toShellEventName(name) {
    if (typeof name !== 'string') return name
    // 调用方已经自己带了后缀，不要重复加
    if (name.endsWith(':msgpack')) return name
    return MESSAGEPACK_EVENT_NAMES.has(name) ? `${name}:msgpack` : name
  }

  /**
   * 订阅主进程推来的事件。Tauri 的 listen 是异步的，但前端契约要求
   * `on()` 同步返回 unsubscribe —— 所以先记下 dispose 意图，等 listen 落地再决定。
   */
  function subscribe(name, callback) {
    let unlisten = null
    let disposed = false
    const shellName = toShellEventName(name)
    eventApi
      .listen(shellName, (evt) => {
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
        console.error(`[shell-shim] 订阅 ${shellName} 失败`, err)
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
    // T-683：渲染层判 dev 用（settings-store 出厂日志等级），替代恒 false 的 import.meta.env.DEV
    isDev: IS_DEV,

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

    /**
     * 抓一张远程图片的字节，返回 base64（T-208）。
     *
     * ## 这个方法是补旧实现的死声明
     *
     * `components/chat/ImagePreview.tsx:206` 预览网络图片时调它，但旧实现
     * `src/preload/index.ts` 的 `api` 对象里从来没有这个成员，`src/main` 也没有
     * handler —— 只有 `preload/index.d.ts` 一行类型声明。旧实现 Electron 版里
     * 这条路径一直是 `TypeError: not a function`。
     *
     * 壳侧新增 `image:fetch-base64`（`tauri/src/image_fetch.rs`）：抓字节 →
     * base64。**不能复用 `api:request`** —— 它的 body 走 `String::from_utf8_lossy`，
     * 图片字节会被替换成 U+FFFD，拿回一张乱码图。
     */
    fetchImageBase64: async (url) => {
      // d.ts 契约是 `string | { url: string }`，调用点传的是对象。
      const urlValue = typeof url === 'string' ? url : url && url.url
      try {
        const result = await call('image:fetch-base64', { url: urlValue })
        return result && typeof result === 'object' ? result : { error: '图片抓取返回了非法结果' }
      } catch (error) {
        // 契约是「失败回 { error }」，不抛异常 —— 调用方判的是 `result.error`，
        // 抛出去会变成「IPC 失败」而不是「这张图取不到」，提示文案就失真了。
        return { error: error && error.message ? error.message : String(error) }
      }
    },

    /**
     * 让用户选个位置，把远程图片存下来（T-208）。
     *
     * 没有单独加壳通道：三步都用现有的 ——
     * `image:fetch-base64` 拿字节 → `fs:select-save-file` 问路径 →
     * `fs:write-file-binary` 写盘（参数名是 `content`，base64）。
     *
     * 本地文件路径走不到这里：`ImagePreview.tsx:239` 先试
     * `fs:download-file-copy`（源文件直接复制，不经过 base64）。
     */
    downloadImage: async (url) => {
      const urlValue = typeof url === 'string' ? url : url && url.url
      const defaultName =
        (typeof url === 'object' && url && url.defaultName) || `image-${Date.now()}.png`

      const fetched = await api.fetchImageBase64(urlValue)
      if (fetched.error || !fetched.data) {
        return { error: fetched.error || 'Failed to fetch image data' }
      }

      const picked = await call('fs:select-save-file', { defaultName })
      if (picked && picked.canceled) return { canceled: true }
      if (!picked || !picked.path) return { canceled: true }

      const written = await call('fs:write-file-binary', {
        path: picked.path,
        content: fetched.data
      })
      if (written && written.error) return { error: written.error }
      return {}
    },

    audio: {
      sources: () => call('plugin-audio:sources', {}),
      start: (options) => call('plugin-audio:start', options),
      append: (sessionId, bytes) => call('plugin-audio:append', { sessionId, bytes }),
      stop: (sessionId) => call('plugin-audio:stop', { sessionId })
    }
  }

  /**
   * Electron 的 `ipcRenderer` 有 6 个方法，前端有 6 处直接用 `window.electron.ipcRenderer`，
   * 形状要一致 —— **但只有形状一致不够，行为也必须一致**（T-132）。
   *
   * ## 修掉的两个行为缺陷
   *
   * 1. `once` 原来是 `subscribe(...)`，跟 `on` **完全一样**：回调会一直触发。
   *    Electron 的 `once` 触发一次就自动摘掉。依赖它的代码会收到重复回调。
   *
   * 2. `removeListener` / `removeAllListeners` 原来是 **空函数**。
   *    渲染端 `ipcClient.on()` 返回的退订函数内部就是调 `removeListener`：
   *
   *    ```ts
   *    return () => { ipcRenderer.removeListener(binaryChannel, handler) }
   *    ```
   *
   *    空实现意味着**退订全部失效**。React 组件卸载时 `useEffect` 的 cleanup 白跑，
   *    监听器只增不减 —— 这是明确的内存泄漏源，而且不报错。
   *
   * ## 实现方式
   *
   * Tauri 的 `listen()` 是异步的（返回 Promise<unlisten>），而 `removeListener`
   * 是同步调用。所以按「channel + handler 引用」建一张表：订阅时登记，
   * 退订时按键找到真正的 unlisten 并调用。签名必须逐个记，因为
   * 退订方传的是**原始 handler**，不是我们包过的那个。
   */
  const subscriptionsByChannel = new Map()

  function trackSubscription(channel, key, unsubscribe) {
    let list = subscriptionsByChannel.get(channel)
    if (!list) {
      list = []
      subscriptionsByChannel.set(channel, list)
    }
    list.push({ key, unsubscribe })
    return { channel, key, unsubscribe }
  }

  function dropSubscription(channel, key) {
    const list = subscriptionsByChannel.get(channel)
    if (!list) return
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].key === key) {
        const { unsubscribe } = list[i]
        list.splice(i, 1)
        try {
          unsubscribe()
        } catch {
          /* 退订失败不该抛给调用方 */
        }
      }
    }
    if (list.length === 0) subscriptionsByChannel.delete(channel)
  }

  function dropAllSubscriptions(channel) {
    const list = subscriptionsByChannel.get(channel)
    if (!list) return
    subscriptionsByChannel.delete(channel)
    for (const { unsubscribe } of list) {
      try {
        unsubscribe()
      } catch {
        /* 同上 */
      }
    }
  }

  /**
   * 与 `on()` 相同的订阅，但**首个回调之后自动退订**（对齐 Electron `once`）。
   * 注意：签名仍是 `(event, handler)` 两参，`event` 壳侧没有对等物，传空对象。
   */
  function subscribeOnce(name, handler) {
    let done = false
    let offRaw = null
    const wrapped = (payload) => {
      if (done) return
      done = true
      // 先退订再回调：回调里抛异常也不会漏掉退订
      if (offRaw) {
        try {
          offRaw()
        } catch {
          /* ignore */
        }
      }
      handler({}, payload)
    }
    offRaw = subscribe(name, wrapped)
    return () => {
      done = true
      try {
        offRaw()
      } catch {
        /* ignore */
      }
    }
  }

  const ipcRenderer = {
    invoke: (channel, ...args) => call(channel, args.length <= 1 ? args[0] : args),
    send: (channel, ...args) => {
      // fire-and-forget：不 await，但异常不能吞成未处理 rejection
      void call(channel, args.length <= 1 ? args[0] : args).catch((err) => {
        console.error(`[shell-shim] send ${channel} 失败`, err)
      })
    },

    /** 订阅；返回退订函数（与 Electron 一致，可直接调用）。 */
    on: (channel, handler) => {
      const wrapped = (payload) => handler({}, payload)
      const off = subscribe(channel, wrapped)
      const handle = trackSubscription(channel, handler, off)
      // 返回的函数要同时清表，否则表会一直涨
      return () => dropSubscription(handle.channel, handle.key)
    },

    /** 一次性订阅：首次回调后自动退订。 */
    once: (channel, handler) => {
      const off = subscribeOnce(channel, handler)
      const handle = trackSubscription(channel, handler, off)
      return () => dropSubscription(handle.channel, handle.key)
    },

    /**
     * 按**原始 handler 引用**退订。
     *
     * 退订方拿到的是自己传进去的 handler，不是 shim 包过的那个 ——
     * 所以表里记的 key 就是原始引用。
     */
    removeListener: (channel, handler) => {
      dropSubscription(channel, handler)
    },

    /** 摘掉该 channel 上的全部监听。 */
    removeAllListeners: (channel) => {
      dropAllSubscriptions(channel)
    }
  }

  window.api = api
  window.electron = {
    ipcRenderer,
    process: {
      platform: 'win32',
      versions: {},
      /**
       * Electron preload 里 `process.env` 能被渲染层读到；WebView2 没有这条路，
       * 所以壳在注入脚本时用 `__WISHFUL_HOME_DIR__`（JSON 字面量，已转义）填进来。
       *
       * 消费方：`project-archive-helpers.ts:82` `getHomeDir()` —— SSH 项目档案页
       * 拿它拼记忆根目录。原先这里是空的，`getHomeDir()` 恒返回 `''`，
       * 记忆目录退化成相对路径（T-201）。
       */
      env: {
        USERPROFILE: __WISHFUL_HOME_DIR__,
        HOME: __WISHFUL_HOME_DIR__
      }
    }
  }

  /**
   * ── `<webview>` polyfill（T-102）──
   *
   * 渲染层的「内置浏览器」和「免费对话」都用 Electron 的 `<webview>` 自定义元素
   * （`BrowserPanel.tsx:510` / `FreeChatPage.tsx:197`）。WebView2 没有这个元素，
   * 原样跑出来的就是一个空 `HTMLElement` —— 两个页面都是空白。
   *
   * 这里定义同名元素，但内部落到**原生子 WebView**（Rust 侧 `pane.rs`）：
   * 元素本身只负责一块透明占位 + 把几何/可见性/命令翻译成 IPC，
   * 真正的网页由壳在同一个位置上画出来，浮在 DOM 之上。
   *
   * 为什么不 iframe：DeepSeek / ChatGLM 这类站点带 `X-Frame-Options`，
   * iframe 会被浏览器直接拦成白屏；而且跨域拿不到 DOM，
   * 内置浏览器一半的能力（元素树、抓 HTML、点元素）都会废掉。
   *
   * 三条必须记住的约束：
   *   1. 子 WebView 是**独立 HWND**，永远盖在页面之上 —— 被弹窗/浮层盖住时
   *      必须主动 `set-visible(false)`，否则它会「透」到弹窗上面。
   *      判据用 `elementFromPoint` 打点，不靠猜。
   *   2. 它的坐标是**窗口客户区**的 CSS 像素，正好等于 `getBoundingClientRect()`，
   *      不需要 DPR 换算（`LogicalPosition` 就是 CSS 像素）。
   *   3. 元素卸载 = 关闭面板。React 换页会真的卸载，别指望它能复用。
   */
  const PANE_EVENT_NAMES = [
    'did-start-loading',
    'did-finish-load',
    'did-stop-loading',
    'did-fail-load',
    'did-navigate',
    'did-navigate-in-page',
    'dom-ready',
    'new-window',
    'page-title-updated',
    'will-navigate',
    'eval-result'
  ]

  const panes = new Map()
  let paneSeq = 0

  /**
   * 宿主窗口 label（T-402）。
   *
   * 缺省空串 = 主窗口。免费对话独立窗口的入口（`free-chat-main.tsx`）在挂载前
   * 设 `window.__WISHFUL_PANE_HOST_LABEL__ = 'free-chat'`，于是：
   *
   * - `pane:create` 带 `windowLabel` ⇒ 子 WebView 建在**那扇窗**上（否则会
   *   建在主窗，坐标/可见性全按另一个坐标轴算）；
   * - pane id 带上同名前缀 —— 两扇窗各自从 `wv-1` 数起，不加前缀 Rust 侧
   *   同 id 会走「复用」分支，两边抢同一个句柄与同一串 `pane:event`。
   */
  const paneHostLabel = () => {
    const host = window.__WISHFUL_PANE_HOST_LABEL__
    return typeof host === 'string' && /^[A-Za-z0-9_-]+$/.test(host) ? host : ''
  }

  /**
   * 壳回的 `Page.captureScreenshot` 是**裸 base64**，Electron 的
   * `NativeImage.toDataURL()` 是 complete data URL。`extractBase64ImageData`
   * 只认后者，少一个 `data:image/png;base64,` 前缀就让整条截图判失败。
   */
  const normalizePngDataUrl = (data) => {
    if (!data || typeof data !== 'string') return ''
    if (data.startsWith('data:')) return data
    return 'data:image/png;base64,' + data
  }

  /**
   * `capturePage(rect)` 在 Electron 里是「截完再按 rect 裁」。壳侧不做裁剪，
   * 但**尺寸必须照着裁后的报** —— 文案里那句 `WxH` 是给 agent 判断布局用的，
   * 报了整幅会让它以为视口比实际大。
   */
  const cropSize = (rect, width, height) => {
    if (!rect || typeof rect !== 'object') return { width, height }
    const w = Number(rect.width)
    const h = Number(rect.height)
    return {
      width: Number.isFinite(w) && w > 0 ? Math.round(w) : width,
      height: Number.isFinite(h) && h > 0 ? Math.round(h) : height
    }
  }

  const paneCall = (channel, payload) =>
    core.invoke('bridge_invoke', { channel, payload: payload === undefined ? null : payload })

  // 一次全局订阅，按 id 分发给对应元素。单独每块面板订阅一次的话，
  // 关掉面板忘了 unlisten 就是一条稳定的小泄漏。
  eventApi
    .listen('pane:event', (evt) => {
      const payload = evt && evt.payload
      if (!payload || typeof payload.id !== 'string') return
      const element = panes.get(payload.id)
      if (!element) return
      // 必须逐条兜住（T-256 的同源教训）：`__paneEvent` 里一次 `did-finish-load`
      // 会连续 emit 四个事件，`dispatchEvent` 跑的是**用户监听器**。
      // 任何一个监听器抛异常，都会把后面的 emit 一起带走 ——
      // 而且异常会冒泡到这个全局订阅回调里，连这条订阅本身都受影响。
      try {
        element.__paneEvent(payload)
      } catch (err) {
        console.error('[shell-shim] pane 事件处理失败', payload.name, err)
      }
    })
    .catch((err) => console.error('[shell-shim] pane:event 订阅失败', err))

  /**
   * 隐藏状态下建 pane 时的兜底几何（T-277）。
   *
   * 保活池里被挂着的隐藏成员是 `opacity-0`，右栏收起时父容器还是 `width: 0`
   * （`RightPanel.tsx:274`），`getBoundingClientRect()` 拿到的是零宽。
   * 零尺寸建不出窗口，所以用这个兜底 —— 建完立刻 `set-visible(false)`，
   * 用户看不见，但原生 WebView 活着，agent 的工具能用。
   */
  const FALLBACK_PANE_WIDTH = 800
  const FALLBACK_PANE_HEIGHT = 600

  /**
   * 截图单条命令的超时（T-410）。
   *
   * 壳侧正常一次 119ms（576×1236），留两个数量级余量；比 agent 工具侧那个 30s
   * 兜底短得多，目的是**先把队列救回来**再报错，而不是让整块面板一起卡死。
   */
  const CAPTURE_TIMEOUT_MS = 10000

  /**
   * 非截图命令的默认上限（T-410 续）。
   *
   * `paneCall` 是 `core.invoke('bridge_invoke')`，**壳侧不回调就没有任何超时**。
   * 实测后果：任意一条命令永不回执，`this.__chain` 就永久停在它身上，
   * 之后 `pane:set-bounds` / `pane:navigate` / `pane:state` 全部**发不出去**，
   * 面板看上去活着、实际全哑，只能重启壳。
   *
   * 抓截图之所以「卡死没反应」正是这条链的末端：
   * `waitForNativePane` 里 `isPaneReady()` 走 `__send`（无超时）——
   * 队列已堵死 ⇒ 那个 `await` 永不返回 ⇒ 3s deadline 一次都没被检查过 ⇒
   * 整个工具调用永不结束，用户的观感就是「点了没反应」。
   *
   * 20s 是「远比正常回执慢、又远比用户以为的卡死短」的取值：正常命令毫秒级，
   * 最慢的 `pane:create` 也是百毫秒级。
   */
  const DEFAULT_PANE_TIMEOUT_MS = 20000

  class WishfulWebviewElement extends HTMLElement {
    /**
     * `useragent` 必须一起观察（T-270 / BUG-A1）。
     *
     * 原来只有 `['src']`，于是 React 传下来的 `useragent` 属性
     * （`BrowserPanel.tsx:93` 的 `effectiveUserAgent`）**一次都没被读过**，
     * `__ua` 恒为空串。后果：冷启动那次导航用的是 WebView2 宿主原生身份，
     * client hints 带 `Microsoft Edge WebView2 145, Microsoft Edge 145`；
     * 只有用户手动切过一次设备、`setUserAgent()` 跑过之后才干净 ——
     * 这就是「默认 pc」与「切回来的 pc」是两个身份的原因。
     */
    static get observedAttributes() {
      return ['src', 'useragent']
    }

    constructor() {
      super()
      this.__seq = (paneSeq += 1)
      const host = paneHostLabel()
      this.__hostLabel = host
      this.__paneId = (host ? host + '-' : '') + 'wv-' + this.__seq
      this.__url = ''
      this.__title = ''
      this.__created = false
      this.__closed = false
      this.__visible = true
      this.__bounds = null
      this.__raf = 0
      this.__nav = { canGoBack: false, canGoForward: false }
      this.__pendingEval = new Map()
      this.__evalSeq = 0
      this.__chain = Promise.resolve()
      this.__lastTick = 0
      this.__mac = Math.floor(Math.random() * 0x7fff) + 1
      this.__ua = ''
      panes.set(this.__paneId, this)
    }

    // ── 生命周期 ──

    connectedCallback() {
      // 断开时已经把原生 WebView 关了，重连必须能重新建一个：
      // React 换 key 重建、StrictMode 双挂载都会走「断开 → 再连上」。
      this.__closed = false
      this.__created = false
      this.__bounds = null
      panes.set(this.__paneId, this)
      // 子 WebView 浮在 DOM 之上，元素本身不能有背景/边框，否则会盖住下层 UI
      this.style.display = 'block'
      this.style.background = 'transparent'
      if (!this.__raf) this.__raf = requestAnimationFrame(this.__tick)
    }

    disconnectedCallback() {
      if (this.__raf) cancelAnimationFrame(this.__raf)
      this.__raf = 0
      this.__closePane()
      panes.delete(this.__paneId)
    }

    attributeChangedCallback(name, _old, value) {
      if (name === 'useragent') {
        // 只记下来，建窗时带给壳（见 `__createPane`）。
        // 已经建好的 pane 直接走 `setUserAgent()`，那是运行时改身份的入口。
        this.__ua = String(value || '')
        if (value && this.__created) this.setUserAgent(value)
        return
      }
      if (name !== 'src' || !value) return
      this.__url = value
      if (this.isConnected) this.__navigate(value)
    }

    // ── Electron `webview` 形状 ──

    get src() {
      return this.__url
    }

    set src(value) {
      if (!value) return
      this.__url = value
      if (this.isConnected) this.__navigate(value)
    }

    getURL() {
      return this.__url
    }

    loadURL(url) {
      this.src = url
      return Promise.resolve()
    }

    reload() {
      this.__send('pane:reload', { id: this.__paneId })
      return Promise.resolve()
    }

    /**
     * 绕过缓存重载（T-578）。
     *
     * ## 为什么不能拿 `reload()` 顶
     *
     * `reload()` 走 wry 的 `Webview::reload()`，它到底吃不吃缓存取决于 WebView2
     * 实现细节，文档没承诺。而 S-220 的语义是**必须**绕过：本地开发服务器常只给
     * `Last-Modified`、不给 `Cache-Control`，条件请求会停在 304，刷新完还是旧版本。
     * 所以壳侧另起一条通道走 CDP `Page.reload{ignoreCache:true}`。
     *
     * ## 为什么以前是「点了没反应」
     *
     * `types/webview.ts:132` 声明了本方法，`BrowserPanel` 的「刷新」按钮、
     * 「前往（同址）」与「重试」三处都在调，而这里**从来没有实现** ⇒ 调用即
     * `TypeError` ⇒ 被 `runWebviewCommand` 的 catch 静默吞掉 ⇒ 界面上什么都不变。
     * 判据见 `tests/webview-shim-contract`。
     *
     * 不 await 重载落定：调用方是 fire-and-forget（与 `reload()` 一致），
     * `did-stop-loading` 才是「加载完了」的准信。
     */
    reloadIgnoringCache() {
      this.__send('pane:reload-ignoring-cache', { id: this.__paneId }).catch((err) =>
        console.error('[shell-shim] pane:reload-ignoring-cache 失败', err)
      )
      return Promise.resolve()
    }

    stop() {
      this.__send('pane:stop', { id: this.__paneId })
    }

    focus() {
      this.__send('pane:focus', { id: this.__paneId })
    }

    goBack() {
      this.__send('pane:go-back', { id: this.__paneId }).then(() => this.__refreshNav())
    }

    goForward() {
      this.__send('pane:go-forward', { id: this.__paneId }).then(() => this.__refreshNav())
    }

    canGoBack() {
      return this.__nav.canGoBack
    }

    canGoForward() {
      return this.__nav.canGoForward
    }

    getTitle() {
      return this.__title
    }

    isLoading() {
      return false
    }

    /**
     * 主帧是否在加载。声明在 `types/webview.ts:139`，此前没有实现（T-578 一并补）。
     *
     * 目前没有调用方；与 `isLoading()` 同源 —— 壳侧真正的加载状态由
     * `did-start-loading` / `did-stop-loading` 事件推给渲染层，store 记的就是那个。
     * 这里给一个布尔形状，是为了「声明了就必须能用」，而不是让下一个人踩
     * `is not a function`。真要按帧区分，得走 CDP `Page.frameStartedLoading`。
     */
    isLoadingMainFrame() {
      return this.isLoading()
    }

    /**
     * 同步形状、异步返回：Electron 里这是 Promise。用 requestId 配对回执。
     *
     * 兜底超时（T-281）：原来是 10 秒，现在 6000ms —— **必须比壳侧宽**。
     * 壳侧 CDP `Runtime.evaluate` 的 `timeout` 是 4000（`pane/cdp.rs`），
     * 正常情况下壳会先回一条带 `error` 的 eval-result，这里立刻 reject，
     * 用户看到的是「脚本超时」而不是「不知道发生什么」。
     * 这条兜底只负责壳连回执都没发出来的情况（UI 线程被占死），
     * 所以比壳宽 2 秒，且不宜再长 —— 它在 `__send` 的**串行链**上，
     * 堵多久，该面板后面所有 pane 命令就排队多久。
     */
    executeJavaScript(code) {
      const requestId = this.__paneId + ':' + (this.__evalSeq += 1)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.__pendingEval.delete(requestId)
          reject(new Error('webview.executeJavaScript 超时（壳无回执）'))
        }, 6000)
        this.__pendingEval.set(requestId, { resolve, reject, timer })
        this.__send('pane:eval-async', {
          id: this.__paneId,
          script: String(code),
          requestId
        }).catch((err) => {
          clearTimeout(timer)
          this.__pendingEval.delete(requestId)
          reject(err)
        })
      })
    }

    /**
     * Electron 的 webContentsId 是个正整数。这里给负的序号：负数能让人一眼
     * 看出「这不是真的 webContents」，同时**壳能反解**。
     *
     * 反解规则（`pane.rs::pane_id_from_web_contents_id`）：`-N` ↔ `wv-N`。
     * 之所以必须可逆：调用方 `browser:clear-cache` / `browser:set-device`
     * 走的是 MessagePack 通道，载荷到 shim 这层已经是 `{ __mpBin }` 字节，
     * 改不了里面的字段 —— 只能靠 id 本身携带信息。
     */
    getWebContentsId() {
      return -this.__seq
    }

    getUserAgent() {
      return this.__ua
    }

    /**
     * 改这个面板的 UA。
     *
     * 渲染层 `apply-browser-device.ts:97-100` 的路径是「读旧 UA → 设新 UA →
     * 补仿真 → 再 reload」，所以前两句必须有；缺了会直接抛
     * `getUserAgent is not a function`，整条设备切换在补仿真之前就断了。
     */
    setUserAgent(userAgent) {
      this.__ua = String(userAgent || '')
      void this.__send('pane:set-user-agent', {
        id: this.__paneId,
        userAgent: this.__ua
      }).catch((err) => console.error('[shell-shim] pane:set-user-agent 失败', err))
    }

    setZoomFactor(factor) {
      this.__send('pane:zoom', { id: this.__paneId, factor: Number(factor) })
      return Promise.resolve()
    }

    /**
     * 截图（T-263 / BUG-1）。
     *
     * Electron 的 `capturePage()` 给一个 `NativeImage`：`isEmpty` /
     * `toDataURL` / `toBitmap` / `getSize` 全是**同步**方法。壳侧只有异步
     * 通道，所以这里先把 PNG 和视口尺寸一次取回来，再用闭包造一个同形的
     * 同步对象。调用方 `executeBrowserScreenshot` 一行都不用改。
     *
     * ## `toBitmap()` 为什么给空数组
     *
     * 那份唯一的使用者是 `browser-screenshot-blank.ts` 的白图检测：它要
     * **BGRA 原始像素**。壳侧回的是编码后的 PNG，在 shim 里同步解 PNG
     * 不现实（`createImageBitmap` 是异步的）。给空数组 ⇒ 检测直接返回
     * 「不白」⇒ 白图警告不触发。这是**有意降级**，不是漏了：
     * 宁可漏报也不能误报，与那个模块自己的取舍一致。
     * 补全路径见 T-263 §五（壳侧解码后回 `toBitmap`）。
     */
    capturePage(rect) {
      return this.__sendTimed('pane:capture', { id: this.__paneId }, CAPTURE_TIMEOUT_MS).then((result) => {
        const png = normalizePngDataUrl(result && result.data)
        const width = Math.round((result && result.width) || 0)
        const height = Math.round((result && result.height) || 0)
        const cropped = cropSize(rect, width, height)
        return {
          isEmpty: () => !png,
          toDataURL: () => png,
          toBitmap: () => new Uint8Array(0),
          getSize: () => cropped
        }
      })
    }

    /**
     * 现取当前页面位置（T-263 / BUG-2 / BUG-5）。
     *
     * 为什么不能让调用方读 store：`openBrowserTab(url)` 在**导航发起前**就把
     * store 的 url 写成了目标值（乐观更新）。于是 `goto` 失败、站点重定向、
     * 或者页面根本没换过去时，store 与真实页面就是两个世界 ——
     * 实测出现过「回执 url 写 github、title 写 Example Domain」这种自相矛盾。
     *
     * 这里回的是壳侧的同步真值（`wv.url()` + `DocumentTitle`），
     * 与回执里那个 `title` 同源，不可能打架。
     */
    getLiveLocation() {
      return this.__send('pane:nav-state', { id: this.__paneId })
        .then((state) => ({
          url: (state && state.url) || this.__url,
          title: (state && state.title) || this.__title,
          canGoBack: !!(state && state.canGoBack),
          canGoForward: !!(state && state.canGoForward)
        }))
        .catch(() => ({ url: this.__url, title: this.__title, canGoBack: false, canGoForward: false }))
    }

    /**
     * 壳侧认不认这个 pane（T-268）。
     *
     * ## 为什么不能复用 `getLiveLocation`
     *
     * 那个方法末尾挂着 `.catch(() => ({...}))` —— 它**永远不会 reject**，
     * 拿不到状态就回本地缓存。这对「回执要有个值」是对的，但对「等 pane 建好」
     * 是致命的：调用方写
     *
     * ```ts
     * try { await webview.getLiveLocation(); return } catch { /* 再等 *\/ }
     * ```
     *
     * 第一轮就 `return` 了，**一次都没等过**。T-265 加的 `waitForNativePane`
     * 就是这么失效的 —— 代码在，但从头到尾没执行过一次退让。
     *
     * ## 判据
     *
     * 直接问 `pane:state`（幂等只读，`pane.rs:263`）。壳不认识这个 id 时
     * 回 `{ exists: false }` 而**不报错**，所以这里必须读 `exists` 字段 ——
     * 只要 promise 能 resolve 就当成功的话，和 `getLiveLocation` 犯的是同一个错。
     */
    isPaneReady() {
      // 短超时（T-410 续）：这是「等 pane 建好」轮询链上的探针，调用方
      // 每 50ms 问一次、总共问 3s。它自己挂住就等于整个等待永不结束 ——
      // 所以宁可这一次答「没有」，也不能让它把调用方钉死。
      return this.__sendTimed('pane:state', { id: this.__paneId }, 1500).then(
        (state) => !!(state && state.exists)
      )
    }

    getZoomFactor() {
      return 1
    }

    openDevTools() {
      this.__send('pane:devtools', { id: this.__paneId })
    }

    closeDevTools() {}

    /**
     * devtools 是否打开着。声明在 `types/webview.ts:162`，此前没有实现（T-578 一并补）。
     *
     * 不撒谎：壳侧**没有**查询入口（`pane:devtools` 是单向打开），所以这里恒
     * `false`，而不是猜一个「打开过就 true」的本地状态 —— 用户可能已经手动关了。
     * 调用方若真要靠它做开关，应先补一条 `pane:devtools-state` 通道。
     */
    isDevToolsOpened() {
      return false
    }

    // 以下是「有调用但功能无所谓」的占位：不留空方法会让调用方在
    // `webview.isAudioMuted is not a function` 上直接崩。
    setAudioMuted() {}

    isAudioMuted() {
      return false
    }

    insertCSS() {
      return Promise.resolve('')
    }

    /**
     * 撤掉 `insertCSS` 插进去的样式表。声明在 `types/webview.ts:145`，此前没有实现
     * （T-578 一并补）。
     *
     * `insertCSS()` 本来就是占位（恒回空 key），所以这里没有东西可撤，直接 resolve。
     * 声明留着是因为旧实现同步过来的调用方会成对调用；若哪天 `insertCSS` 真接上 CDP
     * `CSS.createStyleSheet`，这里要同步改成 `CSS.removeStyleSheet`。
     */
    removeInsertedCSS() {
      return Promise.resolve()
    }

    send() {}

    findInPage() {
      return Promise.resolve(0)
    }

    stopFindInPage() {}

    clearHistory() {}

    // ── 内部 ──

    /**
     * 所有 pane 命令串成一条 promise 链，**严格按序**下发。
     *
     * 不串行会踩这个坑（T-102 实跑）：`__createPane` 乐观把 `__created` 置真、
     * 立刻发 `pane:create`；下一帧（30ms 后）几何变了就发 `pane:set-bounds`，
     * 但此时 Rust 侧还没把 pane 插进表里 ⇒ 回 `pane 不存在: wv-N`，
     * 而被 `.catch(() => {})` 吞掉。更糟的是 `__bounds` 已经乐观更新，
     * 于是**正确几何再也不重发** —— 面板宽度永远停在创建瞬间那个窄值。
     *
     * 串行之后：create 回执先落地，set-bounds 才发，顺序与语义一致。
     */
    __send(channel, payload, ms = DEFAULT_PANE_TIMEOUT_MS) {
      // T-410 续：以前这里是裸 `this.__chain.then(...)`，**没有任何超时**。
      // 一条不回执的命令就能把整块面板的队列永久堵死，然后所有工具调用
      // 都停在那条 `await` 上（见 `DEFAULT_PANE_TIMEOUT_MS` 的注释）。
      // 现在统一走带超时的那条：超时＝拔掉队头、报错给调用方、队列继续前进。
      return this.__sendTimed(channel, payload, ms)
    }

    /**
     * 带超时的 `__send`（T-410）。
     *
     * ## 为什么不能只用 `__send`
     *
     * `__send` 把每条命令串在 `this.__chain` 上，而 `this.__chain = op.catch(() => {})`
     * 只挡 **reject**。壳侧一旦「永不回调」（实测：`Page.captureScreenshot` 在 0×0
     * 且 hidden 的 WebView2 上就不回，见 requirements/T-410.md §八），这条 op 既不
     * resolve 也不 reject ⇒ **该元素后续每一条命令都排在它后面永不发出** —— 导航、
     * set-bounds、close 全部哑掉，只能重启壳。所以队列的前进条件必须是
     * 「op 落定 **或** 超时」，超时后把这条队头拔掉，让后面的命令继续。
     *
     * 超时后原 op 仍可能晚到 result，但它已不在队列上，不会再堵后面。
     */
    __sendTimed(channel, payload, ms) {
      const op = this.__chain.then(() => paneCall(channel, payload))
      const giveUp = new Promise((resolve) => setTimeout(resolve, ms, 'timeout'))
      this.__chain = Promise.race([op.then(() => null, () => null), giveUp]).then(() => {})
      return Promise.race([
        op,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`${channel} 超时（${ms}ms），已放弃该请求并恢复命令队列`)),
            ms
          )
        )
      ])
    }

    __closePane() {
      if (this.__created && !this.__closed) {
        void this.__send('pane:close', { id: this.__paneId }).catch(() => {})
      }
      this.__created = false
      this.__closed = true
      this.__pendingEval.forEach((entry) => {
        clearTimeout(entry.timer)
        entry.reject(new Error('webview 已卸载'))
      })
      this.__pendingEval.clear()
    }

    __navigate(url) {
      if (!this.__created) {
        // 还没有原生 WebView：**立刻**同步一次几何把它建出来（T-277）。
        //
        // 原来这里只 `return`，靠下一帧的 `__tick` 补建。但 `__tick` 有两道闸
        // （`document.hidden` 直接 return、不可见不建窗），面板收起或窗口切走时
        // 两个都会命中 ⇒ 导航被静默丢弃 ⇒ 工具侧收不到 `did-start-loading`，
        // 等满 30 秒兜底超时。`__url` 已由 src setter 写好，建窗时会带上。
        this.__syncPaneFromLayout()
        return
      }
      void this.__send('pane:navigate', { id: this.__paneId, url }).catch((err) =>
        console.error('[shell-shim] pane:navigate 失败', err)
      )
    }

    __refreshNav() {
      return this.__send('pane:nav-state', { id: this.__paneId })
        .then((state) => {
          if (!state) return
          this.__nav.canGoBack = !!state.canGoBack
          this.__nav.canGoForward = !!state.canGoForward
          if (state.url && state.url !== this.__url) {
            this.__url = state.url
            this.__emit('did-navigate-in-page', { url: state.url })
          }
        })
        .catch(() => {})
    }

    /**
     * 加载完成时先向壳要一次**当前**标题和 URL，再补发那一串事件（T-263）。
     *
     * 为什么必须先问：`did-finish-load` 之后紧接着就要发 `did-stop-loading`，
     * 而 `waitForLoad` 只听后者。发出去的那一刻渲染层的回执就会去读 store
     * ——所以标题和 URL 必须在 emit **之前**写进 `__title` / `__url`。
     *
     * 壳那边 `pane:nav-state` 同时给 `url`（`wv.url()`）和 `title`
     * （`ICoreWebView2::DocumentTitle`），两个都是同步现取的，不存在滞后。
     *
     * 这一趟失败**不能吞掉整串事件**：拿不到就退回原来的「用旧值发」，
     * 至少加载状态是准的。
     */
    __refreshTitleThenEmit(payload) {
      const fallback = () => {
        this.__emitLoadEvents(payload)
      }
      this.__send('pane:nav-state', { id: this.__paneId })
        .then((state) => {
          if (state) {
            this.__nav.canGoBack = !!state.canGoBack
            this.__nav.canGoForward = !!state.canGoForward
            // 一直用壳的真值覆盖，别信 `payload.url` —— 那是导航**目标**，
            // 站点重定向后两者会不一致（`example.com` → `www.example.com`）。
            if (state.url) this.__url = state.url
            if (state.title) this.__title = state.title
          }
          this.__emitLoadEvents(payload)
        })
        .catch(fallback)
    }

    /** `did-finish-load` 要补发的那一串（顺序与 Electron 一致）。 */
    __emitLoadEvents(payload) {
      const merged = { url: this.__url, title: this.__title }
      this.__emit('did-finish-load', merged)
      this.__emit('dom-ready', merged)
      // 标题事件也在这里补一发：`on_document_title_changed` 可能在
      // 加载完成**之前**就报过（此时监听器已就位），也可能压根没再报
      // （SPA 站点的 `document.title` 由脚本改，不触发 WebView2 回调）。
      // 有了这一发，`BrowserPanel` 的标题就一定跟当前文档一致。
      if (this.__title) this.__emit('page-title-updated', { title: this.__title })
      this.__emit('did-stop-loading', merged)
      this.__emit('did-navigate', merged)
      void this.__refreshNav()
    }

    __paneEvent(payload) {
      const name = payload.name
      if (name === 'eval-result') {
        const entry = this.__pendingEval.get(payload.requestId)
        if (entry) {
          clearTimeout(entry.timer)
          this.__pendingEval.delete(payload.requestId)
          // 壳侧失败（CDP 不通、面板已销毁）会带 error 过来。必须走 reject：
          // 把 null 当成功交回去，调用方会以为「脚本执行了但返回 null」，
          // 比直接报错更难查。
          if (payload.error) {
            entry.reject(new Error(payload.error))
            return
          }
          // 壳给的是 JSON 字符串（T-245 之后由 CDP 回执拼出，形状与
          // `eval_with_callback` 一致）；解析失败就当原文返回，
          // 不要因为一道序列化细节把结果吞掉。
          try {
            entry.resolve(JSON.parse(payload.result))
          } catch {
            entry.resolve(payload.result)
          }
        }
        return
      }

      if (payload.url) {
        this.__url = payload.url
      }
      if (payload.title) {
        this.__title = payload.title
      }

      switch (name) {
        case 'did-start-loading':
          this.__emit('did-start-loading', payload)
          break
        case 'did-finish-load':
          // T-263（BUG-4）：`page-title-updated` 是壳的另一条回调，它和
          // `did-finish-load` **谁先到没有保证**。实测 goto 之后标题常常
          // 晚一步，于是 `waitForLoad` 已经放行、回执读到的还是上一页的
          // 标题。这里在补发标题事件前先同步问一次壳 —— `pane:nav-state`
          // 里的 title 是 `DocumentTitle` 现取的，一定已是当前文档的。
          //
          // 顺序必须是「先要标题、再 emit」：`__emit('did-stop-loading')`
          // 一出去，`waitForLoad` 就会 resolve，回执立刻去读 store。
          void this.__refreshTitleThenEmit(payload)
          break
        case 'page-title-updated':
          if (payload.title) {
            this.__title = payload.title
            this.__emit('page-title-updated', payload)
          }
          break
        case 'will-navigate':
          this.__emit('will-navigate', payload)
          break
        case 'new-window':
          this.__emit('new-window', payload)
          // Electron 侧 `new-window` 的处理是「用户点了链接 → 同一个面板里跳」。
          // 壳在 Rust 侧已经 `Allow` 了默认新窗，这里再显式导航一次，
          // 保证行为与旧实现一致（不弹第二个窗口）。
          if (payload.url) this.__navigate(payload.url)
          break
        default:
          break
      }
    }

    /** 触发一条 Electron 语义的事件：字段直接挂在事件对象上，跟 webview 一致。 */
    __emit(name, payload) {
      const event = new CustomEvent(name, { detail: payload, cancelable: true })
      event.url = payload.url || this.__url
      event.validatedURL = payload.url || this.__url
      event.title = payload.title || this.__title
      event.isMainFrame = true
      event.errorCode = payload.errorCode === undefined ? 0 : payload.errorCode
      event.errorDescription = payload.errorDescription || ''
      // `event.target` 不手动赋值：DOM 规范里它是**只读**访问器，class 体是严格模式，
      // `event.target = this` 会无条件抛 TypeError（T-256）。抛在 dispatchEvent 之前，
      // 等于**所有** pane 事件都被吞掉，浏览器工具每次吃满 30 秒兜底超时。
      // dispatchEvent 派发前会把 target 设成本元素，监听器里读到的就是它。
      try {
        this.dispatchEvent(event)
      } catch (err) {
        // 监听器自己抛，不该连累同批后续事件（`did-finish-load` 之后还有三发）。
        console.error('[shell-shim] pane 事件监听器抛错', name, err)
      }
    }

    /** 可见性：CSS 隐了、尺寸太小、滚出视口、被别的元素盖住 —— 一律隐藏。 */
    __isVisible(rect) {
      if (rect.width < 8 || rect.height < 8) return false
      const style = getComputedStyle(this)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      if (Number(style.opacity) <= 0.05) return false
      if (
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth
      ) {
        return false
      }
      // 被弹窗/浮层盖住时必须藏起来：子 WebView 是独立 HWND，
      // 不藏就会「透」到弹窗上面，看起来像弹窗漏了一块。
      const cx = Math.round(rect.left + rect.width / 2)
      const cy = Math.round(rect.top + rect.height / 2)
      const inViewX = cx >= 0 && cx < window.innerWidth
      const inViewY = cy >= 0 && cy < window.innerHeight
      if (inViewX && inViewY) {
        const top = document.elementFromPoint(cx, cy)
        if (top && top !== this && !this.contains(top)) return false
      }
      return true
    }

    __tick = (now) => {
      if (!this.isConnected) {
        this.__raf = 0
        return
      }
      this.__raf = requestAnimationFrame(this.__tick)
      if (document.hidden) return
      // 30ms 节流：滚动时 60fps 逐帧换算没必要，肉眼已经跟得上，
      // 而每帧一次 `elementFromPoint` 在长列表上是白花钱。
      if (now - this.__lastTick < 30) return
      this.__lastTick = now
      this.__syncPaneFromLayout()
    }

    /**
     * 把「几何 + 可见性」算一次并同步给壳。
     *
     * 从 `__tick` 抽出来的理由（T-277）：`__navigate` 在 pane 还没建时必须能
     * **立刻**同步一次。原来写的是「交给下一帧的同步循环」，可下一帧的 `__tick`
     * 在 `document.hidden` 时直接 return、不满足 visible 时又不建窗 ——
     * 于是「面板收起 / 窗口切走」时导航被静默丢弃，工具侧收不到
     * `did-start-loading`，`waitForLoad` 等满 30 秒兜底超时。
     */
    __syncPaneFromLayout() {
      const rect = this.getBoundingClientRect()
      const visible = this.__isVisible(rect)
      const bounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height))
      }
      const previous = this.__bounds
      const changed =
        !previous ||
        previous.x !== bounds.x ||
        previous.y !== bounds.y ||
        previous.width !== bounds.width ||
        previous.height !== bounds.height

      if (!this.__created) {
        // T-277：建窗**不再要求 visible**。
        //
        // 保活池里被挂着的隐藏成员是 `opacity-0`、右栏收起时父容器还是 width 0，
        // 用 visible 门住建窗等于「名额占着、功能没有」—— 而那正是 S-260 保活池
        // 存在的唯一目的。建窗与显示拆成两件事：几何全零时用兜底尺寸建出来，
        // 建完立刻按真实可见性收掉。
        if (!this.__url) return
        const width = bounds.width > 0 ? bounds.width : FALLBACK_PANE_WIDTH
        const height = bounds.height > 0 ? bounds.height : FALLBACK_PANE_HEIGHT
        this.__createPane({ x: bounds.x, y: bounds.y, width, height })
        if (!visible) this.__setVisible(false)
        return
      }

      if (changed) {
        this.__bounds = bounds
        void this.__send('pane:set-bounds', {
          id: this.__paneId,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height
        }).catch(() => {
          // 失败就把缓存作废，下一帧（30ms 后）自然重试；
          // 否则一次丢包就让面板永远停在旧尺寸/旧位置。
          this.__bounds = null
        })
      }
      if (visible !== this.__visible) {
        this.__setVisible(visible)
      }
    }

    /** 显示/隐藏原生子 WebView。失败就作废缓存，下一帧自然重试。 */
    __setVisible(visible) {
      this.__visible = visible
      void this.__send('pane:set-visible', { id: this.__paneId, visible }).catch(() => {
        this.__visible = !visible
      })
    }

    __createPane(bounds) {
      this.__created = true
      this.__bounds = bounds
      this.__visible = true
      void this.__send('pane:create', {
        id: this.__paneId,
        url: this.__url,
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        // T-402：子 WebView 建在**发起请求的窗口**上。空串 = 主窗口（缺省）。
        windowLabel: this.__hostLabel || '',
        // T-270：UA 一定要在建窗**之前**给到，`pane:create` 里用
        // `WebviewBuilder::user_agent()` 装到 Settings 上 —— 那是 wry 在
        // 首次 Navigate 之前设置的，冷启动那次导航就带着正确身份。
        // 建完再补 `pane:set-user-agent` 只能改后续导航，首次那份已经发出去了。
        userAgent: this.__ua || ''
      }).catch((err) => {
        this.__created = false
        console.error('[shell-shim] pane:create 失败', err)
      })
    }
  }

  /**
   * 注册元素 + 把 `document.createElement('webview')` 接到它身上。
   *
   * 为什么不能直接 `customElements.define('webview', ...)`：
   * **`webview` 不是合法的自定义元素名**（自定义元素名必须含 `-`），
   * 那一句会抛 `SyntaxError: "webview" is not a valid custom element name`，
   * 整个 shim 从这里往后全部失效（T-102 第一次实跑就是这么挂的，CDP 实测
   * `customElements.get('webview') === undefined`）。Electron 的 `<webview>`
   * 是浏览器内建元素，WebView2 没有对应物，只能靠这条「别名注册 + 创建拦截」。
   *
   * 拦截在 `Document.prototype` 上而不是 `document` 实例上：渲染层可能用
   * `ownerDocument.createElement`，只打实例会漏。
   *
   * 副作用：元素的 `tagName` 是 `WISHFUL-WEBVIEW` 而不是 `WEBVIEW`。
   * 渲染层不依赖 tagName（无 `webview` CSS 选择器、无 tagName 判断，
   * 连接判据是 `webview.isConnected`），所以不影响现状。
   */
  const WEBVIEW_TAG = 'wishful-webview'
  if (!customElements.get(WEBVIEW_TAG)) {
    customElements.define(WEBVIEW_TAG, WishfulWebviewElement)
  }

  const createElementAlias = (original) => {
    return function (tag, options) {
      const name = typeof tag === 'string' ? tag.toLowerCase() : tag
      if (name === 'webview') {
        // 用真正发起调用的那个 document（可能是 iframe 的），
        // 否则跨文档 insert 时还要额外 adopt。
        const doc = this instanceof Document ? this : (this && this.ownerDocument) || document
        return doc.createElementNS('http://www.w3.org/1999/xhtml', WEBVIEW_TAG)
      }
      return original.call(this, tag, options)
    }
  }

  for (const proto of [Document.prototype, typeof ShadowRoot !== 'undefined' && ShadowRoot.prototype]) {
    if (!proto || typeof proto.createElement !== 'function') continue
    if (proto.createElement.__wishfulAlias) continue
    const aliased = createElementAlias(proto.createElement)
    aliased.__wishfulAlias = true
    proto.createElement = aliased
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
