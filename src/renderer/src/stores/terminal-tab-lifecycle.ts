// S-154 — 终端选项卡的生命周期判据。
//
// 背景：agent 通过 Terminal 工具起的终端，PTY 一死（工具 `stop` → `pty.kill()` → `terminal:exit`），
// 渲染端只把 tab 的 `status` 改成 `exited` / `error`，**tab 本身留着** —— 跑几轮下来，用户看到的
// 就是一排点了没反应的死选项卡。
//
// 判据抽成零依赖纯函数：renderer 与回归套件跑同一份代码（同 scroll-collapse-gate 的做法），
// 也让「删 tab 之后选谁」只有一份实现（closeTab 与 _onExit 共用）。

export type TerminalTabKind = 'local' | 'local-agent' | 'ssh-agent'

/**
 * 进程退出后应当自动关闭的 tab 类型。
 *
 * 只收 `local-agent` —— 那是 agent 用完即弃的终端。
 * `local`（用户自己开的）与 `ssh-agent`（SSH 观察窗）退出后保留：用户可能还要看那屏输出，
 * 而且它们不会像 agent 终端那样一批一批地攒。
 */
export const AUTO_CLOSE_ON_EXIT_KINDS: ReadonlySet<TerminalTabKind> = new Set<TerminalTabKind>([
  'local-agent'
])

/** 该类型的 tab 在进程退出后要不要直接关掉。要放开范围只改上面那个集合。 */
export function shouldCloseTabOnExit(kind: TerminalTabKind): boolean {
  return AUTO_CLOSE_ON_EXIT_KINDS.has(kind)
}

/**
 * T-359：这个终端算不算「已经终止」、界面上该画红。
 *
 * 两个来源：
 *   ① `status !== 'running'` —— host 明确报了退出码（`terminal:exit`）；
 *   ② `dead === true` —— 没收到退出事件，但我们往管道里写时 host 回了 error（换壳 / 强杀）。
 * 后者就是 T-331 那类僵尸 tab：`status` 还停在 running，光看它看不出来。
 */
export function isTerminalTerminated(tab: {
  status: 'running' | 'exited' | 'error'
  dead?: boolean
}): boolean {
  return tab.dead === true || tab.status !== 'running'
}

/**
 * T-360：同一个 id 只许有一条记录。
 *
 * 背景（真机抓到的）：底栏点「＋」开终端时，`createTab` 先 `await invoke('terminal:create')`，
 * 而 host 早在回包之前就把 `terminal:created` 事件推过来了 —— `_onCreated` 见这个 id 不认识，
 * 按 `local-agent` 先加了一条；invoke 回包后 `createTab` 又追加了一条同 id 的 `local`。
 * 后果两条：① React 列表里两个同 key；② 退出时 `_onExit` 用 `find` 拿到的是**先加的那条**
 * （`local-agent`），判据说「退出即关」，`removeTabAndPickActive` 按 id 过滤 —— 把用户自己
 * 那条 `local` 也一并删了。
 *
 * 所以「加一条」统一走这里：同 id 已存在就**就地替换**（保住它在条上的位置），否则追加。
 */
export function upsertTab<T extends { id: string }>(tabs: readonly T[], tab: T): T[] {
  const at = tabs.findIndex((existing) => existing.id === tab.id)
  if (at < 0) return [...tabs, tab]
  const next = tabs.slice()
  next[at] = tab
  return next
}

/**
 * T-360：退出事件到达时，这个 id 名下的 tab 该不该**整条删掉**。
 *
 * 只有「全部都是 agent 用完即弃的终端」才删。空列表（压根不知道有这条）也判否 ——
 * 删一个不存在的 tab 只会把 activeTabId 弄乱。
 */
export function shouldCloseTabsOnExit(kinds: readonly TerminalTabKind[]): boolean {
  return kinds.length > 0 && kinds.every((kind) => AUTO_CLOSE_ON_EXIT_KINDS.has(kind))
}

/**
 * 从一个 tab 列表里摘掉指定 tab，并按「谁该顶上」重挑 activeTabId。
 *
 * 规矩与 `closeTab` 原来内联的那段完全一致：关掉的正是当前选中项时，顶上来的取剩余列表的
 * **最后一项**（没有剩余则为 null）；关掉的不是当前选中项时，选中项原样不动。
 */
export function removeTabAndPickActive<T extends { id: string }>(
  tabs: readonly T[],
  removedId: string,
  activeTabId: string | null
): { tabs: T[]; activeTabId: string | null } {
  const remaining = tabs.filter((tab) => tab.id !== removedId)
  const nextActiveId =
    activeTabId === removedId
      ? remaining.length > 0
        ? remaining[remaining.length - 1].id
        : null
      : activeTabId
  return { tabs: remaining, activeTabId: nextActiveId }
}

/**
 * 该会话名下还剩几个 tab。
 *
 * 用途唯一：摘掉最后一个 tab 之后，**空停靠栏会自动新建一个终端**
 * （BottomTerminalDock 的 `dockOpen && sessionTabs.length === 0` 分支），
 * 所以计数归零时必须顺手把该会话的停靠栏收起来，否则用户会看到「死 tab 消失 → 冒出个全新空白终端」。
 */
export function countTabsForSession<T extends { sessionId?: string | null }>(
  tabs: readonly T[],
  sessionId: string | null | undefined
): number {
  if (!sessionId) return 0
  return tabs.filter((tab) => tab.sessionId === sessionId).length
}
