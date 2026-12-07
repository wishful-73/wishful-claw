/**
 * sidecar 运行时的**共享上下文**：渠道管理器、事件出口、配置读取。
 *
 * 拆自 `runtime.mjs`（T-239，超 500 行）。这里只放「谁是谁」，
 * 不放任何 handler —— handler 表在 `handlers.mjs`。
 *
 * ## 一条硬约束
 *
 * `channels/` 里的日志走 `console.log`（比如 `channel-manager.ts` 的
 * `[ChannelManager] Stopped channel`）。本文件在**导入期**把 `console.log`
 * 重定向到 stderr —— 否则一条业务日志写进 stdout 就会让帧头错位，
 * 之后所有回包都解不出来，且报错发生在很远的地方。
 *
 * 所以 `runtime.mjs` 必须**第一个** import 本模块，顺序错了这条就失效。
 */

import { registerBuiltInChannelProviders } from '../../host/channels/register-providers'
import {
  readChannelPlugins,
  readGlobalChannelSettings
} from '../../host/channels/channel-config-store'
import { ChannelManager } from '../../host/channels/channel-manager'
import { handleChannelAutoReply, setPluginManager } from '../../host/channels/auto-reply'
import { setActiveChannelManager } from '../../host/ipc/channel-handlers/channel-handler-utils'
import QRCode from 'qrcode'
import { emitEvent } from '../main.mjs'

// ── 先把 stdout 封死，再干别的 ──────────────────────────────

/**
 * 业务代码的 `console.*` **全部**改道 stderr —— stdout 上只许有 MessagePack 帧。
 *
 * 必须在 `startBridge()` **之前**执行：一旦开始读帧，任何多余的 stdout 写入
 * 都会污染协议。放在文件顶部、import 之后、启动之前。
 *
 * 注意这不影响 `process.stdout.write` 的直接调用 —— 帧写走的就是那条，
 * 而 `main.mjs` 里已经保证只有 `writeFrame` 碰它。
 *
 * ## T-600：为什么必须逐个点名，而不是只改 log / error
 *
 * Node 里 `console.log` / `console.info` / `console.debug` 走 **stdout**，
 * `console.warn` / `console.error` 走 stderr。原来只改了 `log` 和 `error`，
 * **`console.info` 漏了** —— 而飞书 SDK 的 logger 恰好用 `console.info`
 * （`LoggerProxy.info → console.info`，T-600 现场堆栈）。
 *
 * 后果不是「日志没地方看」，是**帧流被文本污染**：壳按前 4 字节读长度，
 * 读到日志文本的 ASCII ⇒ `sidecar 帧过大：1533636198 字节` ⇒ 壳判定 sidecar 已死
 * ⇒ 关管道 ⇒ 后续全部 `EPIPE` ⇒ 回收重启 ⇒ 渠道重启 ⇒ 再被自己的日志撑爆。
 *
 * 所以这里把六个通道全部收归 stderr。第三方 SDK 用什么打日志我们管不了，
 * 但 `console` 是全局的，我们能管。
 */
const toStderr = (...args) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`)
}
const originalLog = console.log.bind(console)
console.log = toStderr
console.info = toStderr
console.warn = toStderr
console.debug = toStderr
console.trace = toStderr
console.error = toStderr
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
 * 逐条对齐旧实现 `notifyRenderer`（`channel-handler-utils.ts:269-275`）：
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
    emitEvent(name, payload)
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
 * 启动时自动连接已启用的渠道（T-601）。
 *
 * ## 为什么在这儿，而不是渲染层
 *
 * 「启动时自动连接」这个开关一直是有的（设置页 → 渠道 → 全局渠道设置），
 * 实现也一直有（`channel-plugin-handlers.ts::autoStartChannels`），但换壳之后
 * **没有任何调用点** —— 那条函数只挂在 Electron 主进程的老路径上
 * （`registerChannelHandlers`），sidecar 的运行时方法表是 `runtime/handlers.mjs` 那份，
 * 于是开关能拨、状态能存，就是没人执行：每次开机都得人去设置页点一次「启动」。
 *
 * sidecar 正好对应 Electron 的「主进程」 —— 只要壳活着它就在，跟窗口开没开无关，
 * 所以自启放在这里。渲染层不合适：窗口一关就没了，还会跟用户手动「启动」抢实例。
 *
 * ## 几条刻意的取舍
 *
 * 1. **fail closed**：`autoStart` 为假就一个都不起。读设置失败也**不猜默认值** ——
 *    拿 `true` 兜底会把用户明确关掉的渠道又连回去。
 * 2. **读设置重试 3 次 × 2s**：sidecar 刚起时 worker 桥偶尔还没接线，
 *    「读不到」与「用户关了」是两件事，不能用同一条路处理。
 * 3. **单个失败不拦其它**：一个渠道凭据过期不该让别的渠道一起躺下。
 */
async function autoStartChannels() {
  const MAX_TRIES = 3
  const RETRY_DELAY_MS = 2000

  let settings
  for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
    try {
      settings = await readGlobalChannelSettings()
      break
    } catch (error) {
      process.stderr.write(
        `[Channel Manager] 自启：读全局渠道设置失败（第 ${attempt}/${MAX_TRIES} 次）：${error?.message ?? error}\n`
      )
      if (attempt < MAX_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
      }
    }
  }

  if (!settings) {
    process.stderr.write('[Channel Manager] 自启跳过：全局渠道设置读不到（不猜默认值）\n')
    return
  }
  if (!settings.autoStart) {
    process.stderr.write('[Channel Manager] 自启跳过：「启动时自动连接」是关的\n')
    return
  }

  let plugins
  try {
    plugins = await readChannelPlugins()
  } catch (error) {
    process.stderr.write(
      `[Channel Manager] 自启跳过：读渠道列表失败：${error?.message ?? error}\n`
    )
    return
  }

  const enabled = plugins.filter((instance) => instance?.enabled)
  if (enabled.length === 0) {
    process.stderr.write('[Channel Manager] 自启：没有已启用的渠道\n')
    return
  }

  for (const instance of enabled) {
    try {
      await manager.startPlugin(instance, notifyRenderer)
      process.stderr.write(
        `[Channel Manager] 自启已连接：${instance.name}（${instance.type}）\n`
      )
    } catch (error) {
      process.stderr.write(
        `[Channel Manager] 自启失败 ${instance.name}（${instance.type}）：${error?.message ?? error}\n`
      )
    }
  }
}

/**
 * 找出该把这条消息交给哪个正在跑的 service。
 *
 * 逐条对齐旧实现 `resolveSendService`（`channel-plugin-handlers.ts:58-82`）：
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
 * 把二维码原始内容画成 PNG data URL（T-183）。
 *
 * ## 为什么用 `qrcode` 包而不是截图
 *
 * 微信的 `qrcode_img_content` 是一个网页（`liteapp.weixin.qq.com/q/...`），
 * 二维码在客户端由 JS 渲染 —— 纯 Node 里既没有 DOM 也没有 canvas，
 * 旧实现只能开 Electron 窗口截图。但**同一响应里的 `qrcode` 字段就是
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

export {
  manager,
  readChannelPlugins,
  autoStartChannels,
  emit,
  notifyRenderer,
  resolveSendService,
  renderQrDataUrl
}
