/**
 * dsh（Cordis）插件的方法表 —— T-297 落点 2。
 *
 * 三条，对应「免重启」要的三件事：看得见（list）、用得动（call）、改了能重新来（reload）。
 * 键用斜杠风格（`extension-js/list-tools`），与 `mcp/*`、`ssh/*`、`terminal/*` 一致 ——
 * 壳侧 `channel.rs` 会把 `extension-js:list-tools` 换成斜杠再查表。
 *
 * ## 为什么 list 不要求传 extensionId
 *
 * `use_capability` 的发现阶段不知道有哪些扩展，它只知道「我要一份能力清单」。
 * 所以不带 id 时聚合全部已装扩展；带了就只看那一个。两个入口共用一条 handler，
 * 免得「面板列一个扩展」和「agent 发现能力」两处各写一份聚合逻辑然后漂。
 *
 * 超标待拆分（2026-11-26，行数以实际为准）：按通道组拆成三块 ——
 * ①`list-tools` / `call-tool` / `reload`（扩展生命周期）；②`plugin-llm/*`（模型通道，已在
 * `plugin-llm-handlers.ts`，这里只剩转发）；③`settings-describe` / `settings-mutate`
 * （T-507 新增，官方 `SettingsForms` 的读写面）。拆分边界就是「方法表分组」，共用的是
 * 同一张 `handlers` 对象，拆完由本文件聚合注册。
 */

import { ensureRuntime, runtimeStates } from './extension-js-runtime'
import { collectPluginLlmDirectory } from './extension-llm-directory'
import { readHostProviders } from './host-llm-service'
import {
  callTool,
  installedExtensionIds,
  promptSections,
  reload,
  runtimeName
} from './extension-runtime-query'
import { dispatchPluginHttp, listPluginHttpRoutes } from './extension-http'
import { buildForwardHeaders, HOP_BY_HOP } from './extension-forward-headers'
import { stampHostRequest } from './host-request-trust'
import {
  mountSharedVendorServices,
  sharedConnectionFetch,
  sharedSettingsService,
  sharedVendorState,
  sharedWebServerOrigin,
  webServerHasRoute,
  type SettingsPathOpFace
} from './extension-vendor-services'

/**
 * T-491 刀 2：合成表没命中时，把请求转投官方 webServer（真 HTTP）。
 *
 * ## 为什么不把端口下发给渲染层、让前端直连
 *
 * 渲染层页面 origin 两模式都是 `http://wishful.localhost`，直连 `http://127.0.0.1:<port>` 就是跳 origin，
 * 官方 server 不发 `Access-Control-Allow-Origin`，请求会被浏览器直接拦。
 * 走宿主侧 IPC 转投：没有 CORS、端口不用下发、也不存在「两边记的端口不一样」。
 *
 * 权威路由表始原只有官方 server 那一张 —— T-491 否决 A4（双通道）就是这个理由。
 *
 * 返回 `null` = 官方 server 没挂上，调用方按旧语义（没路由）处理。
 */
export async function forwardToOfficialWebServer(input: {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string>; body: string; bodyBase64?: string } | null> {
  const origin = sharedWebServerOrigin()
  if (!origin) return null
  // T-669：对齐上游 dsh shell —— 删浏览器头（`host` / `origin` / `cookie` / `sec-fetch-site` /
  // `sec-fetch-*` / 逐跳头），再盖宿主凭证。插件看到的 `origin` 恒为空，它自己的同源守卫
  // 第一行就放行。整形规则在 `buildForwardHeaders`（与另外两条代发路径共用）。
  const forwarded = buildForwardHeaders(input.headers)
  // T-491 刀 3：**必须**盖宿主标记，否则官方 server 上的路由一条都进不去。
  //
  // 插件的 host 半普遍照 dsh 的写法先过 `connection.requestRejection`，那道门的后半截
  // 查的是「本进程激活时签发的浏览器 cookie」。我们是从宿主进程代发的，永远没有 cookie
  // —— T-466 的正解是盖一枚只有本进程知道的随机 header，`trustHostRequests` 见到它就放行。
  // 实测（T-491 刀 1）：不盖章时 `/dsh-startup/config` 一律 401。
  //
  // 这也正是**信任边界本身**：外部进程 / 任意网页打 `127.0.0.1:<port>` 猜不到这枚 token，
  // 仍然吃到 401；环回 Host 只放行「地址」，不放行「身份」。
  const init: RequestInit = { method: input.method, headers: stampHostRequest(forwarded) }
  if (input.body !== undefined && input.method !== 'GET' && input.method !== 'HEAD') init.body = input.body

  const response = await fetch(new URL(input.url, origin), init)
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers[key] = value
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') ?? ''
  // 文本类给字串（插件 99% 是 JSON）；图片 / 附件给 base64，渲染层拼 data: URL。
  if (/json|text|javascript|xml|svg|css|html/i.test(contentType)) {
    return { status: response.status, headers, body: bytes.toString('utf8') }
  }
  return { status: response.status, headers, body: '', bodyBase64: bytes.toString('base64') }
}

/**
 * T-491 刀 2 / T-493：合成表未命中时，把请求转投官方 webServer（真 HTTP）。
 *
 * ## 为什么必须只有这一份
 *
 * T-655 起入口只有一个：页面两模式都在 `http://wishful.localhost`，`<img src>` / CSS `url()`
 * 与插件 fetch 一样由壳的 `wishful` 协议按路径分流，非资产请求统一进 IPC `extension-js/http`。
 * 历史上还有第 2 个入口 —— sidecar 的本机 HTTP 出口（`plugin-http-server.mjs`，页面曾用
 * `<base href>` 指向它）—— 已退出启动路径（模块仅测试 / 历史参考）。
 *
 * 两个入口各写一份判据就是事故源，所以判据只能在这里。
 *
 * 只转插件**真声明过**的路径（`webServerHasRoute`）；静态资源保持「没路由」的旧语义。
 * 返回 `null` = 不属于官方 server（或它没挂上），调用方按旧语义处理。
 */
export async function forwardWebServerRoute(input: {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string>; body: string; bodyBase64?: string } | null> {
  const pathname = new URL(input.url, 'http://127.0.0.1').pathname
  if (!webServerHasRoute(pathname)) return null
  return forwardToOfficialWebServer(input)
}

/** 与 `mcp-runtime.ts` 同一套入参收敛习惯：两个入口（面板 / 反向链路）喂的形状不一样。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface ToolEntry {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  extensionId: string
  extensionName: string
}

/** T-507：`settings.describe` 的表只在第一次打日志（插件反复读时别把日志刷满）。 */
let settingsDescribeLogged = false

/**
 * T-509 实测补：等共享服务结算再答。
 *
 * 渲染层在启动早期就问 `describe`，那一刻 `shared` 往往还是空的 —— `ensureShared` 要把
 * Loader、webServer、核心服务组全挂完才在末尾赋值。直接读快照就会坐下一条假的
 * 「宿主还没有 settings 服务」，trae 据此把自己那张卡钉成只读：勾不动、也保存不了
 * （实测：点「全选」后 checkbox 一个都没变，保存按钮保持 disabled）。
 *
 * `mountSharedVendorServices()` 是幂等的，已经立好时立刻返回。
 */
async function awaitSharedSettings(): Promise<ReturnType<typeof sharedSettingsService>> {
  const ready = sharedSettingsService()
  if (ready) return ready
  try {
    await mountSharedVendorServices()
  } catch {
    // 立不起来就等于没有：调用方照旧如实报缺席（D-002），不编一份空表。
  }
  return sharedSettingsService()
}

export const extensionJsHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  /**
   * T-507：渲染层 `ctx.configForms.describe()` 的真身。
   *
   * 直接转官方 `settings.describe({ redactSecrets: true })` —— 形状一个字都不改。
   * 插件的卡片会拿 `entry.schema` 去 `new Schema(json)` 重建 schema，我们在这里
   * 顺手加工一遍，它那边就会莫名其妙炸，且炸在插件里、账算在我们头上。
   *
   * 拿不到 settings 时**如实报错**，不回空列表：空列表在插件侧等价于
   * 「这台机器没有任何可配置条目」→ trae 会把自己那张卡永久钉成只读。
   */
  'extension-js/settings-describe': async () => {
    const settings = await awaitSharedSettings()
    if (!settings) {
      return { success: false, error: '宿主还没有 settings 服务（官方 SettingsForms 没挂上）' }
    }
    try {
      const namespaces = settings.describe({ redactSecrets: true })
      // 只在首次打个快照：插件卡片「有没有认领到自己」全看这张表，出问题时第一个要查的就是它。
      if (!settingsDescribeLogged) {
        settingsDescribeLogged = true
        const ns = namespaces.map((entry) => (entry as { ns?: unknown }).ns).join(', ')
        process.stderr.write(`[extension] settings.describe → ${namespaces.length} 条（${ns}）\n`)
      }
      return {
        success: true,
        writable: settings.writable === true,
        hasDocument: typeof settings.documentPath === 'string' && settings.documentPath.length > 0,
        namespaces
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  },

  /**
   * T-507：`configForms.get(ns).set/unset(字段)` 的落点 —— 走官方 `mutate()`。
   *
   * 不用 `update()`（merge 一整段）：渲染层手里是**脱敏后**的值，密钥字段根本不在车上，
   * 拿它 merge 等于把插件写下的密钥悄悄抹掉。`mutate` 是官方的路径打补丁入口，
   * 正是为「调用方持有不完整视图」准备的。
   *
   * `revision` 由渲染层回传（describe 给的那个），官方据此拒绝陈旧写入；
   * 冲突时把 `SETTINGS_CONFLICT` 原样带回去，插件自己决定是重读还是提示。
   */
  'extension-js/settings-mutate': async (params) => {
    const settings = await awaitSharedSettings()
    if (!settings) {
      return { success: false, error: '宿主还没有 settings 服务（官方 SettingsForms 没挂上）' }
    }
    const record = asRecord(params)
    const ns = readString(record, 'ns', 'namespace')
    if (!ns) return { success: false, error: '缺 ns' }
    const ops = Array.isArray(record.ops) ? record.ops : null
    if (!ops || ops.length === 0) return { success: false, error: '缺 ops' }
    const revision = typeof record.revision === 'number' ? record.revision : undefined

    const parsed: SettingsPathOpFace[] = []
    for (const raw of ops) {
      const item = asRecord(raw)
      const op = readString(item, 'op')
      const path = Array.isArray(item.path) ? item.path.map((seg) => String(seg)) : null
      if (!path || path.length === 0) return { success: false, error: '每个 op 都要带非空 path' }
      if (op === 'set') parsed.push({ op: 'set', path, value: item.value })
      else if (op === 'unset') parsed.push({ op: 'unset', path })
      else return { success: false, error: `不认识的 op：${String(op)}` }
    }

    try {
      await settings.mutate(ns, parsed, revision)
      return { success: true }
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return {
        success: false,
        // `SETTINGS_CONFLICT` 是官方给的稳定机器码，别翻译成散文 —— 插件按它分支。
        code: typeof code === 'string' ? code : null,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  },

  /**
   * 回**平铺**的工具清单，每项带 `extensionId`。
   *
   * 不按扩展分组成嵌套结构，因为消费方（`use_capability` 的发现层）要的就是一张
   * 「能调什么」的表；分组信息用 `extensionId`/`extensionName` 两个字段带出去即可，
   * 面板想分组自己 groupBy，不必让 agent 那一侧也跟着解嵌套。
   */
  'extension-js/list-tools': async (params) => {
    const record = asRecord(params)
    const onlyId = readString(record, 'extensionId', 'id', 'extension')
    const ids = onlyId ? [onlyId] : installedExtensionIds()

    const tools: ToolEntry[] = []
    const errors: { extensionId: string; error: string }[] = []
    // T-385：`errors` 只说得清「不能用」，说不清「在等什么」。
    // 把三档状态一并回传，面板才能把「等依赖」和「真坏了」分开展示。
    const states: {
      extensionId: string
      status: 'ready' | 'waiting' | 'failed' | 'disabled'
      waitingFor: string[]
      error: string | null
    }[] = []
    for (const id of ids) {
      const state = await ensureRuntime(id)
      states.push({
        extensionId: id,
        status: state.status,
        waitingFor: [...state.waitingFor],
        error: state.error
      })
      // 没有 cordis 工具的扩展（纯 UI / 纯 http）是正常情况，不进 errors。
      if (state.error) {
        errors.push({ extensionId: id, error: state.error })
        continue
      }
      for (const tool of state.tools.values()) {
        tools.push({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          extensionId: id,
          extensionName: state.name
        })
      }
    }
    // T-367：片段跟 `tools` 一起回，不另开一条 handler ——
    // 消费者要的就是「这个扩展装了之后能给我什么」，分两次拿迟早一边漏、一边陈旧。
    return {
      success: true,
      tools,
      errors,
      states,
      sections: await promptSections(onlyId || undefined)
    }
  },

  /**
   * 调一个工具。
   *
   * `extensionId` 可以省略，此时按工具名在全部扩展里找唯一匹配 —— agent 只知道工具名
   * 是常态（模型看到的清单里工具名是主键），逼它记扩展 id 没有道理。
   * 重名则如实报错，不猜。
   */
  'extension-js/call-tool': async (params) => {
    const record = asRecord(params)
    const toolName = readString(record, 'toolName', 'tool', 'name')
    if (!toolName) return { success: false, error: '缺 toolName' }

    const args = asRecord(record.arguments ?? record.args ?? record.input)
    const explicitId = readString(record, 'extensionId', 'extension')

    let targetId = explicitId
    if (!targetId) {
      const owners: string[] = []
      for (const id of installedExtensionIds()) {
        const state = await ensureRuntime(id)
        if (state.tools.has(toolName)) owners.push(id)
      }
      if (owners.length === 0) {
        return { success: false, error: `没有扩展提供工具 ${toolName}` }
      }
      if (owners.length > 1) {
        return {
          success: false,
          error: `工具 ${toolName} 由多个扩展提供（${owners.join(', ')}），请显式传 extensionId`
        }
      }
      targetId = owners[0]
    }

    try {
      const outcome = await callTool(
        targetId,
        toolName,
        args,
        readString(record, 'cwd', 'workingDirectory', 'workingFolder')
      )
      // `content` 是给 worker 的 `AgentRuntimeExtensionExecutor` 读的：
      // 它只认 `JsonHelpers.GetString(response, "content")`，看不见 `result`。
      // 两条路（`extension__*` 与 `use_capability`）共用这一条 handler，
      // 所以两个字段都发 —— 从调用方看没有额外成本，不发的后果是工具明明跑了却回空串。
      const content = !outcome.success
        ? (outcome.error ?? '')
        : typeof outcome.result === 'string'
          ? outcome.result
          : JSON.stringify(outcome.result ?? null)
      return { ...outcome, content, extensionId: targetId }
    } catch (error) {
      return { success: false, error: errorMessage(error), extensionId: targetId }
    }
  },

  /** 重载：改完扩展代码/清单后不必重启壳。 */
  'extension-js/reload': async (params) => {
    const record = asRecord(params)
    const id = readString(record, 'extensionId', 'id', 'extension')
    if (!id) return { success: false, error: '缺 extensionId' }
    try {
      const tools = await reload(id)
      return { success: true, extensionId: id, extensionName: runtimeName(id), tools }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  },

  /**
   * T-407 刀 1：把插件浏览器半的 `fetch('/<包名>/…')` 真正发给它的 host 半。
   *
   * `extensionId` 可省：省略时按路径第一段对不上就全局扫一遍已注册路由。
   * 三种结局分开报，一个都不许伪装：
   * - 命中 → `{ status, headers, body }`，body 原样回（插件自己拼的 JSON）；
   * - 没插件认领 → `notFound: true`，调用方据此**让原请求透传**（不能凭空 404 把静态资源也掐了）；
   * - host 半起不来 → `unavailable: true` + 原因，调用方回 503 人话。
   */
  'extension-js/http': async (params) => {
    const record = asRecord(params)
    const url = readString(record, 'url')
    if (!url) return { success: false, error: '缺 url' }
    const method = readString(record, 'method') || 'GET'
    const headers = asRecord(record.headers) as Record<string, string>
    // T-435 刀 D：请求体按字串透传。市场的写操作（安装 / 启停 / 收藏）都是
    // `POST + JSON body`，不传的话插件侧 `readJsonBody` 读到空体、`JSON.parse` 直接抛。
    const body = typeof record.body === 'string' ? record.body : undefined
    let extensionId = readString(record, 'extensionId', 'id', 'extension')

    // 第一段就是扩展 id 的常见情况（包名 = 目录名）：先懒加载它，
    // 否则「插件还没被列表过」时路由表是空的，会误报 404。
    if (!extensionId) {
      const first = url.replace(/^[/]+/, '').split(/[/?#]/)[0]
      if (first && installedExtensionIds().includes(first)) extensionId = first
    }

    try {
      if (extensionId) {
        const state = await ensureRuntime(extensionId)
        // T-448：被关掉的扩展不提供服务端半。回 503 而不是 404 ——
        // 插件前端至少能看见「它没启用」，而不是「路由不存在」。
        if (state.status === 'disabled') {
          return {
            success: false,
            unavailable: true,
            extensionId,
            error: `扩展 ${extensionId} 未启用（设置 → 插件里打开开关）`
          }
        }
        if (state.error) {
          return { success: false, unavailable: true, extensionId, error: state.error }
        }
      }
      const result = await dispatchPluginHttp({ extensionId, method, url, headers, body })
      if (result.status === 404 && result.error === 'no-route') {
        // 合成表里没有 ≠ 插件没这条路由 —— 插件现在挂在官方 server 上。
        // 判据与转投动作都在 `forwardWebServerRoute` 里（两个入口共用，见那里的注释）。
        const forwarded = await forwardWebServerRoute({ url, method, headers, body })
        if (forwarded) {
          return {
            success: forwarded.status < 400,
            status: forwarded.status,
            headers: forwarded.headers,
            body: forwarded.body,
            ...(forwarded.bodyBase64 === undefined ? {} : { bodyBase64: forwarded.bodyBase64 }),
            extensionId: extensionId || null,
            via: 'webServer'
          }
        }
        return { success: true, extensionId: extensionId || null, notFound: true }
      }
      return {
        success: result.status < 400,
        status: result.status,
        headers: result.headers,
        body: result.body,
        // T-472：图片 / 视频 / 附件走 base64 —— `body` 是空串，不拿乱码冒充正文。
        ...(result.bodyBase64 === undefined ? {} : { bodyBase64: result.bodyBase64 }),
        route: result.route,
        extensionId: extensionId || null,
        ...(result.error === undefined ? {} : { error: result.error })
      }
    } catch (error) {
      return { success: false, extensionId: extensionId || null, error: errorMessage(error) }
    }
  },

  /** 诊断：哪些扩展注册了哪些路由（插件面板 / 探针用）。 */
  'extension-js/routes': async () => ({
    success: true,
    routes: listPluginHttpRoutes(),
    vendor: sharedVendorState()
  }),

  /**
   * T-498 刀 1：插件自己注册进 `LlmRuntime` 的 provider 目录。
   *
   * 只读、只摊平：宿主的 provider 减掉（每个容器里都有，不减会数出 N 份），
   * 剩下的按「哪个扩展提供的」列出来。`listModels` 失败只记 `modelsError`，
   * provider 照旧算存在 —— 与上游同口径，不把「列不出模型」冒充成「没有这个 provider」。
   */
  'extension-js/llm-directory': async () => {
    // T-702：读侧自己把容器叫起来（与 list-tools / promptSections 同口径），不能只读 runtimeStates ——
    // 首屏拉目录时容器往往还没立，空表会回「成功但空」，回显就一直缺到下次打开选择器。
    const ids = new Set<string>([...installedExtensionIds(), ...runtimeStates.keys()])
    const sources: Parameters<typeof collectPluginLlmDirectory>[0] = []
    for (const id of ids) {
      const state = await ensureRuntime(id)
      if (state.llm !== null && state.status !== 'disabled') {
        sources.push({ extensionId: state.id, name: state.name, llm: state.llm })
      }
    }
    const directory = await collectPluginLlmDirectory(
      sources,
      readHostProviders().map((provider) => provider.id)
    )
    return { success: true, ...directory }
  },

  /**
   * T-442：把渲染层插件发的 `fetch('/api/xxx')` 真正送到宿主。
   *
   * 参数是 **Web 语义**（url / method / headers / body），不是旧砦的 `webServer.register` 契约。
   * 分发走 `connection` 的 `createSharedFetchHandler('/api')` —— 那条通道正是 dsh 插件
   * `ctx.connection.fetch.register({ path:'/api/xxx', fetch })` 落的地方。
   *
   * 三种结局分开报，一个都不许伪装（与 `extension-js/http` 同口径）：
   * - 命中 → `{ status, headers, body }`；二进制响应给 `bodyBase64`；
   * - 没路由认领 → connection 自己回 404「not found」，原样传出去；
   * - `connection` 没挂上 → `unavailable: true`，调用方回 503 人话。
   */
  'extension-js/fetch': async (params) => {
    const record = asRecord(params)
    const url = readString(record, 'url')
    if (!url) return { success: false, error: '缺 url' }
    const method = (readString(record, 'method') || 'GET').toUpperCase()
    const headers = asRecord(record.headers) as Record<string, string>
    const body = typeof record.body === 'string' ? record.body : undefined

    const handler = sharedConnectionFetch()
    if (!handler) {
      return { success: false, unavailable: true, error: 'connection 服务没挂上（vendor 包缺失或未就绪）' }
    }

    try {
      // T-669：与 `forwardToOfficialWebServer` 同一份整形 + 宿主凭证（之前这条路 headers 原样
      // 透传，是三条代发里唯一没整形的）。
      const init: RequestInit = { method, headers: stampHostRequest(buildForwardHeaders(headers)) }
      // GET / HEAD 带 body 会被 undici 直接抛，插件自己也不会这么调。
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body
      const response = await handler(new Request(new URL(url, 'http://127.0.0.1'), init))
      const contentType = response.headers.get('content-type') ?? ''
      const bytes = Buffer.from(await response.arrayBuffer())
      // 文本类直接给字串（插件 99% 是 JSON）；图片 / 附件给 base64，渲染层拼 data: URL。
      const textual =
        contentType === '' ||
        /^(?:text\/|application\/(?:json|javascript|xml|x-www-form-urlencoded)|[\w.+-]+\/[\w.+-]*\+json)/i.test(contentType)
      // `/api/*` 同样可能注册在官方 webServer 上（dsh-ds-whale 的
      // `/api/dsh-ds-whale/*` 就是 `ctx.webServer.register` 的）。connection 的
      // 分发器没认领时回 404「not found」—— 与 `extension-js/http` 同口径，
      // 只有该路径真由官方 webServer 声明过才转投；否则维持原 404。
      if (response.status === 404 && textual && bytes.toString('utf8').trim() === 'not found') {
        const forwarded = await forwardWebServerRoute({ url, method, headers, body })
        if (forwarded) {
          return {
            success: forwarded.status < 400,
            status: forwarded.status,
            headers: forwarded.headers,
            body: forwarded.body,
            ...(forwarded.bodyBase64 === undefined ? {} : { bodyBase64: forwarded.bodyBase64 }),
            via: 'webServer'
          }
        }
      }
      return {
        success: response.ok,
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        ...(textual ? { body: bytes.toString('utf8') } : { bodyBase64: bytes.toString('base64') })
      }
    } catch (error) {
      return { success: false, error: errorMessage(error) }
    }
  }
}
