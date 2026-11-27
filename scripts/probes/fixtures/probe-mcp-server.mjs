/**
 * 最小 MCP stdio server —— 只给 `scripts/probes/mcp-live.mjs` 做真连接验收用。
 *
 * 只注册两个工具：`echo`（回显，前缀 `__probe_echo__`）和 `add`（两数相加）。
 * 判据就一条：`mcp:call-tool` 回来的是这里拼的字符串 ⇒ 整个 stdio 链路真的通了。
 *
 * ## 为什么要 file:// 绝对路径 import
 *
 * 本文件被**壳 spawn 的 sidecar 再 spawn 出来的子进程**执行，cwd 不确定，
 * 裸模块名解析不到项目的 `node_modules`。所以从 `import.meta.url` 上溯到项目根，
 * 拼绝对 file URL。
 */

import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..', '..')
const toUrl = (rel) => pathToFileURL(path.join(root, rel)).href

const { McpServer } = await import(toUrl('node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js'))
const { StdioServerTransport } = await import(
  toUrl('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
)
const { z } = await import(toUrl('node_modules/zod/index.js'))

const server = new McpServer({ name: '__probe_mcp__', version: '0.0.1' })

server.registerTool(
  'echo',
  {
    description: '原样回显，前缀 __probe_echo__',
    inputSchema: { text: z.string() }
  },
  async ({ text }) => ({ content: [{ type: 'text', text: `__probe_echo__:${text}` }] })
)

server.registerTool(
  'add',
  {
    description: '两数相加',
    inputSchema: { a: z.number(), b: z.number() }
  },
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] })
)

await server.connect(new StdioServerTransport())
