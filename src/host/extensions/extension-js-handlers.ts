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
 */

import { ensureRuntime } from './extension-js-runtime'
import {
  callTool,
  installedExtensionIds,
  promptSections,
  reload,
  runtimeName
} from './extension-runtime-query'
import { dispatchPluginHttp, listPluginHttpRoutes } from './extension-http'
import { sharedConnectionFetch, sharedVendorState } from './extension-vendor-services'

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

export const extensionJsHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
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
      const init: RequestInit = { method, headers }
      // GET / HEAD 带 body 会被 undici 直接抛，插件自己也不会这么调。
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body
      const response = await handler(new Request(new URL(url, 'http://127.0.0.1'), init))
      const contentType = response.headers.get('content-type') ?? ''
      const bytes = Buffer.from(await response.arrayBuffer())
      // 文本类直接给字串（插件 99% 是 JSON）；图片 / 附件给 base64，渲染层拼 data: URL。
      const textual =
        contentType === '' ||
        /^(?:text\/|application\/(?:json|javascript|xml|x-www-form-urlencoded)|[\w.+-]+\/[\w.+-]*\+json)/i.test(contentType)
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
