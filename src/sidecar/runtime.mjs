// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。`runtimeHandlers` 是约 348 行的单张 handler 表，另有 `registerChannelSpecificHandlers`、`resolveSendService`、`CHANNEL_SPECIFIC_METHODS` 与 `notifyRenderer`。
// 拆分方向：按渠道族切成 `runtime/handlers-core.mjs`、`runtime/handlers-session.mjs`、`runtime/handlers-stream.mjs`，再合并成一张表。
// 未拆原因：handler 闭包直接捕获 `manager` 与 `notifyRenderer`，先抽出 context 对象。
/**
 * sidecar 运行时入口（T-150 步骤 3）。
 *
 * 与步骤 1 的 `main.mjs` 的区别：
 *
 * - `main.mjs` —— 只有协议骨架，`plugin:start` 只做「登记」不做真连接。
 *   用来验证「壳 ⇄ sidecar ⇄ worker」这条桥是好的。
 * - `runtime.mjs`（本文件）—— 真的把 `ChannelManager` 拉起来：八个渠道工厂、
 *   WebSocket 长连接、消息回流，全都在这条路径上。
 *
 * 两个入口共用同一套帧协议（本文件直接 import `main.mjs` 的编解码与桥），
 * 所以「哪一套在跑」不影响壳侧 —— 壳不知道也无需知道。
 *
 * ## 怎么把 Electron 主进程代码搬进纯 Node
 *
 * 靠 esbuild 的两个 alias（`scripts/build-sidecar.mjs`）：
 *
 * | 原名 | 别名到 | 原因 |
 * |---|---|---|
 * | `electron` | `electron-shim.mjs` | 全树只 1 处 import，只用 `isPackaged` + `getAppPath()` |
 * | `../lib/native-worker` | `native-worker-shim.mjs` | 10 处调用，全部是 `getNativeWorker().request(...)` |
 *
 * **好处是从主仓同步 `channels/` 时零冲突** —— 那些文件里没有任何 sidecar 专属代码。
 *
 * ## 一条硬约束
 *
 * `channels/` 里的日志走 `console.log`（比如 `channel-manager.ts` 的
 * `[ChannelManager] Stopped channel`）。本文件在启动时把 `console.log`
 * **重定向到 stderr** —— 否则一条业务日志写进 stdout 就会让帧头错位，
 * 之后所有回包都解不出来，且报错发生在很远的地方。
 */

import { registerBuiltInChannelProviders } from '../host/channels/register-providers'
import { readChannelPlugins } from '../host/channels/channel-config-store'
import { ChannelManager } from '../host/channels/channel-manager'
import { handleChannelAutoReply, setPluginManager, completeChannelAutoReplyTask } from '../host/channels/auto-reply'
import { startFeishuInstall, pollFeishuInstall } from '../host/channels/providers/feishu/feishu-install'
import {
  startWeixinLoginWithQr,
  waitForWeixinLogin,
  DEFAULT_WEIXIN_BASE_URL
} from '../host/channels/providers/weixin/weixin-login'
import QRCode from 'qrcode'
import { bindBridge } from './native-worker-shim.mjs'
import { startBridge } from './main.mjs'
import { setActiveChannelManager } from '../host/ipc/channel-handlers/channel-handler-utils'
import { executeChannelSpecificPluginTool } from '../host/ipc/channel-handlers'
import { mcpHandlers } from '../host/mcp/mcp-runtime'
import { sshHandlers } from '../host/ssh/ssh-runtime'
import { terminalHandlers } from '../host/terminal/terminal-runtime'

// ── 先把 stdout 封死，再干别的 ──────────────────────────────

/**
 * 业务代码的 `console.log` 全部改道 stderr。
 *
 * 必须在 `startBridge()` **之前**执行：一旦开始读帧，任何多余的 stdout 写入
 * 都会污染协议。放在文件顶部、import 之后、启动之前。
 *
 * 注意这不影响 `process.stdout.write` 的直接调用 —— 帧写走的就是那条，
 * 而 `main.mjs` 里已经保证只有 `writeFrame` 碰它。
 */
const originalLog = console.log.bind(console)
console.log = (...args) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`)
}
// 保留一个显式的 stderr 版本，免得连诊断都没法打
console.error = (...args) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`)
}
void originalLog // 留个引用，需要时可在调试器里恢复

// ── ChannelManager ─────────────────────────────────────────

const manager = new ChannelManager()
registerBuiltInChannelProviders(manager)

/**
 * 告诉自动回复链「当前这台的渠道管理器是哪个」。
 *
 * `auto-reply.ts` 的 `_pluginManager` 默认是 `null`，主进程在启动时
 * （`channel-plugin-handlers.ts` 注册 IPC 那里）调 `setPluginManager` 塞进去。
 * 不调的话：命令拦截整段被跳过，而且 `resolveSendService` 也拿不到 service ——
 * 表现是「消息进来、路由到会话、agent 跑完、回复发不出去」。
 */
setPluginManager(manager)

/**
 * 告诉渠道 handler 层「当前这台的渠道管理器是哪个」。
 *
 * `channel-handler-utils.ts:43` 的 `activeChannelManager` 默认是 `null`，
 * 主进程在 `registerChannelHandlers(channelManager)` 里塞进去。
 * 不调的话，`executeFeishuChannelTool` / `executeWeixinChannelTool` 拿不到
 * service —— 表现是「agent 调用 `plugin:feishu:send-image` 回 `渠道未启动`」。
 */
setActiveChannelManager(manager)

/**
 * 渠道事件出口。
 *
 * 逐条对齐主仓 `notifyRenderer`（`channel-handler-utils.ts:269-275`）：
 *
 * ```ts
 * export function notifyRenderer(event: ChannelEvent): void {
 *   safeSendMessagePackToAllWindows('plugin:incoming-message', event)
 *   if (event.type === 'incoming_message') {
 *     handleChannelAutoReply(event)
 *   }
 * }
 * ```
 *
 * 两件事缺一不可：
 *
 * 1. **推 `plugin:incoming-message`** —— 界面上的渠道消息列表/通知靠它。
 * 2. **调 `handleChannelAutoReply`** —— 这才是「收到消息 → 建会话 →
 *    推 `plugin:session-task` → 渲染层跑 Agent → 用 `plugin:exec` 回复」
 *    整条自动回复链的起点。少了它，渠道只是个只读的收件箱。
 *
 * 步骤 3 时这里只 `emit('plugin:channel-event', …)`：一个自造的事件名，
 * 渲染层没订阅、自动回复也没接 —— 所以那条链实际上从没通透过。
 */
const emit = (name, payload) => {
  try {
    startBridge.emitEvent(name, payload)
  } catch (error) {
    process.stderr.write(`推事件失败 ${name}: ${error?.message ?? error}\n`)
  }
}

const notifyRenderer = (event) => {
  emit('plugin:incoming-message', event)

  if (event?.type === 'incoming_message') {
    // 不 await：`handleChannelAutoReply` 是同步入口（内部自己排队 + 异步派发），
    // 而这里在 ChannelManager 的消息回调里，阻塞会把后续消息一起卡住。
    try {
      handleChannelAutoReply(event)
    } catch (error) {
      // 必须留痕：自动回复链路上没人看得到异常，只有这行能定位。
      process.stderr.write(
        `[auto-reply] 处理入站消息失败 plugin=${event?.pluginId}: ${error?.stack ?? error}\n`
      )
    }
  }
}

/**
 * 找出该把这条消息交给哪个正在跑的 service。
 *
 * 逐条对齐主仓 `resolveSendService`（`channel-plugin-handlers.ts:58-82`）：
 *
 * 1. 先看记录的实例 `pluginId` —— 正常路径。
 * 2. 它没在跑就**回退到同类型的另一个运行中实例**（`isRunning()` 且
 *    `enabled` 且 id 不同）。这条不是冗余：渠道被删了重建会换 id，
 *    而定时任务/自动回复里存的是老 id —— 不回退就等于「换过一次实例，
 *    之后所有定时回复全哑」。
 * 3. 都不行就返回 `null`，由调用方给 `Plugin ... is not running`。
 *
 * 注意 `isRunning()` 这个判据：`getService` 有返回**不代表**它连着。
 * 只判存在会让「已停止但 service 还在表里」的渠道被选中，
 * 然后消息发进一个断开的连接，静默消失。
 */
async function resolveSendService(pluginId, pluginTypeHint) {
  const primary = manager.getService(pluginId)
  if (primary?.isRunning?.()) return primary

  let type = pluginTypeHint
  try {
    const plugins = await readChannelPlugins()
    type = type || plugins.find((candidate) => candidate.id === pluginId)?.type
    const fallback = plugins.find(
      (candidate) =>
        candidate.type === type &&
        candidate.enabled &&
        candidate.id !== pluginId &&
        manager.getService(candidate.id)?.isRunning?.()
    )
    if (fallback) {
      process.stderr.write(
        `[plugin/exec] 主实例 ${pluginId} 不可用，回退到 ${fallback.id} (${fallback.type})\n`
      )
      return manager.getService(fallback.id)
    }
  } catch (error) {
    // 读配置失败就往下走，交给「主实例没在跑」那条错误 ——
    // 这里静默是因为失败原因（配置库不可读）会在别处报，不该覆盖真错误。
    process.stderr.write(`[plugin/exec] 读配置失败: ${error?.message ?? error}\n`)
  }

  return null
}

/**
 * 渠道特定工具（T-160）。
 *
 * 14 条全部落在 `plugin:feishu:*` 与 `plugin:weixin:*` 两个前缀下，主仓
 * 由一个入口分发（`channel-handlers.ts::executeChannelSpecificPluginTool`，
 * 按前缀转给 `executeFeishuChannelTool` / `executeWeixinChannelTool`）。
 *
 * 所以这里不写 14 个函数体，只把 14 个 key 注册到同一条分发上 —— 主仓将来
 * 加第 15 条（比如 `plugin:feishu:recall`）只要补一个字符串，不用改逻辑。
 *
 * ## 为什么不能让壳自己实现
 *
 * 这 14 条要的是**已启动的长连接**（飞书 WebSocket、微信会话），而长连接在
 * sidecar 里。壳只持有 worker 数据，没有渠道会话，硬实现等于重写一遍渠道层。
 *
 * ## 为什么这块不能照抄 `plugin:exec`
 *
 * `plugin:exec` 只做 `sendMessage`/`replyMessage` 四个动作（
 * `executePluginAction`），覆盖不到多媒体图片、@提及、加急、多维表格 ——
 * 那些是**平台特有 API**，走的是另一套 handler。
 */
const CHANNEL_SPECIFIC_METHODS = [
  // 飞书：多媒体与协作
  'plugin:feishu:send-image',
  'plugin:feishu:send-file',
  'plugin:feishu:send-mention',
  'plugin:feishu:send-urgent',
  'plugin:feishu:list-members',
  // 飞书：多维表格
  'plugin:feishu:bitable:list-apps',
  'plugin:feishu:bitable:list-tables',
  'plugin:feishu:bitable:list-fields',
  'plugin:feishu:bitable:get-records',
  'plugin:feishu:bitable:create-records',
  'plugin:feishu:bitable:update-records',
  'plugin:feishu:bitable:delete-records',
  // 微信：多媒体
  'plugin:weixin:send-image',
  'plugin:weixin:send-file'
]

// 注册推迟到 `runtimeHandlers` 定义之后 —— `const` 有 TDZ，
// 在这里直接写 `runtimeHandlers[...]` 会在模块加载时抛
// `Cannot access 'runtimeHandlers' before initialization`。
// 实际注册见文件末尾 \`registerChannelSpecificHandlers()\`。

/**
 * 把二维码原始内容画成 PNG data URL（T-183）。
 *
 * ## 为什么用 `qrcode` 包而不是截图
 *
 * 微信的 `qrcode_img_content` 是一个网页（`liteapp.weixin.qq.com/q/...`），
 * 二维码在客户端由 JS 渲染 —— 纯 Node 里既没有 DOM 也没有 canvas，
 * 主仓只能开 Electron 窗口截图。但**同一响应里的 `qrcode` 字段就是
 * 那串要编码的内容**，自己画一遍结果完全等价，还省掉一整个浏览器进程。
 *
 * `qrcode` 是纯 JS（项目已有依赖，无原生模块），扔进 sidecar 安全。
 *
 * ## 尺寸与容错
 *
 * `margin: 2`（4 个模块）是微信扫码器能稳定识别的最小静区；`width: 320`
 * 在渲染层的 200px 显示区里缩放后仍清晰。`errorCorrectionLevel: 'M'`
 * 是微信官方建议值，H 会让码变密反而更难扫。
 */
async function renderQrDataUrl(content) {
  const text = typeof content === 'string' ? content.trim() : ''
  if (!text) return undefined
  try {
    return await QRCode.toDataURL(text, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320
    })
  } catch (error) {
    // 内容超长或含非法字符时会抛 —— 不该让整个登录入口崩掉
    process.stderr.write(
      `[weixin] 二维码生成失败: ${String(error?.message ?? error)}\n`
    )
    return undefined
  }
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
   * 主仓 `completeChannelAutoReplyTask` 返回 boolean（找到了并清理掉 = true）。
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
   * 渠道动作的统一入口（T-154）。与主仓 `executePluginAction`
   * （`channel-plugin-handlers.ts:139-170`）+ `sendChannelMessage`（`:91-137`）
   * 逐条对齐。
   *
   * **为什么不 import 主仓那两个函数**：它们在 `src/host/ipc/channel-handlers/`
   * 里，一 import 就会把整条 IPC 注册链（连带 `electron` 的窗口 API）
   * 拖进 sidecar。这里只复刻那 4 个分支 —— 每条依赖都在 `channels/` 内部。
   *
   * | action | 主仓实现 | 谁调 |
   * |---|---|---|
   * | `sendMessage` | `sendChannelMessage`：解析 service → 校验 chatId/content → 发 → stopTyping | 自动回复、cron、沙箱、子 agent 审批 |
   * | `replyMessage` | `service.replyMessage(messageId, content)` | 渠道内联回复 |
   * | `getGroupMessages` | `service.getGroupMessages(chatId, count ?? 20)` | agent 上下文 |
   * | `listGroups` | `service.listGroups()` | 配置向导 |
   *
   * 三条 `sendMessage` 的语义细节，少一条就是行为漂移：
   *
   * 1. **content 必须非空**（主仓 `:100`）。空串发出去在飞书上是一条空气泡，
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
          // 与主仓一致：空内容在源头拦，不发出去。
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
   * 参数是**裸字符串** `installId`（主仓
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
   * 同一次响应里还有 `qrcode` 字段（`weixin-login.ts:24-26` 的
   * `QRCodeResponse`），它是**二维码的原始内容字符串**，扫码器真正要读的就是它。
   * `qrcode_img_content` 只是「把这个字符串画成图」的网页外壳。
   *
   * 所以这里用 `qrcode` 包（项目已有依赖，纯 JS，无原生模块、无浏览器）
   * 把 `qrcode` 画成 PNG data URL —— 跟主仓截图出来的像素不同，但**扫出来
   * 的结果一样**，而且不依赖任何窗口。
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

      const qrDataUrl = await renderQrDataUrl(result.qrcode)
      if (!qrDataUrl) {
        // 拿不到原始内容就只能回网页地址。渲染层 `<img src>` 显示不出来，
        // 但至少 `qrUrl` 留给人工排查，不至于整条登录入口无响应。
        process.stderr.write(
          `[weixin/login-start] 没拿到 qrcode 原始内容，回退网页地址: ${result.qrcodeUrl}\n`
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
      // 密钥跟主仓对齐：失败时也回 sessionKey，渲染层靠它判断要不要继续轮询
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

// ── 渠道特定工具注册（T-160）─────────────────────────────────

/**
 * 把 14 条 `plugin:feishu:*` / `plugin:weixin:*` 注册进方法表。
 *
 * ## 键名为什么要把冒号换成斜杠
 *
 * 方法表这一层用的是**斜杠**（`plugin/exec`、`plugin/feishu/install-start`），
 * 而 IPC 通道名是**冒号**（`plugin:exec`、`plugin:feishu:install-start`）。
 * 壳侧转发时统一做这个替换（`channel.rs::runtime_channel_tool`），
 * 这里保持一致，别在两边各写一套映射。
 *
 * 传给 `executeChannelSpecificPluginTool` 的仍是**冒号原样** ——
 * 主仓那个函数按 `plugin:feishu:` 前缀分流，喂斜杠它认不出来。
 */
function registerChannelSpecificHandlers() {
  for (const channel of CHANNEL_SPECIFIC_METHODS) {
    const method = channel.replace(/:/g, '/')
    runtimeHandlers[method] = async (params) => {
      try {
        return await executeChannelSpecificPluginTool(channel, params ?? {})
      } catch (error) {
        const message = error?.message ? String(error.message) : String(error)
        process.stderr.write(`[${channel}] 失败: ${message}\n`)
        return { error: message }
      }
    }
  }
}

registerChannelSpecificHandlers()

// ── MCP 运行时（T-178）──────────────────────────────────────

/**
 * 12 条 `mcp/*` 由 `src/host/mcp/mcp-runtime.ts` 提供，这里只做合并。
 *
 * 键已经是斜杠风格（`mcp/connect`），与壳侧 `channel.rs` 的
 * `channel.replace(':', "/")` 一致 —— 不需要再转换一次。
 */
Object.assign(runtimeHandlers, mcpHandlers)

// ── SSH 域（T-181）─────────────────────────────────────────

/**
 * 45 条 `ssh/*`（连接 CRUD + exec + 分组/会话 stub + 15 条 SFTP 文件操作）。
 *
 * 与 MCP 同一形态：`src/host/ssh/ssh-runtime.ts` 已经把冒号全部换成斜杠
 * （`ssh:fs:list-dir` → `ssh/fs/list-dir`），这里只做合并，不再转换 ——
 * 两边各写一套映射迟早会漂。
 */
Object.assign(runtimeHandlers, sshHandlers)

// ── 终端域（T-182）─────────────────────────────────────────

/**
 * 9 条 `terminal/*`：正向 6 条（create / input / resize / kill / get / list）
 * + 反向 3 条（start / read / stop，agent 的 `Terminal` 工具用）。
 *
 * 与 MCP / SSH 同一形态：`src/host/terminal/terminal-runtime.ts` 已经把冒号
 * 换成斜杠，这里只合并。
 *
 * ## 事件不走这张表
 *
 * `terminal:output` / `terminal:exit` / `terminal:created` 是**事件**，不是调用 ——
 * `terminal-handlers.ts` 里走 `safeSendMessagePackToWindow`，打包时被
 * `window-ipc-alias` 换成 `window-ipc-shim.mjs` 的 `emitEvent`，变成
 * `{kind:"event"}` 帧推给壳。所以这张表里**看不到**这三条，别以为没接上。
 */
Object.assign(runtimeHandlers, terminalHandlers)

// ── 启动 ───────────────────────────────────────────────────

try {
  startBridge({
    handlers: runtimeHandlers,
    /**
     * sidecar 要 worker 数据时的出口。
     *
     * 这条链路（sidecar → 壳 → worker）由步骤 1 的探针守着了，
     * 这里只是把它交给 `channels/` 那 10 个调用点用。
     */
    bindWorkerBridge: (request) => bindBridge(request)
  })
} catch (error) {
  // `startBridge` 是同步的 —— 它只挂监听、不发请求，没有 await 点。
  // 别写成 `startBridge({...}).catch(...)`：那会在启动成功后立刻抛
  // 「.catch is not a function」，表现是进程起了又退。
  process.stderr.write(`sidecar 启动失败: ${error?.stack ?? error}\n`)
  process.exit(1)
}
