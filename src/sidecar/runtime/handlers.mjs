/**
 * 壳能请 sidecar 做的事（渠道族）。
 *
 * 与 `channel-handlers.ts` 的运行时半边逐条对应。**只实现已经能真正工作的**：
 * 没实现的显式报错，不返回假成功 —— 那会让人在飞书上等一条永远不来的消息。
 *
 * 拆自 `runtime.mjs`（T-239）。依赖从 `context.mjs` 拿，不在这里 new 一份。
 */

import { completeChannelAutoReplyTask } from '../../host/channels/auto-reply'
import { startFeishuInstall, pollFeishuInstall } from '../../host/channels/providers/feishu/feishu-install'
import {
  startWeixinLoginWithQr,
  waitForWeixinLogin,
  DEFAULT_WEIXIN_BASE_URL
} from '../../host/channels/providers/weixin/weixin-login'
import { manager, readChannelPlugins, notifyRenderer, resolveSendService, renderQrDataUrl } from './context.mjs'

/**
 * 决定微信二维码里要编什么内容（T-563）。
 *
 * 优先 `qrcode_img_content`（liteapp 落地页链接）—— 那才是扫码器要读的，
 * 扫开才会跳绑定页；`qrcode` 是码 ID，只在服务端没给落地页时兑底。
 *
 * 守卫的必要性：万一服务端把 `qrcode_img_content` 改成图片地址，
 * 直接编进去就会把「图片链接」当二维码内容 —— 跟 T-183 当年把码 ID 当内容
 * 是同一类错。所以只要形态不像跳转页（`data:` / 图片扩展名），就不采信。
 */
function pickWeixinScanContent(result) {
  const landing = typeof result?.qrcodeUrl === 'string' ? result.qrcodeUrl.trim() : ''
  if (/^https?:\/\//i.test(landing) && !/\.(png|jpe?g|gif|webp|svg|bmp)(\?|#|$)/i.test(landing)) {
    return landing
  }
  return result?.qrcode
}

// ── 运行时方法表 ───────────────────────────────────────────

/**
 * 壳能请 sidecar 做的事。
 *
 * 与 `channel-handlers.ts` 的运行时半边逐条对应。**只实现已经能真正工作的**：
 * 没实现的显式报错，不返回假成功 —— 那会让人在飞书上等一条永远不来的消息。
 */
export const runtimeHandlers = {
  /** 启动一个渠道。配置从 worker 读（权威存储在那边）。 */
  async 'plugin/start'(params) {
    const id = params?.id
    if (!id) return { success: false, error: '缺 id' }

    const plugins = await readChannelPlugins()
    const instance = plugins.find((p) => p.id === id)
    if (!instance) return { success: false, error: 'Plugin not found' }

    try {
      await manager.startPlugin(instance, notifyRenderer)
      process.stderr.write(`渠道已启动 id=${id} type=${instance.type}\n`)
      return { success: true }
    } catch (error) {
      process.stderr.write(`渠道启动失败 id=${id}: ${error?.message ?? error}\n`)
      return { success: false, error: error?.message ? String(error.message) : String(error) }
    }
  },

  async 'plugin/stop'(params) {
    const id = params?.id
    if (!id) return { success: false, error: '缺 id' }
    await manager.stopPlugin(id)
    return { success: true }
  },

  async 'plugin/status'(params) {
    const id = params?.id
    if (!id) return { success: false, error: '缺 id' }
    return manager.getStatus(id)
  },

  /**
   * 自动回复任务的完成回执（T-187）。
   *
   * ## 为什么必须在 sidecar 里做
   *
   * 排队状态（`activeChannelTasks` / `channelEventQueues` / `channelTaskQueueKeys` /
   * `pendingChannelCancels`）全是 `auto-reply.ts` 的**模块级 Map**，
   * 而 `auto-reply.ts` 是在**本进程**被 import 的（见文件顶部
   * `import { handleChannelAutoReply, … } from '../host/channels/auto-reply'`）。
   *
   * 所以「这个 taskId 还占不占队列位」只有这里有答案。壳和 worker 都不可能有，
   * 它们各自的进程里那几张 Map 是空的 —— 转发过去只会得到 `success: false`，
   * 而且看起来像「回执被拒」，其实是问错了人。
   *
   * ## 不启动 sidecar
   *
   * 与 `plugin/status` 同一个判断：sidecar 没起来 ⇒ 队列必然不存在
   * ⇒ 没有任何 task 可能处于「已派发未完成」状态 ⇒ 回执无事可做。
   * 替它拉起等于「收了条回执就常驻一个 Node 进程」。
   *
   * ## 返回 `success` 而不是抛错
   *
   * 旧实现 `completeChannelAutoReplyTask` 返回 boolean（找到了并清理掉 = true）。
   * 渲染层 `use-channel-auto-reply.ts:436-443` 用 `try/catch` + `console.error`
   * 包着这次调用，抛异常用户完全看不见。所以这里**永远回正常结构**，
   * 把 `false` 如实传出去（它意味着「没有这个任务」或「已经完成过了」，都是正常情况），
   * 而不是伪装成成功。
   */
  async 'plugin/session-task-complete'(params) {
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : ''
    // 空 taskId 不该走到这里 —— 渲染层 `completeChannelTaskId` 已经
    // `if (!taskId) return`。真出现了说明调用方有 bug，留痕但不报错。
    if (!taskId) {
      process.stderr.write('[session-task-complete] 收到空 taskId，已忽略\n')
      return { success: false }
    }
    try {
      const completed = completeChannelAutoReplyTask(taskId)
      if (!completed) {
        // 正常情况之一：任务早已完成（重复回执），或 taskId 不属于本进程。
        // 打一行便于排查「消息重复投递」，但不算错误。
        process.stderr.write(`[session-task-complete] taskId=${taskId} 未命中活动任务\n`)
      }
      return { success: completed }
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      process.stderr.write(`[session-task-complete] 失败 taskId=${taskId}: ${message}\n`)
      // 不抛：抛了会被渲染层的 catch 吞掉，这里至少把原因带回给调用方。
      return { success: false, error: message }
    }
  },

  /**
   * 渠道动作的统一入口（T-154）。与旧实现 `executePluginAction`
   * （`channel-plugin-handlers.ts:139-170`）+ `sendChannelMessage`（`:91-137`）
   * 逐条对齐。
   *
   * **为什么不 import 旧实现那两个函数**：它们在 `src/host/ipc/channel-handlers/`
   * 里，一 import 就会把整条 IPC 注册链（连带 `electron` 的窗口 API）
   * 拖进 sidecar。这里只复刻那 4 个分支 —— 每条依赖都在 `channels/` 内部。
   *
   * | action | 旧实现实现 | 谁调 |
   * |---|---|---|
   * | `sendMessage` | `sendChannelMessage`：解析 service → 校验 chatId/content → 发 → stopTyping | 自动回复、cron、沙箱、子 agent 审批 |
   * | `replyMessage` | `service.replyMessage(messageId, content)` | 渠道内联回复 |
   * | `getGroupMessages` | `service.getGroupMessages(chatId, count ?? 20)` | agent 上下文 |
   * | `listGroups` | `service.listGroups()` | 配置向导 |
   *
   * 三条 `sendMessage` 的语义细节，少一条就是行为漂移：
   *
   * 1. **content 必须非空**（旧实现 `:100`）。空串发出去在飞书上是一条空气泡，
   *    而且不会报错 —— 必须在源头拦。
   * 2. **`isWakeup` 走 `sendWakeupMessage`**（`:116-119`）。微信靠它决定是否
   *    主动弹窗提醒，普通 `sendMessage` 到不了。
   * 3. **发完 `stopTyping`**（`:121-124`）。微信的「正在输入」不关就一直挂着。
   *    尽力而为，不阻塞不抛错。
   */
  async 'plugin/exec'(params) {
    const pluginId = typeof params?.pluginId === 'string' ? params.pluginId.trim() : ''
    const action = typeof params?.action === 'string' ? params.action : ''
    if (!pluginId) return { error: 'plugin:exec 需要 pluginId' }
    if (!action) return { error: 'plugin:exec 需要 action' }

    const actionParams = params?.params ?? {}
    const pluginTypeHint =
      typeof actionParams.pluginType === 'string' ? actionParams.pluginType : undefined
    const service = await resolveSendService(pluginId, pluginTypeHint)
    if (!service) return { error: `Plugin ${pluginId} is not running` }

    try {
      switch (action) {
        case 'sendMessage': {
          const chatId = typeof actionParams.chatId === 'string' ? actionParams.chatId.trim() : ''
          const content = typeof actionParams.content === 'string' ? actionParams.content.trim() : ''
          if (!chatId) return { error: 'Missing chatId for channel message' }
          // 与旧实现一致：空内容在源头拦，不发出去。
          if (!content) return { error: 'Message content is empty' }

          if (pluginTypeHint && service.pluginType !== pluginTypeHint) {
            return {
              error: `Plugin ${pluginId} is type ${service.pluginType}, expected ${pluginTypeHint}`
            }
          }

          const result =
            actionParams.isWakeup === true && typeof service.sendWakeupMessage === 'function'
              ? await service.sendWakeupMessage(chatId, content)
              : await service.sendMessage(chatId, content)

          // S-152：回复已送达 → 收掉「正在输入」。尽力而为，不阻塞、不抛错。
          void service.stopTyping?.(chatId)

          process.stderr.write(
            `[plugin/exec] sendMessage ok plugin=${pluginId} chat=${chatId} len=${content.length} id=${result?.messageId ?? '-'}\n`
          )
          return { ok: true, messageId: result?.messageId ?? null }
        }
        case 'replyMessage': {
          const messageId = String(actionParams.messageId ?? '')
          const content = String(actionParams.content ?? '')
          if (!messageId) return { error: 'Missing messageId for replyMessage' }
          const result = await service.replyMessage(messageId, content)
          return { ok: true, messageId: result?.messageId ?? null }
        }
        case 'getGroupMessages': {
          const messages = await service.getGroupMessages(
            String(actionParams.chatId ?? ''),
            Number(actionParams.count ?? 20)
          )
          return { messages: messages ?? [] }
        }
        case 'listGroups': {
          const groups = await service.listGroups()
          return { groups: groups ?? [] }
        }
        default:
          return { error: `Unknown action: ${action}` }
      }
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      // 失败必须留痕：自动回复链路上没人看得到异常，只有这行日志能定位。
      process.stderr.write(`[plugin/exec] ${action} 失败 plugin=${pluginId}: ${message}\n`)
      return { error: message }
    }
  },

  /**
   * 飞书扫码绑定：发起授权（T-156）。
   *
   * `feishu-install.ts` 是**纯 HTTP**（零 import，224 行全 `fetch`），
   * 所以整个模块原样搬进 sidecar 就行 —— 不需要 shim，不会拖进 Electron。
   *
   * 这一步只拿到 `verification_uri_complete`，**二维码由渲染层自己画**
   * （`plugin-panel-qr.tsx` 用 qrcode 库）。跟微信登录的关键区别：微信那边
   * 要 Electron 的 `BrowserWindow` 截 HTML 页面（`qr-page-capture.ts`），
   * 纯 Node 做不到，所以微信登录仍是缺口。
   */
  async 'plugin/feishu/install-start'(params) {
    const domain = params?.domain === 'lark' ? 'lark' : 'feishu'
    try {
      return await startFeishuInstall(domain)
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      process.stderr.write(`[feishu/install-start] 失败: ${message}\n`)
      return { ok: false, message }
    }
  },

  /**
   * 飞书扫码绑定：轮询授权结果（T-156）。
   *
   * 参数是**裸字符串** `installId`（旧实现
   * `registerChannelMessagePackHandler<string>('plugin:feishu:install-poll', …)`），
   * `{ value }` / `{ installId }` / `{ id }` 也一并认 —— 少认一种就是静默
   * 回「无效或已过期的安装会话」，查起来极费劲。
   *
   * 授权成功后返回 `appId` + `appSecret`，渲染层拿去写渠道配置并启动渠道。
   */
  async 'plugin/feishu/install-poll'(params) {
    const raw =
      typeof params === 'string'
        ? params
        : params?.installId ?? params?.id ?? params?.value
    // 两端口径一致地 trim：壳侧已 trim 过一遍，这里再兜一次，
    // 免得绕过壳直连 sidecar（探针）时带着空白键查不到会话。
    const installId = typeof raw === 'string' ? raw.trim() : ''
    if (!installId) {
      return { done: false, status: 'error', error: '缺 installId' }
    }
    try {
      return await pollFeishuInstall(installId)
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      process.stderr.write(`[feishu/install-poll] 失败: ${message}\n`)
      return { done: false, status: 'error', error: message }
    }
  },

  /**
   * 微信扫码登录：拿二维码（T-183）。
   *
   * ## 为什么不能照抄飞书
   *
   * 飞书返回的是 `verification_uri_complete`（一个跳转链接），渲染层直接画；
   * 微信返回的是 `qrcode_img_content` —— **实测是一个 HTML 页面 URL**
   * （`https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=…`），打开后是一段
   * SPA，二维码由 `<script type="module">` 动态渲染成 canvas。
   *
   * 所以 `normalizeQrDisplayUrl` 的两条路都不通：
   * - `fetchQrImageAsDataUrl` 拿到的是 `text/html`，`extractQrImageSource`
   *   在静态 HTML 里找不到图片（只有一个「正在加载」的 toast）
   * - 兜底的 `captureQrElementAsDataUrl` 要 `new BrowserWindow()`，纯 Node 直接抛
   *
   * 这就是老注释说「微信登录要 BrowserWindow 截图」的由来 —— **那个判断是对的**。
   *
   * ## 绕开截图的办法：自己生成二维码
   *
   * 既然落地页本身不能截，那就自己画码。画码用 `qrcode` 包（项目已有依赖，
   * 纯 JS，无原生模块、无浏览器），`context.mjs:184` 的 `renderQrDataUrl`。
   *
   * ## 画什么内容：**`qrcode_img_content`，不是 `qrcode`**（T-563 更正）
   *
   * T-183 当时判反了，以为 `qrcode` 是「扫码器真正读的内容」，
   * `qrcode_img_content` 只是「把它画成图」的外壳。**正好相反**：
   *
   * ```
   * GET https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3
   * {"qrcode":"f330fcd07f4c971dcc65fe51f5a505d3",
   *  "qrcode_img_content":"https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=f330…&bot_type=3"}
   * ```
   *
   * - `qrcode` 是**码 ID**（32 位 hex，看着像 GUID），`get_qrcode_status?qrcode=` 用它轮询，
   *   所以绝不能拿来当扫码内容 —— 画出来微信只会显示一串纯文本；
   * - `qrcode_img_content` 是**扫码器真正要读的内容**，一个微信 liteapp 落地页链接，
   *   扫码后微信打开它走绑定。旧壳截图那条路截出来的就是它，所以那边一直是对的。
   *
   * 守卫：只有 `http(s)://` 且不是图片（`data:` / 常见图片扩展名）才拿它当内容 ——
   * 万一哪天服务端真回图片链接，把链接编进码里会重演同一个错误。
   */
  async 'plugin/weixin/login-start'(params) {
    const baseUrl = params?.baseUrl || DEFAULT_WEIXIN_BASE_URL
    try {
      const result = await startWeixinLoginWithQr({
        accountId: params?.accountId,
        apiBaseUrl: baseUrl,
        routeTag: params?.routeTag,
        force: params?.force
      })

      const scanContent = pickWeixinScanContent(result)
      const qrDataUrl = await renderQrDataUrl(scanContent)
      process.stderr.write(
        `[weixin/login-start] 二维码内容来源=${
          scanContent === result.qrcodeUrl ? 'qrcode_img_content(落地页)' : 'qrcode(码ID，兜底)'
        } 长度=${String(scanContent ?? '').length}\n`
      )
      if (!qrDataUrl) {
        // 画不出来就只能回网页地址。渲染层 `<img src>` 显示不出来，
        // 但至少 `qrUrl` 留给人工排查，不至于整条登录入口无响应。
        process.stderr.write(
          `[weixin/login-start] 二维码生成失败，回退网页地址: ${result.qrcodeUrl}\n`
        )
      }

      return {
        qrDataUrl: qrDataUrl || result.qrcodeUrl,
        qrUrl: result.qrcodeUrl,
        message: result.message,
        sessionKey: result.sessionKey
      }
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      process.stderr.write(`[weixin/login-start] 失败: ${message}\n`)
      // 密钥跟旧实现对齐：失败时也回 sessionKey，渲染层靠它判断要不要继续轮询
      return { message, sessionKey: params?.accountId || '' }
    }
  },

  /**
   * 微信扫码登录：轮询扫码结果（T-183）。
   *
   * `sessionKey` 是 `login-start` 返回的那个 —— 微信侧用它认「哪一次扫码」，
   * 丢了就对不上，所以缺参数直接回 `connected:false` 而不是硬跑一次。
   *
   * `timeoutMs` 默认 30s，跟渲染层 `plugin-panel-qr.tsx:120` 一致。
   */
  async 'plugin/weixin/login-wait'(params) {
    const baseUrl = params?.baseUrl || DEFAULT_WEIXIN_BASE_URL
    const sessionKey = params?.sessionKey
    if (!sessionKey) {
      return { connected: false, message: '缺 sessionKey' }
    }
    try {
      return await waitForWeixinLogin({
        sessionKey,
        apiBaseUrl: baseUrl,
        routeTag: params?.routeTag,
        timeoutMs: params?.timeoutMs
      })
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error)
      process.stderr.write(`[weixin/login-wait] 失败: ${message}\n`)
      // 抛错不能往上冒：渲染层把「异常」当断线，会炸掉整个轮询循环
      return { connected: false, message }
    }
  },

  /** 运行时自述：哪些渠道在跑。诊断用。 */
  async 'sidecar/channels'() {
    const plugins = await readChannelPlugins()
    return plugins.map((p) => ({
      id: p.id,
      type: p.type,
      name: p.name,
      enabled: p.enabled,
      status: manager.getStatus(p.id)
    }))
  }
}
