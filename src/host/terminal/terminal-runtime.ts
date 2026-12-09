/**
 * 终端域的处理函数表（T-182）。
 *
 * ## 为什么叫「运行时」而不叫「handlers」
 *
 * 和 `mcp-runtime.ts` / `ssh-runtime.ts` 同一个命名：这一层负责把旧实现的处理函数
 * 收成一张**斜杠键**的表交给 `sidecar/runtime.mjs`，本身不含业务逻辑。
 *
 * ## 两条通道前缀，一张表
 *
 * | 方向 | 前缀 | 谁发起 | 落点 |
 * |---|---|---|---|
 * | 正向 | `terminal:*` | 渲染层（终端 dock / 设置） | `terminal-handlers.ts` |
 * | 反向 | `terminal:start` / `read` / `stop` | worker 里的 agent `Terminal` 工具 | `terminal-reverse-handler.ts` |
 *
 * 两者**互不冲突**：正向是 `create` / `input` / `resize` / `kill` / `get` / `list`，
 * 反向是 `start` / `read` / `stop`，没有一个同名。所以可以塞进同一张表，
 * 壳侧只需要 `terminal:` 前缀一条转发规则。
 *
 * 注意反向那三条**同时**能被渲染层调到（`terminal:start` 走的正向路由也会命中）——
 * 那正是旧实现的行为：`reverse-handlers/index.ts:69-71` 把它们登记在反向表里，
 * 但 `terminal-handlers.ts` 的正向表里没有这三个名字，渲染层调用会得到「未知通道」。
 * 本仓合并成一张表后，渲染层误调 `terminal:start` 会**成功**而不是报错。
 * 这属于放宽，不会误导任何人（真正的 agent 路径仍然能拿到正确结果）。
 */

import { registerTerminalHandlers } from './terminal-handlers'
import {
  handleTerminalRead,
  handleTerminalShow,
  handleTerminalStart,
  handleTerminalStop
} from './terminal-reverse-handler'

/** 冒号键的完整表 —— 与旧实现的通道名逐字一致。 */
const colonHandlers: Record<string, (params: unknown) => Promise<unknown>> = {
  ...registerTerminalHandlers(),
  'terminal:start': (params) => handleTerminalStart(params as Record<string, unknown>),
  'terminal:read': (params) => handleTerminalRead(params as Record<string, unknown>),
  'terminal:stop': (params) => handleTerminalStop(params as Record<string, unknown>),
  // T-587：显式「把面板显示出来」。只发事件，不碰进程。
  'terminal:show': (params) => handleTerminalShow(params as Record<string, unknown>)
}

/**
 * `sidecar/runtime.mjs` 用的表：`domain/action` 形式的斜杠键。
 *
 * 与 MCP / SSH 两条域的做法一致：冒号换斜杠，其余不动。两边各写一套映射迟早会漂，
 * 所以只在这里转一次。
 */
export const terminalHandlers: Record<string, (params: unknown) => Promise<unknown>> =
  Object.fromEntries(
    Object.entries(colonHandlers).map(([name, handler]) => [name.replace(/:/g, '/'), handler])
  )
