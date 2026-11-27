/**
 * T-380：sidecar 自述「还有哪些长连接活着」。
 *
 * ## 为什么需要这条
 *
 * 壳的空闲回收（`slot.rs::reclaim_if_idle`，T-191）原来只问 `sidecar/channels`：
 * 有 running 渠道就保留，没有就杀。可 sidecar 名下同时还托着四样东西 ——
 * 终端 pty、SSH 连接、MCP 子进程、Cordis 插件容器 —— 它们同样是长连接，
 * **进程一杀就掉线**，只是不在那份名单里。
 *
 * 用户看到的就是：「终端还挂着呢，它怎么就死了？」
 *
 * ## 为什么一次答完，而不是让壳挨个去问
 *
 * 挨个问要四次往返，中间任何一次失败都会让判据退化成「没东西」；
 * 而且两次问之间状态可能变（pty 刚好退出），前后矛盾更难解释。
 * 这里在同一个 ticks 里把五个数取齐，壳只需要看「有没有一项 > 0」。
 *
 * ## 键名与口径
 *
 * | 键 | 含义 | 什么不算 |
 * |---|---|---|
 * | `channels` | status 为 `running` 的渠道数 | `error`/`stopped` —— 不持连接 |
 * | `terminals` | 未退出的终端会话数（pty 还活着） | 已退出、等回收的 |
 * | `sshSessions` | ready / connecting / reconnecting 的连接数 | `failed` |
 * | `mcpServers` | connected / connecting 的 server 数 | `disconnected` / `error` |
 * | `extensions` | 加载成功的 Cordis 扩展数 | 加载失败（`error` 非空）的 |
 *
 * 口径的总原则跟 T-191 对渠道那条裁定完全一致：**只保护「持有活物」的**，
 * 不保护「启动失败」的 —— 否则一个配错凭证的东西能让 sidecar 永不回收。
 */

import { countActiveExtensions } from '../../host/extensions/extension-runtime-query'
import { countActiveMcpServers } from '../../host/mcp/mcp-runtime'
import { countActiveSshConnections } from '../../host/ssh/connection-pool'
import { countActiveTerminalSessions } from '../../host/terminal/terminal-handlers'
import { manager, readChannelPlugins } from './context.mjs'

/**
 * 该渠道是否 `running`。
 *
 * `manager.getStatus` 回的取值只有 `running | stopped | error`
 * （`channel-manager.ts`），这里只认 `running` —— 与壳侧原来的
 * `channels_have_running` 逐字同义，不要在两处各写一套判断。
 */
function isChannelRunning(status) {
  return status === 'running'
}

export const activityHandlers = {
  /**
   * 运行时自述：五个域的活跃计数。诊断用 + 空闲回收判据用。
   *
   * 任何一项失败都不该让整条崩掉：回收判据拿不到数会退回"按空闲处理"，
   * 那等于又回到 T-380 要修的病。所以每个域独立取值、失败即 0，
   * 并在 stderr 留一句，免得静默难看。
   */
  async 'sidecar/activity'() {
    const channels = await (async () => {
      try {
        const plugins = await readChannelPlugins()
        return plugins.filter((p) => isChannelRunning(manager.getStatus(p.id))).length
      } catch (error) {
        process.stderr.write(`[sidecar/activity] 渠道计数失败: ${error?.message ?? error}\n`)
        return 0
      }
    })()

    return {
      channels,
      terminals: countActiveTerminalSessions(),
      sshSessions: countActiveSshConnections(),
      mcpServers: countActiveMcpServers(),
      extensions: countActiveExtensions()
    }
  }
}
