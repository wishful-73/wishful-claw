/**
 * T-626：dsh 插件宿主装配（原来长在 App.tsx 里，500 行门禁拆分搬出来）。
 *
 * 把「宿主能给 dsh 插件提供什么」一次性注入：
 * - `provideDshSessions`（T-393 刀 3）：会话列表从哪读；
 * - `provideDshProjections`（T-394 刀 B）：`resumeButton` 会话投影；
 * - `provideDshChatSnapshot`（T-626）：`useChat` 快照源（runningCalls + timeline.turns）；
 * - `installDshRemoteHandlers`（T-394 刀 C）：`resumeButton/resume` 远程 handler。
 *
 * 调用点必须在应用模块顶层（`installDshHostWiring()` 在 App.tsx 顶层执行），
 * 因为插件的座位会在**首屏**就挂上来，晚一步注入就是「插件判自己缺服务」再也不会重判。
 */

import { toast } from 'sonner'
import { useAgentStore } from '@renderer/stores/agent-store'
import { useChatStore, type ChatMessage } from '@renderer/stores/chat-store'
import { useUIStore } from '@renderer/stores/ui-store'
import type { NavItem } from '@renderer/stores/ui-types'
import {
  installDshRemoteHandlers,
  provideDshHostServiceInputs,
  provideDshSessions
} from '@renderer/lib/plugins/dsh-client-runtime'
import { provideDshProjections } from '@renderer/lib/plugins/dsh-projections'
import {
  provideDshChatSnapshot,
  type DshChatSnapshot,
  type DshRunningToolCall
} from '@renderer/lib/plugins/dsh-chat-snapshot'
import {
  assembleDshConversation,
  EMPTY_DSH_CONVERSATION_ASSEMBLY,
  type DshAssemblerMessage,
  type DshConversationAssembly
} from '@renderer/lib/plugins/dsh-conversation-assembler'
import {
  dshConversationDefinitionVersion,
  subscribeDshConversationDefinitions
} from '@renderer/lib/plugins/dsh-conversation-events'
import type { ToolCallState } from '@renderer/lib/agent/types'

/** 壳的导航 rail 面板 id（与 `NavItem` 同步；`selectPanel` 只认这些）。 */
const DSH_KNOWN_NAV_ITEMS: ReadonlySet<string> = new Set<NavItem>([
  'chat',
  'channels',
  'resources',
  'skills',
  'souls',
  'sync',
  'translate',
  'tasks'
])

/** T-626-107：`use-chat-actions` 只能动态引（见 `resumeButton/resume` 注释）。 */
let chatActions: typeof import('@renderer/hooks/use-chat-actions') | null = null

async function loadChatActions(): Promise<typeof import('@renderer/hooks/use-chat-actions')> {
  if (chatActions === null) chatActions = await import('@renderer/hooks/use-chat-actions')
  return chatActions
}

/**
 * 当前会话的消息（聊天 store 把消息挂在 session 上，不是 store 顶层）。
 *
 * 投影和 resume 都要用它，所以抽一个局部函数 —— 两处各写一遍就会有一天不一样。
 */
function activeSessionMessages(): readonly ChatMessage[] {
  const state = useChatStore.getState()
  const session = state.sessions.find((item) => item.id === state.activeSessionId)
  return session?.messages ?? []
}

/**
 * T-626：dsh 座位标准 prop `useChat` 的快照源（`conversation.input.dock` 等插件组件直接读它）。
 *
 * 填的两块：
 *
 * - `legacy.runningCalls`：当前会话在跑的工具调用；
 * - `timeline.turns`（T-626-77）：`uiConversation.events` 登记的定义折叠当前会话消息的回合状态
 *   （dsh-cheso-design 的提问时间线 / 产物卡读它）。
 *
 * 快照按「pending 数组身份 + 折叠结果身份」缓存 —— 流式帧不改它们时引用不变，不会把插件刷爆。
 */
function dshRunningCallsFromPending(pending: readonly ToolCallState[]): DshRunningToolCall[] {
  const calls: DshRunningToolCall[] = []
  for (const call of pending) {
    if (call.status === 'completed' || call.status === 'error' || call.status === 'canceled') continue
    calls.push({
      callId: call.id,
      name: call.name,
      phase: call.status === 'streaming' ? 'preparing' : 'start',
      argsRaw: JSON.stringify(call.input ?? {}),
      subCalls: []
    })
  }
  return calls
}

let dshAssemblyCache: {
  messages: readonly ChatMessage[]
  sessionId: string | null
  isRunning: boolean
  version: number
  value: DshConversationAssembly
} | null = null

function readDshConversationAssembly(): DshConversationAssembly {
  const chat = useChatStore.getState()
  const sessionId = chat.activeSessionId
  const messages = activeSessionMessages()
  const status = sessionId
    ? (useAgentStore.getState().runningSessions[sessionId] ?? null)
    : null
  const isRunning =
    Boolean(sessionId && chat.streamingMessages[sessionId]) ||
    status === 'running' ||
    status === 'retrying'
  const version = dshConversationDefinitionVersion()
  const cache = dshAssemblyCache
  if (
    cache !== null &&
    cache.messages === messages &&
    cache.sessionId === sessionId &&
    cache.isRunning === isRunning &&
    cache.version === version
  ) {
    return cache.value
  }
  const value =
    messages.length === 0
      ? EMPTY_DSH_CONVERSATION_ASSEMBLY
      : assembleDshConversation({
          sessionId,
          messages: messages as unknown as readonly DshAssemblerMessage[],
          isRunning
        })
  dshAssemblyCache = { messages, sessionId, isRunning, version, value }
  return value
}

let dshChatSnapshotCache: {
  pending: readonly ToolCallState[]
  assembly: DshConversationAssembly
  value: DshChatSnapshot
} | null = null

/** 一次性装配所有 dsh 宿主注入（应用模块顶层调用一次）。 */
export function installDshHostWiring(): void {
  /**
   * T-393 刀 3：把「会话列表从哪读」交给 dsh 插件服务层。
   *
   * 注入的是 thin bridge —— 服务层自己去防抖（按签名去重），不把 store 引进来。
   */
  provideDshSessions({
    read: () => {
      const state = useChatStore.getState()
      return { sessions: state.sessions, activeSessionId: state.activeSessionId }
    },
    subscribe: (listener) => useChatStore.subscribe(listener)
  })

  /**
   * T-626-101..107：服务面的宿主输入（见 `dsh-client-runtime.ts` 的 `DshHostServiceInputs`）。
   *
   * 口令：壳真能做到的就转过去，做不到的就抛/不注入（不编假服务）。
   * - `uiSession`：`useChatStore` 的活动会话 + 列表；
   * - `uiWorkspace`：开会话 → `setActiveSession`，新会话 → `createSession`；**没有归档**（`archiveSession` 返回 false，调用方会收到明确报错）；
   * - `layout`：`ui-store` 的左侧栏 / 右侧面板 / 导航 rail（`activeNavItem` 当 `activePanelId`）；
   * - `contextMenus`：`notify` 接 sonner toast；
   * - `conversation`：`send` 走排队+派发（与 `resumeButton/resume` 同一条真路），`cancel` → `stopSessionStreaming`，
   *   队列只能撤（`removePendingSessionMessage`）；`loadOlder` 壳没有全局入口，恒抛。
   *   `use-chat-actions` 只能动态引（见下文 resume 注释），还没加载到时队列操作先报 false。
   */
  provideDshHostServiceInputs({
    uiSession: {
      readActiveSessionId: () => useChatStore.getState().activeSessionId ?? null,
      subscribeSessions: (listener) => useChatStore.subscribe(listener)
    },
    uiWorkspace: {
      readActiveSessionId: () => useChatStore.getState().activeSessionId ?? null,
      subscribe: (listener) => useChatStore.subscribe(listener),
      openSession: (sessionId) => {
        void useChatStore
          .getState()
          .setActiveSession(sessionId)
          .catch((error: unknown) => {
            console.warn('[dsh-ui-workspace] openSession 失败:', error)
          })
      },
      startSession: () => {
        useChatStore.getState().createSession(useUIStore.getState().mode, null)
      },
      archiveSession: () => false
    },
    layout: {
      readPanelInfo: () => ({ activePanelId: useUIStore.getState().activeNavItem }),
      readSidebarCollapsed: () => !useUIStore.getState().leftSidebarOpen,
      readRightbar: () => {
        const state = useUIStore.getState()
        return {
          trackId: state.rightPanelOpen ? state.rightPanelTab : null,
          fullscreen: false
        }
      },
      subscribe: (listener) => useUIStore.subscribe(listener),
      selectPanel: (panelId) => {
        if (panelId === null) {
          useUIStore.getState().setActiveNavItem('chat')
          return
        }
        if (!DSH_KNOWN_NAV_ITEMS.has(panelId)) {
          console.warn(`[dsh-ui-layout] selectPanel: 壳没有面板 "${panelId}"（忽略）`)
          return
        }
        useUIStore.getState().setActiveNavItem(panelId as NavItem)
      },
      toggleSidebar: (force) => {
        const state = useUIStore.getState()
        if (force === undefined) state.toggleLeftSidebar()
        else state.setLeftSidebarOpen(force)
      },
      openRightbar: (trackId, fullscreen) => {
        if (fullscreen === true) {
          console.warn('[dsh-ui-layout] openRightbar(fullscreen)：壳右栏没有全屏形态，按普通打开')
        }
        const state = useUIStore.getState()
        state.setRightPanelTab(trackId)
        state.setRightPanelOpen(true)
      },
      closeRightbar: () => useUIStore.getState().setRightPanelOpen(false)
    },
    contextMenus: {
      notify: (text, success) => {
        if (success) toast.success(text)
        else toast.error(text)
      }
    },
    conversation: {
      send: async (text) => {
        const sessionId = useChatStore.getState().activeSessionId
        if (!sessionId) throw new Error('conversation.send: 当前没有活动会话')
        const actions = await loadChatActions()
        actions.enqueuePendingSessionMessage({ text }, sessionId)
        const outcome = await actions.dispatchQueuedMessageWithReplay(sessionId)
        if (outcome !== 'dispatched') {
          throw new Error(`conversation.send: 消息没发出去（${outcome}）`)
        }
      },
      cancel: () => {
        const sessionId = useChatStore.getState().activeSessionId
        if (!sessionId) return
        void loadChatActions().then((actions) => actions.stopSessionStreaming(sessionId))
      },
      loadOlder: async () => {
        throw new Error('conversation.loadOlder: 壳没有全局的「加载更早历史」入口（只在消息列表里）')
      },
      removeQueued: (itemId) => {
        const sessionId = useChatStore.getState().activeSessionId
        if (!sessionId || chatActions === null) return false
        return chatActions.removePendingSessionMessage(sessionId, itemId)
      }
    }
  })

  /**
   * T-394 刀 B：`resumeButton` 会话投影 —— dsh 里「上一轮被中断」在我们这的真身。
   *
   * dsh 的 host 半把「这一轮怎么结束的」折成 `{ pending: { kind } }` 给插件看；
   * 我们同样有这个事实（worker 的 `loop_end`），只是名字不同，所以这里只做一层如实映射：
   *
   * - `user_cancelled` → `aborted`（用户按了停止）
   * - `aborted` → `interrupted`（链路自己断的）
   * - `error` → `error`
   *
   * 其他结束原因（`completed` / `max_iterations`）**不给投影**：那一轮没有可续的东西，
   * 编一个出来就是骗插件把按钮亮着。
   *
   * ## 为什么读 `lastRunEnds` 而不是 `message.meta.runEnd`
   *
   * `loop_end` 那一侧写的是 `session.messages.find(m => m.id === envelope.runId)`；真机上
   * 常常碰不到那条消息（runId 与落进 store 的 id 对不上），runEnd 就静默丢了，于是投影
   * 永远空、按钮永远 `data-visible="false"`。`lastRunEnds` 按会话盖一笔，与消息命中无关。
   */
  provideDshProjections({
    read: () => {
      const state = useChatStore.getState()
      const sessionId = state.activeSessionId
      if (!sessionId) return {}
      // 这一轮还在跑就没有「可续的东西」—— 也遮住上一次的旧戳。
      if (state.streamingMessages[sessionId]) return {}
      const reason = state.lastRunEnds[sessionId]?.reason
      if (reason === 'user_cancelled') return { resumeButton: { pending: { kind: 'aborted' } } }
      if (reason === 'aborted') return { resumeButton: { pending: { kind: 'interrupted' } } }
      if (reason === 'error') return { resumeButton: { pending: { kind: 'error' } } }
      return {}
    },
    subscribe: (listener) => useChatStore.subscribe(listener)
  })

  provideDshChatSnapshot({
    read: () => {
      const pending = useAgentStore.getState().pendingToolCalls
      const assembly = readDshConversationAssembly()
      const cache = dshChatSnapshotCache
      if (cache !== null && cache.pending === pending && cache.assembly === assembly) {
        return cache.value
      }
      const value: DshChatSnapshot = {
        timeline: { turns: assembly.turns },
        legacy: { runningCalls: dshRunningCallsFromPending(pending) }
      }
      dshChatSnapshotCache = { pending, assembly, value }
      return value
    },
    readChatNodes: () => readDshConversationAssembly().nodesByMessage,
    subscribe: (listener) => {
      const offAgent = useAgentStore.subscribe(listener)
      const offChat = useChatStore.subscribe(listener)
      const offDefinitions = subscribeDshConversationDefinitions(listener)
      return () => {
        offAgent()
        offChat()
        offDefinitions()
      }
    }
  })

  /**
   * T-394 刀 C：第一个真实宿主能力 `resumeButton/resume` —— 成对插件靠它验完整链路。
   *
   * ## 语义差异（写下来，别当一样）
   *
   * dsh 的 resume 是「让被中止的**同一轮**继续跑」（host 半说话）。我们做不到 ——
   * 那一轮的 agent loop 已经结束了，壳里也没有可续的 loop 句柄。我们能做到的是
   * **把上一句再发一遍**（新建一轮），聊天里会多一条「继续」。它看得见，不是静静续上的。
   *
   * 所以这个 handler 只保证一件事：点了真会有东西发生，不行就报错。
   *
   * ## 刀 F：为什么点了没反应（而不是没报错）
   *
   * 以前这里调 `dispatchNextQueuedMessageForSession`：它返回 `true` 只是「已受理排期」，
   * 真正的出队发生在 50ms 定时器里。而「停止一轮」会连着送来两个收尾事件，把刚解冻的队列
   * 又冻回去 —— 于是排期落空、handler 已经返回成功、界面上什么也没有。
   *
   * `dispatchQueuedMessageWithReplay` 就是 S-202 为这个竞态写的（重放几次盖过收尾事件），
   * 这里改用它，并把结果翻成**看得见的回执**：成了就 toast，没成就抛，插件/用户都能看见。
   */
  installDshRemoteHandlers({
    'resumeButton/resume': async ([sessionId]) => {
      const target =
        typeof sessionId === 'string' && sessionId.trim()
          ? sessionId.trim()
          : useChatStore.getState().activeSessionId
      if (!target) throw new Error('resume 需要一个会话 id，插件没给、当前也没选中会话')

      // 动态 import：这层跑在应用模块顶层，静态引 use-chat-actions 会把聊天图的初始化提前。
      const { enqueuePendingSessionMessage, dispatchQueuedMessageWithReplay } = await import(
        '@renderer/hooks/use-chat-actions'
      )
      enqueuePendingSessionMessage({ text: '继续', sessionId: target }, target)
      const outcome = await dispatchQueuedMessageWithReplay(target)
      if (outcome !== 'dispatched') {
        toast.error(
          outcome === 'paused'
            ? '继续没发出去：这一轮的收尾把队列冻住了（再点一次通常就好了）'
            : '继续没发出去：这一轮还在跑，或者还没有可用的模型'
        )
        throw new Error(
          outcome === 'paused'
            ? '待派发的「继续」被收尾事件冻住了，重放额度用完'
            : '这一轮还在跑，或者还没有可用的模型'
        )
      }
      // 回执：dsh 的 resume 是静静续上，我们是真的多一轮，那就说清楚。
      toast.success('继续：已把上一句接着往下发')

      const messages = activeSessionMessages()
      const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
      return {
        // 插件把 `resumedTurn` 当「继续到了第几轮」展示；我们给上一轮的实际轮数（不知道就是 1）。
        resumedTurn: lastAssistant?.meta?.runEnd?.iterations ?? 1,
        kind: 'continue'
      }
    }
  })
}
