/**
 * T-626-107：`conversation` 服务 —— 发送 / 队列操作 / 取消 / 加载更早。
 *
 * 上游 `packages/client/ui-conversation/src/client/service.ts` 的 `ConversationController`
 * （`super(ctx,'conversation')`）：`send(text)` / `updateQueue(itemId, action)` / `cancel()` /
 * `loadOlder()`。我们把每个动作**原样转给壳**，壳做不到的（队列编辑、移动）**抛明确错误**，
 * 不假装成功：
 *
 * | 上游成员 | 我们 | 说明 |
 * |---|---|---|
 * | `send(text)` | ✅ 转发宿主发消息 | 宿主返回 `Promise<void>` |
 * | `cancel()` | ✅ 转发宿主停当前一轮 | |
 * | `loadOlder()` | ✅ 转发宿主加载更早历史 | |
 * | `updateQueue(itemId, action)` | 只支持 `{ kind: 'remove' }` | 壳的排队消息只有「撤销」；`edit` / 其它 `kind` 抛「壳不支持」 |
 *
 * 另有 `uiConversation`（T-394 刀 D 的会说话 stub）是**另一个**名字，别混：
 * `conversation` 是这里的真服务，`uiConversation` 保持原样。
 */

export interface DshQueueAction {
  readonly kind: string
  readonly [key: string]: unknown
}

export interface DshUiConversationInput {
  send(text: string): Promise<void>
  cancel(): Promise<void> | void
  loadOlder(): Promise<void> | void
  /** 撤销一条排队消息；壳找不到/撤不了返回 false。 */
  removeQueued(itemId: string): boolean
}

export interface DshUiConversationService {
  send(text: string): Promise<void>
  updateQueue(itemId: string, action: DshQueueAction): void
  cancel(): void
  loadOlder(): Promise<void>
  dispose(): void
}

export function createDshUiConversationService(
  input: DshUiConversationInput
): DshUiConversationService {
  let disposed = false
  const requireOpen = (): void => {
    if (disposed) throw new Error('conversation 服务已释放')
  }

  return {
    async send(text: string): Promise<void> {
      requireOpen()
      if (typeof text !== 'string') throw new Error('conversation.send: text 需要字符串')
      await input.send(text)
    },

    updateQueue(itemId: string, action: DshQueueAction): void {
      requireOpen()
      if (action?.kind !== 'remove') {
        throw new Error(
          `conversation.updateQueue: 壳的队列只支持 remove，不支持 "${String(action?.kind)}"`
        )
      }
      if (!input.removeQueued(itemId)) {
        throw new Error(`conversation.updateQueue: 队列里没有这条待发消息（${itemId}）`)
      }
    },

    cancel(): void {
      requireOpen()
      void Promise.resolve(input.cancel()).catch((error: unknown) => {
        console.warn('[conversation] cancel 失败:', error)
      })
    },

    async loadOlder(): Promise<void> {
      requireOpen()
      await input.loadOlder()
    },

    dispose(): void {
      disposed = true
    }
  }
}
