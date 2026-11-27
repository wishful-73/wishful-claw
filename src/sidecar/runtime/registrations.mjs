/**
 * 把各个域的方法表合并进 `runtimeHandlers`。
 *
 * 拆自 `runtime.mjs`（T-239）。三块合并的顺序无所谓（键不重叠），但
 * **必须在 `startBridge` 之前**跑完。
 */

import { executeChannelSpecificPluginTool } from '../../host/ipc/channel-handlers'
import { extensionJsHandlers } from '../../host/extensions/extension-js-handlers'
import { extensionInstallHandlers } from '../../host/extensions/extension-install-handlers'
import { extensionClientBundleHandlers } from '../../host/extensions/extension-client-bundle'
import { pluginLlmHandlers } from '../../host/extensions/plugin-llm-handlers'
import { mcpHandlers } from '../../host/mcp/mcp-runtime'
import { sshHandlers } from '../../host/ssh/ssh-runtime'
import { terminalHandlers } from '../../host/terminal/terminal-runtime'
import { activityHandlers } from './activity.mjs'
import { runtimeHandlers } from './handlers.mjs'
import { pluginAssetOrigin, startPluginHttpServer } from './plugin-http-server.mjs'

/**
 * 渠道特定工具（T-160）。
 *
 * 14 条全部落在 `plugin:feishu:*` 与 `plugin:weixin:*` 两个前缀下，旧实现
 * 由一个入口分发（`channel-handlers.ts::executeChannelSpecificPluginTool`，
 * 按前缀转给 `executeFeishuChannelTool` / `executeWeixinChannelTool`）。
 *
 * 所以这里不写 14 个函数体，只把 14 个 key 注册到同一条分发上 —— 旧实现将来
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
 * 旧实现那个函数按 `plugin:feishu:` 前缀分流，喂斜杠它认不出来。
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

// ── dsh（Cordis）插件运行时（T-297）────────────────────

/**
 * 3 条 `extension-js/*`：list-tools / call-tool / reload。
 *
 * 这里接上就是「免重启」的最后一环 —— 壳的 `reverse.rs` 把
 * `extension:execute-js-tool` 转发过来，只要扩展目录里装了插件，当场就能列和调。
 * 键同样是斜杠风格，与壳侧 `channel.replace(':', "/")` 一致。
 */
Object.assign(runtimeHandlers, extensionJsHandlers)

// ── 插件安装流水线（T-389）──────────────────────────────

/**
 * 3 条 `extension-js/install-*`：from-spec / cancel / active。
 *
 * 与上面同一域（壳侧按 `extension-js:` 前缀整域转发），所以只需在这里合并，
 * Rust 一行不改。与执行器分开文件，是因为「把插件放进来」与「插件跑起来」
 * 是两个生命周期。
 */
Object.assign(runtimeHandlers, extensionInstallHandlers)

// ── 浏览器半源码（T-390）──────────────────────────────

/**
 * 1 条 `extension-js/client-bundle`：读 `extension.json` 里 `dshClientEntry` 指向的那份源码。
 *
 * 按需取而不是塞进扩展列表：源码几十 KB，列表每次刷新都带着它就是纯粹的浪费。
 */
Object.assign(runtimeHandlers, extensionClientBundleHandlers)

// ── 插件提供的模型（T-498 刀 2）──────────────────────

/**
 * 3 条 `plugin-llm/*`：start（起流）/ pull（带 cursor 拉）/ cancel。
 *
 * 与 `extension-js/*` 分开一段，是因为它服务的是「插件供给模型」，
 * 生命周期跟插件本身走（插件卸载 → provider 消失 → 旧流拉不到）。
 */
Object.assign(runtimeHandlers, pluginLlmHandlers)

// ── 空闲回收的活跌度自述（T-380）────────────────

/**
 * 1 条 `sidecar/activity`：五个域（channels / terminals / sshSessions /
 * mcpServers / extensions）的活跃计数。
 *
 * 壳的空闲回收（`slot.rs::reclaim_if_idle`）就靠它判定「是不是真在用」。
 * 没有它，壳只能看渠道一项，于是**挂着终端的 sidecar 也会被当空闭回收**，
 * pty / SSH / MCP / 插件全部陪葬 —— 用户原话：「终端还挂着呢，它怎么就死了？」
 *
 * 合并必须放在各域之后：它本质上是对前面四张表的**汇总**。
 */
Object.assign(runtimeHandlers, activityHandlers)

// ── 插件资源的本机 HTTP 出口（T-472）────────────────────

/**
 * 1 条 `extension-js/asset-origin`：告诉渲染层「相对资源该指向哪」。
 *
 * 插件用相对路径引图（`media-desk/assets/hills.jpg`），而那几个包是 WebView 自己发的，
 * 不经过我们给插件注入的 fetch —— 所以宿主得真的听得见 HTTP。
 * 渲染层拿到这个 origin 后把它当 `<base href>` 用（见 `client-plugin-boot.ts`）。
 *
 * 启动放在合并时立即发起：图可能比任何一次 fetch 都早。
 */
Object.assign(runtimeHandlers, {
  'extension-js/asset-origin': async () => {
    // 「没起来」与「还没起来完」分开：前者降级（图不显示），后者等它一下。
    const origin = pluginAssetOrigin() ?? (await startPluginHttpServer())
    return origin
      ? { success: true, origin }
      : { success: false, error: '插件 HTTP 出口没起来（端口绑不上）' }
  }
})

void startPluginHttpServer()

export { runtimeHandlers }
