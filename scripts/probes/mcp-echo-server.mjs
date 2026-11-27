// 最小可用的 stdio MCP server，只为验证本仓 MCP 运行时链路。
//
// 不依赖任何 npm 包：手写 JSON-RPC over stdio，按 MCP 2024-11-05 规范应答
// initialize / tools/list / tools/call 三个最基本的方法。
//
// 用途：`mcp:connect` → `mcp:status` → `mcp:list-tools` → `mcp:call-tool`
// 全链路验证。之前用 `cmd /c echo` 试会得到 `-32000 Connection closed`，
// 那**恰好证明链路是通的**（真的起了进程、真的按协议握手了、对方不是 MCP server
// 就断开），但没法验到「工具能列出来、能调用」这一段。
//
// 跑法（由壳 sidecar 拉起，不需要手工执行）：
//   node mcp-echo-server.mjs

import { createInterface } from 'node:readline'

const send = (obj) => {
  // MCP stdio 传输：一行一个 JSON 对象，UTF-8，不许有额外换行。
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const TOOLS = [
  {
    name: 'echo',
    description: '原样返回传入的 text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text']
    }
  },
  {
    name: 'add',
    description: '两个数相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b']
    }
  }
]

const rl = createInterface({ input: process.stdin, terminal: false })

rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return

  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }

  const id = msg.id
  const method = msg.method

  // 通知（无 id）不需要回应
  const isNotification = id === undefined || id === null

  const reply = (result) => {
    if (!isNotification) send({ jsonrpc: '2.0', id, result })
  }
  const fail = (code, message) => {
    if (!isNotification) send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'probe-echo-server', version: '1.0.0' }
      })
      return

    case 'notifications/initialized':
      return

    case 'tools/list':
      reply({ tools: TOOLS })
      return

    case 'tools/call': {
      const name = msg.params?.name
      const args = msg.params?.arguments ?? {}
      if (name === 'echo') {
        reply({ content: [{ type: 'text', text: String(args.text ?? '') }] })
        return
      }
      if (name === 'add') {
        const sum = Number(args.a ?? 0) + Number(args.b ?? 0)
        reply({ content: [{ type: 'text', text: String(sum) }] })
        return
      }
      fail(-32602, `Unknown tool: ${name}`)
      return
    }

    case 'ping':
      reply({})
      return

    default:
      // 未知方法按 JSON-RPC 规范回 method not found；通知类直接忽略
      if (!isNotification) fail(-32601, `Method not found: ${method}`)
      return
  }
})

// stdin 关闭就退出，避免壳退出后留孤儿进程
rl.on('close', () => process.exit(0))
