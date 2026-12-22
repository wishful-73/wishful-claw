/*
 * T-658：右侧子 Agent 总览 tab 的行为与展示层守卫。
 *
 * 1. 运行时锁 `openSubAgentsPanel` 的落点：同会话只命中 `subagent:<scope>:overview`、
 *    跨会话按各自 scope 建 tab、不复用单 agent tab、不覆写已有 title；
 * 2. 静态守卫：胶囊入口、聊天窗/面板共享 view、聊天窗不新增 data-subagent-card、
 *    总览 tab 标题走 layout locale、共享 view ≤500 行；
 * 3. 初始 title 以 store 既有的 `'SubAgents'` 为基线（展示层在 RightPanel 做本地化）。
 *
 * chat-store 被 stub：真实模块拉 IPC / 数据库，Node 侧跑不起来；且测试要求 get()
 * 每次返回最新 state（openSubAgentsPanel 会走 get().ensureSubAgentTab）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTabSlice } from '../../src/renderer/src/stores/ui-store-tab-slice'
import type { RightPanelTabInstance } from '../../src/renderer/src/stores/ui-types'
import type { SubAgentState } from '../../src/renderer/src/stores/agent-store'
import { selectVisibleSubAgents } from '../../src/renderer/src/components/layout/sub-agent-run-data'
import { resolveSubAgentTitle } from '../../src/renderer/src/lib/agent/sub-agents/card-model'
import { __setChatState } from '../right-panel-scope/stubs/chat-store'

// 产物在 tests/subagent-overview-tab/out/program.cjs —— 回到仓库根需要三级
const ROOT = join(__dirname, '..', '..', '..')

let checks = 0

function check(condition: unknown, message: string): asserts condition {
  checks++
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.deepStrictEqual(actual, expected, `${message} (got ${JSON.stringify(actual)})`)
}

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

type TabSlice = ReturnType<typeof createTabSlice>
type HarnessState = TabSlice & {
  activeScopedSessionId: string | null
  rightPanelActiveTabIds: Record<string, string>
  rightPanelTabs: RightPanelTabInstance[]
  rightPanelOpen: boolean
}

let state!: HarnessState

const set = (partial: unknown): void => {
  const patch = typeof partial === 'function' ? (partial as (s: HarnessState) => object)(state) : partial
  state = { ...state, ...(patch as object) }
}
const get = (): HarnessState => state
const slice = createTabSlice(set as never, get as never)

function reset(options: {
  activeScopedSessionId?: string | null
  chatActiveSessionId?: string | null
  rightPanelOpen?: boolean
} = {}): void {
  __setChatState({ activeSessionId: options.chatActiveSessionId ?? null })
  state = {
    ...slice,
    activeScopedSessionId: options.activeScopedSessionId ?? null,
    rightPanelActiveTabIds: {},
    rightPanelTabs: [],
    rightPanelOpen: options.rightPanelOpen ?? false
  }
}

function findTab(id: string): RightPanelTabInstance | undefined {
  return state.rightPanelTabs.find((tab) => tab.id === id)
}

function mustFindTab(id: string): RightPanelTabInstance {
  const tab = findTab(id)
  check(tab !== undefined, `expected tab ${id} to exist (have ${state.rightPanelTabs.map((t) => t.id).join(', ')})`)
  return tab
}

// ── ① 同会话重复调用：命中 overview、激活已有 tab、不新增、不覆写 title ─────────
{
  reset({ chatActiveSessionId: 'chat-active' })
  const first = slice.openSubAgentsPanel(null, 's1')
  eq(state.rightPanelTabs.length, 1, 'first open creates exactly one overview tab')
  const overview = mustFindTab('subagent:s1:overview')
  eq(overview.kind, 'subagent', 'overview tab kind is subagent')
  eq(overview.toolUseId, null, 'overview tab has null toolUseId')
  eq(overview.inlineText, null, 'overview tab has null inlineText')
  eq(overview.title, 'SubAgents', 'store baseline title stays SubAgents')
  eq(overview.closable, true, 'overview tab is closable')
  eq(overview.sessionId, 's1', 'overview tab sessionId is the requested session')
  check(typeof overview.createdAt === 'number', 'overview tab has createdAt')
  eq(state.rightPanelOpen, true, 'opening overview opens the right panel')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:overview', 's1 active tab points at overview')

  // 模拟用户切到别的 tab、关掉面板、且总览标题被外部改过
  const other: RightPanelTabInstance = {
    id: 'activity:s1',
    kind: 'activity',
    title: 'Activity',
    closable: true,
    sessionId: 's1',
    createdAt: Date.now()
  }
  state = {
    ...state,
    rightPanelTabs: [
      { ...overview, title: 'My Overview Title', inlineText: 'keep-inline' },
      other
    ],
    rightPanelActiveTabIds: { ...state.rightPanelActiveTabIds, s1: other.id },
    rightPanelOpen: false
  }

  slice.openSubAgentsPanel(null, 's1')
  eq(state.rightPanelTabs.length, 2, 'repeating same-session open does not add a tab')
  const after = mustFindTab('subagent:s1:overview')
  eq(after.title, 'My Overview Title', 'title: null must not overwrite the existing title')
  eq(after.toolUseId, null, 'existing overview keeps null toolUseId')
  eq(after.inlineText, 'keep-inline', 'inlineText: null must not overwrite existing inlineText')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:overview', 'reopen activates the existing overview tab')
  eq(state.rightPanelOpen, true, 'reopen sets rightPanelOpen true')
  check(first === undefined, 'openSubAgentsPanel returns void')
}

// ── ② 跨会话：各自按 tabScopeId 建 tab，不串会话 ─────────────────────────────
{
  reset({ chatActiveSessionId: 'chat-active' })
  slice.openSubAgentsPanel(null, 's1')
  slice.openSubAgentsPanel(null, 's2')
  eq(state.rightPanelTabs.length, 2, 'second session gets its own overview tab')
  const s2Overview = mustFindTab('subagent:s2:overview')
  eq(s2Overview.sessionId, 's2', 's2 overview stores session s2')
  eq(s2Overview.toolUseId, null, 's2 overview has null toolUseId')
  eq(s2Overview.title, 'SubAgents', 's2 overview starts from store baseline title')
  eq(s2Overview.kind, 'subagent', 's2 overview kind is subagent')
  eq(state.rightPanelActiveTabIds.s2, 'subagent:s2:overview', 's2 active tab is s2 overview')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:overview', 's1 active tab is untouched')
  eq(state.rightPanelOpen, true, 'cross-session open keeps panel open')

  slice.openSubAgentsPanel(null, 's2')
  eq(state.rightPanelTabs.length, 2, 'repeating s2 open does not add a tab')
  eq(state.rightPanelActiveTabIds.s2, 'subagent:s2:overview', 's2 overview stays active')
}

// ── ③ 不复用单 agent tab：overview 与 toolUseId 非空 tab 共存 ─────────────────
{
  reset()
  slice.ensureSubAgentTab('tool-1', 'inline output', 'Agent Task', 's1')
  eq(state.rightPanelTabs.length, 1, 'single-agent open creates one tab')
  const single = mustFindTab('subagent:s1:tool-1')
  eq(single.kind, 'subagent', 'single-agent tab kind is subagent')
  eq(single.toolUseId, 'tool-1', 'single-agent tab stores toolUseId')
  eq(single.inlineText, 'inline output', 'single-agent tab stores inlineText')
  eq(single.title, 'Agent Task', 'single-agent tab stores its title')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:tool-1', 'single-agent tab is active')

  slice.openSubAgentsPanel(null, 's1')
  eq(state.rightPanelTabs.length, 2, 'overview and single-agent tabs coexist')
  const overview = mustFindTab('subagent:s1:overview')
  eq(overview.toolUseId, null, 'overview id is distinct from toolUseId tab')
  eq(overview.title, 'SubAgents', 'overview created alongside single-agent tab keeps baseline title')
  eq(mustFindTab('subagent:s1:tool-1').title, 'Agent Task', 'single-agent tab title is not overwritten')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:overview', 'opening overview activates overview only')

  slice.openSubAgentsPanel('tool-1', 's1')
  eq(state.rightPanelTabs.length, 2, 'opening single agent again does not duplicate')
  eq(mustFindTab('subagent:s1:tool-1').title, 'Agent Task', 'title: null does not reset single-agent title')
  eq(state.rightPanelActiveTabIds.s1, 'subagent:s1:tool-1', 'opening single agent activates its own tab')
}

// ── ④ 空 toolUseId 归一为总览（null / undefined）──────────────────────────────
{
  reset()
  slice.openSubAgentsPanel(null, 's1')
  slice.openSubAgentsPanel(undefined, 's1')
  eq(state.rightPanelTabs.length, 1, 'null/undefined toolUseId both hit the same overview tab')
  const overview = mustFindTab('subagent:s1:overview')
  eq(overview.toolUseId, null, 'overview keeps toolUseId null after empty calls')
}

// ── ⑤ requestedSessionId 回落链与 right-panel-scope 一致 ──────────────────────
{
  reset({ activeScopedSessionId: 'scoped', chatActiveSessionId: 'chat-active' })
  slice.openSubAgentsPanel(null, '   ')
  eq(state.rightPanelTabs.length, 1, 'whitespace requestedSessionId creates one tab')
  eq(mustFindTab('subagent:scoped:overview').sessionId, 'scoped', 'whitespace falls back to activeScopedSessionId')
  eq(state.rightPanelActiveTabIds.scoped, 'subagent:scoped:overview', 'fallback scope is activeScopedSessionId')
}
{
  reset({ chatActiveSessionId: 'chat-active' })
  slice.openSubAgentsPanel(null, null)
  eq(state.rightPanelTabs.length, 1, 'null requested falls back and creates one tab')
  eq(
    mustFindTab('subagent:chat-active:overview').sessionId,
    'chat-active',
    'null requested + null activeScoped falls back to chat activeSessionId'
  )
  eq(state.rightPanelActiveTabIds['chat-active'], 'subagent:chat-active:overview', 'active tab keyed by chat session')
}
{
  reset()
  slice.openSubAgentsPanel(undefined, undefined)
  eq(state.rightPanelTabs.length, 1, 'global fallback creates one overview tab')
  const globalTab = mustFindTab('subagent:global:overview')
  eq(globalTab.sessionId, null, 'global tab sessionId must be null, never the string "global"')
  eq(globalTab.title, 'SubAgents', 'global overview starts from baseline title')
  eq(state.rightPanelActiveTabIds.global, 'subagent:global:overview', 'global active tab keyed by global bucket')
}

// ── ⑥ 总览 tab 关闭后再调用可以重开 ───────────────────────────────────────────
{
  reset({ chatActiveSessionId: 's1' })
  slice.openSubAgentsPanel(null, 's1')
  const tabId = 'subagent:s1:overview'
  eq(state.rightPanelTabs.length, 1, 'close/reopen starts with one tab')
  // 模拟 closeRightPanelTab / closeRightPanelScope 关闭后的状态：tab 移除、激活项摘键
  state = {
    ...state,
    rightPanelTabs: state.rightPanelTabs.filter((tab) => tab.id !== tabId),
    rightPanelActiveTabIds: {}
  }
  eq(state.rightPanelTabs.length, 0, 'closed overview is removed')
  slice.openSubAgentsPanel(null, 's1')
  eq(state.rightPanelTabs.length, 1, 'reopening after close creates one tab')
  check(findTab(tabId) !== undefined, 'reopening after close restores the overview tab id')
  eq(state.rightPanelActiveTabIds.s1, tabId, 'reopened overview becomes active')
  eq(state.rightPanelOpen, true, 'reopened overview opens panel')
}

// ── ⑦ 静态守卫：步骤 1/3/4 的实现形态与共享边界 ─────────────────────────────
{
  const composer = read('src/renderer/src/components/chat/InputArea/composer-status-indicator.tsx')
  check(composer.includes('openSubAgentsPanel'), 'composer capsule must open the sub-agent panel')
  check(
    composer.includes("openSubAgentsPanel(null, sessionId ?? undefined)"),
    'composer capsule must pass null toolUseId + current session'
  )
  check(composer.includes('input.runtimeStatus.openSubAgentsPanel'), 'capsule aria-label uses i18n key')
  check(/<button\b[\s\S]*?type="button"/.test(composer), 'capsule trigger is a real <button type="button">')
  check(!/<HoverCardTrigger\b[^>]*>\s*<span\b/.test(composer), 'old <span> trigger must be gone')
  check(composer.includes('cursor-pointer'), 'capsule has cursor-pointer')
  check(composer.includes('focus-visible:ring'), 'capsule has focus ring')
  check(composer.includes('after:absolute'), 'capsule T-642 hit area expansion must be preserved')
  check(composer.includes('HoverCardTrigger'), 'capsule still lives in HoverCard')

  const zhChat = JSON.parse(read('src/renderer/src/locales/zh/chat.json'))
  const enChat = JSON.parse(read('src/renderer/src/locales/en/chat.json'))
  check(
    typeof zhChat.input?.runtimeStatus?.openSubAgentsPanel === 'string' &&
      zhChat.input.runtimeStatus.openSubAgentsPanel.includes('{{count}}'),
    'zh capsule aria-label key exists and interpolates count'
  )
  check(
    typeof enChat.input?.runtimeStatus?.openSubAgentsPanel === 'string' &&
      enChat.input.runtimeStatus.openSubAgentsPanel.includes('{{count}}'),
    'en capsule aria-label key exists and interpolates count'
  )
  const zhLayout = JSON.parse(read('src/renderer/src/locales/zh/layout.json'))
  const enLayout = JSON.parse(read('src/renderer/src/locales/en/layout.json'))
  eq(zhLayout.subAgentsPanel?.title, '子Agent', 'zh overview tab title reuses existing locale')
  eq(enLayout.subAgentsPanel?.title, 'SubAgents', 'en overview tab title reuses existing locale')

  const rightPanel = read('src/renderer/src/components/layout/RightPanel.tsx')
  check(rightPanel.includes("tab.kind === 'subagent'"), 'RightPanel handles subagent tab titles')
  check(rightPanel.includes("t('subAgentsPanel.title'"), 'RightPanel localizes overview title via layout locale')
  check(rightPanel.includes("defaultValue: '子Agent'"), 'RightPanel overview default title is 子Agent')
  check(rightPanel.includes('!tab.toolUseId'), 'only overview subagent tabs get the localized title')
  check(!rightPanel.includes("title: 'SubAgents'"), 'RightPanel must not hardcode the English store title')

  const store = read('src/renderer/src/stores/ui-store-tab-slice.ts')
  check(store.includes("title: title?.trim() || 'SubAgents'"), 'store baseline title remains SubAgents')

  const shared = read('src/renderer/src/components/chat/sub-agent-card-view.tsx')
  const sharedLines = shared.split(/\r?\n/).length
  check(sharedLines <= 500, `shared sub-agent view must stay <= 500 lines (got ${sharedLines})`)
  check(shared.includes('export function SubAgentCardView'), 'shared view exports SubAgentCardView')
  check(shared.includes('data-subagent-card'), 'shared view supports optional data-subagent-card prop')
  check(shared.includes("'open-detail'"), 'shared view supports open-detail activation mode')

  const chatCard = read('src/renderer/src/components/chat/SubAgentCard.tsx')
  check(chatCard.includes('<SubAgentCardView'), 'chat card is an adapter over shared view')
  check(chatCard.includes('activationMode="toggle"'), 'chat card uses toggle activation mode')
  check(chatCard.includes('showOpenDetailEntry'), 'chat card keeps explicit view-detail entry')
  check(!chatCard.includes('dataSubagentCard'), 'chat adapter must not pass dataSubagentCard')
  check(!chatCard.includes('data-subagent-card'), 'chat window DOM must not gain data-subagent-card')
  check(!chatCard.includes('function SubAgentStepList'), 'chat card no longer owns SubAgentStepList')
  check(!chatCard.includes('function SubAgentHoverContent'), 'chat card no longer owns SubAgentHoverContent')

  const panel = read('src/renderer/src/components/layout/SubAgentsPanel.tsx')
  check(panel.includes('sub-agent-card-view'), 'panel imports the shared view')
  check(panel.includes('<SubAgentCardView'), 'panel renders the shared view')
  check(panel.includes('activationMode="open-detail"'), 'panel row activation opens detail')
  check(panel.includes('showOpenDetailEntry={false}'), 'panel hides chat-only detail entry')
  check(panel.includes('dataSubagentCard={agent.toolUseId}'), 'panel passes toolUseId as optional data attr')
  check(panel.includes('openSubAgentExecutionDetail'), 'panel still has openSubAgentExecutionDetail entry')
  check(panel.includes('openAgent'), 'panel still has openAgent behavior entry')
  check(panel.includes('cancelSubAgent'), 'panel stop still calls cancelSubAgent')
  check(!panel.includes('function SubAgentListItem'), 'old panel-owned SubAgentListItem implementation is gone')
  check(!panel.includes('<SubAgentListItem'), 'old panel-owned SubAgentListItem is no longer rendered')

  // ── T-686 静态守卫 ──
  check(!shared.includes('HoverCard'), 'T-686: shared card view must not ship HoverCard')
  check(!shared.includes('SubAgentHoverContent'), 'T-686: shared card view must not keep hover content')
  check(panel.includes('selectVisibleSubAgents(agents, 3)'), 'T-686: panel list is data-layer trimmed to 3 completed')
  check(
    !/completedGroup[\s\S]{0,160}completedAgents\.length/.test(panel),
    'T-686: completed group header must not print total count'
  )
  check(chatCard.includes('title={cardTitle}'), 'T-686: chat card passes resolved Description title')
  check(chatCard.includes('resolveSubAgentTitle'), 'T-686: chat card resolves title via card-model')
  check(panel.includes('title={cardTitle}'), 'T-686: panel card passes resolved Description title')
  check(panel.includes('resolveSubAgentTitle'), 'T-686: panel card resolves title via card-model')

  // ── T-686 纯函数：已完成只留最近 3，活跃/排队全保留 ──
  const mkAgent = (
    id: string,
    opts: { active?: boolean; queued?: boolean; startedAt: number; completedAt?: number | null }
  ): SubAgentState =>
    ({
      toolUseId: id,
      isRunning: Boolean(opts.active),
      isQueued: Boolean(opts.queued),
      startedAt: opts.startedAt,
      completedAt: opts.completedAt ?? null
    }) as unknown as SubAgentState
  const tenCompleted = Array.from({ length: 10 }, (_, index) =>
    mkAgent(`c${index + 1}`, { startedAt: 1000 + index, completedAt: 2000 + index })
  )
  const actives = [
    mkAgent('a1', { active: true, startedAt: 10 }),
    mkAgent('q1', { queued: true, startedAt: 20 })
  ]
  const visible = selectVisibleSubAgents([...tenCompleted, ...actives], 3)
  eq(
    visible.map((agent) => agent.toolUseId),
    ['q1', 'a1', 'c10', 'c9', 'c8'],
    'T-686: active/queued all kept + latest 3 completed (newest first)'
  )
  check(
    !visible.some((agent) => ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'].includes(agent.toolUseId)),
    'T-686: older completed agents are not in visible list'
  )
  const noCompletedAt = selectVisibleSubAgents(
    [
      mkAgent('n1', { startedAt: 100, completedAt: null }),
      mkAgent('n2', { startedAt: 300, completedAt: null }),
      mkAgent('n3', { startedAt: 200, completedAt: null }),
      mkAgent('n4', { startedAt: 50, completedAt: null })
    ],
    3
  )
  eq(
    noCompletedAt.map((agent) => agent.toolUseId),
    ['n2', 'n3', 'n1'],
    'T-686: completedAt null falls back to startedAt for recency order'
  )
  eq(resolveSubAgentTitle({ descriptionText: '修一下 bug', promptText: '第一行\n第二行', displayName: 'custom' }), '修一下 bug', 'T-686: title prefers Description')
  eq(resolveSubAgentTitle({ descriptionText: '', promptText: '第一行\n第二行', displayName: 'custom' }), '第一行', 'T-686: title falls back to prompt first line')
  eq(resolveSubAgentTitle({ descriptionText: '', promptText: '', displayName: 'custom' }), 'custom', 'T-686: title falls back to displayName')
}

console.log(`ok subagent overview tab + shared card guards: ${checks} checks passed`)
