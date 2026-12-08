import { create } from 'zustand'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { resolveShellExecutable } from '@renderer/stores/settings-store-types'
import { getRuntimePwshExe, refreshRuntimePwsh } from '@renderer/lib/runtime/pwsh-runtime'
import { useUIStore } from '@renderer/stores/ui-store'
import {
  countTabsForSession,
  removeTabAndPickActive,
  shouldCloseTabsOnExit,
  upsertTab,
  type TerminalTabKind
} from '@renderer/stores/terminal-tab-lifecycle'

// ─── Types ───

// 判据（哪些 tab 退出即关、删 tab 后选谁、某会话还剩几个 tab）在零依赖模块里，
// renderer 与回归套件跑同一份代码。对外导入路径不变。
export type { TerminalTabKind }

export interface TerminalTab {
  id: string
  kind: TerminalTabKind
  title: string
  shell: string
  cwd: string
  status: 'running' | 'exited' | 'error'
  exitCode?: number
  /**
   * T-359：PTY 已经死了，但 `terminal:exit` 事件没到（换壳、强杀、事件丢失）。
   * 和 `status` 分开记：`status` 只反映「host 明确告诉过我们退出码」，
   * `dead` 反映「我们确实往死管道里写过」。渲染层据此把图标变红，不再弹提示。
   */
  dead?: boolean
  createdAt: number
  /** Project this tab belongs to */
  projectId?: string | null
  /** Session this tab belongs to (agent tabs are per-session) */
  sessionId?: string | null
  /** For ssh-agent tabs: the connection name for display */
  connectionName?: string
}

interface TerminalStore {
  tabs: TerminalTab[]
  activeTabId: string | null
  _initialized: boolean

  init: () => void
  createTab: (cwd?: string, projectId?: string | null, titleOverride?: string, sessionId?: string | null) => Promise<string | null>
  closeTab: (id: string) => Promise<void>
  setActiveTab: (id: string | null) => void

  /**
   * T-359：写进死管道后把该 tab 标成「已终止」。幂等，不改 `status` ——
   * 改 `status` 会让底部停靠栏把 xterm 换成占位符，用户就看不到死之前的输出了。
   */
  markTabDead: (id: string) => void

  /**
   * T-378 刀 1：sidecar 断了 ⇒ 它名下的 pty 全部已经没了。
   *
   * `terminal:exit` 是 sidecar 自己在 pty 关闭时发的，**进程被杀就没人补发** ——
   * 原来只能靠用户敲键盘触发一次失败的 input 才变红，不敲就永远绿着。
   * sidecar 断开的信号是壳亲口告诉我们的，比「敲一下试试」可靠得多。
   */
  markAllDead: () => void

  /**
   * T-378 刀 2：sidecar 重连后与 host 对一次账。
   *
   * 会话真身只在 sidecar 内存（`terminal-handlers.ts` 的 `terminalSessions`），
   * 换了一条命之后 host 只认识自己新建的那些。对不上的一律标死；
   * `local-agent` 按 S-154 直接关（与 `_onExit` 同一套判据）。
   */
  reconcileWithHost: () => Promise<void>

  /** Create or reuse an SSH agent observation tab for a session */
  ensureSshAgentTab: (sessionId: string, projectId?: string | null, connectionName?: string) => void
  /** Check if an agent tab exists for a session */
  hasSshAgentTabForSession: (sessionId: string) => boolean

  _onCreated: (event: {
    id?: string
    title?: string
    shell?: string
    cwd?: string
    createdAt?: number
    exitCode?: number
    sessionId?: string
    projectId?: string
  }) => void
  _onOutput: (event: { id?: string; data?: string; seq?: number }) => void
  _onExit: (event: { id?: string; exitCode?: number; signal?: number }) => void
}

// ─── Store ───

export const useTerminalStore = create<TerminalStore>((set, get) => ({
  tabs: [],
  activeTabId: null,
  _initialized: false,

  init: () => {
    if (get()._initialized) return
    set({ _initialized: true })

    // Listen for terminal exit to update tab status
    ipcClient.on(IPC.TERMINAL_EXIT, (payload) => {
      const event = payload as { id?: string; exitCode?: number; signal?: number }
      get()._onExit(event)
    })

    // Listen for terminals created outside this window's own createTab call — the agent's Terminal
    // tool starts processes through the Main process, and Main announces each one here.
    ipcClient.on(IPC.TERMINAL_CREATED, (payload) => {
      get()._onCreated(payload as Parameters<TerminalStore['_onCreated']>[0])
    })

    // T-587：agent 调了 `terminal/show` —— 用户说「我想看看」时的显式「把面板抬起来」。
    // 这条**只开面板**，不新建、不改状态：要不要看由用户那句话决定。
    ipcClient.on(IPC.TERMINAL_SHOW, (payload) => {
      const event = payload as { terminalId?: string; sessionId?: string }
      const sessionId = event.sessionId || useChatStore.getState().activeSessionId
      if (!sessionId) return
      if (event.terminalId && get().tabs.some((tab) => tab.id === event.terminalId)) {
        set({ activeTabId: event.terminalId })
      }
      useUIStore.getState().setBottomTerminalDockOpen(sessionId, true)
    })

    // Listen for SSH exec output — ensure a single agent tab per session
    ipcClient.on(IPC.SSH_EXEC_OUTPUT, (payload) => {
      const event = payload as { execId?: string; stream?: string; data?: string }
      if (!event.execId) return

      // Look up the active session and project
      const chatState = useChatStore.getState()
      const sessionId = chatState.activeSessionId
      if (!sessionId) return

      // Create a tab for this session if one doesn't exist yet
      if (!get().hasSshAgentTabForSession(sessionId)) {
        const activeSession = chatState.sessions.find((s: any) => s.id === sessionId)
        const projectId = activeSession?.projectId ?? null
        const project = projectId
          ? chatState.projects.find((p: any) => p.id === projectId)
          : undefined
        get().ensureSshAgentTab(sessionId, projectId, project?.name)
      }
    })
  },

  createTab: async (cwd, projectId, titleOverride, sessionId) => {
    try {
      // 默认 shell 来自「设置 → 终端与 SSH」。选 'auto' 时解析为 undefined，
      // 由主进程走自己的候选链（PowerShell 优先，cmd 兜底）。
      //
      // T-544：优先用 `defaultShell` —— 设置页在选 pwsh 时已经把「验证到的那份解释器」
      // 写成绝对路径存放在这里。以前这里从 endpoint **再自己推一遍**，于是「设置页说装好了」
      // 与「终端起的是哪个」是两条链（老大 12-01 真机：验证通过，终端仍 5.1）。
      // 为空（auto）才回落到下面那条推导。
      const { shellExecutionEndpoint, customShellExecutable, defaultShell } = useSettingsStore.getState()
      const shell =
        defaultShell?.trim() ||
        resolveShellExecutable({
          endpoint: shellExecutionEndpoint,
          customShellExecutable,
          platform: window.electron?.process?.platform
        })

      // T-527 刀 4：选的是「pwsh」这个意图，真正可执行的是数据目录里那个（如果装了）。
      // 与 worker 侧注入同一口径（都读 current.json），不在这里另猜路径；
      // 没装就原样把 `pwsh.exe` 交出去，由终端自己报错/回落，而不是静默换成 5.1。
      const resolvedShell =
        shell && /(^|[\\/])pwsh(\.exe)?$/i.test(shell)
          ? (getRuntimePwshExe() ?? (await refreshRuntimePwsh(), getRuntimePwshExe()) ?? shell)
          : shell

      const result = (await ipcClient.invoke(IPC.TERMINAL_CREATE, {
        cwd,
        cols: 80,
        rows: 24,
        ...(resolvedShell ? { shell: resolvedShell } : {})
      })) as {
        id?: string
        shell?: string
        cwd?: string
        title?: string
        createdAt?: number
        error?: string
      }

      if (result.error || !result.id) {
        console.error('[terminal-store] Failed to create terminal:', result.error)
        return null
      }

      const tab: TerminalTab = {
        id: result.id,
        kind: 'local',
        title: titleOverride || result.title || result.shell || 'Terminal',
        shell: result.shell || 'shell',
        cwd: result.cwd || cwd || '~',
        status: 'running',
        createdAt: result.createdAt || Date.now(),
        projectId: projectId ?? null,
        sessionId: sessionId ?? null
      }

      // T-360：`terminal:created` 往往比这里的回包先到，`_onCreated` 已经按 local-agent
      // 加过一条同 id 的记录了。就地升级成用户要的 local，不再追加第二条 ——
      // 两条同 id 会让退出时那条「local-agent 退出即关」的判据连用户自己的 tab 一起删掉。
      set((state) => ({
        tabs: upsertTab(state.tabs, tab),
        activeTabId: tab.id
      }))

      return tab.id
    } catch (error) {
      console.error('[terminal-store] Error creating terminal:', error)
      return null
    }
  },

  closeTab: async (id) => {
    const tab = get().tabs.find((t) => t.id === id)

    // Only kill node-pty sessions for local tabs
    if (tab?.kind !== 'ssh-agent') {
      try {
        await ipcClient.invoke(IPC.TERMINAL_KILL, { id })
      } catch {
        // ignore
      }
    }

    set((state) => removeTabAndPickActive(state.tabs, id, state.activeTabId))
  },

  setActiveTab: (id) => set({ activeTabId: id }),

  markTabDead: (id) => {
    const tab = get().tabs.find((t) => t.id === id)
    if (!tab || tab.dead) return
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, dead: true } : t))
    }))
  },

  markAllDead: () => {
    // 只标 pty 类。`ssh-agent` 的内容来自 `SSH_EXEC_OUTPUT`（每次 exec 重新灌），
    // 不是一条会随着 sidecar 消失而「死掉」的会话；标死会让下一次 exec 的
    // 输出落在一个红着的 tab 上，反而误导。
    const targets = get().tabs.filter((tab) => tab.kind !== 'ssh-agent' && !tab.dead)
    if (targets.length === 0) return
    const ids = new Set(targets.map((tab) => tab.id))
    set((state) => ({
      tabs: state.tabs.map((tab) => (ids.has(tab.id) ? { ...tab, dead: true } : tab))
    }))
    console.warn(
      `[terminal-store] sidecar 断开，${ids.size} 个终端会话标记为已终止（pty 随 sidecar 一起没了）`
    )
  },

  reconcileWithHost: async () => {
    let liveIds: Set<string>
    try {
      const result = await ipcClient.invoke(IPC.TERMINAL_LIST)
      const records = Array.isArray(result) ? result : []
      liveIds = new Set(
        records
          .map((record) => (record as { id?: string } | null)?.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    } catch (error) {
      // 对账失败不能顺手把 tab 全标死 —— 那会把「问不到」当成「全死了」，
      // 用户会看到满屏红点却什么都还能用。宁可这一轮不做事。
      console.warn('[terminal-store] 与 host 对账失败，本轮跳过:', error)
      return
    }

    let tabs = get().tabs
    let activeTabId = get().activeTabId
    let markedDead = 0
    const closedTabs: TerminalTab[] = []

    for (const tab of get().tabs) {
      // ssh-agent 同上：不是 pty 会话，host 的 terminal:list 里本来就没有它。
      if (tab.kind === 'ssh-agent') continue
      if (liveIds.has(tab.id)) continue

      const sameId = tabs.filter((item) => item.id === tab.id)
      if (sameId.length === 0) continue

      if (shouldCloseTabsOnExit(sameId.map((item) => item.kind))) {
        const removed = removeTabAndPickActive(tabs, tab.id, activeTabId)
        tabs = removed.tabs
        activeTabId = removed.activeTabId
        closedTabs.push(tab)
        continue
      }

      if (!tab.dead) markedDead += 1
      tabs = tabs.map((item) => (item.id === tab.id ? { ...item, dead: true } : item))
    }

    if (closedTabs.length === 0 && markedDead === 0) return
    set({ tabs, activeTabId })

    // 和 `_onExit` 同一条约束：某会话的最后一个 tab 被对账关掉时，停靠栏一并收起，
    // 否则空停靠栏会自己新建一个终端，用户看到「死 tab 消失 → 冒出个空白终端」。
    // 只处理**被关 tab 所属的会话**，不要扫全部会话 —— 那会顺手收掉用户刚打开的停靠栏。
    if (closedTabs.length > 0) {
      const ui = useUIStore.getState()
      const affected = new Set(
        closedTabs
          .map((tab) => tab.sessionId)
          .filter((sessionId): sessionId is string => typeof sessionId === 'string')
      )
      for (const sessionId of affected) {
        if (!ui.isBottomTerminalDockOpen(sessionId)) continue
        if (countTabsForSession(tabs, sessionId) === 0) {
          ui.setBottomTerminalDockOpen(sessionId, false)
        }
      }
    }

    console.warn(
      `[terminal-store] sidecar 重连后对账：host 有 ${liveIds.size} 个会话，` +
        `标死 ${markedDead} 个、关闭 ${closedTabs.length} 个`
    )
  },

  ensureSshAgentTab: (sessionId, projectId, connectionName) => {
    // Reuse existing tab for this session
    const existing = get().tabs.find(
      (t) => t.kind === 'ssh-agent' && t.sessionId === sessionId
    )
    if (existing) {
      set({ activeTabId: existing.id })
      return
    }

    const tab: TerminalTab = {
      id: `ssh-agent-${sessionId}`,
      kind: 'ssh-agent',
      title: connectionName ? `Agent: ${connectionName}` : 'Agent SSH',
      shell: 'ssh',
      cwd: '~',
      status: 'running',
      createdAt: Date.now(),
      connectionName,
      projectId: projectId ?? null,
      sessionId
    }

    set((state) => ({
      tabs: [...state.tabs, tab],
      activeTabId: tab.id
    }))

    // Do NOT auto-open the bottom terminal dock.
    // The tab is created and the AgentSshTerminal component is mounted
    // (the dock stays hidden via CSS 'hidden' which keeps the component alive).
    // Output continues to stream into the xterm buffer; when the user
    // manually opens the dock, all accumulated output is visible.
  },

  hasSshAgentTabForSession: (sessionId) => {
    return get().tabs.some(
      (t) => t.kind === 'ssh-agent' && t.sessionId === sessionId
    )
  },

  _onCreated: (event) => {
    const id = event.id
    if (!id) return

    // Already known — this window created it, or an earlier event raced with the invoke reply.
    if (get().tabs.some((tab) => tab.id === id)) return

    const tab: TerminalTab = {
      id,
      kind: 'local-agent',
      title: event.title || 'Agent',
      shell: event.shell || 'shell',
      cwd: event.cwd || '~',
      status: event.exitCode === undefined ? 'running' : event.exitCode === 0 ? 'exited' : 'error',
      createdAt: event.createdAt || Date.now(),
      projectId: event.projectId ?? null,
      sessionId: event.sessionId ?? null,
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {})
    }

    set((state) => ({ tabs: [...state.tabs, tab] }))

    // T-587：**不再自动拉起底部 dock**。以前这里会给当前会话 `setBottomTerminalDockOpen(true)`，
    // 代价是 agent 每跑一条命令就抢一次注意力（长任务 build / test 尤其明显）。
    // 「可监督」不应该实现成「强制弹窗」：tab 照建、输出照进 buffer，用户想看时自己开，
    // 或让 agent 调 `terminal/show`（行动由用户一句「我想看看」触发）。
    //
    // 保留的只有「同会话才切 activeTab」—— 面板若本来开着，新 tab 应该在最前；
    // 会话不同就不切，否则会把用户正在看的那个会话的 tab 换掉。
    const sessionId = event.sessionId
    if (!sessionId) return
    if (useChatStore.getState().activeSessionId !== sessionId) return
    set({ activeTabId: id })
  },

  _onOutput: (_event) => {},

  _onExit: (event) => {
    const id = event.id
    if (!id) return

    const exitedTabs = get().tabs.filter((tab) => tab.id === id)

    // agent 的常驻终端一死，那个选项卡就没有存在意义了 —— 留着只会越堆越多的死 tab（S-154）。
    // 用户自己开的 `local`、SSH 观察窗 `ssh-agent` 不进这条路：那两类的输出用户可能还要看。
    //
    // T-360：判据按**这个 id 名下所有记录**算。原来用 `find` 只看第一条，一旦同 id 出现
    // `local-agent` + `local` 两条（`_onCreated` 与 `createTab` 抢着加），拿第一条去判生死，
    // 就会把用户自己那条一起删掉。
    if (shouldCloseTabsOnExit(exitedTabs.map((tab) => tab.kind))) {
      const removed = removeTabAndPickActive(get().tabs, id, get().activeTabId)
      set(removed)

      // 摘掉某会话最后一个 tab 时顺手收起它的停靠栏：空停靠栏会自动新建一个终端
      // （BottomTerminalDock 的 `dockOpen && sessionTabs.length === 0` 分支），
      // 不收的话用户会看到「死 tab 消失 → 冒出个全新空白终端」。
      const sessionId = exitedTabs[0]?.sessionId
      if (sessionId && countTabsForSession(removed.tabs, sessionId) === 0) {
        const ui = useUIStore.getState()
        if (ui.isBottomTerminalDockOpen(sessionId)) {
          ui.setBottomTerminalDockOpen(sessionId, false)
        }
      }
      return
    }

    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === id
          ? {
              ...tab,
              status: event.exitCode === 0 ? 'exited' : 'error',
              exitCode: event.exitCode
            }
          : tab
      )
    }))
  }
}))
