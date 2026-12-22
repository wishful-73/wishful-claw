/*
 * T-386 回归：座位注册表。
 *
 * 钉四件事：
 *   1. `single` 座优先级高者胜、同优先级后注册者胜，撤掉插件项后内置项自动回落；
 *   2. `list` 座按 priority 升序（判据 3）；
 *   3. 卸载/崩溃按 pluginId 一次撤干净，不影响别家（判据 5）；
 *   4. 座位名写错当场炸 —— 静默忽略才是最难查的那种失败。
 *
 * 超标待拆分（2026-12-18，行数以实际为准）：T-626-10 补一条座位断言后越过 500 行门禁。
 * 拆分方向：按用例组分文件（座位表 / kind 断言、注册表解析语义、崩溃账本等），
 * 把 `test` 收集器与入口 `main` 抽到共享 harness（同目录 `harness.ts`），各自入口单独跑；
 * 拆分本身另开一刀，不在 T-626-10 里顺手做。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  createSlotRegistry,
  resolveChain,
  resolveHoc,
  resolveKeyed,
  resolveList,
  resolveSingle,
  SLOTS,
  type SlotEntry,
  type SlotRegistry
} from '../../src/renderer/src/lib/slots/registry'
import { createSlotSeat } from '../../src/renderer/src/lib/slots/slot-seat'
import { SlotOutlet } from '../../src/renderer/src/lib/slots/slot-outlet'
import { createCrashedSeatLedger, unimplementedSlots } from '../../src/renderer/src/lib/slots/dsh-slot-names'
import {
  dshTurnLocationFor,
  provideDshChatSnapshot,
  resetDshChatSnapshot
} from '../../src/renderer/src/lib/plugins/dsh-chat-snapshot'

const tests: Array<[string, () => void]> = []

function test(name: string, run: () => void): void {
  tests.push([name, run])
}

/** 座位组件只需要是个函数；内容不重要，测的是注册表。 */
const Box = (): null => null

function seed(registry: SlotRegistry, count = 1): SlotEntry[] {
  for (let i = 0; i < count; i += 1) {
    registry.register({ name: 'shell.overlay', pluginId: 'p', priority: i, component: Box })
  }
  return [...registry.entries('shell.overlay')]
}

test('座位都在表里，且 kind 与单据一致', () => {
  assert.deepEqual(Object.keys(SLOTS).sort(), [
    'chat.frame',
    'composer.input.left',
    'composer.input.right',
    // T-626-38：审批卡片·工具调用详情（single 座）。
    'conversation.approval.detail',
    // T-626-19：聊天旁栏（会话级 aside 层，single 座）。
    'conversation.chat.aside',
    // T-626-10：已落定 assistant 消息的动作条（list 座）。
    'conversation.chat.assistant-actions',
    // T-626-21：聊天消息流容器（行列表，single 座）。
    'conversation.chat.flow',
    // T-626-39：Markdown 代码块外层（hoc 座）。
    'conversation.chat.markdown.fence',
    // T-626-95：assistant 消息图片组渲染器（single 座）。
    'conversation.chat.message.images',
    // T-626-40：聊天节点渲染器（keyed 座，key = ChatNodeKind）。
    'conversation.chat.node',
    // T-626-41：思考过程正文（single 座）。
    'conversation.chat.reasoning.body',
    // T-626-11：durable user 消息的动作条（list 座）。
    'conversation.chat.user-actions',
    // T-626-69：用户消息气泡上方的消息来源装饰（chain 座）。
    'conversation.chat.user.before',
    // T-626-64：用户消息图片组（single 座）。
    'conversation.chat.user.images',
    // T-626-42：输入框整体（chain 座）。
    'conversation.composer',
    // T-626-16：输入框工具条整体容器（single 座）。
    'conversation.composer.bar',
    // T-497 刀 1：补进来的 8 个（先前只有 12 个），前 7 个出处 T-497 §三，
    // `conversation.input.model.label` 是 composer-plus 实测在要的第八个。
    'conversation.composer.dock',
    // T-626-27：会话视图顶部整条（single 座）。
    'conversation.header',
    // T-626-15：会话头部左侧全局导航位（single 座）。
    'conversation.header.leading',
    // T-626-47：首页 Agent 预设（single 座）。
    'conversation.hero.agentPreset',
    // T-626-45：首页 hero 品牌标（single 座）。
    'conversation.hero.brand.mark',
    // T-626-43：首页 hero 外框（hoc 座）。
    'conversation.hero.frame',
    // T-626-44：首页 hero 标题（hoc 座）。
    'conversation.hero.headline',
    // T-626-46：首页工作区选择器（single 座）。
    'conversation.hero.workspace',
    // T-626-84：目录拾取流程 · hero 工作区（single 座）。
    'conversation.hero.workspace.directoryFlow',
    // T-626-92：新会话工作区控件内标记（list 座）。
    'conversation.hero.workspace.mark',
    // T-626-3：模型选择器后的紧凑活动位（single）。
    'conversation.input.activity',
    // T-626-13：草稿附件栏 / 拖放目标（single 座）。
    'conversation.input.attachments',
    'conversation.input.dock',
    // T-626-1：输入框模型选择器（single，取代语义）。
    'conversation.input.model',
    'conversation.input.model.label',
    // T-626-17：模型选择菜单里的选项区（list 座）。
    'conversation.input.model.options',
    // T-626-80：输入框模型菜单的插件二级面板（keyed 座）。
    'conversation.input.model.pane',
    // T-626-78：输入框模型触发器前的 Team 图标（single 座）。
    'conversation.input.model.teamIcon',
    // T-626-12：输入框浮层（list 座）。
    'conversation.input.overlay',
    // T-626-2：输入框权限控件（single，取代语义）。
    'conversation.input.permission',
    // T-626-18：输入框占位符（chain 座）。
    'conversation.input.placeholder',
    // T-626-9：输入框计划模式控件（single，取代语义）。
    'conversation.input.plan',
    // T-626-65：计划评审动作条（list 座）。
    'conversation.plan-review.actions',
    // T-626-22：会话正文视图区（single 座）。
    'conversation.session',
    // T-626-23：会话头部整体（single 座）。
    'conversation.session.header',
    // T-626-4：会话标题旁动作（按钮级 list 座）。
    'conversation.session.header.actions',
    // T-626-14：会话头部最右角控件（single 座）。
    'conversation.session.header.corner',
    // T-626-28：会话血缘 / 分支指示（single 座）。
    'conversation.session.header.lineage',
    'conversation.session.header.utilities',
    // T-626-29：会话视图切换动作（list 座）。
    'conversation.session.header.views.actions',
    // T-626-33：会话侧面板·活动图标（keyed 座）。
    'conversation.session.panel.activity.icon',
    // T-626-34：会话侧面板·活动条目动作（keyed 座）。
    'conversation.session.panel.activity.item.actions',
    // T-626-35：会话侧面板·活动条目展开正文（keyed 座）。
    'conversation.session.panel.activity.item.content',
    // T-626-36：会话侧面板·活动条目 HoverCard 详情（keyed 座）。
    'conversation.session.panel.activity.item.details',
    // T-626-37：会话侧面板·活动条目状态图标（keyed 座）。
    'conversation.session.panel.activity.item.status',
    // T-626-31：会话侧面板·环境行（list 座）。
    'conversation.session.panel.environment.row',
    // T-626-30：会话侧面板·分段（list 座）。
    'conversation.session.panel.section',
    // T-626-32：会话侧面板·段落标题尾部（keyed 座）。
    'conversation.session.panel.section.actions',
    // T-626-20：会话视图（一次一个，list 座）。
    'conversation.view',
    // T-626-96：变更文件菜单插件行（list 座）。
    'forge.changes.file.menu',
    // T-626-88：变更视图工具栏扩展（list 座）。
    'forge.changes.toolbar',
    'layout.main',
    'message.bubble.tail',
    'plugins.bundle.config',
    // T-626-81：右侧栏整列（single 座）。
    'rightbar',
    // T-626-48：右侧栏·会话内容（single 座）。
    'rightbar.session',
    // T-626-7：设置页头部动作（list 座）。
    'settings.action',
    // T-626-49：通用设置分组（list 座）。
    'settings.general.group',
    // T-626-50：通用设置·数据子项（list 座）。
    'settings.general.group.data.item',
    // T-626-51：通用设置·显示子项（list 座）。
    'settings.general.group.display.item',
    // T-626-52：通用设置·交互子项（list 座）。
    'settings.general.group.interaction.item',
    // T-626-53：通用设置·通知子项（list 座）。
    'settings.general.group.notifications.item',
    // T-626-54：通用设置·更新子项（list 座）。
    'settings.general.group.updates.item',
    // T-626-8：设置页标题文本位（single 座）。
    'settings.header',
    // T-626-55：设置 · 模型页脚（list 座）。
    'settings.models.footer',
    // T-626-71：模型服务商卡片适配器扩展区（keyed 座）。
    'settings.models.provider-card',
    // T-626-66：模型设置·凭证编辑器前的账户登录入口（single 座）。
    'settings.models.sign-in',
    // T-626-93：侧栏设置启动行上方内容（single 座）。
    'settings.notice',
    // T-626-83：设置 · 新手引导条目（list 座）。
    'settings.onboarding',
    'settings.plugin.item',
    'settings.section',
    'settings.section.icon',
    // T-626-87：侧栏底部设置触发行内容（single 座）。
    'settings.trigger',
    // T-626-26：应用底部栏（single 座）。
    'shell.bottom',
    // T-626-79：壳层左侧（single 座）。
    'shell.leading',
    'shell.overlay',
    'sidebar',
    // T-626-56：侧栏品牌标（single 座）。
    'sidebar.brand.mark',
    // T-626-57：侧栏品牌名（single 座）。
    'sidebar.brand.name',
    'sidebar.footer',
    'sidebar.item',
    // T-626-58：侧栏面板列表 More 行动项（list 座）。
    'sidebar.panellist.actions',
    // T-626-59：侧栏面板行尾部内联内容（list 座）。
    'sidebar.panellist.trailing',
    // T-478：壁纸引擎的右侧栏 tab 身体 —— 服务给 tab 类型，座位给身体，靠 `key` 配对。
    'sidebar.right.pane.tab',
    // T-626-73：右侧栏插件 tab 的标题组件（keyed 座，按 tab id 派发）。
    'sidebar.right.pane.tab.title',
    // T-626-94：文档正文渲染器（keyed 座，按 viewerType 派发）。
    'sidebar.right.tab.document',
    // T-626-90：预览工具栏·渲染器专属控件（keyed 座，按 viewerType 派发）。
    'sidebar.right.tab.document.action',
    // T-626-89：预览工具栏尾部动作（list 座）。
    'sidebar.right.tab.document.actions',
    // T-626-97：Office 文档原生渲染位（single 座）。
    'sidebar.right.tab.document.office.native',
    // T-626-98：Office 文档工具栏原生控件位（single 座）。
    'sidebar.right.tab.document.office.native.action',
    // T-626-99：Office 文档保底呈现·文档类（keyed 座）。
    'sidebar.right.tab.document.office.pdf',
    // T-626-100：Office 文档保底呈现·表格类（keyed 座）。
    'sidebar.right.tab.document.office.spreadsheet',
    // T-626-91：不可预览空态贡献（list 座）。
    'sidebar.right.tab.document.unpreviewable',
    // T-626-67：右栏文件页·目录动作（刷新控件之后）（list 座）。
    'sidebar.right.tab.files.actions',
    // T-626-68：右栏 tab 动作菜单·尾部附加项（list 座）。
    'sidebar.right.tab.menu.item',
    // T-626-70：新会话行 HOC 层（hoc 座）。
    'sidebar.session.action',
    // T-626-60：会话行 hover 卡片区段（list 座）。
    'sidebar.session.row.hover',
    // T-626-24：会话行前置（list 座）。
    'sidebar.session.row.leading',
    // T-626-25：会话行后置（list 座）。
    'sidebar.session.row.trailing',
    // T-626-61：侧栏设置入口（single 座）。
    'sidebar.settings',
    // T-626-62：工作区/会话浏览区（single 座）。
    'sidebar.workspaces',
    // T-626-84：目录拾取流程 · 侧栏工作区（single 座）。
    'sidebar.workspaces.directoryFlow',
    // T-626-6：工作区标题栏动作（list 座）。
    'sidebar.workspaces.header.action',
    'sidebar.workspaces.session.menu.item',
    'sidebar.workspaces.session.row.action',
    // T-626-82：工具调用结果图片组（single 座）。
    'tool.call.images',
    // T-626-63：工具调用行视图（keyed 座）。
    'tool.call.toolview',
    // T-626-84：目录拾取流程 · workspace picker（single 座）。
    'workspace.picker.directoryFlow'
  ])
  assert.equal(SLOTS.sidebar.kind, 'single')
  // T-441：dsh 的 `sidebar.panellist` 是「侧栏里的面板项列表」，不是整块侧栏。
  // 整块侧栏占我们自己的 `sidebar`（dsh 的 `sidebar`），面板项走 `sidebar.item`，
  // 主区面板走 `layout.main`（dsh 的 `main`，靠 key 切换）。
  assert.equal(SLOTS.sidebar.dsh, 'sidebar')
  assert.equal(SLOTS['sidebar.item'].kind, 'list')
  assert.equal(SLOTS['sidebar.item'].dsh, 'sidebar.panellist')
  assert.equal(SLOTS['layout.main'].kind, 'list')
  assert.equal(SLOTS['layout.main'].dsh, 'main')
  assert.equal(SLOTS['chat.frame'].kind, 'single')
  // T-626-5：`chat.frame` 的 dsh 名改回上游真名 `main.conversation`，不再自造 `conversation`。
  assert.equal(SLOTS['chat.frame'].dsh, 'main.conversation')
  assert.equal('upstream' in SLOTS['chat.frame'], false)
  assert.equal(SLOTS['message.bubble.tail'].kind, 'list')
  assert.equal(SLOTS['shell.overlay'].kind, 'list')
  // T-391 刀 2：市场插件 inject 的三个座位，少了它整块界面不渲染。
  assert.equal(SLOTS['composer.input.left'].kind, 'list')
  assert.equal(SLOTS['settings.section'].kind, 'list')
  assert.equal(SLOTS['plugins.bundle.config'].kind, 'list')
  // T-393 刀 3：市场 ui 套件（会话 ID 面板）挂的座位；它与其他条一样是 list。
  assert.equal(SLOTS['sidebar.footer'].kind, 'list')
  assert.equal(SLOTS['sidebar.footer'].dsh, 'sidebar.footer.action')
  // T-394 刀 A：输入框右侧按钮区 —— resumeButton 就挂这儿。
  assert.equal(SLOTS['composer.input.right'].kind, 'list')
  assert.equal(SLOTS['composer.input.right'].dsh, 'conversation.input.right')
  // T-431：`settings.general.item` 已从座位表撤掉（设置→外观不再承载插件行），
  // 它不能再悄悄回来 —— 回来的话同一批开关又会分居两处。
  assert.equal(Object.prototype.hasOwnProperty.call(SLOTS, 'settings.general.item'), false)
  // T-478：右侧栏 tab 座位是 list（一个 tab 一条），dsh 名同名。
  assert.equal(SLOTS['sidebar.right.pane.tab'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.pane.tab'].dsh, 'sidebar.right.pane.tab')
  // T-626-73：右侧栏插件 tab 标题座位是 keyed（按 tab id 精确派发），dsh 名同名。
  assert.equal(SLOTS['sidebar.right.pane.tab.title'].kind, 'keyed')
  assert.equal(SLOTS['sidebar.right.pane.tab.title'].dsh, 'sidebar.right.pane.tab.title')
  // T-626-4：会话标题旁动作座位，list 座、dsh 名同名。
  assert.equal(SLOTS['conversation.session.header.actions'].kind, 'list')
  assert.equal(SLOTS['conversation.session.header.actions'].dsh, 'conversation.session.header.actions')
  // T-626-10：已落定 assistant 消息的动作条是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.assistant-actions'].kind, 'list')
  assert.equal(SLOTS['conversation.chat.assistant-actions'].dsh, 'conversation.chat.assistant-actions')
  // T-626-11：durable user 消息的动作条是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.user-actions'].kind, 'list')
  assert.equal(SLOTS['conversation.chat.user-actions'].dsh, 'conversation.chat.user-actions')
  // T-626-64：用户消息图片组是 single 座（取代内置图片列表），dsh 名同名。
  assert.equal(SLOTS['conversation.chat.user.images'].kind, 'single')
  assert.equal(SLOTS['conversation.chat.user.images'].dsh, 'conversation.chat.user.images')
  // T-626-39：Markdown 代码块外层是 hoc 座（单据 §四样例 kind 是占位，按上游契约为 hoc），dsh 名同名。
  assert.equal(SLOTS['conversation.chat.markdown.fence'].kind, 'hoc')
  assert.equal(SLOTS['conversation.chat.markdown.fence'].dsh, 'conversation.chat.markdown.fence')
  // T-626-40：聊天节点渲染器是 keyed 座（按 ChatNodeKind 精确匹配），dsh 名同名。
  assert.equal(SLOTS['conversation.chat.node'].kind, 'keyed')
  assert.equal(SLOTS['conversation.chat.node'].dsh, 'conversation.chat.node')
  // T-626-41：思考过程正文是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.reasoning.body'].kind, 'single')
  assert.equal(SLOTS['conversation.chat.reasoning.body'].dsh, 'conversation.chat.reasoning.body')
  // T-626-65：计划评审动作条是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.plan-review.actions'].kind, 'list')
  assert.equal(SLOTS['conversation.plan-review.actions'].dsh, 'conversation.plan-review.actions')
  // T-626-12：输入框浮层是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.overlay'].kind, 'list')
  assert.equal(SLOTS['conversation.input.overlay'].dsh, 'conversation.input.overlay')
  // T-626-13：草稿附件栏是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.attachments'].kind, 'single')
  assert.equal(SLOTS['conversation.input.attachments'].dsh, 'conversation.input.attachments')
  // T-626-1：输入框模型选择器座位是 single（插件注册即取代内置），dsh 名同名。
  assert.equal(SLOTS['conversation.input.model'].kind, 'single')
  assert.equal(SLOTS['conversation.input.model'].dsh, 'conversation.input.model')
  // T-626-2：输入框权限控件座位是 single（插件注册即取代内置），dsh 名同名。
  assert.equal(SLOTS['conversation.input.permission'].kind, 'single')
  assert.equal(SLOTS['conversation.input.permission'].dsh, 'conversation.input.permission')
  // T-626-3：输入框活动位座位是 single，dsh 名同名。
  assert.equal(SLOTS['conversation.input.activity'].kind, 'single')
  assert.equal(SLOTS['conversation.input.activity'].dsh, 'conversation.input.activity')
  // T-626-6：工作区标题栏动作是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.workspaces.header.action'].kind, 'list')
  assert.equal(SLOTS['sidebar.workspaces.header.action'].dsh, 'sidebar.workspaces.header.action')
  // T-626-7：设置页头部动作是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.action'].kind, 'list')
  assert.equal(SLOTS['settings.action'].dsh, 'settings.action')
  // T-626-8：设置页标题文本位是 single 座，dsh 名同名。
  assert.equal(SLOTS['settings.header'].kind, 'single')
  assert.equal(SLOTS['settings.header'].dsh, 'settings.header')
  // T-626-9：输入框计划模式控件是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.plan'].kind, 'single')
  assert.equal(SLOTS['conversation.input.plan'].dsh, 'conversation.input.plan')
  // T-626-24：会话行前置是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.session.row.leading'].kind, 'list')
  assert.equal(SLOTS['sidebar.session.row.leading'].dsh, 'sidebar.session.row.leading')
  // T-626-25：会话行后置是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.session.row.trailing'].kind, 'list')
  assert.equal(SLOTS['sidebar.session.row.trailing'].dsh, 'sidebar.session.row.trailing')
  // T-626-56：侧栏品牌标是 single 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.brand.mark'].kind, 'single')
  assert.equal(SLOTS['sidebar.brand.mark'].dsh, 'sidebar.brand.mark')
  // T-626-57：侧栏品牌名是 single 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.brand.name'].kind, 'single')
  assert.equal(SLOTS['sidebar.brand.name'].dsh, 'sidebar.brand.name')
  // T-626-61：侧栏设置入口是 single 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.settings'].kind, 'single')
  assert.equal(SLOTS['sidebar.settings'].dsh, 'sidebar.settings')
  // T-626-16：输入框工具条整体容器是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.composer.bar'].kind, 'single')
  assert.equal(SLOTS['conversation.composer.bar'].dsh, 'conversation.composer.bar')
  // T-626-42：输入框整体是 chain 座，dsh 名同名。
  assert.equal(SLOTS['conversation.composer'].kind, 'chain')
  assert.equal(SLOTS['conversation.composer'].dsh, 'conversation.composer')
  // T-626-17：模型选择菜单里的选项区是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.model.options'].kind, 'list')
  assert.equal(SLOTS['conversation.input.model.options'].dsh, 'conversation.input.model.options')
  // T-626-80：输入框模型菜单的插件二级面板是 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.model.pane'].kind, 'keyed')
  assert.equal(SLOTS['conversation.input.model.pane'].dsh, 'conversation.input.model.pane')
  // T-626-78：输入框模型触发器前的 Team 图标是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.model.teamIcon'].kind, 'single')
  assert.equal(SLOTS['conversation.input.model.teamIcon'].dsh, 'conversation.input.model.teamIcon')
  // T-626-18：输入框占位符是 chain 座，dsh 名同名。
  assert.equal(SLOTS['conversation.input.placeholder'].kind, 'chain')
  assert.equal(SLOTS['conversation.input.placeholder'].dsh, 'conversation.input.placeholder')
  // T-626-70：新会话行 HOC 层是 hoc 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.session.action'].kind, 'hoc')
  assert.equal(SLOTS['sidebar.session.action'].dsh, 'sidebar.session.action')
  // T-626-71：模型服务商卡片适配器扩展区是 keyed 座，dsh 名同名。
  assert.equal(SLOTS['settings.models.provider-card'].kind, 'keyed')
  assert.equal(SLOTS['settings.models.provider-card'].dsh, 'settings.models.provider-card')
  // T-626-66：模型设置·凭证编辑器前的账户登录入口是 single 座，dsh 名同名。
  assert.equal(SLOTS['settings.models.sign-in'].kind, 'single')
  assert.equal(SLOTS['settings.models.sign-in'].dsh, 'settings.models.sign-in')
  // T-626-83：设置 · 新手引导条目是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.onboarding'].kind, 'list')
  assert.equal(SLOTS['settings.onboarding'].dsh, 'settings.onboarding')
  // T-626-67：右栏文件页·目录动作（刷新控件之后）是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.right.tab.files.actions'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.tab.files.actions'].dsh, 'sidebar.right.tab.files.actions')
  // T-626-68：右栏 tab 动作菜单·尾部附加项是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.right.tab.menu.item'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.tab.menu.item'].dsh, 'sidebar.right.tab.menu.item')
  // T-626-69：用户消息气泡上方的消息来源装饰是 chain 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.user.before'].kind, 'chain')
  assert.equal(SLOTS['conversation.chat.user.before'].dsh, 'conversation.chat.user.before')
  // T-626-27：会话视图顶部整条是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.header'].kind, 'single')
  assert.equal(SLOTS['conversation.header'].dsh, 'conversation.header')
  // T-626-15：会话头部左侧全局导航位是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.header.leading'].kind, 'single')
  assert.equal(SLOTS['conversation.header.leading'].dsh, 'conversation.header.leading')
  // T-626-47：首页 Agent 预设是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.hero.agentPreset'].kind, 'single')
  assert.equal(SLOTS['conversation.hero.agentPreset'].dsh, 'conversation.hero.agentPreset')
  // T-626-45：首页 hero 品牌标是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.hero.brand.mark'].kind, 'single')
  assert.equal(SLOTS['conversation.hero.brand.mark'].dsh, 'conversation.hero.brand.mark')
  // T-626-43：首页 hero 外框是 hoc 座（单据 §四样例 kind 是占位，按上游契约为 hoc），dsh 名同名。
  assert.equal(SLOTS['conversation.hero.frame'].kind, 'hoc')
  assert.equal(SLOTS['conversation.hero.frame'].dsh, 'conversation.hero.frame')
  // T-626-44：首页 hero 标题是 hoc 座（单据 §四样例 kind 是占位，按上游契约为 hoc），dsh 名同名。
  assert.equal(SLOTS['conversation.hero.headline'].kind, 'hoc')
  assert.equal(SLOTS['conversation.hero.headline'].dsh, 'conversation.hero.headline')
  // T-626-46：首页工作区选择器是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.hero.workspace'].kind, 'single')
  assert.equal(SLOTS['conversation.hero.workspace'].dsh, 'conversation.hero.workspace')
  // T-626-28：会话血缘 / 分支指示是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.header.lineage'].kind, 'single')
  assert.equal(SLOTS['conversation.session.header.lineage'].dsh, 'conversation.session.header.lineage')
  // T-626-14：会话头部最右角控件是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.header.corner'].kind, 'single')
  assert.equal(SLOTS['conversation.session.header.corner'].dsh, 'conversation.session.header.corner')
  // T-626-29：会话视图切换动作是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.header.views.actions'].kind, 'list')
  assert.equal(SLOTS['conversation.session.header.views.actions'].dsh, 'conversation.session.header.views.actions')
  // T-626-38：审批卡片·工具调用详情是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.approval.detail'].kind, 'single')
  assert.equal(SLOTS['conversation.approval.detail'].dsh, 'conversation.approval.detail')
  // T-626-19：聊天旁栏（会话级 aside 层）是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.aside'].kind, 'single')
  assert.equal(SLOTS['conversation.chat.aside'].dsh, 'conversation.chat.aside')
  // T-626-21：聊天消息流容器（行列表）是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.flow'].kind, 'single')
  assert.equal(SLOTS['conversation.chat.flow'].dsh, 'conversation.chat.flow')
  // T-626-20：会话视图（一次一个）是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.view'].kind, 'list')
  assert.equal(SLOTS['conversation.view'].dsh, 'conversation.view')
  // T-626-22：会话正文视图区是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session'].kind, 'single')
  assert.equal(SLOTS['conversation.session'].dsh, 'conversation.session')
  // T-626-26：应用底部栏是 single 座，dsh 名同名。
  assert.equal(SLOTS['shell.bottom'].kind, 'single')
  assert.equal(SLOTS['shell.bottom'].dsh, 'shell.bottom')
  // T-626-79：壳层左侧是 single 座，dsh 名同名。
  assert.equal(SLOTS['shell.leading'].kind, 'single')
  assert.equal(SLOTS['shell.leading'].dsh, 'shell.leading')
  // T-626-48：右侧栏·会话内容是 single 座，dsh 名同名。
  assert.equal(SLOTS['rightbar.session'].kind, 'single')
  assert.equal(SLOTS['rightbar.session'].dsh, 'rightbar.session')
  // T-626-81：右侧栏整列是 single 座，dsh 名同名。
  assert.equal(SLOTS['rightbar'].kind, 'single')
  assert.equal(SLOTS['rightbar'].dsh, 'rightbar')
  // T-626-87：侧栏底部设置触发行内容是 single 座，dsh 名同名。
  assert.equal(SLOTS['settings.trigger'].kind, 'single')
  assert.equal(SLOTS['settings.trigger'].dsh, 'settings.trigger')
  // T-626-88：变更视图工具栏扩展是 list 座，dsh 名同名。
  assert.equal(SLOTS['forge.changes.toolbar'].kind, 'list')
  assert.equal(SLOTS['forge.changes.toolbar'].dsh, 'forge.changes.toolbar')
  // T-626-96：变更文件菜单插件行是 list 座，dsh 名同名。
  assert.equal(SLOTS['forge.changes.file.menu'].kind, 'list')
  assert.equal(SLOTS['forge.changes.file.menu'].dsh, 'forge.changes.file.menu')
  // T-626-92：新会话工作区控件内标记是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.hero.workspace.mark'].kind, 'list')
  assert.equal(SLOTS['conversation.hero.workspace.mark'].dsh, 'conversation.hero.workspace.mark')
  // T-626-93：侧栏设置启动行上方内容是 single 座，dsh 名同名。
  assert.equal(SLOTS['settings.notice'].kind, 'single')
  assert.equal(SLOTS['settings.notice'].dsh, 'settings.notice')
  // T-626-95：assistant 消息图片组渲染器是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.chat.message.images'].kind, 'single')
  assert.equal(SLOTS['conversation.chat.message.images'].dsh, 'conversation.chat.message.images')
  // T-626-94：文档正文渲染器是 keyed 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.right.tab.document'].kind, 'keyed')
  assert.equal(SLOTS['sidebar.right.tab.document'].dsh, 'sidebar.right.tab.document')
  // T-626-89 / 90 / 91：预览文档三座 kind 与 dsh 名。
  assert.equal(SLOTS['sidebar.right.tab.document.actions'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.tab.document.actions'].dsh, 'sidebar.right.tab.document.actions')
  assert.equal(SLOTS['sidebar.right.tab.document.action'].kind, 'keyed')
  assert.equal(SLOTS['sidebar.right.tab.document.action'].dsh, 'sidebar.right.tab.document.action')
  assert.equal(SLOTS['sidebar.right.tab.document.unpreviewable'].kind, 'list')
  assert.equal(SLOTS['sidebar.right.tab.document.unpreviewable'].dsh, 'sidebar.right.tab.document.unpreviewable')
  // T-626-97 / 98：Office 文档原生渲染位 + 工具栏原生控件位，都是 single 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.right.tab.document.office.native'].kind, 'single')
  assert.equal(SLOTS['sidebar.right.tab.document.office.native'].dsh, 'sidebar.right.tab.document.office.native')
  assert.equal(SLOTS['sidebar.right.tab.document.office.native.action'].kind, 'single')
  assert.equal(SLOTS['sidebar.right.tab.document.office.native.action'].dsh, 'sidebar.right.tab.document.office.native.action')
  // T-626-99 / 100：Office 文档保底呈现两座（keyed），dsh 名同名。
  assert.equal(SLOTS['sidebar.right.tab.document.office.pdf'].kind, 'keyed')
  assert.equal(SLOTS['sidebar.right.tab.document.office.pdf'].dsh, 'sidebar.right.tab.document.office.pdf')
  assert.equal(SLOTS['sidebar.right.tab.document.office.spreadsheet'].kind, 'keyed')
  assert.equal(SLOTS['sidebar.right.tab.document.office.spreadsheet'].dsh, 'sidebar.right.tab.document.office.spreadsheet')
  // T-626-49：通用设置分组是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group'].kind, 'list')
  assert.equal(SLOTS['settings.general.group'].dsh, 'settings.general.group')
  // T-626-50：通用设置·数据子项是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group.data.item'].kind, 'list')
  assert.equal(SLOTS['settings.general.group.data.item'].dsh, 'settings.general.group.data.item')
  // T-626-51：通用设置·显示子项是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group.display.item'].kind, 'list')
  assert.equal(SLOTS['settings.general.group.display.item'].dsh, 'settings.general.group.display.item')
  // T-626-52：通用设置·交互子项是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group.interaction.item'].kind, 'list')
  assert.equal(SLOTS['settings.general.group.interaction.item'].dsh, 'settings.general.group.interaction.item')
  // T-626-53：通用设置·通知子项是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group.notifications.item'].kind, 'list')
  assert.equal(SLOTS['settings.general.group.notifications.item'].dsh, 'settings.general.group.notifications.item')
  // T-626-54：通用设置·更新子项是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.general.group.updates.item'].kind, 'list')
  assert.equal(SLOTS['settings.general.group.updates.item'].dsh, 'settings.general.group.updates.item')
  // T-626-55：设置 · 模型页脚是 list 座，dsh 名同名。
  assert.equal(SLOTS['settings.models.footer'].kind, 'list')
  assert.equal(SLOTS['settings.models.footer'].dsh, 'settings.models.footer')
  // T-626-58：侧栏面板列表 More 行动项是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.panellist.actions'].kind, 'list')
  assert.equal(SLOTS['sidebar.panellist.actions'].dsh, 'sidebar.panellist.actions')
  // T-626-59：侧栏面板行尾部内联内容是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.panellist.trailing'].kind, 'list')
  assert.equal(SLOTS['sidebar.panellist.trailing'].dsh, 'sidebar.panellist.trailing')
  // T-626-60：会话行 hover 卡片区段是 list 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.session.row.hover'].kind, 'list')
  assert.equal(SLOTS['sidebar.session.row.hover'].dsh, 'sidebar.session.row.hover')
  // T-626-62：工作区/会话浏览区是 single 座，dsh 名同名。
  assert.equal(SLOTS['sidebar.workspaces'].kind, 'single')
  assert.equal(SLOTS['sidebar.workspaces'].dsh, 'sidebar.workspaces')
  // T-626-84：directoryFlow 三座都是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.hero.workspace.directoryFlow'].kind, 'single')
  assert.equal(SLOTS['conversation.hero.workspace.directoryFlow'].dsh, 'conversation.hero.workspace.directoryFlow')
  assert.equal(SLOTS['workspace.picker.directoryFlow'].kind, 'single')
  assert.equal(SLOTS['workspace.picker.directoryFlow'].dsh, 'workspace.picker.directoryFlow')
  assert.equal(SLOTS['sidebar.workspaces.directoryFlow'].kind, 'single')
  assert.equal(SLOTS['sidebar.workspaces.directoryFlow'].dsh, 'sidebar.workspaces.directoryFlow')
  // T-626-63：工具调用行视图是按 wire 工具名派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['tool.call.toolview'].kind, 'keyed')
  assert.equal(SLOTS['tool.call.toolview'].dsh, 'tool.call.toolview')
  // T-626-82：工具调用结果图片组是 single 座，dsh 名同名。
  assert.equal(SLOTS['tool.call.images'].kind, 'single')
  assert.equal(SLOTS['tool.call.images'].dsh, 'tool.call.images')
  // T-626-30：会话侧面板·分段是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.section'].kind, 'list')
  assert.equal(SLOTS['conversation.session.panel.section'].dsh, 'conversation.session.panel.section')
  // T-626-31：会话侧面板·环境行是 list 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.environment.row'].kind, 'list')
  assert.equal(SLOTS['conversation.session.panel.environment.row'].dsh, 'conversation.session.panel.environment.row')
  // T-626-32：会话侧面板·段落标题尾部是按 section id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.section.actions'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.section.actions'].dsh, 'conversation.session.panel.section.actions')
  // T-626-33：会话侧面板·活动图标是按 activity id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.activity.icon'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.activity.icon'].dsh, 'conversation.session.panel.activity.icon')
  // T-626-34：会话侧面板·活动条目动作是按 activity id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.activity.item.actions'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.activity.item.actions'].dsh, 'conversation.session.panel.activity.item.actions')
  // T-626-35：会话侧面板·活动条目展开正文是按 activity id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.activity.item.content'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.activity.item.content'].dsh, 'conversation.session.panel.activity.item.content')
  // T-626-36：会话侧面板·活动条目 HoverCard 详情是按 activity id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.activity.item.details'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.activity.item.details'].dsh, 'conversation.session.panel.activity.item.details')
  // T-626-37：会话侧面板·活动条目状态图标是按 activity id 派发的 keyed 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.panel.activity.item.status'].kind, 'keyed')
  assert.equal(SLOTS['conversation.session.panel.activity.item.status'].dsh, 'conversation.session.panel.activity.item.status')
  // T-626-23：会话头部整体是 single 座，dsh 名同名。
  assert.equal(SLOTS['conversation.session.header'].kind, 'single')
  assert.equal(SLOTS['conversation.session.header'].dsh, 'conversation.session.header')
})

test('空座没有任何条目（Outlet 据此渲染 null，不留占位）', () => {
  const registry = createSlotRegistry()
  assert.equal(registry.entries('sidebar').length, 0)
  assert.equal(resolveSingle(registry.entries('sidebar')), null)
})

test('single：优先级高者胜，撤掉后回落到内置（判据 4）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'sidebar', pluginId: 'builtin', priority: 0, component: Box })
  const dispose = registry.register({ name: 'sidebar', pluginId: 'skin', priority: 10, component: Box })

  assert.equal(resolveSingle(registry.entries('sidebar'))?.pluginId, 'skin')
  dispose()
  assert.equal(resolveSingle(registry.entries('sidebar'))?.pluginId, 'builtin')
})

test('single：同优先级后注册者胜', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'chat.frame', pluginId: 'a', priority: 5, component: Box })
  registry.register({ name: 'chat.frame', pluginId: 'b', priority: 5, component: Box })
  assert.equal(resolveSingle(registry.entries('chat.frame'))?.pluginId, 'b')
})

test('list：按 priority 升序，同优先级按注册顺序（判据 3）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'message.bubble.tail', pluginId: 'late', priority: 30, component: Box })
  registry.register({ name: 'message.bubble.tail', pluginId: 'early', priority: 10, component: Box })
  registry.register({ name: 'message.bubble.tail', pluginId: 'mid', priority: 20, component: Box })

  assert.deepEqual(
    resolveList(registry.entries('message.bubble.tail')).map((entry) => entry.pluginId),
    ['early', 'mid', 'late']
  )
})

test('list：resolveList 不改原数组顺序', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'shell.overlay', pluginId: 'b', priority: 20, component: Box })
  registry.register({ name: 'shell.overlay', pluginId: 'a', priority: 10, component: Box })
  const before = registry.entries('shell.overlay').map((entry) => entry.pluginId)
  resolveList(registry.entries('shell.overlay'))
  assert.deepEqual(registry.entries('shell.overlay').map((entry) => entry.pluginId), before)
})

test('T-626-18/42：chain 座按 priority 选举首个非 null，全 null 回落且 select 必填', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'dsh-placeholder' })
  assert.equal(seat.spec?.('conversation.input.placeholder')?.kind, 'chain')
  assert.throws(
    () => registry.register({ name: 'conversation.input.placeholder', pluginId: 'bad', component: Box }),
    /chain 座.*select/,
    'chain 座缺 select 必须当场抛'
  )

  // 选路器抛错按「拒绝」继续下一条，不让一条坏插件带走整个座位。
  registry.register({
    name: 'conversation.input.placeholder',
    pluginId: 'boom',
    priority: 1,
    component: Box,
    select: () => {
      throw new Error('bad selector')
    }
  })
  registry.register({
    name: 'conversation.input.placeholder',
    pluginId: 'p2',
    priority: 5,
    component: Box,
    select: (owner) => (owner.sessionId === 's1' ? 'p2 命中' : null)
  })
  registry.register({
    name: 'conversation.input.placeholder',
    pluginId: 'p1',
    priority: 10,
    component: Box,
    select: (owner) => (owner.sessionId === 's1' ? 'p1 命中' : null)
  })
  const entries = registry.entries('conversation.input.placeholder')
  const originalError = console.error
  const errors: unknown[] = []
  console.error = (...args: unknown[]) => errors.push(args)
  try {
    assert.equal(resolveChain(entries, { sessionId: 's1' })?.matched, 'p2 命中', 'priority 小的先选')
    assert.equal(resolveChain(entries, { sessionId: 's2' }), null, '全 null 要返回 null 交给 fallback')
  } finally {
    console.error = originalError
  }
  assert.equal(errors.length, 2, '坏 select 抛错要记日志再继续')
})

test('T-626-18：SlotOutlet chain 命中注入 matched，全 null / 空座渲染 fallback', () => {
  const registry = createSlotRegistry()
  const Hit = (p: Record<string, unknown>) =>
    createElement('span', null, `${String(p.matched)}|${String(p.sessionId)}`)
  registry.register({
    name: 'conversation.input.placeholder',
    pluginId: 'p',
    component: Hit,
    select: (owner) => (owner.sessionId === 's1' ? '继续上次会话' : null)
  })
  const render = (sessionId: string, withEntry = true): string =>
    renderToStaticMarkup(
      createElement(SlotOutlet, {
        name: 'conversation.input.placeholder',
        registry: withEntry ? registry : createSlotRegistry(),
        props: { sessionId },
        fallback: '默认占位'
      })
    )
  assert.equal(render('s1'), '<span>继续上次会话|s1</span>')
  assert.equal(render('s2'), '默认占位', '全 null 要回落 fallback')
  assert.equal(render('s1', false), '默认占位', '空座要回落 fallback')
})

test('T-626-70：hoc 座同 id 替换、按 priority 由外到内包住 children，缺 id 当场抛', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'dsh-hoc' })
  assert.equal(seat.spec?.('sidebar.session.action')?.kind, 'hoc')
  assert.throws(
    () => seat.register({ name: 'sidebar.session.action' }, Box),
    /hoc 座.*id/,
    'hoc 座缺 id 必须当场抛（经插件注册入口）'
  )

  const Layer = (tag: string) =>
    (p: Record<string, unknown>): ReactElement =>
      createElement('section', { 'data-layer': tag, 'data-wide': String(p.wide) }, p.children as ReactNode)
  registry.register({
    name: 'sidebar.session.action',
    pluginId: 'p1',
    priority: 1,
    panelId: 'outer',
    component: Layer('outer')
  })
  registry.register({
    name: 'sidebar.session.action',
    pluginId: 'pOld',
    priority: 1,
    panelId: 'inner',
    component: Layer('old')
  })
  registry.register({
    name: 'sidebar.session.action',
    pluginId: 'pNew',
    priority: 2,
    panelId: 'inner',
    component: Layer('inner')
  })
  const entries = registry.entries('sidebar.session.action')
  assert.deepEqual(resolveHoc(entries).map((entry) => entry.pluginId), ['p1', 'pNew'], '同 id 高优先级替换，层按 priority 升序')

  const render = (target: SlotRegistry): string =>
    renderToStaticMarkup(
      createElement(
        SlotOutlet,
        { name: 'sidebar.session.action', registry: target, props: { wide: true } },
        createElement('p', null, '宿主内容')
      )
    )
  assert.equal(
    render(registry),
    '<section data-layer="outer" data-wide="true"><div data-slot-children="sidebar.session.action" style="display:contents"><section data-layer="inner" data-wide="true"><div data-slot-children="sidebar.session.action" style="display:contents"><p>宿主内容</p></div></section></div></section>'
  )
  assert.equal(render(createSlotRegistry()), '<p>宿主内容</p>', '空 hoc 座直接渲染占位者 children')
})

test('T-626-71：keyed 座按 entryKey 精确匹配、同 key 高优先级替换，缺 key 当场抛', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'dsh-keyed' })
  assert.equal(seat.spec?.('settings.models.provider-card')?.kind, 'keyed')
  assert.throws(
    () => seat.register({ name: 'settings.models.provider-card' }, Box),
    /keyed 座.*key/,
    'keyed 座缺 key 必须当场抛（经插件注册入口）'
  )

  const Tag = (tag: string) =>
    (p: Record<string, unknown>): ReactElement =>
      createElement('span', null, `${tag}:${String(p.configured)}:${String(p.keyConfigured)}`)
  seat.register({ name: 'settings.models.provider-card', key: 'openai', priority: 1 }, Tag('old'))
  seat.register({ name: 'settings.models.provider-card', key: 'openai', priority: 2 }, Tag('openai'))
  seat.register(
    { name: 'settings.models.provider-card', key: 'anthropic', priority: 1 },
    Tag('anthropic')
  )
  const entries = registry.entries('settings.models.provider-card')
  assert.equal(resolveKeyed(entries, 'openai')?.priority, 2, '同 key 高优先级替换')
  assert.equal(resolveKeyed(entries, 'anthropic')?.priority, 1, '不同 key 互不干扰')
  assert.equal(resolveKeyed(entries, 'other'), null, '无匹配 key 返回 null')
  assert.equal(resolveKeyed(entries, undefined), null, '无 entryKey 返回 null')

  const render = (key: string): string =>
    renderToStaticMarkup(
      createElement(SlotOutlet, {
        name: 'settings.models.provider-card',
        registry,
        entryKey: key,
        props: { provider: { id: 'x' }, configured: true, keyConfigured: false }
      })
    )
  assert.equal(render('openai'), '<span>openai:true:false</span>')
  assert.equal(render('anthropic'), '<span>anthropic:true:false</span>')
  assert.equal(render('other'), '', '无匹配 key 不渲染')
})

test('disposeByPlugin 只撤该插件，返回条数（判据 5）', () => {
  const registry = createSlotRegistry()
  registry.register({ name: 'shell.overlay', pluginId: 'builtin', priority: 0, component: Box })
  registry.register({ name: 'shell.overlay', pluginId: 'skin', priority: 4, component: Box })
  registry.register({ name: 'sidebar', pluginId: 'skin', priority: 4, component: Box })

  assert.equal(registry.disposeByPlugin('skin'), 2)
  assert.equal(registry.entries('shell.overlay').length, 1)
  assert.equal(registry.entries('sidebar').length, 0)
  // 再撤一次什么都不动（幂等）
  assert.equal(registry.disposeByPlugin('skin'), 0)
})

test('dispose 幂等，且每次都推版本号', () => {
  const registry = createSlotRegistry()
  const before = registry.version()
  const dispose = registry.register({ name: 'sidebar', pluginId: 'p', priority: 1, component: Box })
  assert.ok(registry.version() > before)
  dispose()
  const after = registry.version()
  dispose()
  assert.equal(registry.version(), after)
  assert.equal(registry.entries('sidebar').length, 0)
})

test('订阅者收到通知，退订后不再收', () => {
  const registry = createSlotRegistry()
  let hits = 0
  const unsubscribe = registry.subscribe(() => {
    hits += 1
  })
  registry.register({ name: 'sidebar', pluginId: 'p', priority: 1, component: Box })
  assert.equal(hits, 1)
  unsubscribe()
  registry.register({ name: 'sidebar', pluginId: 'p', priority: 2, component: Box })
  assert.equal(hits, 1)
})

test('座位名写错当场抛（静默忽略等于「装了没反应」）', () => {
  const registry = createSlotRegistry()
  assert.throws(
    () =>
      registry.register({
        name: 'nope' as unknown as keyof typeof SLOTS,
        pluginId: 'p',
        component: Box
      }),
    /未知座位/
  )
})

test('slotSeat：默认优先级要高过内置档，spec 给出 kind', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'skin' })
  seat.register({ name: 'sidebar' }, Box)

  const entry = registry.entries('sidebar')[0]
  assert.ok(entry, '应该落进注册表')
  assert.equal(entry.priority > 0, true)
  assert.equal(entry.pluginId, 'skin')
  assert.deepEqual(seat.spec?.('sidebar'), { kind: 'single' })
  assert.equal(seat.spec?.('nope'), undefined)
})

test('T-401：注册时的 title 与清单名落到条目上', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'dsh-550c-boot', pluginName: 'dsh-550c-boot' })
  seat.register({ name: 'plugins.bundle.config', title: '开机动画' }, Box)
  seat.register({ name: 'plugins.bundle.config', label: '登录授权' }, Box)

  const [first, second] = registry.entries('plugins.bundle.config')
  assert.equal(first?.title, '开机动画')
  assert.equal(first?.pluginName, 'dsh-550c-boot')
  // dsh 插件有时直觉上写 `label`，名字来源要接住它
  assert.equal(second?.title, '登录授权')

  // 不报名字时不许凭空造一个 —— 锚点导航那一级自己决定要不要用清单名
  const bare = createSlotRegistry()
  createSlotSeat({ registry: bare, pluginId: 'x' }).register({ name: 'plugins.bundle.config' }, Box)
  assert.equal(bare.entries('plugins.bundle.config')[0]?.title, undefined)
})

test('slotSeat：未知座位 / 非组件都抛', () => {
  const registry = createSlotRegistry()
  const seat = createSlotSeat({ registry, pluginId: 'skin' })
  assert.throws(() => seat.register({ name: 'nope' }, Box), /座位名不认识/)
  assert.throws(() => seat.register({ name: 'sidebar' }, 'not-a-component' as unknown as never))
})

test('slotSeat：dispose 交给宿主账本', () => {
  const registry = createSlotRegistry()
  const disposers: Array<() => void> = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'skin',
    trackDisposable: (dispose) => disposers.push(dispose)
  })
  seat.register({ name: 'shell.overlay' }, Box)
  assert.equal(disposers.length, 1)
  disposers[0]()
  assert.equal(registry.entries('shell.overlay').length, 0)
})

test('reset 清空全部座位', () => {
  const registry = createSlotRegistry()
  seed(registry, 3)
  registry.reset()
  assert.equal(registry.entries('shell.overlay').length, 0)
})

test('座位标准 props：renderSlot 认 dsh 名、认不出安静返回 null 并记账', () => {
  const registry = createSlotRegistry()
  const seen: Array<Record<string, unknown>> = []
  const Probe = (props: Record<string, unknown>): null => {
    seen.push(props)
    return null
  }
  registry.register({ name: 'settings.section', pluginId: 'probe', priority: 0, component: Probe })
  renderToStaticMarkup(createElement(SlotOutlet, { name: 'settings.section', registry }))

  const props = seen[0]
  assert.equal(typeof props?.renderSlot, 'function', '座位组件没拿到 renderSlot（dsh-550c-boot 就是这么崩的）')

  const renderSlot = props.renderSlot as (name: string, p?: Record<string, unknown>) => unknown

  // 1. dsh 座位名要能映射到我们自己的座位（`conversation.input.right` → `composer.input.right`）。
  const mapped = renderSlot('conversation.chat.turnTail')
  assert.notEqual(mapped, null, 'dsh 座位名没被认出来')

  // 2. 认不出的名字：安静返回 null，并记进「未实现座位」账本 —— 不许抛。
  unimplementedSlots.reset()
  assert.equal(renderSlot('settings.some.future.seat'), null)
  assert.deepEqual(
    unimplementedSlots.entries().map((entry) => entry.dshName),
    ['settings.some.future.seat'],
    '未实现座位没记账'
  )

  // 3. 自我递归：座位渲染自己 → null（否则 `settings.section` 里嵌自己会把栈打穿）。
  assert.equal(renderSlot('settings.section'), null, 'renderSlot 允许了自我递归')

  // 4. 同一条目两次渲染拿到同一个函数引用（插件会把它塞进 effect 依赖）。
  seen.length = 0
  renderToStaticMarkup(createElement(SlotOutlet, { name: 'settings.section', registry }))
  assert.equal(seen[0]?.renderSlot, props.renderSlot, 'renderSlot 每次渲染都换了新引用')
})

test('T-431：`settings.general.item` 座已撤 —— inject 不跑回调、进未实现账本，register 当场抛', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-composer-ease',
    onUnimplementedSlot: (dshName) => notes.push(dshName)
  })

  const inject = seat.inject
  assert.notEqual(inject, undefined, '座位没提供 inject —— 市场 ui 插件全靠它探一下')
  if (inject === undefined) throw new Error('unreachable: 上面已经断言过')

  inject('settings.general.item', () => {
    throw new Error('已撤座位的回调不该被调用')
  })
  assert.deepEqual(notes, ['settings.general.item'], '撤掉的座位要进「未实现」账本')

  // 直接注册也必须挡：宿主没有出口，注册成功就是静默丢失。
  assert.throws(() => seat.register({ name: 'settings.general.item' }, Box), /座位名不认识/)
})

test('T-396：已实现座位的 inject 真跑回调，撤掉后座位清空', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-some-plugin',
    onUnimplementedSlot: (dshName) => notes.push(dshName)
  })

  const disposers: Array<() => void> = []
  let ran = 0
  const inject = seat.inject
  assert.notEqual(inject, undefined, '座位没提供 inject')
  if (inject === undefined) throw new Error('unreachable: 上面已经断言过')
  const dispose = inject('plugins.bundle.config', () => {
    ran += 1
    const off = seat.register({ name: 'plugins.bundle.config' }, Box)
    disposers.push(off)
    return off
  })
  disposers.push(dispose)

  assert.equal(ran, 1, '已实现座位的 inject 回调没跑 —— 插件会以为自己装上了')
  assert.equal(registry.entries('plugins.bundle.config').length, 1, '条目没落到座位里')
  assert.deepEqual(notes, [], '已实现的座位不该进「未实现」账本')

  // 真未实现的座位：回调不跑，但必须记账（以前连账都没有）。
  inject('settings.some.future.seat', () => {
    throw new Error('未实现座位的回调不该被调用')
  })
  assert.deepEqual(notes, ['settings.some.future.seat'])

  // 撤掉后座位清空，账本仍归插件（卸载时由 client-host 统一 forget）。
  for (const off of disposers) off()
  assert.equal(registry.entries('plugins.bundle.config').length, 0)
})

test('T-429：父条目的 children 声明出子座位，且 inject 晚到会补跑（550c 的真实顺序）', () => {
  const registry = createSlotRegistry()
  const notes: string[] = []
  const resolved: string[] = []
  const seat = createSlotSeat({
    registry,
    pluginId: 'dsh-550c-boot',
    onUnimplementedSlot: (dshName) => notes.push(dshName),
    onSlotResolved: (dshName) => resolved.push(dshName)
  })
  const inject = seat.inject
  if (inject === undefined) throw new Error('座位没提供 inject')

  // 1. 550c 的真实顺序：**先** inject 子座位，父页（带 children）后注册。
  //    以前这种顺序会得到「子座位永远不存在」，整页行一个都插不上。
  let ran = 0
  const stopChild = inject('settings.550c.item', () => {
    ran += 1
    return seat.register({ name: 'settings.550c.item' }, Box)
  })
  assert.equal(ran, 0, '子座位还没声明，回调不该跑')
  assert.deepEqual(notes, ['settings.550c.item'], '没声明的座位要记账，不能静默')
  assert.equal(registry.childSeats().size, 0)

  // 2. 父页注册并声明 children —— 等着的 inject 要补跑。
  const stopParent = seat.register(
    {
      name: 'settings.section',
      label: () => '550C',
      children: { 'settings.550c.item': { kind: 'list' } }
    },
    Box
  )

  assert.equal(ran, 1, '父页声明后子座位的回调要补跑')
  assert.deepEqual(resolved, ['settings.550c.item'], '补跑后要销账，否则面板永远显示缺座位')
  assert.equal(registry.entries('settings.550c.item').length, 1, '子行没落到子座位里')

  // 3. `label` 是函数也要变成 title（dsh 的页签名就是这个形状）。
  assert.equal(registry.entries('settings.section')[0]?.title, '550C')
  // 4. 子座位的 kind 从声明里读。
  assert.equal(registry.childSeats().get('settings.550c.item')?.kind, 'list')

  // 5. 最后一个声明者撤了，子座位名也要跟着消失（不然它会永远以为自己能用）。
  stopParent()
  assert.equal(registry.childSeats().size, 0)
  stopChild()
})

test('T-456：同一插件在同一座位崩多个部件，只留一条崩溃账（红条不铺满屏）', () => {
  const ledger = createCrashedSeatLedger()
  // 现场：dsh-composer-plus 在 composer.input.right 注册了 8 个部件，全都崩。
  assert.equal(
    ledger.note({ slot: 'composer.input.right', pluginId: 'dsh-composer-plus', entryId: 'e1', reason: 'useSession is not a function' }),
    true,
    '第一条要返回 true（只有它该打日志）'
  )
  for (let i = 2; i <= 8; i += 1) {
    assert.equal(
      ledger.note({ slot: 'composer.input.right', pluginId: 'dsh-composer-plus', entryId: `e${i}`, reason: 'useSession is not a function' }),
      false,
      '后续每条都要返回 false（不重复打日志）'
    )
  }
  assert.equal(ledger.countFor('composer.input.right', 'dsh-composer-plus'), 8)
  // 渲染侧据 first() 决定：第一条画红条、其余返回 null。
  assert.equal(ledger.first('composer.input.right', 'dsh-composer-plus')?.entryId, 'e1')

  // 座位之间互不干扰：同一个插件在别处崩了，不影响这个座位。
  assert.equal(ledger.has('message.bubble.tail', 'dsh-composer-plus'), false)
  ledger.note({ slot: 'message.bubble.tail', pluginId: 'dsh-composer-plus', entryId: 'b1', reason: 'boom' })
  assert.equal(ledger.has('message.bubble.tail', 'dsh-composer-plus'), true)
  assert.equal(ledger.countFor('composer.input.right', 'dsh-composer-plus'), 8, '另一个座位不该改动这里的计数')

  // 别的插件在同座位崩了，不能被这个插件挡住。
  assert.equal(ledger.has('composer.input.right', 'dsh-other'), false)

  // 重装/重新启用：销账后必须重新给一次机会。
  assert.equal(ledger.forget('dsh-composer-plus'), 9)
  assert.equal(ledger.has('composer.input.right', 'dsh-composer-plus'), false)
  assert.equal(ledger.countFor('message.bubble.tail', 'dsh-composer-plus'), 0)
  assert.equal(ledger.entries().length, 0)
})

test('T-456：崩溃账本 reset 清空，且不误伤未崩溃的插件', () => {
  const ledger = createCrashedSeatLedger()
  ledger.note({ slot: 'settings.section', pluginId: 'a', entryId: 'a1', reason: 'x' })
  ledger.note({ slot: 'settings.section', pluginId: 'b', entryId: 'b1', reason: 'y' })
  assert.deepEqual(ledger.entries().map((e) => e.pluginId).sort(), ['a', 'b'])
  assert.equal(ledger.forget('a'), 1)
  assert.deepEqual(ledger.entries().map((e) => e.pluginId), ['b'], '销一个不能带走另一个')
  ledger.reset()
  assert.equal(ledger.entries().length, 0)
})

test('T-626-74：座位标准 props 带 useChat，且选区订阅有数据、引用稳定', () => {
  // 现场：dsh-cheso-design 的 conversation.input.dock 写 `useChat((s) => s.legacy.runningCalls)`，
  // 我们不注入 → `useChat is not a function` → 整条插件条目崩掉。
  provideDshChatSnapshot({
    read: () => ({
      timeline: { turns: new Map() },
      legacy: {
        runningCalls: [
          { callId: 'c1', name: 'cheso_wait', phase: 'start', argsRaw: '{"task_id":"t1"}', subCalls: [] }
        ]
      }
    })
  })
  try {
    const registry = createSlotRegistry()
    const seen: Array<Record<string, unknown>> = []
    let picked: unknown
    const Probe = (props: Record<string, unknown>): null => {
      seen.push(props)
      const useChat = props.useChat as (select: (snapshot: unknown) => unknown) => unknown
      picked = useChat((snapshot) => (snapshot as { legacy: { runningCalls: unknown[] } }).legacy.runningCalls)
      return null
    }
    registry.register({ name: 'conversation.input.dock', pluginId: 'dsh-cheso-design', priority: 0, component: Probe })
    renderToStaticMarkup(createElement(SlotOutlet, { name: 'conversation.input.dock', registry }))

    const props = seen[0]
    assert.equal(typeof props?.useChat, 'function', '座位组件没拿到 useChat（cheso input.dock 就是这么崩的）')
    assert.equal(Array.isArray(picked) ? picked.length : -1, 1, 'useChat 选区没读到 runningCalls')

    seen.length = 0
    renderToStaticMarkup(createElement(SlotOutlet, { name: 'conversation.input.dock', registry }))
    assert.equal(seen[0]?.useChat, props.useChat, 'useChat 每次渲染都换了新引用')
  } finally {
    resetDshChatSnapshot()
  }
})

test('T-626-74：TurnLocation 空表形状齐全（data.get 不抛）+ MessageItem 两处 tail 出口都带 turn', () => {
  const turn = dshTurnLocationFor(2)
  // 现场：TurnArtifacts 读 `turn.data.get(key)`，turn 是 undefined → reading 'data'。
  assert.equal(turn.turn, 2)
  assert.equal(turn.data.get('dsh-cheso-design-artifacts'), undefined, '空表 get 必须回 undefined')
  assert.equal(dshTurnLocationFor(2), turn, '同回合号要回同一引用（插件会放依赖数组）')

  const source = readFileSync(join(process.cwd(), 'src/renderer/src/components/chat/MessageItem.tsx'), 'utf8')
  const tails = source.split('\n').filter((line) => line.includes('name="message.bubble.tail"'))
  assert.equal(tails.length, 2, 'message.bubble.tail 出口数变了，回到本测试确认两处都带 turn')
  for (const line of tails) {
    assert.ok(line.includes('props={tailSlotProps}'), `这条 tail 出口没带 tailSlotProps（turn 会丢）：${line.trim()}`)
  }
})

test('T-696：settings.section.icon 按注册 id 只渲染匹配的一条，重复注册取胜者，无匹配走 fallback', () => {
  const registry = createSlotRegistry()
  const Icon = (text: string) => () => createElement('span', null, text)
  registry.register({
    name: 'settings.section.icon',
    pluginId: 'wb',
    priority: 1,
    panelId: 'dsh-connect-acme',
    component: Icon('WB-old')
  })
  registry.register({
    name: 'settings.section.icon',
    pluginId: 'wb',
    priority: 2,
    panelId: 'dsh-connect-acme',
    component: Icon('WB-new')
  })
  registry.register({
    name: 'settings.section.icon',
    pluginId: 'dshmarket',
    priority: 1,
    panelId: 'market',
    component: Icon('MARKET')
  })

  const wb = renderToStaticMarkup(
    createElement(SlotOutlet, {
      name: 'settings.section.icon',
      registry,
      onlyId: 'dsh-connect-acme'
    })
  )
  assert.equal(wb, '<span>WB-new</span>', '只该画该 section 的图标；热刷新重复条目按优先级只留胜者')

  const market = renderToStaticMarkup(
    createElement(SlotOutlet, { name: 'settings.section.icon', registry, onlyId: 'market' })
  )
  assert.equal(market, '<span>MARKET</span>', '每个设置页只认自己注册的 id')

  const miss = renderToStaticMarkup(
    createElement(SlotOutlet, {
      name: 'settings.section.icon',
      registry,
      onlyId: 'no-such-section',
      fallback: createElement('span', null, 'FALLBACK')
    })
  )
  assert.equal(miss, '<span>FALLBACK</span>', '没有同 id 图标时必须回落默认图标，不能出现空白')
})

let failed = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`slot-registry: ${tests.length - failed}/${tests.length} 通过`)
if (failed > 0) process.exitCode = 1
