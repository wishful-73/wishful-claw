/**
 * 超标待拆分（2026-11-27，行数以实际为准）：`SLOTS` 表（20 条 × kind/dsh/description）与「注册 / 订阅 / 查询」机制同住一个文件，而两者变更频率不同 —— 表随 dsh 契约增长（T-497 一次补 8 条），机制随渲染需求变。按此边界拆成 `slot-specs.ts`（纯数据表 + 类型）与 `registry.ts`（实现），出口仍从 `registry.ts` 再导出，调用点零改动。
 *
 * T-386：座位注册表 —— 插件往「已知位置」落东西的唯一通道。
 *
 * ## 为什么内置界面也要注册进来
 *
 * 内置侧栏如果继续写死在布局里，插件面板就永远是「多出来的一块」，而不是「换掉的那一块」。
 * 所以内置也走同一套注册：`pluginId = 'builtin'`、`priority = 0`（最低）。
 * `single` 座上插件一定能盖住内置，而内置永远在下面兜着 —— 插件被卸掉时回落，不会白屏。
 *
 * ## 五种 kind
 *
 * - `single`：一块位置只显示一个，优先级高者胜，同优先级**后注册者胜**；
 * - `list`：按 `priority` 升序全部显示；
 * - `chain`（T-626-18/42）：注册项必带 `select(owner)`，按 `priority` 升序逐个选路，
 *   首个非 `null` 返回值命中（结果作为 `matched` prop 传给组件），全 `null` 回调自己的 fallback；
 * - `hoc`（T-626-70）：HOC 层链 —— 注册项必带 `id`（本仓 `panelId`），同 id 替换（优先级高者胜），
 *   不同 id 按 `priority` 升序从外到内包住占位者 `children`；
 * - `keyed`（T-626-71）：按 `entryKey` 精确匹配条目的 `key`（一格一赢家，同 key 替换规则同 `single`），
 *   无匹配不渲染。
 *
 * 优先级方向取舍：上游 `hoc`/`keyed` 等格内遮蔽为「升序最低优先级 renders、同格同优先级注册抛错」；
 * 本仓沿用既有 `single` 约定（数值高者胜、同优先级后注册者胜）保持注册表口径一致，
 * 精确匹配（`id` / `key`）与上游对齐（见 T-626-70 / T-626-71 §六/§八）。
 *
 * ## 本文件不 import React 运行时
 *
 * 只 import 类型 —— 于是这套判定可以脱离 DOM 单测，注册/排序/回落全在纯函数里。
 */

import type { ComponentType } from 'react'

export type SlotKind = 'single' | 'list' | 'chain' | 'hoc' | 'keyed'

/**
 * T-626-18/42：`chain` 座的选路器 —— 契约是纯函数（只看 owner），
 * 返回非 `null` 即选中本条，返回值作为组件的 `matched` prop；`null` 让给下一条。
 *
 * 取 `Record<string, unknown>` 而不是泛型：本壳座位表不逐座声明 owner 类型，
 * 插件的 `select` 接收的就是 `SlotOutlet` 递进去的 owner props 对象。
 */
export type SlotSelect = (owner: Record<string, unknown>) => unknown

export interface SlotSpec {
  kind: SlotKind
  /** dsh 侧对应座位名，方便拿上游文档对照。 */
  dsh: string
  /**
   * T-471：`false` 表示这个名字在上游 `slot-catalog.ts` 里**不存在**，是我们自造的。
   *
   * 上游基线 `dsh-v0.2.3-alpha.2` 共 131 个 key，逐个对照过（`.wishful-claw/notes/probe-slot-parity.mjs`）。
   * 记账（面板「已实现座位」/文档对照）要把自造名排除 —— 否则会声称「我们实现了 conversation」，
   * 而插件根本不会往这个名字注册。反查（`dshSlotToOurSlot`）仍然保留，真有插件按它注册时兜住。
   */
  upstream?: false
  description: string
}

/**
 * 首轮四个座位（T-386 §2.2）。新增座位照这个格式追加，并把映射表同步进单据。
 */
export const SLOTS = {
  /**
   * 整块侧栏（我们自己的名字）。
   *
   * T-441：dsh 名从 `sidebar.panellist` 改成 `sidebar` —— 那个名字在 dsh 里是
   * **侧栏里的面板项列表**（每个插件一项：图标 + 面板），不是整块侧栏。
   * 名字占住它、语义不同，结果是插件以为自己插上了、其实整块侧栏被一个 16px 图标顶掉。
   * 面板项请往 `sidebar.item` 注册。
   */
  sidebar: { kind: 'single', dsh: 'sidebar', description: '左侧栏内容（整块接管）' },
  /**
   * T-626-5：`dsh: 'main.conversation'` 是上游真名（`single` / `session-maybe`，
   * `packages/client/ui-conversation/src/client/contract/slots.ts:229`，summary：
   * `Conversation shell beneath its root-scoped main-panel entry.`）。
   *
   * 原先 `dsh: 'conversation'` 是自造名（上游 131 个 key 里没有裸 `conversation`，T-471），
   * 现在对上真名，`upstream: false` 撤掉。座位 key 仍叫 `chat.frame`（挂载点与内置注册零改动）。
   */
  'chat.frame': {
    kind: 'single',
    dsh: 'main.conversation',
    description: '聊天区外框（挂载：MainLayout；上游 `main.conversation`，插件注册后取代内置）'
  },
  'message.bubble.tail': {
    kind: 'list',
    dsh: 'conversation.chat.turnTail',
    description: '气泡尾部附加项（徽标 / 按钮）'
  },
  'shell.overlay': { kind: 'list', dsh: 'shell.overlay', description: '全屏浮层，不点穿透' },
  /**
   * 输入框左侧（dsh 的 `COMPOSER_TOGGLE_SLOT`）—— 市场插件往这里放它的入口图标。
   * 它先 `slots.inject` 探一下，探不到就把整块界面收起来，所以这个座位空着就等于功能没装。
   */
  'composer.input.left': {
    kind: 'list',
    dsh: 'conversation.input.left',
    description: '输入框左侧按钮区'
  },
  /**
   * 输入框右侧（dsh 的 `conversation.input.right`，发送键之前）。
   *
   * 成对插件常往这里放「继续上一轮」这类动作（`client-resume-button`）；
   * dsh 那边它是 `list` 座，我们的右侧组也是按顺序排的一排按钮，语义对得上。
   */
  'composer.input.right': {
    kind: 'list',
    dsh: 'conversation.input.right',
    description: '输入框右侧按钮区（发送键之前）'
  },
  /** 设置页的一段（插件自己画卡片）。市场插件就把它的主面板挂在这里。 */
  'settings.section': { kind: 'list', dsh: 'settings.section', description: '设置页里的插件段落' },
  /*
   * T-431：`settings.general.item`（dsh 的通用设置页插件行）**不再登记**。
   *
   * 它原来是 T-396 为 `dsh-composer-ease` 这类「一行开关」插件开的，后来 T-429 给了插件
   * 独立设置页签，同一批开关就分居两处。老大 11-20 裁定撤掉设置→外观那一处。
   * 不保留「登记了但没出口」—— 插件 inject 拿到成功回调却永远看不见，是静默丢失；
   * 删掉后走现成机制：`slot-seat.ts` 的 onUnimplementedSlot 记账 + 日志说一句。
   */
  /** 插件自己的配置区（市场插件往里放 bundle 配置）。 */
  'plugins.bundle.config': {
    kind: 'list',
    dsh: 'plugins.bundle.config',
    description: '插件中心里的配置区'
  },
  /**
   * 左侧栏最底部一条（dsh 的 `SIDEBAR_FOOTER_ACTION_SLOT`）。
   *
   * 市场里「纯浏览器」的 ui 套件（如会话 ID 面板）就挂这里：它们先 `slots.inject`
   * 探一下，探不到就整块不画 —— 座位不存在等于功能没装。
   */
  'sidebar.footer': {
    kind: 'list',
    dsh: 'sidebar.footer.action',
    description: '左侧栏底部动作条'
  },
  /**
   * T-441：侧栏面板项（dsh 的 `sidebar.panellist`）。
   *
   * 插件在这一座注册的是**一个图标按钮**（`{ name, id, order, label }` + 图标组件），
   * 点了之后主区切到它在 `layout.main` 里注册的同名 `key`。
   * 侧栏渲染成一行一个按钮，与内置导航项同款；`order` 只在同一个 `priority` 内生效。
   */
  'sidebar.item': {
    kind: 'list',
    dsh: 'sidebar.panellist',
    description: '左侧栏面板项（插件图标 + 主区面板入口）'
  },
  /**
   * T-626-73：右侧栏插件 tab 的标题节点（上游 `sidebar.right.pane.tab.title`，keyed 座）。
   *
   * 插件按 tab 类型的 `id` 注册标题组件；宿主 tab 头按 `key` 精确派发。
   * 未注册时回退到打开 tab 时捕获的 `title(address)` 文本。
   */
  'sidebar.right.pane.tab.title': {
    kind: 'keyed',
    dsh: 'sidebar.right.pane.tab.title',
    description: '右侧栏插件 tab 的标题组件（按 tab id 派发）'
  },
  /**
   * T-478：右侧栏里插件 tab 的**身体**（插件注册的 tab 类型在 `sidebarRightTabs` 服务上）。
   *
   * 两段注册各管一半：服务给 tab 类型（标题 / 图标 / 排序），这一座给内容组件，
   * 靠 `key` 与 tab 的 `id` 配对（壁纸引擎：`key: 'dsh-plugin-wallpaper-engine/library'`）。
   * 由 `RightPanel` 渲染 —— 激活哪个插件 tab 就画哪一条。
   */
  'sidebar.right.pane.tab': {
    kind: 'list',
    dsh: 'sidebar.right.pane.tab',
    description: '右侧栏插件 tab 的内容'
  },
  /**
   * T-626-70：dsh 的 `sidebar.session.action`（新会话行·内层内容 HOC 层，`hoc` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts:99`）：owner props
   * `SidebarSessionActionOwnerProps { wide?: boolean }`；占位者收 `children`（宿主内层内容），
   * 转发内容落在 `[data-slot-children="sidebar.session.action"]`；无占位者直接渲染 children。
   * 挂载：`WorkspaceSidebar` 新会话行（`new-chat` 分支）。
   */
  'sidebar.session.action': {
    kind: 'hoc',
    dsh: 'sidebar.session.action',
    description: '新会话行·内层内容 HOC 层（挂载：WorkspaceSidebar 新会话行）'
  },
  /**
   * T-626-38：dsh 的 `conversation.approval.detail`（审批卡片 · 工具调用详情，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-approval/src/client/contract/slots.ts:47`）：owner props
   * `ApprovalDetailOwnerProps { callId: ToolCallId }`；summary：Optional detail for the Tool call
   * correlated with an approval request. 挂载：`ConfirmDialogProvider` 正文（`dialog.callId` 存在
   * 且 entries 非空时由本座取代 description）；不注册内置条目，空座回落现有 description。
   * 子 agent 卡片内联审批区本轮未挂（§六 / §八）。
   */
  'conversation.approval.detail': {
    kind: 'single',
    dsh: 'conversation.approval.detail',
    description: '审批卡片 · 工具调用详情（conversation.approval.detail）'
  },
  /**
   * T-441：主区面板（dsh 的 `main`）。
   *
   * dsh 的 `main` 是「按 key 选一个显示」：会话自己是 `key: 'conversation'`，
   * 插件注册 `{ name: 'main', key: '<自己的 id>' }`，由侧栏 `sidebar.panellist` 的图标切过去。
   * 目前没有激活的 key 时一律显示内置会话 —— 也就是「没插件时界面与以前一字不差」。
   */
  'layout.main': {
    kind: 'list',
    dsh: 'main',
    description: '主区面板（按 key 切换，未选中时显示会话）'
  },

  /*
   * ===== T-497：补装的 7 个座位（t3-iter-12 刀 1）=====
   *
   * 这些名字**直接取 dsh 原名做 key**，与 `shell.overlay` / `settings.section` /
   * `sidebar.right.pane.tab` 同一种写法。好处是 `slot-seat.ts` 的 `resolveSlotName`
   * 第一跳 `isSlotName(name)` 就命中，不必绕 `dshSlotToOurSlot` 再查一遍；
   * 也没有第二个名字要维护。
   *
   * **补进表 ≠ 已兑现**：表和落点必须同时到位，否则插件 `slots.inject` 探到「有」、
   * 注册成功，界面上却什么都不出现 —— 比“座位未实现”更难查（那种至少有 warn）。
   * 所以每个条目的 description 里写清挂载点。
   */

  /** T-497 #1：输入框容器内、编辑区下方的一排 dock 条（composer-plus 的工具栏）。 */
  'conversation.composer.dock': {
    kind: 'list',
    dsh: 'conversation.composer.dock',
    description: '输入框编辑区下方的 dock 条（挂载：InputArea）'
  },
  /**
   * T-497 #2：与 #1 同一处渲染，但**是两个座位，不合并**。
   *
   * dsh 侧这两个名字各自独立（`composer.dock` 是工具条、`input.dock` 是输入区附加条），
   * 插件按自己的语义选一个注册。合并会让“注进 A 却画在 B”变成静默错位。
   */
  'conversation.input.dock': {
    kind: 'list',
    dsh: 'conversation.input.dock',
    description: '输入框附加 dock 条（挂载：InputArea，与 composer.dock 分开渲染）'
  },
  /** T-497 #3：会话右上角竖向浮动动作块（终端 / 文件 / 摘要）里追加一栏。 */
  'conversation.session.header.utilities': {
    kind: 'list',
    dsh: 'conversation.session.header.utilities',
    description: '会话头部右上角动作区（挂载：SessionConversationPane）'
  },
  /** T-497 #4：会话右键菜单里的一项。 */
  'sidebar.workspaces.session.menu.item': {
    kind: 'list',
    dsh: 'sidebar.workspaces.session.menu.item',
    description: '会话右键菜单项（挂载：workspace-sidebar-items）'
  },
  /** T-497 #5：会话行 hover 时右侧的行内动作按钮。 */
  'sidebar.workspaces.session.row.action': {
    kind: 'list',
    dsh: 'sidebar.workspaces.session.row.action',
    description: '会话行内动作按钮（挂载：workspace-sidebar-items）'
  },
  /**
   * T-497 #6：「自定义扩展」里每个插件行。
   *
   * 注意与市场的账不混：市场装的东西归市场自己管，这一座只是**给插件一个占位**，
   * `marketManaged` 过滤照旧 —— 我们不因为开了这个座位就接管市场的安装/卸载。
   */
  'settings.plugin.item': {
    kind: 'list',
    dsh: 'settings.plugin.item',
    description: '自定义扩展里的插件行（挂载：ExtensionPanel）'
  },
  /** T-497 #7：设置页签左侧图标位（dshmarket 要把自己的图标放上去）。 */
  'settings.section.icon': {
    kind: 'list',
    dsh: 'settings.section.icon',
    description: '设置页签图标位（挂载：SettingsPage）'
  },
  /**
   * T-511 §八移交：输入框左下「模型」按钮旁的标签位。
   *
   * 插件可以在这里显示自己的模型名/倍率等；没插件时保持现在我们自己的文本，
   * 所以它是 list 座而且**不抢占**内置文本 —— 内置那条不注册，只在列表非空时追加。
   */
  'conversation.input.model.label': {
    kind: 'list',
    dsh: 'conversation.input.model.label',
    description: '输入框模型按钮旁的标签位（挂载：InputArea 模型按钮）'
  },
  /**
   * T-626-4：dsh 的 `conversation.session.header.actions`（会话标题旁动作，上游 `ui-conversation` `slots.ts:414`）。
   *
   * 挂载：`SessionConversationPane` 右上动作块（`conversation.session.header.utilities` 之前）。
   * **约定是按钮级座位** —— 插件若塞大块内容会盖住消息，不做额外限高，有真例子再收。
   */
  'conversation.session.header.actions': {
    kind: 'list',
    dsh: 'conversation.session.header.actions',
    description: '会话标题旁动作（挂载：SessionConversationPane 右上动作块；按钮级）'
  },
  /**
   * T-626-1：dsh 的 `conversation.input.model`（输入框模型选择器，`single` / `session`）。
   *
   * 上游是**取代语义**（`replaceRisk: 'shadows-shipped-ui'`）：插件注册即取代内置模型选择器。
   * 挂载：`composer-toolbar`（只读态优先于本座；无条目时回落 `ModelSwitcher`）。
   */
  'conversation.input.model': {
    kind: 'single',
    dsh: 'conversation.input.model',
    description: '输入框模型选择器（挂载：composer-toolbar；插件注册后取代内置）'
  },
  /**
   * T-626-17：dsh 的 `conversation.input.model.options`（模型选择菜单里的选项区，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-model-selection/src/client/slots.ts:54`）：owner props `ModelMenuControls`
   * （`locked` / `dismiss` / `reportFailure` / `openPane`）；根 `PopoverContent` 内 provider 列表之后。
   * 仅在 `conversation.input.model` 未被插件接管（内置 `ModelSwitcher` 在挂）时可用。
   */
  'conversation.input.model.options': {
    kind: 'list',
    dsh: 'conversation.input.model.options',
    description:
      '模型选择菜单里的选项区（conversation.input.model.options；仅在内置 ModelSwitcher 在挂时可用）'
  },
  /**
   * T-626-80：dsh 的 `conversation.input.model.pane`（输入框模型菜单的插件二级面板，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-model-selection/src/client/slots.ts:70`）：keyed 座，
   * owner props `ModelMenuControls`（`locked` / `dismiss` / `reportFailure`）；
   * 插件选项条目调用 `openPane({ key, title })` 后，按 `entryKey` 派发到该座。
   * 挂载：内置 `ModelSwitcher` 的 `PopoverContent`（根菜单与二级面板二选一）；
   * 无匹配 key 时 `openPane` 忽略、保持根菜单（空座不渲染）。
   */
  'conversation.input.model.pane': {
    kind: 'keyed',
    dsh: 'conversation.input.model.pane',
    description:
      '输入框模型菜单的插件二级面板（conversation.input.model.pane；仅在内置 ModelSwitcher 在挂时可用）'
  },
  /**
   * T-626-78：dsh 的 `conversation.input.model.teamIcon`（输入框模型触发器前的 Team 图标，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-model-selection/src/client/slots.ts:103`）：owner props `{ size }`；
   * 无贡献时走内置图标（上游展开态省略、紧凑态用 Models 图标；本仓触发器始终展开，故无贡献时原样不动）。
   * 挂载：内置 `ModelSwitcher` 的触发器图标位（无条目时回落 `AutoModelIcon` / `ModelIcon`）。
   */
  'conversation.input.model.teamIcon': {
    kind: 'single',
    dsh: 'conversation.input.model.teamIcon',
    description:
      '输入框模型触发器前的 Team 图标（conversation.input.model.teamIcon；仅在内置 ModelSwitcher 在挂时可用）'
  },
  /**
   * T-626-2：dsh 的 `conversation.input.permission`（输入框权限控件，`single` / `session`）。
   *
   * 取代语义；宿主开关 `showPermissionControl` 仍然把关。挂载：`composer-toolbar` 右侧组。
   */
  'conversation.input.permission': {
    kind: 'single',
    dsh: 'conversation.input.permission',
    description: '输入框权限控件（挂载：composer-toolbar；插件注册后取代内置 PermissionControl）'
  },
  /**
   * T-626-3：dsh 的 `conversation.input.activity`（模型选择器后的紧凑活动位，`single` / `session`）。
   *
   * 挂载：`composer-toolbar`；不实现上游「展开时收起普通附件控件」的让位（`onActiveChange` 传稳定 no-op）。
   */
  'conversation.input.activity': {
    kind: 'single',
    dsh: 'conversation.input.activity',
    description: '模型选择器后的紧凑活动位（挂载：composer-toolbar；不实现展开时收起附件控件的让位）'
  },
  /**
   * T-626-6：dsh 的 `sidebar.workspaces.header.action`（工作区标题栏动作，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:212`）：owner props
   * `{ busy, addWorkspace(path) }`，每个条目只渲染一个 16px 图标按钮。
   * 挂载：`WorkspaceSidebar` 项目区标题栏，`+` 按钮之后。
   */
  'sidebar.workspaces.header.action': {
    kind: 'list',
    dsh: 'sidebar.workspaces.header.action',
    description: '工作区标题栏动作（挂载：WorkspaceSidebar 项目区标题栏；按钮级，每项一个 16px 图标按钮）'
  },
  /**
   * T-626-7：dsh 的 `settings.action`（设置页头部动作，`list` / `root`）。
   *
   * 上游 summary：`Optional actions rendered in the content-column header before Close.`
   * 挂载：`SettingsPage` 头部，窗口控制按钮之前。
   */
  'settings.action': {
    kind: 'list',
    dsh: 'settings.action',
    description: '设置页头部动作（挂载：SettingsPage 头部，窗口控制按钮之前）'
  },
  /**
   * T-626-8：dsh 的 `settings.header`（设置页标题文本位，`single` / `root`）。
   *
   * 上游 summary：`The panel title text seat.`；取代语义（`replaceRisk: 'shadows-shipped-ui'`）。
   * 挂载：`SettingsPage` 头部标题；无插件条目时回落内置标题。
   */
  'settings.header': {
    kind: 'single',
    dsh: 'settings.header',
    description: '设置页标题文本位（挂载：SettingsPage 头部；插件注册后取代内置标题）'
  },
  /**
   * T-626-9：dsh 的 `conversation.input.plan`（输入框计划模式控件，`single` / `session`）。
   *
   * 上游 summary：`Plan control inside the composer tool row;`；取代语义。
   * owner props `{ locked }`；挂载：`composer-toolbar` 左组（`+` 菜单之前）。
   * 内置计划开关仍在 `+` 菜单里，不注册进座位（座位只在有插件条目时画）。
   */
  'conversation.input.plan': {
    kind: 'single',
    dsh: 'conversation.input.plan',
    description: '输入框计划模式控件（挂载：composer-toolbar 左组；插件注册后取代内置计划控件）'
  },
  /**
   * T-626-10：dsh 的 `conversation.chat.assistant-actions`（已落定 assistant 消息的动作条，`list` / `session`）。
   *
   * 上游契约（`slot-catalog.ts`）：owner props `{ messageId: MessageId }`；
   * 只有有 durable `messageId` 的消息才提供动作位。挂载：`AssistantMessage/action-bar`，
   * 与内置动作（复制 / fork / 更多菜单）并列；空座渲染 null，没插件时动作条一字不差。
   */
  'conversation.chat.assistant-actions': {
    kind: 'list',
    dsh: 'conversation.chat.assistant-actions',
    description: '已落定 assistant 消息的动作条（挂载：AssistantMessage/action-bar；与内置动作并列）'
  },
  /**
   * T-626-11：dsh 的 `conversation.chat.user-actions`（durable user 消息的动作条，`list` / `session`）。
   *
   * 上游契约（`slot-catalog.ts`）：owner props `{ messageId: MessageId }`；
   * 每一条 durable user 消息一个动作位，没有 durable 身份的消息不提供动作位。
   * 挂载：`UserMessage` 动作行（与内置动作复制 / 编辑 / 更多菜单并列）；空座渲染 null，
   * 没插件时动作条一字不差。
   */
  'conversation.chat.user-actions': {
    kind: 'list',
    dsh: 'conversation.chat.user-actions',
    description: 'durable user 消息的动作条（挂载：UserMessage；与内置动作并列）'
  },
  /**
   * T-626-64：dsh 的 `conversation.chat.user.images`（用户消息图片组，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:497`）：owner props
   * `MessageImagesOwnerProps`（含 pending / local-echo 预览）；取代语义（`shadows-shipped-ui`）。
   * 挂载：`UserMessage` 图片组区块；无条目时回落内置 `UserImageAttachmentView` 列表。
   * 本仓无 `MessageImageSource` / Gateway `loadImage`，owner props 最小映射为 `{ images, align: 'end' }`。
   */
  'conversation.chat.user.images': {
    kind: 'single',
    dsh: 'conversation.chat.user.images',
    description: '用户消息图片组（含 pending / local-echo 预览）（conversation.chat.user.images）'
  },
  /**
   * T-626-39：dsh 的 `conversation.chat.markdown.fence`（Markdown 代码块外层，`hoc` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:442`）：`kind: 'hoc'` /
   * `scope: 'session'`；owner props `MarkdownDelegateFenceInfo { lang, code, streaming, meta? }`；
   * summary：Language-keyed layers around one Markdown fence in the Chat flow; the content is the
   * plain code block. 挂载：`markdown-renderer.tsx` 的 `CodeBlock` 边界（聊天正文；默认代码块作为
   * children 传进层链）；无条目时原样渲染；不改高亮 / 复制按钮逻辑。
   */
  'conversation.chat.markdown.fence': {
    kind: 'hoc',
    dsh: 'conversation.chat.markdown.fence',
    description: 'Markdown 代码块外层（hoc 层）（conversation.chat.markdown.fence）'
  },
  /**
   * T-626-40：dsh 的 `conversation.chat.node`（聊天节点渲染器，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:471`）：`kind: 'keyed'` /
   * `scope: 'session'`；注册 `{ key }` 必填（上游 20 个 `ChatNodeKind` key）；owner props
   * `ChatNodeOwnerProps`；summary：Final Chat node renderer, keyed by ChatNodeKind.
   * 挂载：`components/chat/MessageItem.tsx` 的 `MessageItemInner` 行级分派（在
   * context-compression / live-compression / role 分派之前）；本仓无上游 ChatNode 模型，
   * 只映射可判定的本地种类 → key（`user` / `assistant` / `context-compression` /
   * `live-compression`），其余不派发、回落内置分派；owner props 传可得子集
   * （kind / item / message / messageId / sessionId / isStreaming / renderMode）。
   */
  'conversation.chat.node': {
    kind: 'keyed',
    dsh: 'conversation.chat.node',
    description: '聊天节点渲染器（keyed，key = ChatNodeKind）（conversation.chat.node）'
  },
  /**
   * T-626-41：dsh 的 `conversation.chat.reasoning.body`（思考过程正文，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:509`）：`kind: 'single'` /
   * `scope: 'session'`；owner props `ReasoningBodyOwnerProps { rawText, text, running }`；
   * summary：Expanded reasoning body with raw and display-ready text. 挂载：`ThinkingBlock`
   * 展开正文容器（`:177-263`）；不注册内置条目，空座回落现有流式裸文本 / Markdown 分支。
   */
  'conversation.chat.reasoning.body': {
    kind: 'single',
    dsh: 'conversation.chat.reasoning.body',
    description: '思考过程正文（conversation.chat.reasoning.body）'
  },
  /**
   * T-626-65：dsh 的 `conversation.plan-review.actions`（计划评审动作，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-user-questions/src/client/contract/slots.ts:21`）：owner props
   * `PlanReview`；summary：Actions for the exact plan under review; approval remains with the
   * question composer. 挂载：`PlanReviewCard` 动作条 flex 容器末尾（Implement / Adjust 之后）。
   * 本仓 list 注册未建模 `id` / `order` / `label`，按 priority / 注册序追加，不扩 `SlotSpec`。
   */
  'conversation.plan-review.actions': {
    kind: 'list',
    dsh: 'conversation.plan-review.actions',
    description: '计划评审动作（exact plan under review 的动作条）（conversation.plan-review.actions）'
  },
  /**
   * T-626-12：dsh 的 `conversation.input.overlay`（输入框浮层，`list` / `session`）。
   *
   * 上游契约（`slot-catalog.ts`）：owner props 为空（`ownerProps: []`）；
   * 插件可把命令面板、斜杠菜单、反馈弹窗等浮层挂进 composer 卡片（fixed 浮层需自行 portal 到 `document.body`）。
   * 挂载：`InputArea` 的 `composer-shell` 内（`ComposerToolbar` 之后）；空座渲染 null，
   * 没插件时输入框一字不差。
   */
  'conversation.input.overlay': {
    kind: 'list',
    dsh: 'conversation.input.overlay',
    description: '输入框浮层（挂载：InputArea composer-shell 内）'
  },
  /**
   * T-626-18：dsh 的 `conversation.input.placeholder`（输入框占位符，`chain` / `session`）。
   *
   * 上游模式：插件按 `sessionId` 选路（`select(owner)` 返回非 null 即命中），
   * 命中结果作为 `matched` 传给组件替换输入框占位符；全 null 时回落宿主默认文案。
   * 挂载：`InputArea` 的 `ComposerEditorArea` placeholder；无条目或无 sessionId 时不挂载。
   */
  'conversation.input.placeholder': {
    kind: 'chain',
    dsh: 'conversation.input.placeholder',
    description: '输入框占位符（挂载：InputArea；chain 选路，matched 替换默认占位）'
  },
  /**
   * T-626-13：dsh 的 `conversation.input.attachments`（草稿附件栏 / 拖放目标，`single` / `session-maybe`）。
   *
   * 上游是**取代语义**：插件注册即接管草稿附件展示与拖放提示；无条目时回落内置 `ImagePreviewStrip`。
   * 挂载：`InputArea`；`scope: session-maybe`，新会话草稿（无 sessionId）同样可用。
   */
  'conversation.input.attachments': {
    kind: 'single',
    dsh: 'conversation.input.attachments',
    description: '草稿附件栏 / 拖放目标（挂载：InputArea；插件注册后接管附件展示）'
  },
  /**
   * T-626-42：dsh 的 `conversation.composer`（输入框整体，`chain` / `session`）。
   *
   * 上游 `chain` 座位（`packages/client/ui-conversation/src/client/contract/slots.ts:294`）：
   * owner props `{ sessionId, session, pendingInteraction }`；插件 `select(owner)` 返回非 null
   * 即命中并作为 `matched` 传给组件，全 null 回落内置输入框。
   * 只接会话页（`SessionConversationPane`）；`pendingInteraction` 本仓无统一模型，传 `undefined`。
   * 固定浮层需插件自行 portal 到 `document.body`。
   */
  'conversation.composer': {
    kind: 'chain',
    dsh: 'conversation.composer',
    description: '输入框整体（挂载：SessionConversationPane；chain 选路，matched 替换内置输入框）'
  },
  /**
   * T-626-16：dsh 的 `conversation.composer.bar`（输入框工具条整体容器，`single` / `session-maybe`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:346`）：owner props
   * `ComposerBarOwnerProps`；取代语义（`shadows-shipped-ui`）。挂载：`ComposerBarSeat` 薄 wrapper
   * （会话页 / 浮窗 / 首页 / 项目首页）；无条目时回落内置 `InputArea`。
   * 仅在未被 `conversation.composer` 取代时可用。
   */
  'conversation.composer.bar': {
    kind: 'single',
    dsh: 'conversation.composer.bar',
    description:
      '输入框工具条整体容器（conversation.composer.bar；仅在未被 conversation.composer 取代时可用）'
  },
  /**
   * T-626-24：dsh 的 `sidebar.session.row.leading`（会话行前置（左），`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:167`）：owner props
   * `SessionRowScheduleOwnerProps`；挂载：`SessionItem` 行内（`Loader2` 之后、标题之前）。
   * 空座不渲染，没插件时会话行一字不差。
   */
  'sidebar.session.row.leading': {
    kind: 'list',
    dsh: 'sidebar.session.row.leading',
    description: '会话行前置（左）（sidebar.session.row.leading）'
  },
  /**
   * T-626-25：dsh 的 `sidebar.session.row.trailing`（会话行后置（右），`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:176`）：owner props
   * `SessionRowTrailingOwnerProps`；条目为行尾时间之后、固定标记之前的非交互图标。
   * 挂载：`SessionItem` 行内时间 span 之后、`</button>` 前；默认常显，hover 时随
   * `group-hover:opacity-0` 让位给现有悬停动作浮层（同相对时间标签的写法，互斥不重叠）。
   */
  'sidebar.session.row.trailing': {
    kind: 'list',
    dsh: 'sidebar.session.row.trailing',
    description: '会话行后置（右）（sidebar.session.row.trailing）'
  },
  /**
   * T-626-56：dsh 的 `sidebar.brand.mark`（侧栏品牌标，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts:43`）：owner props
   * `{ size: number }`；取代语义（`shadows-shipped-ui`）。挂载：`WorkspaceSidebar` 顶部标题栏
   * （品牌名之前）；无条目不渲染，不造内置 logo。
   */
  'sidebar.brand.mark': {
    kind: 'single',
    dsh: 'sidebar.brand.mark',
    description: '侧栏品牌标（sidebar.brand.mark）'
  },
  /**
   * T-626-57：dsh 的 `sidebar.brand.name`（侧栏品牌名，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts:48`）：取代语义
   * （`shadows-shipped-ui`）。挂载：`WorkspaceSidebar` 顶部标题栏（替换原品牌名 div）；
   * 无条目时回落内置显示名。
   */
  'sidebar.brand.name': {
    kind: 'single',
    dsh: 'sidebar.brand.name',
    description: '侧栏品牌名（sidebar.brand.name）'
  },
  /**
   * T-626-61：dsh 的 `sidebar.settings`（侧栏底部设置入口，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts:84`）：owner props
   * `{ wide?: boolean }`；取代语义（`shadows-shipped-ui`）。挂载：`WorkspaceSidebar` 底部
   * （`sidebar.footer` 之后；插件注册后替换内置设置按钮，`APP_VERSION_LABEL` 随按钮一起被替换）。
   */
  'sidebar.settings': {
    kind: 'single',
    dsh: 'sidebar.settings',
    description: '侧栏设置入口（sidebar.settings；取代时 APP_VERSION_LABEL 随按钮一起被替换）'
  },
  /**
   * T-626-71：dsh 的 `settings.models.provider-card`（模型服务商卡片·适配器扩展区，`keyed` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings-models/src/client/slot-contract.ts:35`）：owner props
   * `ProviderCardExtrasOwnerProps { provider, configured, keyConfigured }`；按 serving adapter 的
   * namespace 作 `entryKey` 精确派发，无 registrant 不渲染。挂载：`ProviderConfigPanel`（与只读投影
   * `ProviderPluginNotice` 同步挂）；本仓无 profile 解析，owner props 用 `apiKey` / `requiresApiKey` 近似。
   */
  'settings.models.provider-card': {
    kind: 'keyed',
    dsh: 'settings.models.provider-card',
    description:
      '模型服务商卡片·适配器扩展区（挂载：ProviderConfigPanel / ProviderPluginNotice；owner props 用 apiKey/requiresApiKey 近似）'
  },
  /**
   * T-626-66：dsh 的 `settings.models.sign-in`（凭证编辑器前的账户登录入口，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings-models/src/client/slot-contract.ts:37`）：
   * summary `Optional account login choice before the credential editor.`；取代语义
   * （`shadows-shipped-ui`）。挂载：`ProviderConfigPanel` API Key 段之前（凭证编辑器前）；
   * 空座不渲染，现有 `ProviderAuthPanel` 页签保持不动。
   */
  'settings.models.sign-in': {
    kind: 'single',
    dsh: 'settings.models.sign-in',
    description: '模型设置·凭证编辑器前的账户登录入口（settings.models.sign-in）'
  },
  /**
   * T-626-83：dsh 的 `settings.onboarding`（设置 · 新手引导条目，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:94`）：
   * owner props `{ stepId, explicit?, complete, openSection }`；上游 `SettingsRoot` 在主会话
   * 还是空白时取**第一条未完成的**条目整屏挂出（`only: step.id`），条目自己决定显不显示、
   * 调 `complete()` 交棒下一条。挂载：`ChatHomePage` 经 `OnboardingStepHost`（本仓的
   * 「主会话空白」= 首页）；无条目时不渲染任何东西（界面一字不变）。
   */
  'settings.onboarding': {
    kind: 'list',
    dsh: 'settings.onboarding',
    description: '设置 · 新手引导条目（settings.onboarding）'
  },
  /**
   * T-626-67：dsh 的 `sidebar.right.tab.files.actions`（右栏文件页·目录动作（刷新控件之后），`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-sidebar-files/src/client/index.ts:46-52`）：owner props
   * `{ absolutePath: string }`；挂载：`AgentFileTreeToolbar` 刷新按钮之后。
   * 本仓右栏无 sessionId，不伪造 session；按单据 §六传可用的刷新上下文 `{ refreshTree }`。
   */
  'sidebar.right.tab.files.actions': {
    kind: 'list',
    dsh: 'sidebar.right.tab.files.actions',
    description: '右栏文件页·目录动作（刷新控件之后）（sidebar.right.tab.files.actions）'
  },
  /**
   * T-626-68：dsh 的 `sidebar.right.tab.menu.item`（右栏 tab 动作菜单·尾部附加项，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-sidebar-right/src/client/contract/slots.ts:105`）：owner props
   * `SidebarRightTabMenuOwnerProps { tab: TabRecord; dismiss: () => void }`；挂载：`RightPanelHeader`
   * 的面板动作菜单（⋯ / `panelActions`）末尾。本仓无 `TabRecord`，传本仓 `RightPanelTabInstance`。
   */
  'sidebar.right.tab.menu.item': {
    kind: 'list',
    dsh: 'sidebar.right.tab.menu.item',
    description: '右栏 tab 动作菜单·尾部附加项（sidebar.right.tab.menu.item）'
  },
  /**
   * T-626-69：dsh 的 `conversation.chat.user.before`（用户消息气泡上方的消息来源装饰，`chain` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:485`）：`kind: 'chain'`，owner props
   * `UserBeforeOwnerProps { source: unknown; kind: 'user' | 'steering' }`；selector 按 durable `source`
   * 与 row kind 选一个组件，命中结果作为 `matched`；无命中不渲染；steering / pending 行不渲染该座。
   * 挂载：`UserMessage` 气泡上方（`insertedPending` / `source === 'quoted'` 标签之后）；
   * 本仓无 `steering` 行类型，`kind` 只传 `'user'`，`source` 原样透传不解释。
   */
  'conversation.chat.user.before': {
    kind: 'chain',
    dsh: 'conversation.chat.user.before',
    description: '用户消息气泡上方的消息来源装饰（conversation.chat.user.before）'
  },
  /**
   * T-626-27：dsh 的 `conversation.header`（会话视图顶部整条，`single` / `session-maybe`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:237`）：owner props 空；
   * 取代语义（`shadows-shipped-ui`）。挂载：`TitleBar` 左侧导航 / 会话标题段；窗口控制区
   * (`WindowControls`) 与拖拽外壳 `<header>` 保留在外，插件接管后不负责窗口按钮（§六 / §八）。
   */
  'conversation.header': {
    kind: 'single',
    dsh: 'conversation.header',
    description: '会话视图顶部整条（挂载：TitleBar 导航/会话标题段；窗口控制区保留在外）'
  },
  /**
   * T-626-15：dsh 的 `conversation.header.leading`（会话头部左侧全局导航位，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:266`）：owner props
   * `ConversationHeaderLeadingOwnerProps`（无专属字段）；挂载：`TitleBar` 左侧组，侧栏开关之后、
   * 会话标题之前；`scope: 'root'` 不挂 `isSessionPage` 条件。`<header>` 带 `titlebar-drag`，
   * 插件交互按钮请自加 `titlebar-no-drag`。
   */
  'conversation.header.leading': {
    kind: 'single',
    dsh: 'conversation.header.leading',
    description: '会话头部左侧全局导航位（挂载：TitleBar 侧栏开关后、标题前；插件按钮需 titlebar-no-drag）'
  },
  /**
   * T-626-28：dsh 的 `conversation.session.header.lineage`（会话血缘 / 分支指示，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:248`）：owner props
   * `ConversationHeaderLineageOwnerProps { lineageSessionId; displayTitle; openTitle? }`；
   * 取代语义（`shadows-shipped-ui`）。挂载：`TitleBar` 会话页标题位（`isSessionPage` 且有胜者时用
   * SlotOutlet 取代原 span，否则回落原 span）；本仓无线系会话，`openTitle` 无真实数据源 → 省略；
   * 标题区裁剪溢出，浮层需插件自行 portal。
   */
  'conversation.session.header.lineage': {
    kind: 'single',
    dsh: 'conversation.session.header.lineage',
    description: '会话血缘 / 分支指示（挂载：TitleBar 会话页标题位；无条目回落原 span）'
  },
  /**
   * T-626-14：dsh 的 `conversation.session.header.corner`（会话头部最右角控件，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:277`）：owner props
   * `ConversationHeaderCornerOwnerProps`（无专属字段）；取代语义（`shadows-shipped-ui`）。
   * 上游 summary：The header's far-right corner, past the utilities' edge and into the header's
   * own padding, for one control. 挂载：`SessionConversationPane` 头部浮层最右端（「更多」按钮之后）；
   * 本仓会话头部分散（标题在 `TitleBar`），按 §六 近似落点；无条目时不渲染节点。
   */
  'conversation.session.header.corner': {
    kind: 'single',
    dsh: 'conversation.session.header.corner',
    description: '会话头部最右角控件（挂载：SessionConversationPane 头部浮层最右端）'
  },
  /**
   * T-626-29：dsh 的 `conversation.session.header.views.actions`（会话视图切换动作，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:283`）：owner props
   * `ConversationViewActionsOwnerProps { entries; onOpen; onPinnedChange; onDismiss }`；summary：
   * Rows of the View tab row's More menu; the header shows More only while this list has registrations.
   * 挂载：`SessionConversationPane` 头部浮层「更多」菜单（现有菜单项之后；空座不渲染）。
   * 本仓无 View 体系，按 §六/§八 最小挂载：`entries: []`，`onOpen` / `onPinnedChange` 为 no-op，
   * `onDismiss` 真正关菜单。
   */
  'conversation.session.header.views.actions': {
    kind: 'list',
    dsh: 'conversation.session.header.views.actions',
    description: '会话视图切换动作（挂载：SessionConversationPane 头部「更多」菜单项之后）'
  },
  /**
   * T-626-19：dsh 的 `conversation.chat.aside`（聊天旁栏（会话级 aside 层），`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:456`）：`kind: 'single'` /
   * `scope: 'session'`；owner props 无专属字段（上游 `ChatAside` 以空对象 `{}` 调 `renderSlot`，
   * 本仓按同批口径传真实存在的 `sessionId`）。summary：`One Session-level occupant beside the
   * transcript, such as a summary panel.` 上游零高度绝对定位层，插件自行定位、开启 pointer-events。
   * 挂载：`SessionConversationPane` 消息区容器内的绝对定位兄弟层（`z-20` 低于 `z-30` 动作块、
   * `pointer-events-none`；空会话 / 无消息不挂载）。上游层发布 `--dsh-chat-aside-gutter`，本仓先发布
   * `0px` 占位（不改消息列宽逻辑，见单据 §六/§八）。
   */
  'conversation.chat.aside': {
    kind: 'single',
    dsh: 'conversation.chat.aside',
    description: '聊天旁栏（会话级 aside 层）（conversation.chat.aside）'
  },
  /**
   * T-626-21：dsh 的 `conversation.chat.flow`（聊天消息流容器（行列表），`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:459`）：owner props
   * `ChatFlowOwnerProps`（`entries` / `pendingInputs` / `lastInputTurn` / `deferCollapse` ...）；
   * summary：`Ordered Chat rows and local echoes with viewport-bound visibility hooks.`
   * 挂载：`VirtualListContent` 滚动容器内（保留外层 overflow-y-auto / onScroll / 置顶条 /
   * 回复轨 / 滚到底），有注册条目时用 SlotOutlet 取代虚拟行渲染，否则走现有虚拟列表。
   * 静态 `exportAll` 导出分支与空态分支不挂，`TranscriptMessageList`（子代理详情）不挂；
   * `MessageList` 也被 `floating-chat-window` 使用 ⇒ 浮窗同样生效（§六1）。本仓无 pending 输入
   * 队列与 `ChatNodeOwnerProps` 数据（cwd/openFile/...），只传 `entries` 与 `pendingInputs: []`。
   */
  'conversation.chat.flow': {
    kind: 'single',
    dsh: 'conversation.chat.flow',
    description: '聊天消息流容器（行列表）（conversation.chat.flow）'
  },
  /**
   * T-626-20：dsh 的 `conversation.view`（会话视图（一次一个），`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:289`）：owner props
   * `ConvViewOwnerProps { inspectCall; inspectRequest; viewRequest: ConversationViewRequest | null;
   * openView(view, focus); completeViewRequest() }`；summary：`Registered Conversation target Views,
   * rendered one at a time.` 上游 `renderSlot('conversation.view', owner, { only: viewId })` 按注册 `id`
   * 只渲染激活的那条。挂载：`SessionConversationPane` 视图区（内置 `MessageList` 位置）；本仓默认激活
   * `chat`，仅当注册 `id`（本仓 `panelId`）为 `chat` 的条目存在时用 `SlotOutlet`（`only` 传条目内部 id）
   * 取代 `MessageList`，否则保留内置；本轮无视图页签选择器，其它 id 需后续页签体系才可达（§六1 / §八）。
   * 替换后内置 `MessageList` 内的 `conversation.chat.flow` 随之消失（`chat.aside` 本仓挂在 pane 层，仍在）。
   */
  'conversation.view': {
    kind: 'list',
    dsh: 'conversation.view',
    description:
      '会话视图（一次一个）（conversation.view；替换后 conversation.chat.flow 随内置 MessageList 消失，chat.aside 仍在）'
  },
  /**
   * T-626-22：dsh 的 `conversation.session`（会话正文视图区，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:231`）：`kind: 'single'` /
   * `scope: 'session'`，owner props `{ view?: string }`；summary：`Strict per-Session Conversation body.`
   * 挂载：`SessionConversationPane` 视图区（`MessageList` 所在位置，不含会话头与 composer）；有注册条目时
   * 以 `<SlotOutlet name="conversation.session" props={{ sessionId: session.id }} />` 取代视图区，否则原样
   * 保留（`conversation.view` 守卫 → 内置 `MessageList`）；`InputArea`、底部终端、头部动作座位不动。
   * 上游 `conversation.view` 是其子座：`conversation.session` 被插件取代后，本仓不再挂载 `conversation.view`
   * （由接管方自管；§六2）。
   */
  'conversation.session': {
    kind: 'single',
    dsh: 'conversation.session',
    description: '会话正文视图区（conversation.session；被取代后 conversation.view 不再由宿主挂载）'
  },
  /**
   * T-626-26：dsh 的 `shell.bottom`（应用底部栏，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-layout/src/client/index.ts:98`）：`kind: 'single'` / `scope: 'root'`，
   * owner props 无专属字段；summary：`Full-width bottom content below all three columns.`
   * 取代语义（`shadows-shipped-ui`）。挂载：`MainLayout` 根 `flex-col` 下（侧栏 / 中栏 / 右栏之后、
   * overlay 之前）；无条目时不渲染包裹层，不留占位、界面与改动前一致。
   */
  'shell.bottom': {
    kind: 'single',
    dsh: 'shell.bottom',
    description: '应用底部栏（shell.bottom）'
  },
  /**
   * T-626-79：dsh 的 `shell.leading`（壳层左侧，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-layout/src/client/index.ts:118`）：`kind: 'single'` / `scope: 'root'`，
   * owner props 无专属字段；summary：`Window-chrome seat at the frame's top-left, over every main panel.`
   * 上游只在抽屉 / macOS 侧栏收起时挂载（`AppFrame.tsx` 的 `leadingMounted`），
   * 位于标题栏左侧、红绿灯旁边（`.leadingSeat` 绝对定位）。
   * 挂载：`MainLayout` 根容器（`relative`）下的绝对定位层，仅当左侧栏收起（`!leftSidebarOpen`）且
   * 有条目时渲染，位置在标题栏侧栏开关右侧（`left-11 top-1.5`，与 40px 标题栏按钮垂直居中）；
   * 空座不渲染任何节点，不改既有三栏行。
   */
  'shell.leading': {
    kind: 'single',
    dsh: 'shell.leading',
    description: '壳层左侧（挂载：左侧栏收起时，标题栏侧栏开关右侧的绝对定位层）'
  },
  /**
   * T-626-81：dsh 的 `rightbar`（右侧栏整列，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-layout/src/client/index.ts:86`）：`kind: 'single'` / `scope: 'root'`；
   * 取代语义（`shadows-shipped-ui`，上游由 `client-ui-sidebar-right` 的 `RightbarRoot` 占着）。
   * 挂载：`RightPanel` 整列容器位（外层带宽度逻辑的 div）；有插件条目时整列由它接管，
   * 内置右栏（裁剪层 + aside）仅在空座时回退；拖拽柄保留在外层（不在接管区域内），空座不渲染任何节点。
   * 上游 owner props 有 `{ width, viewportWidth, canShow }`，本仓无响应式 `viewportWidth` / `canShow` 数据 →
   * 不伪造，按单据 §六 不传 props。
   */
  'rightbar': {
    kind: 'single',
    dsh: 'rightbar',
    description: '右侧栏整列（挂载：RightPanel 整列容器位；插件注册后取代内置右栏）'
  },
  /**
   * T-626-48：dsh 的 `rightbar.session`（右侧栏 · 会话内容，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-sidebar-right/src/client/contract/slots.ts:43`）：`kind: 'single'` /
   * `scope: 'session'`；owner props `RightbarOwnerProps`（`{ width, viewportWidth, canShow }`）+
   * `{ active, retainTab }`；summary：`Session content selected by the root-scoped right Sidebar
   * controller.` 取代语义（`shadows-shipped-ui`）。挂载：`RightPanel` 内容区（`renderActivePanel`
   * 分发所在容器）；有注册条目时整个内容区由它取代，内置 tab 分发仅在空座时回退。
   * 本仓无响应式 `viewportWidth` / `canShow` 数据 → 只传真实可得的 `width`（已解析面板宽）。
   */
  'rightbar.session': {
    kind: 'single',
    dsh: 'rightbar.session',
    description: '右侧栏 · 会话内容（rightbar.session）'
  },
  /**
   * T-626-49：dsh 的 `settings.general.group`（通用设置分组，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:105`）：owner props
   * `SettingsGeneralGroupOwnerProps`（空标记）；summary：One titled group in General Settings.
   * 注册项带 `id` / `label` / `order`，页面拥有外壳卡片、注册项拥有内容与子槽声明。
   * 挂载：`GeneralPanel` 页尾（内置卡片之后）；按 `entry` 逐条包一张带标题的 `SettingsSection`
   * 卡片（标题取条目 `title`，兜底 pluginName / pluginId），卡内用 `SlotOutlet` 的 `only={entry.id}`
   * 只渲染该条；空座不渲染，没插件时界面与改动前一致。
   */
  'settings.general.group': {
    kind: 'list',
    dsh: 'settings.general.group',
    description: '设置 · 通用分组（settings.general.group）'
  },
  /**
   * T-626-50：dsh 的 `settings.general.group.data.item`（通用设置数据分组的插件条目，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:113`）：owner props
   * `SettingsGeneralItemOwnerProps`（空标记）；summary：Data and Session-log preferences.
   * 挂载：`GeneralPanel` 的内置「数据管理」分组卡片（沿用 T-626-49 的分组卡片形态）；
   * 空座不渲染，没插件时界面与改动前一致；不造假会话日志数据/服务，不改 `LogsPanel` 既有设置项。
   */
  'settings.general.group.data.item': {
    kind: 'list',
    dsh: 'settings.general.group.data.item',
    description: '设置 · 通用 · 数据子项（settings.general.group.data.item）'
  },
  /**
   * T-626-51：dsh 的 `settings.general.group.display.item`（通用设置显示分组的插件条目，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:107`）：owner props
   * `SettingsGeneralItemOwnerProps`（空标记）；summary：Session and work-step display preferences.
   * 挂载：`GeneralPanel` 的独立「显示」分组卡片（渲染密度卡片之后、朗读卡片之前，沿用 49 的分组卡片形态）；
   * 空座不渲染，没插件时界面与改动前一致；不改现有外观/渲染密度控件。
   */
  'settings.general.group.display.item': {
    kind: 'list',
    dsh: 'settings.general.group.display.item',
    description: '设置 · 通用 · 显示子项（settings.general.group.display.item）'
  },
  /**
   * T-626-52：dsh 的 `settings.general.group.interaction.item`（通用设置交互分组的插件条目，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:109`）：owner props
   * `SettingsGeneralItemOwnerProps`（空标记）；summary：Sending behavior, shortcuts, and link preferences.
   * 挂载：`ShortcutsPanel` 右栏内容末尾（`PluginShortcutsSection` 之后）；本仓只有快捷键页能挂
   * （发送行为 / 链接偏好不存在，见 §六），不新建设置区；空座不渲染，没插件时界面与改动前一致。
   */
  'settings.general.group.interaction.item': {
    kind: 'list',
    dsh: 'settings.general.group.interaction.item',
    description: '设置 · 通用 · 交互子项（settings.general.group.interaction.item）'
  },
  /**
   * T-626-54：dsh 的 `settings.general.group.updates.item`（通用设置更新分组的插件条目，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:115`）：owner props
   * `SettingsGeneralItemOwnerProps`（空标记）；summary：Release and update information.
   * 挂载：本仓 `AboutPanel` 的「应用更新」卡片之后（本仓更新入口就在这里，见 §六）；
   * 不改现有检查更新 / 版本号逻辑；空座不渲染，没插件时界面与改动前一致。
   */
  'settings.general.group.updates.item': {
    kind: 'list',
    dsh: 'settings.general.group.updates.item',
    description: '设置 · 通用 · 更新子项（settings.general.group.updates.item）'
  },
  /**
   * T-626-55：dsh 的 `settings.models.footer`（模型页脚，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings-models/src/client/slot-contract.ts:42`）：owner props
   * `ModelsFooterOwnerProps`（空标记）；summary：Ordered extension area after the provider rows
   * and the add controls. 挂载：`ProviderPanel` 的 `configuration` 页签左列列表滚动区之下（最贴近
   * 上游语义，不改布局）；空座不渲染，没插件时界面与改动前一致；不改服务商列表 / 配置表单。
   */
  'settings.models.footer': {
    kind: 'list',
    dsh: 'settings.models.footer',
    description: '设置 · 模型页脚（settings.models.footer）'
  },
  /**
   * T-626-43：dsh 的 `conversation.hero.frame`（首页 hero 外框（hoc 层），`hoc` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:298`）：owner props
   * `HeroFrameOwnerProps { hero: boolean }`；summary：Layers wrapping the Conversation scroll body;
   * `hero` reports a blank, standalone home. 占位者收 `children`（宿主滚动体），无条目直接渲染 children。
   * 挂载：`ChatHomePage` 首页滚动体外框（`hero: true`）。
   */
  'conversation.hero.frame': {
    kind: 'hoc',
    dsh: 'conversation.hero.frame',
    description: '首页 hero 外框（hoc 层）（conversation.hero.frame）'
  },
  /**
   * T-626-44：dsh 的 `conversation.hero.headline`（首页 hero 标题（hoc 层），`hoc` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:306`）：`kind: 'hoc'` /
   * `scope: 'root'`、`inline: true`，无专属 owner props；summary：Layers wrapping the default headline
   * text of the standalone blank home; a layer that omits `children` replaces that text, and the
   * preview badge still follows it. 占位者收 `children`（默认标题 `<p>`），无条目直接渲染 children。
   * 挂载：`ChatHomePage` 首页标题位（描述 / 预览徽标留在层外）。
   */
  'conversation.hero.headline': {
    kind: 'hoc',
    dsh: 'conversation.hero.headline',
    description: '首页 hero 标题（hoc 层）（conversation.hero.headline）'
  },
  /**
   * T-626-45：dsh 的 `conversation.hero.brand.mark`（首页 hero 品牌标，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:300`）：`kind: 'single'` /
   * `scope: 'root'`；owner props：`HeroBrandMarkOwnerProps { size: number }`；summary：Brand mark shown
   * before the blank-session headline. `replaceRisk: 'none'`。挂载：`ChatHomePage` 首页 hero 标题区域
   * （标题前），空座不渲染，不造内置占位。
   */
  'conversation.hero.brand.mark': {
    kind: 'single',
    dsh: 'conversation.hero.brand.mark',
    description: '首页 hero 品牌标（conversation.hero.brand.mark）'
  },
  /**
   * T-626-46：dsh 的 `conversation.hero.workspace`（首页工作区选择器，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:296`）：`kind: 'single'` /
   * `scope: 'root'`；owner props：`EmptyWorkspaceOwnerProps`（`open` / `anchorRef?` / `selectedId?` /
   * `onPick` / `onClose`）；summary：Workspace picker shown by the blank-session Hero.
   * `replaceRisk: 'shadows-shipped-ui'`。挂载：`ChatHomePage` 首页工作区选择器（整块替换内置
   * `NewSessionProjectSelector`，空座回落）。
   */
  'conversation.hero.workspace': {
    kind: 'single',
    dsh: 'conversation.hero.workspace',
    description: '首页工作区选择器（conversation.hero.workspace）'
  },
  /**
   * T-626-84：dsh 的 `conversation.hero.workspace.directoryFlow`（目录拾取流程 · hero 工作区，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:134`，owner props
   * `DirectoryFlowOwnerProps`）：`{ open, busy, onPicked, onCancel, onError }`；`open` 翻真即开流程，
   * 占位者从 `open` 到所选路径负责一切，owner 只负责接纳（本仓 `ChatHomePage`：`updateHomeProjectDirectory`）
   * 与错误面。挂载：`ChatHomePage` 首页 hero 的目录拾取（`WorkingFolderSelectorDialog` / `folderDialogOpen`）；
   * 空座回落内置，界面一字不变。
   */
  'conversation.hero.workspace.directoryFlow': {
    kind: 'single',
    dsh: 'conversation.hero.workspace.directoryFlow',
    description: '目录拾取流程 · hero 工作区（conversation.hero.workspace.directoryFlow）'
  },
  /**
   * T-626-84：dsh 的 `workspace.picker.directoryFlow`（目录拾取流程 · workspace picker，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:187`）：与 hero 座同一 owner 会话
   * （`DirectoryFlowOwnerProps`）。挂载：`ChatHomePage` 新建项目目录拾取（`NewSessionProjectSelector` 的
   * 新建项目入口 → `WorkingFolderSelectorDialog` / `createProjectDialogOpen`）；空座回落内置。
   */
  'workspace.picker.directoryFlow': {
    kind: 'single',
    dsh: 'workspace.picker.directoryFlow',
    description: '目录拾取流程 · workspace picker（workspace.picker.directoryFlow）'
  },
  /**
   * T-626-84：dsh 的 `sidebar.workspaces.directoryFlow`（目录拾取流程 · 侧栏工作区，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:136`）：同一 owner 会话
   * （`DirectoryFlowOwnerProps`）。挂载：`WorkspaceSidebar` 新建项目目录拾取（`WorkingFolderSelectorDialog` /
   * `createProjectDialogOpen`）；空座回落内置。
   */
  'sidebar.workspaces.directoryFlow': {
    kind: 'single',
    dsh: 'sidebar.workspaces.directoryFlow',
    description: '目录拾取流程 · 侧栏工作区（sidebar.workspaces.directoryFlow）'
  },
  /**
   * T-626-47：dsh 的 `conversation.hero.agentPreset`（首页 Agent 预设，`single` / `session-maybe`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:308`）：`kind: 'single'` /
   * `scope: 'session-maybe'`；owner props：`HeroAgentPresetOwnerProps { children?: never }`；
   * summary：Agent-preset control staged for a New Session. `replaceRisk: 'shadows-shipped-ui'`。
   * 挂载：`composer-toolbar.tsx` 草稿态（`draftSessionId == null`）工具栏中替换 `PersonaSwitcher`，
   * 空座 / 会话内回落内置。
   */
  'conversation.hero.agentPreset': {
    kind: 'single',
    dsh: 'conversation.hero.agentPreset',
    description: '首页 Agent 预设（conversation.hero.agentPreset）'
  },
  /**
   * T-626-58：dsh 的 `sidebar.panellist.actions`（侧栏面板列表 More 行动项，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts:63`）：owner props
   * `SidebarPanelActionsOwnerProps`；summary：Rows of the panel list's More menu; the sidebar
   * shows More only while this list has registrations. 挂载：`SidebarPluginItems` 面板列表之后
   * （More 菜单）；空列表不渲染触发器，不改现有面板按钮。
   */
  'sidebar.panellist.actions': {
    kind: 'list',
    dsh: 'sidebar.panellist.actions',
    description: '侧栏面板列表 More 行动项（sidebar.panellist.actions）'
  },
  /**
   * T-626-59：dsh 的 `sidebar.panellist.trailing`（侧栏面板行尾部内联内容，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-sidebar/src/client/contract/slots.ts`）：注册 `id` / `order`，
   * 按面板 `id` 注册（存于 `entry.panelId`）；面板导航行尾部的非交互内联内容（如计数）。
   * 挂载：`SidebarPluginItems` 逐面板行尾部（按 `entry.panelId === 面板 key` 手写过滤）；
   * 空列表不渲染，不改图标/标题结构。
   */
  'sidebar.panellist.trailing': {
    kind: 'list',
    dsh: 'sidebar.panellist.trailing',
    description: '侧栏面板行尾部内联内容（sidebar.panellist.trailing）'
  },
  /**
   * T-626-60：dsh 的 `sidebar.session.row.hover`（会话行 hover 卡片区段，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts`）：注册 `id` / `order`；
   * 会话行 hover 卡片中「相对时间」到尾部状态行之间的区段，仅卡片打开时挂载。
   * 挂载：`SessionItem` 行内（相对时间之后、尾部状态行之前）；本仓无 hover 卡片宿主，
   * 按 §六 最小近似：行 hover 时挂载，空列表不新增占位。
   */
  'sidebar.session.row.hover': {
    kind: 'list',
    dsh: 'sidebar.session.row.hover',
    description: '会话行 hover 卡片区段（sidebar.session.row.hover）'
  },
  /**
   * T-626-62：dsh 的 `sidebar.workspaces`（工作区/会话浏览区，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts`）：owner props
   * `SidebarSectionOwnerProps { wide, expandSidebar }`；summary：Workspace/session browse area.
   * 挂载：`WorkspaceSidebar` 的会话列表滚动区（侧栏导航 / 面板入口 / 调宽 / 底部在壳外保留）；
   * 无条目时回落内置项目/会话浏览区。
   */
  'sidebar.workspaces': {
    kind: 'single',
    dsh: 'sidebar.workspaces',
    description: '工作区/会话浏览区（侧栏外壳内；sidebar.workspaces）'
  },
  /**
   * T-626-63：dsh 的 `tool.call.toolview`（工具调用行视图，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-tool/src/client/contract/slots.ts:21`）：注册 `key` 必填 = wire
   * tool name（含自定义工具，错 key 不渲染）；owner props `ToolCallCommonProps` +
   * `ToolCallPhaseProps`（phase `preparing | start | result`）；summary：Key by wire name,
   * including custom tools; a typo never renders. 挂载：`ToolBlockRenderer`（可见性 / 隐藏守卫之后、
   * 内置行渲染与各工具分支之前；命中时替代该工具整块视图，未命中回落既有分支）；
   * owner props 用本仓可得字段近似（toolUseId / name / input / output / status / phase / error 等）。
   */
  'tool.call.toolview': {
    kind: 'keyed',
    dsh: 'tool.call.toolview',
    description: '工具调用行视图（按 wire 工具名 keyed；tool.call.toolview）'
  },
  /**
   * T-626-82：dsh 的 `tool.call.images`（工具调用结果图片组，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-tool/src/client/contract/slots.ts:39`）：`kind: 'single'` /
   * `scope: 'session'`；owner props `ToolImagesOwnerProps { images, loadImage, align }`；
   * summary：Durable images of a settled image-bearing Tool call, rendered through the
   * attachment presentation plugin. 挂载：`ToolCallCard` 图片输出位（`ImageOutputBlock`
   * 之前）；无条目时回落内置 `ImageOutputBlock`（含 notes / 路径元信息）。
   * 本仓无 `MessageImageSource` / Gateway `loadImage`，owner props 最小映射为 `{ images, align: 'start' }`。
   */
  'tool.call.images': {
    kind: 'single',
    dsh: 'tool.call.images',
    description: '工具调用结果图片组（tool.call.images）'
  },
  /**
   * T-626-53：dsh 的 `settings.general.group.notifications.item`（设置 · 通用 · 通知子项，`list` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:111`）：owner props
   * `SettingsGeneralItemOwnerProps`；summary：Notification preferences contributed by available
   * providers；上游内置 occupant 为空。挂载：`GeneralPanel` 通知分组卡片（仅在有条目时渲染，
   * 无插件时界面一字不变；本仓无通知偏好语义，不造通知配置开关）。
   */
  'settings.general.group.notifications.item': {
    kind: 'list',
    dsh: 'settings.general.group.notifications.item',
    description: '设置 · 通用 · 通知子项（空座不渲染；settings.general.group.notifications.item）'
  },
  /**
   * T-626-30：dsh 的 `conversation.session.panel.section`（会话侧面板·分段，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:78`）：owner props
   * `SessionPanelSectionOwnerProps { presentation, dismissOverlay }`；summary：Custom sections of
   * the Session panel for static environment or workspace context. 挂载：本仓无 Session panel
   * 宿主，落在 `ActivityPanel`（右栏活动面板作最小近似）；空列表不渲染，无插件时界面不变。
   */
  'conversation.session.panel.section': {
    kind: 'list',
    dsh: 'conversation.session.panel.section',
    description: '会话侧面板·分段（挂载：ActivityPanel；owner props 近似 presentation/dismissOverlay）'
  },
  /**
   * T-626-31：dsh 的 `conversation.session.panel.environment.row`（会话侧面板·环境行，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:91`）：owner props 同 section
   * （`SessionPanelSectionOwnerProps`）；summary：Rows of the built-in Environment section in
   * ascending `order`; they receive the section's owner values. 挂载：本仓无 Session panel，
   * 落在 `ActivityPanel`（T-626-30 同一最小宿主，分段区之后）；空列表不渲染。
   */
  'conversation.session.panel.environment.row': {
    kind: 'list',
    dsh: 'conversation.session.panel.environment.row',
    description: '会话侧面板·环境行（挂载：ActivityPanel；空列表不渲染）'
  },
  /**
   * T-626-32：dsh 的 `conversation.session.panel.section.actions`（会话侧面板·段落标题尾部，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:89`）：按 section 的 `id` 作
   * `entryKey` 精确派发（可放计数等）；无专属 owner 字段；summary：Trailing content of one section
   * title, such as a count, keyed by the section's `id`. 挂载：`ActivityPanel` 分段条目标题行尾部
   * （key = 条目 `panelId ?? seq`；无匹配不渲染）。
   */
  'conversation.session.panel.section.actions': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.section.actions',
    description: '会话侧面板·段落标题尾部（keyed by section id，挂载：ActivityPanel）'
  },
  /**
   * T-626-33：dsh 的 `conversation.session.panel.activity.icon`（会话侧面板·活动图标，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:22`）：按 activity `id` 精确派发
   * （`inline`，装饰用 16px 图标）；无专属 owner 字段；summary：Decorative 16px Session island
   * glyph for one `SessionPanelActivity`, keyed by its `id`. 挂载：`ActivityPanel` 的
   * `ActivityItemRow` 图标位（命中时替代内置类型字形，无匹配回落 `getActivityIcon`）。
   */
  'conversation.session.panel.activity.icon': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.activity.icon',
    description: '会话侧面板·活动图标（keyed by activity id，挂载：ActivityPanel）'
  },
  /**
   * T-626-34：dsh 的 `conversation.session.panel.activity.item.actions`（会话侧面板·活动条目动作，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:64`）：按 activity `id` 精确派发；
   * owner props `SessionPanelActivityItemActionsOwnerProps { itemId, status, dismissOverlay }`；
   * summary：Optional controls at the end of one activity's item rows, keyed by the activity's `id`。
   * 挂载：`ActivityPanel` 的 `ActivityItemRow` 行尾（时间戳之后）；本仓行内无 goto 箭头，命中时
   * 只追加动作区（不替代现有节点）。
   */
  'conversation.session.panel.activity.item.actions': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.activity.item.actions',
    description: '会话侧面板·活动条目动作（keyed by activity id，挂载：ActivityPanel）'
  },
  /**
   * T-626-35：dsh 的 `conversation.session.panel.activity.item.content`（活动条目展开正文，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:50`）：按 activity `id` 精确派发，
   * 仅 `expand` 动作条目展开时挂载；owner props `SessionPanelActivityItemContentOwnerProps { itemId }`；
   * summary：Optional expanded body for an `expand`-action activity item, keyed by the activity's `id`。
   * 挂载：`ActivityPanel` 的 `ActivityItemRow`（命中时提供最小展开开关，展开后才渲染 outlet）。
   */
  'conversation.session.panel.activity.item.content': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.activity.item.content',
    description: '会话侧面板·活动条目展开正文（keyed by activity id，仅展开时挂载）'
  },
  /**
   * T-626-36：dsh 的 `conversation.session.panel.activity.item.details`（活动条目 HoverCard 详情正文，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:41`）：按 activity `id` 精确派发；
   * owner props `SessionPanelActivityItemDetailsOwnerProps { itemId }`；summary：Optional custom
   * hover-card body for one activity's items, keyed by the activity's `id`。挂载：`ActivityPanel`
   * 的 `ActivityItemRow`（本仓无 HoverCard 宿主，按最小近似直接渲染在状态 / 调试信息之上；无匹配不渲染）。
   */
  'conversation.session.panel.activity.item.details': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.activity.item.details',
    description: '会话侧面板·活动条目详情正文（keyed by activity id，挂载：ActivityPanel 最小近似）'
  },
  /**
   * T-626-37：dsh 的 `conversation.session.panel.activity.item.status`（活动条目状态图标，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-session-panel/src/client/slots.ts:30`）：按 activity `id` 精确派发
   * （`inline`）；owner props `SessionPanelActivityItemStatusOwnerProps { itemId, status }`；
   * summary：Optional per-item status override or custom glyph for one activity section's items。
   * 挂载：`ActivityPanel` 的 `ActivityItemRow` 图标位；未占用时沿用内置类型图标（本仓默认状态字形）。
   */
  'conversation.session.panel.activity.item.status': {
    kind: 'keyed',
    dsh: 'conversation.session.panel.activity.item.status',
    description: '会话侧面板·活动条目状态图标（keyed by activity id，未占用回落内置图标）'
  },
  /**
   * T-626-23：dsh 的 `conversation.session.header`（会话头部整体，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-conversation/src/client/contract/slots.ts:239`）：无专属 owner 字段；
   * summary：Strict per-Session title, actions, and View navigation. 挂载：`SessionConversationPane`
   * 会话页顶部（标题在 `TitleBar`、动作在右上浮层，本仓无独立会话头部容器；有注册时才渲染头部行，
   * 无插件时不渲染任何节点）；`scope: 'session'`，无会话不挂。
   */
  'conversation.session.header': {
    kind: 'single',
    dsh: 'conversation.session.header',
    description: '会话头部整体（挂载：SessionConversationPane 顶部；无条目不渲染）'
  },
  /**
   * T-626-87：dsh 的 `settings.trigger`（侧栏底部设置触发行的图标 + 文案，`single` / `root`）。
   *
   * 上游契约（`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`）：owner props
   * `{ wide: boolean }`；summary：The sidebar-foot trigger row content: icon + label, supplied as
   * slot content。按钮外壳与 open 状态仍由壳子拥有。挂载：`WorkspaceSidebar` 底部内置设置按钮
   * 内的图标 + 文案位（`sidebar.settings` 无条目时）；空座回落内置图标与 `navRail.settings`。
   */
  'settings.trigger': {
    kind: 'single',
    dsh: 'settings.trigger',
    description: '侧栏底部设置触发行内容（图标 + 文案；挂载：内置设置按钮内，空座回落内置）'
  },
  /**
   * T-626-88：dsh 的 `forge.changes.toolbar`（变更视图工具栏扩展，`list` / `session`）。
   *
   * 上游契约（`packages/experimental/client-ui-forge/src/client/slots.ts:11`）：owner props
   * `ForgeChangesToolbarProps { target: ChangesTarget; form: 'bar' | 'menu'; close: () => void }`；
   * `target = { sessionId, source: { kind: 'local' } }`（照抄 `changes-address.ts`）；本仓只做 `bar`
   * 形态（无折叠 More 菜单），`close` 为 no-op。挂载：`SessionChangeReviewPanel` 头部右侧控件组
   * （撤销按钮之后）；空座不渲染。
   */
  'forge.changes.toolbar': {
    kind: 'list',
    dsh: 'forge.changes.toolbar',
    description: '变更视图工具栏扩展（挂载：SessionChangeReviewPanel 头部右侧控件组，form=bar）'
  },
  /**
   * T-626-89：dsh 的 `sidebar.right.tab.document.actions`（预览工具栏尾部动作，`list` / `session`）。
   *
   * 上游契约（`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`）：owner props 空
   * `[]`；summary：rendered after the preview's own controls once the file's Host path is known。
   * 挂载：`PreviewToolbar` 末尾（文件路径已知时）；空座不渲染。
   */
  'sidebar.right.tab.document.actions': {
    kind: 'list',
    dsh: 'sidebar.right.tab.document.actions',
    description: '预览工具栏尾部动作（挂载：PreviewToolbar 末尾，文件路径已知时；空座不渲染）'
  },
  /**
   * T-626-90：dsh 的 `sidebar.right.tab.document.action`（渲染器专属控件，`keyed` / `session`）。
   *
   * 上游契约（`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`）：key = renderer
   * 实现 id；owner props 为 `DocumentContent` 族（本仓不伪造，按 §六 不传）；summary：Renderer-specific
   * controls before the document toolbar's reload button。挂载：`PreviewToolbar` 刷新按钮之前，
   * `entryKey = activeTab.viewerType`；无匹配不渲染。
   */
  'sidebar.right.tab.document.action': {
    kind: 'keyed',
    dsh: 'sidebar.right.tab.document.action',
    description: '预览工具栏·渲染器专属控件（keyed by viewerType；挂载：刷新按钮之前）'
  },
  /**
   * T-626-91：dsh 的 `sidebar.right.tab.document.unpreviewable`（不可预览空态贡献，`list` / `session`）。
   *
   * 上游契约（`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`）：owner props 空
   * `[]`；summary：Empty-state contributions for a file this preview cannot render, offered where
   * Retry would stand once the file's Host path is known。挂载：`PreviewContent` 无可用 viewer 分支
   * （文件路径已知且有注册时以条目替代内置 `preview.noViewer` 文案）；空座回落内置文案。
   */
  'sidebar.right.tab.document.unpreviewable': {
    kind: 'list',
    dsh: 'sidebar.right.tab.document.unpreviewable',
    description: '不可预览空态贡献（挂载：PreviewContent 无可用 viewer 分支；空座回落内置文案）'
  },
  /**
   * T-626-92：dsh 的 `conversation.hero.workspace.mark`（新会话工作区控件内标记，`list` / `session`）。
   *
   * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts`）：owner props 空 `[]`；
   * 标记排在文件夹图标之前，作为按钮内的短语内容（不产生可聚焦元素）。
   * 挂载：`NewSessionProjectSelector` 按钮内 `SelectedProjectIcon` 之前；空座不渲染。
   */
  'conversation.hero.workspace.mark': {
    kind: 'list',
    dsh: 'conversation.hero.workspace.mark',
    description: '新会话工作区控件内标记（挂载：NewSessionProjectSelector 按钮内、图标之前；空座不渲染）'
  },
  /**
   * T-626-93：dsh 的 `settings.notice`（设置启动行上方内容，`single` / `root`）。
   *
   * 上游契约（`packages/client/ui-settings/src/client/contract/slots.ts:33`）：owner props
   * `SettingsNoticeOwnerProps { openSettings: (sectionId?: string) => void }`。
   * 挂载：`WorkspaceSidebar` 底部设置区、设置按钮行上方；空座不渲染。
   */
  'settings.notice': {
    kind: 'single',
    dsh: 'settings.notice',
    description: '侧栏设置启动行上方内容（挂载：WorkspaceSidebar 底部设置区上方；空座不渲染）'
  },
  /**
   * T-626-94：dsh 的 `sidebar.right.tab.document`（文档正文渲染器，`keyed` / `session`）。
   *
   * 上游契约（`packages/client/ui-sidebar-documentpreview/src/client/document/contract.ts`）：
   * key = 文档实现 id；owner props 为 `DocumentBodyOwner` 族（本仓无完整对应，仅传现有预览字段）。
   * 挂载：`PreviewContent` 的 `ViewerComponent` 分支前，按 `entryKey = activeTab.viewerType`
   * 命中时取代内置 viewer；无匹配回落内置 viewer。
   */
  'sidebar.right.tab.document': {
    kind: 'keyed',
    dsh: 'sidebar.right.tab.document',
    description: '文档正文渲染器（keyed by viewerType；挂载：PreviewContent 替代内置 viewer）'
  },
  /**
   * T-626-97：dsh 的 `sidebar.right.tab.document.office.native`（Office 文档原生渲染位，`single` / `session`）。
   *
   * 上游契约（`ui-sidebar-documentpreview/src/client/office/OfficeBody.tsx`）：owner props
   * `OfficeNativeOwner { resourceAddress, content, onNativeUnavailable }`；只对 `.docx/.xlsx/.pptx` 挂，
   * 插件报 `onNativeUnavailable` 后回落到格式保底（`.office.pdf` / `.office.spreadsheet` → 内置 viewer）。
   * 挂载：`PreviewContent` 的 ViewerComponent 分支，`sidebar.right.tab.document` 未命中时。
   */
  'sidebar.right.tab.document.office.native': {
    kind: 'single',
    dsh: 'sidebar.right.tab.document.office.native',
    description: 'Office 文档原生渲染位（挂载：PreviewContent，Office 文档族；空座回落保底/内置 viewer）'
  },
  /**
   * T-626-98：dsh 的 `sidebar.right.tab.document.office.native.action`
   * （Office 文档工具栏原生控件位，`single` / `session`）。
   *
   * 上游契约：owner props `{ content: DocumentContent }`；位于预览工具栏刷新按钮之前，只有 Office 文档显示。
   * 挂载：`PreviewToolbar`（`sidebar.right.tab.document.action` 之后、刷新按钮之前）；空座不渲染。
   */
  'sidebar.right.tab.document.office.native.action': {
    kind: 'single',
    dsh: 'sidebar.right.tab.document.office.native.action',
    description: 'Office 文档工具栏原生控件（挂载：PreviewToolbar 刷新按钮之前，Office 文档族；空座不渲染）'
  },
  /**
   * T-626-99 / T-626-100：dsh 的 `sidebar.right.tab.document.office.pdf` / `.office.spreadsheet`
   * （Office 文档保底呈现，`keyed` / `session`）。
   *
   * 上游契约：entryKey 写死 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview/office`；`.xlsx?` 走
   * `.office.spreadsheet`，其余走 `.office.pdf`（`office/fallback.ts`）。
   * 挂载：`PreviewContent`，Office 文档族且 native 未接管时；空座回落内置 viewer。
   */
  'sidebar.right.tab.document.office.pdf': {
    kind: 'keyed',
    dsh: 'sidebar.right.tab.document.office.pdf',
    description: 'Office 文档保底呈现·文档类（keyed by Office entryKey；挂载：PreviewContent）'
  },
  'sidebar.right.tab.document.office.spreadsheet': {
    kind: 'keyed',
    dsh: 'sidebar.right.tab.document.office.spreadsheet',
    description: 'Office 文档保底呈现·表格类（keyed by Office entryKey；挂载：PreviewContent）'
  },
  /**
   * T-626-95：dsh 的 `conversation.chat.message.images`（assistant 消息图片组渲染器，`single` / `session`）。
   *
   * 上游契约（`packages/client/ui-chat/src/client/contract/slots.ts:497`）：owner props
   * `MessageImagesOwnerProps { images, loadImage, align, compact?, thumbnail? }`；取代语义。
   * 挂载：`ContentRenderer` 连续 image block 组；无条目回落内置 `ImagePreview`。
   * 本仓无 Gateway `loadImage`，owner props 最小映射为 `{ images, align: 'start' }`。
   */
  'conversation.chat.message.images': {
    kind: 'single',
    dsh: 'conversation.chat.message.images',
    description: 'assistant 消息图片组渲染器（挂载：ContentRenderer 连续 image 组；空座回落内置 ImagePreview）'
  },
  /**
   * T-626-96：dsh 的 `forge.changes.file.menu`（变更文件菜单插件行，`list` / `session`）。
   *
   * 上游契约（`packages/experimental/client-ui-forge/src/client/slots.ts:86`）：owner props
   * `ForgeChangesFileMenuProps { target: ChangesTarget; file: ForgeLensFile; dismiss: () => void }`。
   * 挂载：`ChangeRow` 文件行菜单（仅当有条目时出现入口按钮）；空座不显示入口。
   */
  'forge.changes.file.menu': {
    kind: 'list',
    dsh: 'forge.changes.file.menu',
    description: '变更文件菜单插件行（挂载：ChangeRow 文件行菜单；空座不显示入口）'
  }
} as const satisfies Record<string, SlotSpec>

export type SlotName = keyof typeof SLOTS

/** 组件面宽一点：座位不管组件要什么 props，由 Outlet 那边给。 */
export type SlotComponent = ComponentType<Record<string, unknown>>

export interface SlotEntry {
  /** 座位内唯一（`<name>#<seq>`）。 */
  id: string
  /**
   * 座位名：静态表里的（`SlotName`），或**父条目声明过的子座位名**（T-429）。
   *
   * dsh 插件会自己声明一层子座位（`settings.550c.anim.550c` 这类），行注册在子名上。
   * 那些名字在运行期才知道，不可能进静态 `SLOTS`，所以这里放宽成 `string` ——
   * **合法性由 `register` 校验**，不是由类型校验。
   */
  name: string
  /** 归属插件；内置界面是 `builtin`。 */
  pluginId: string
  /** T-401：插件清单里的名字（只用于界面文案，不参与归属判断）。 */
  pluginName?: string
  /**
   * T-441：dsh 注册签名里的 `key`（`main` 座靠它选面板；`sidebar.panellist` 用它配对）。
   *
   * T-626-71：`keyed` 座也读它作派发格（与 `entryKey` 精确匹配）。
   */
  key?: string
  /**
   * T-441：dsh 注册签名里的 `id`（面板标识）。
   *
   * `sidebar.panellist` 的项用 `id` 与 `main` 的 `key` 配对（image-workbench：侧栏 `id:'image-workbench'`、
   * 主区 `key:'image-workbench'`），两个名字不同却必须对上 —— 所以分开存，不合并。
   *
   * T-626-70：`hoc` 座也用它作为层标识（同 `id` 替换，对应上游 hoc 注册的 `id`）。
   */
  panelId?: string
  priority: number
  component: SlotComponent
  /** 注册序号：同优先级时后注册者胜 / 排在后面。 */
  seq: number
  /** T-626-18/42：`chain` 座的选路器（`select(owner)`；注册时校验必填）。 */
  select?: SlotSelect
  /**
   * T-429：插件在注册项里声明的**子座位**（dsh `slots.register({ children })` 原样收下）。
   *
   * 只存不解释：子座位名进 `childSeats()`，父组件在自己的渲染里用
   * `props.renderSlot('settings.550c.anim.550c')` 取用。
   */
  children?: Record<string, unknown>
  /**
   * 渲染前现算的 props（T-393 刀 3）。
   *
   * dsh 的 `slots.register({ name, id, locale, inject }, Comp)` 里那两项是**宿主该履行的契约**：
   * 组件拿到的 `props` 得是 `{ ...inject(), t }` —— `inject()` 给数据，`t` 是 `locale` 命名空间的翻译。
   * 我们不存快照、只存这个算式：`inject()` 每次渲染重算，跟着插件自己的节奏走。
   */
  composeProps?: () => Record<string, unknown>
  /**
   * T-401：这一条在锚点导航里的名字。
   *
   * 只有给了才进目录 —— dsh 插件是**自己画标题**的（注册签名里没有 label），
   * 所以宿主不能猜；没给又没清单名就宁可不显示。
   */
  title?: string
}

export interface SlotRegistration {
  name: string
  pluginId: string
  /** T-401：插件清单名，见 `SlotEntry.pluginName`。 */
  pluginName?: string
  /** 缺省 0（内置档）。插件项由 guard 分配，从 1 起。 */
  priority?: number
  component: SlotComponent
  composeProps?: () => Record<string, unknown>
  /** T-401：可选锚点名，见 `SlotEntry.title`。 */
  title?: string
  /** T-441 / T-626-71：dsh 的 `key`（面板键 / keyed 派发键），见 `SlotEntry.key`。 */
  key?: string
  /** T-441 / T-626-70：dsh 的 `id`（面板标识 / hoc 层的替换键），见 `SlotEntry.panelId`。 */
  panelId?: string
  /** T-429：子座位声明，见 `SlotEntry.children`。 */
  children?: Record<string, unknown>
  /** T-626-18/42：`chain` 座的选路器（`select(owner)`）；`chain` 座必填。 */
  select?: SlotSelect
}

export function isSlotName(name: string): name is SlotName {
  return Object.prototype.hasOwnProperty.call(SLOTS, name)
}

export function slotSpec(name: SlotName): SlotSpec {
  return SLOTS[name]
}

/** 优先级高者胜；同优先级后注册者胜（`single` / `hoc` 同 id 替换共用）。 */
function preferred(entry: SlotEntry, current: SlotEntry | null): boolean {
  return (
    current === null ||
    entry.priority > current.priority ||
    (entry.priority === current.priority && entry.seq > current.seq)
  )
}

/**
 * `single` 座的胜者：优先级最高，同优先级后注册者胜。
 *
 * 内置项 `priority = 0` 且最先注册，所以它只在「没人盖」时出场 ——
 * 插件撤掉后自然回落，不需要谁去把内置重新插一遍。
 */
export function resolveSingle(entries: readonly SlotEntry[]): SlotEntry | null {
  let winner: SlotEntry | null = null
  for (const entry of entries) {
    if (preferred(entry, winner)) winner = entry
  }
  return winner
}

/**
 * T-626-70：`hoc` 座的层链（纯函数）。
 *
 * 上游 hoc 契约：`id` 标识一层，同 id 的注册是「替换该层」（优先级高者胜，
 * 同优先级后注册者胜，规则同 single）；不同 id 的层按 `priority` 升序、
 * 同优先级按注册序从外到内排（本仓暂不支持上游 `key` / `order`）。
 */
export function resolveHoc(entries: readonly SlotEntry[]): SlotEntry[] {
  const byId = new Map<string, SlotEntry>()
  for (const entry of entries) {
    const id = entry.panelId
    if (typeof id !== 'string' || id.length === 0) continue
    const current = byId.get(id) ?? null
    if (preferred(entry, current)) byId.set(id, entry)
  }
  return resolveList([...byId.values()])
}

/**
 * T-626-71：`keyed` 座的派发选举（纯函数）。
 *
 * `entryKey` 精确匹配条目的 `key`（上游 keyed 契约：entry renders where the owner
 * dispatches this exact key）；同一 key 内优先级高者胜、同优先级后注册者胜
 * （本仓 `single` 约定，与上游「升序最低优先级 renders」的差异见模块头与单据取舍）。
 * 无匹配或 `entryKey` 为空返回 null（调用方不渲染）。
 */
export function resolveKeyed(
  entries: readonly SlotEntry[],
  entryKey: string | undefined
): SlotEntry | null {
  if (typeof entryKey !== 'string' || entryKey.length === 0) return null
  let winner: SlotEntry | null = null
  for (const entry of entries) {
    if (entry.key !== entryKey) continue
    if (preferred(entry, winner)) winner = entry
  }
  return winner
}

/** `list` 座：按 `priority` 升序，同优先级按注册先后。 */
export function resolveList(entries: readonly SlotEntry[]): SlotEntry[] {
  return [...entries].sort((a, b) => (a.priority === b.priority ? a.seq - b.seq : a.priority - b.priority))
}

export interface ChainElection {
  /** 命中的条目。 */
  entry: SlotEntry
  /** 该条目 `select(owner)` 的非 `null` 返回值 —— 传给组件作为 `matched` prop。 */
  matched: unknown
}

/**
 * T-626-18/42：`chain` 座的选举。
 *
 * 按 `priority` 升序（同优先级按注册序）逐条调用 `select(owner)`：
 * 首个返回值 `!== null` 的条目命中；全 `null`（或无人注册）返回 `null`，由调用方渲染 fallback。
 * 语义对齐上游 `ui-slots` 的 `ChainSelect`（纯路由、decliner 永不挂载、升序优先、平局保注册序）。
 *
 * 选路器是插件的路由入口，可能因插件 bug 抛错；这里吃掉并按「拒绝」继续下一条，
 * 不让一条坏 `select` 把整个座位/整页带走（同 `SlotOutlet` 的 ErrorBoundary 口径）。
 */
export function resolveChain(
  entries: readonly SlotEntry[],
  owner: Record<string, unknown>
): ChainElection | null {
  for (const entry of resolveList(entries)) {
    const select = entry.select
    if (typeof select !== 'function') continue
    let matched: unknown
    try {
      matched = select(owner)
    } catch (error) {
      console.error(
        `[dsh-slots] chain selector crashed in "${entry.name}" (${entry.pluginId}), treating as declined:`,
        error
      )
      continue
    }
    if (matched !== null) return { entry, matched }
  }
  return null
}

export interface SlotRegistry {
  register(registration: SlotRegistration): () => void
  /** 撤掉某插件的全部注册项，返回撤了几条（卸载/崩溃统一走这里）。 */
  disposeByPlugin(pluginId: string): number
  /** 按座位名取条目 —— 静态座位名与子座位名走同一条路。 */
  entries(name: string): readonly SlotEntry[]
  /**
   * T-429：当前被某个条目声明过的子座位（名字 → 座位规格）。
   *
   * 只来自 `SlotEntry.children`；没有条目声明时为空。它在增删条目时会跟着变 ——
   * 这就是「插件声明的座位晚于别人 inject」能补跑的依据。
   */
  childSeats(): ReadonlyMap<string, SlotSpec>
  subscribe(listener: () => void): () => void
  /** 单调递增的版本号 —— `useSyncExternalStore` 的快照只能是个稳定标量。 */
  version(): number
  /** 清空（仅测试/重置用；内置项需重新注册）。 */
  reset(): void
}

/** 子座位声明里的 `kind`：只认 single / list，其余（keyed / chain）降为 list。 */
function normalizeChildKind(raw: unknown): SlotKind {
  return raw === 'single' ? 'single' : 'list'
}

export function createSlotRegistry(): SlotRegistry {
  const entries = new Map<string, SlotEntry[]>()
  const listeners = new Set<() => void>()
  let seq = 0
  let revision = 0

  /** T-429：子座位名 → 规格 + 声明者集合（最后一个声明者走了名字才算消失）。 */
  const childDecls = new Map<string, { spec: SlotSpec; owners: Set<string> }>()

  const notify = (): void => {
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  /** 声明子座位。同名字被两个条目声明时保留先到者的 kind（后来者只加 owner）。 */
  const declareChildren = (entry: SlotEntry): void => {
    const declared = entry.children
    if (!declared || typeof declared !== 'object') return
    for (const [childName, decl] of Object.entries(declared)) {
      if (typeof childName !== 'string' || childName.length === 0) continue
      const existing = childDecls.get(childName)
      if (existing !== undefined) {
        existing.owners.add(entry.id)
        continue
      }
      const rawKind = (decl as { kind?: unknown } | null)?.kind
      childDecls.set(childName, {
        spec: {
          kind: normalizeChildKind(rawKind),
          dsh: childName,
          description: `插件声明的子座位（父条目 ${entry.name}）`
        },
        owners: new Set([entry.id])
      })
    }
  }

  const releaseChildren = (entry: SlotEntry): void => {
    const declared = entry.children
    if (!declared || typeof declared !== 'object') return
    for (const childName of Object.keys(declared)) {
      const existing = childDecls.get(childName)
      if (existing === undefined) continue
      existing.owners.delete(entry.id)
      if (existing.owners.size === 0) childDecls.delete(childName)
    }
  }

  const remove = (name: string, id: string): boolean => {
    const bucket = entries.get(name)
    if (!bucket) return false
    const index = bucket.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    const [removed] = bucket.splice(index, 1)
    if (removed) releaseChildren(removed)
    return true
  }

  return {
    register(registration) {
      const name = registration.name
      // 座位名写错必须当场炸：静默忽略等于「插件装好了但什么都没出现」，最难查。
      // 合法集 = 静态 `SLOTS` ∪ 别人已经声明过的子座位。
      if (typeof name !== 'string' || name.length === 0 || (!isSlotName(name) && !childDecls.has(name))) {
        throw new Error(
          `未知座位 "${String(name)}"。可用：${Object.keys(SLOTS).join(' / ')}` +
            (childDecls.size > 0 ? `；已声明的子座位：${[...childDecls.keys()].join(' / ')}` : '')
        )
      }
      if (typeof registration.component !== 'function' && typeof registration.component !== 'object') {
        throw new Error(`座位 "${name}" 的 component 必须是 React 组件`)
      }
      // T-626-18/42：chain 座注册必带 select —— 没有选路器的条目永远不会被选中，
      // 安静收下就是「插件装上了但什么都没出现」，必须当场报。
      if (isSlotName(name) && SLOTS[name].kind === 'chain' && typeof registration.select !== 'function') {
        throw new Error(`座位 "${name}" 是 chain 座，register 必须提供 select(owner) 选路函数`)
      }
      // T-626-70：hoc 座注册必带 id（面板标识存进 `panelId`）—— 同 id 替换的键，缺了无法归层。
      if (
        isSlotName(name) &&
        SLOTS[name].kind === 'hoc' &&
        !(typeof registration.panelId === 'string' && registration.panelId.trim())
      ) {
        throw new Error(`座位 "${name}" 是 hoc 座，register 必须提供 id（同 id 替换）`)
      }
      // T-626-71：keyed 座注册必带 key（entryKey 精确匹配的格键），缺了永远不会被派发。
      if (
        isSlotName(name) &&
        SLOTS[name].kind === 'keyed' &&
        !(typeof registration.key === 'string' && registration.key.trim())
      ) {
        throw new Error(`座位 "${name}" 是 keyed 座，register 必须提供 key（entryKey 精确匹配）`)
      }
      seq += 1
      const entry: SlotEntry = {
        id: `${name}#${seq}`,
        name,
        pluginId: registration.pluginId,
        ...(registration.pluginName ? { pluginName: registration.pluginName } : {}),
        priority: registration.priority ?? 0,
        component: registration.component,
        seq,
        ...(registration.key ? { key: registration.key } : {}),
        ...(registration.panelId ? { panelId: registration.panelId } : {}),
        ...(registration.composeProps ? { composeProps: registration.composeProps } : {}),
        ...(registration.title ? { title: registration.title } : {}),
        ...(registration.children ? { children: registration.children } : {}),
        ...(typeof registration.select === 'function' ? { select: registration.select } : {})
      }
      declareChildren(entry)
      const bucket = entries.get(entry.name) ?? []
      bucket.push(entry)
      entries.set(entry.name, bucket)
      notify()

      let disposed = false
      return (): void => {
        if (disposed) return
        disposed = true
        if (remove(entry.name, entry.id)) notify()
      }
    },

    disposeByPlugin(pluginId) {
      let removed = 0
      for (const [name, bucket] of entries) {
        const kept: SlotEntry[] = []
        for (const entry of bucket) {
          if (entry.pluginId === pluginId) {
            releaseChildren(entry)
            removed += 1
          } else kept.push(entry)
        }
        entries.set(name, kept)
      }
      if (removed > 0) notify()
      return removed
    },

    entries(name) {
      return entries.get(name) ?? []
    },

    childSeats() {
      return new Map([...childDecls].map(([childName, record]) => [childName, record.spec]))
    },

    subscribe(listener) {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },

    version() {
      return revision
    },

    reset() {
      entries.clear()
      childDecls.clear()
      notify()
    }
  }
}

/** 全局那一份。渲染层只有一个界面，不需要多实例。 */
export const slotRegistry = createSlotRegistry()
