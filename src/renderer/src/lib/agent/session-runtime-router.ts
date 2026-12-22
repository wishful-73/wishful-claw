import { useChatStore } from '@renderer/stores/chat-store'

/**
 * T-637（2026-12-14）：本文件原来是一个 487 行的「前台 / 后台会话分流 router」——
 * 一排 runtime 写入函数（更新消息、追加正文/思考增量、结束思考、追加工具调用与入参、
 * 追加内容块、新增消息、合并用量、刷写前台/后台待写），加一套 RAF 批处理队列与后台缓冲写入口。
 *
 * 这些导出在全仓（`src/**`，除构建产物）**零调用**：agent 运行时的写入走的是
 * `chat-store` 自己的 action，不经过这里。唯一活着的只有 `isSessionForeground`
 * （`lib/tools/ask-user-tool.ts:258`：后台会话的提问要转投 inbox，不弹窗）。
 *
 * 另一条被删掉的判据是显式可见集合（唯一的写入方零调用）⇒ 那个集合永远为空、
 * 原循环从来不会进。所以这里只剩「当前会话就是前台会话」这一条，不需要 50ms 缓存。
 */
export function isSessionForeground(sessionId: string): boolean {
  const { activeSessionId } = useChatStore.getState()
  return Boolean(activeSessionId) && activeSessionId === sessionId
}
