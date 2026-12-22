/*
 * T-390 刀 1 / 刀 2 / 刀 4 的纯逻辑回归。
 *
 * 这一层的错都长得像「插件的问题」：
 *   - `create` 被叫两次 → 两份 require 表 → 插件拿到第二个 react，报 Invalid hook call；
 *   - require 未命中返回 `undefined` → 插件里炸出 `undefined is not a function`，位置指向插件源码；
 *   - 未实现的座位被静默丢弃 → 插件装对了，界面什么都没出现，面板还说一切正常。
 * 所以这里守的不是「能不能跑」，是「坏的时候说不说得清」。
 *
 * 超标待拆分（2026-12-18，行数以实际为准）：T-626-70 补座位名单后越过 500 行门禁。
 * 拆分方向：按用例组分文件（模块加载 / 座位名单与反查 / 未实现账本），
 * 共享 harness 与入口后各自单独跑；拆分另开一刀，不在补座单据里顺手做。
 */

import assert from 'node:assert/strict'

import {
  createModuleLoaderHost,
  installGlobalModuleLoader,
  missingModuleMessage
} from '../../src/renderer/src/lib/plugins/dsh-module-loader'
import {
  DSH_PLATFORM_MODULE_KEYS,
  createPlatformModuleTable
} from '../../src/renderer/src/lib/plugins/dsh-platform-modules'
import {
  createUnimplementedSlotLedger,
  dshSlotToOurSlot,
  implementedDshSlots,
  ourSlotToDshSlot
} from '../../src/renderer/src/lib/slots/dsh-slot-names'
import { evaluateClientBundle } from '../../src/renderer/src/lib/plugins/dsh-client-bundle'

const tests: Array<[string, () => Promise<void> | void]> = []

function test(name: string, run: () => Promise<void> | void): void {
  tests.push([name, run])
}

/** 一个只返回固定值的假平台表 —— 真 React 不该进单测。 */
function table(): ReturnType<typeof createPlatformModuleTable> {
  return createPlatformModuleTable({ react: { fake: 'react' }, 'react/jsx-runtime': { fake: 'jsx' } })
}

const reactRegistration = (id = 'demo', requireSeen: string[] = []): Parameters<ReturnType<typeof createModuleLoaderHost>['target']['load']>[0] => ({
  id,
  factory: (require) => {
    const react = require('react') as { fake: string }
    requireSeen.push(react.fake)
    return { apply: () => undefined }
  }
})

test('queue：系统没起之前只入队，不求值', () => {
  const host = createModuleLoaderHost()
  let evaluated = false
  host.target.load({
    id: 'demo',
    factory: () => {
      evaluated = true
    }
  })
  assert.equal(host.target.mode, 'queue')
  assert.deepEqual(host.target.pendingQueue.map((item) => item.id), ['demo'])
  assert.equal(evaluated, false)
  assert.equal(host.registeredIds().includes('demo'), true, '入队了也算注册过')
})

test('activate：mode 转 live，队列里的立刻求值', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const seen: string[] = []
  host.target.load(reactRegistration('demo', seen))
  host.activate({ resolve: platform.resolve, availableKeys: platform.availableKeys })
  assert.equal(host.target.mode, 'live')
  assert.deepEqual(seen, ['react'])
  assert.deepEqual(host.system()?.loadedIds(), ['demo'])
})

test('create 第二次必须抛：双实例意味着两份 require 表', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  host.activate({ resolve: platform.resolve })
  assert.throws(() => host.target.create({ resolve: platform.resolve }), /只能有一份 require 表/)
  // activate 幂等（接线重跑不该炸）
  assert.equal(host.activate({ resolve: platform.resolve }), host.system())
})

test('live 之后 load 立即注册，不进队列', () => {
  const host = createModuleLoaderHost()
  const platform = table()
  host.activate({ resolve: platform.resolve })
  host.target.load(reactRegistration('late'))
  assert.deepEqual(host.target.pendingQueue, [])
  assert.deepEqual(host.system()?.loadedIds(), ['late'])
})

test('require 未命中：带清单的明确错误，不是 undefined', () => {
  const platform = table()
  const errors: string[] = []
  const host = createModuleLoaderHost()
  host.activate({
    resolve: platform.resolve,
    availableKeys: platform.availableKeys,
    onError: (failure) => errors.push(failure.reason)
  })
  host.target.load({
    id: 'needs-primitives',
    factory: (require) => {
      require('@deepseek-ai/dsh-client-ui-primitives')
      return {}
    }
  })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /dsh-client-ui-primitives/)
  assert.match(errors[0], /react \/ react\/jsx-runtime/, '要列出可用的键')
})

test('missingModuleMessage：空表也要说人话', () => {
  assert.equal(missingModuleMessage('x', []), '插件 require("x") 拿不到模块。壳提供的平台模块：（空）')
})

test('require.async：没 loadBundle 时明确说不支持', async () => {
  const host = createModuleLoaderHost()
  const system = host.activate({ resolve: () => undefined })
  await assert.rejects(() => system.require.async('./chunk'), /还不支持异步取包内 chunk/)
})

test('require.async：给了 loadBundle 就走它', async () => {
  const host = createModuleLoaderHost()
  const system = host.activate({
    resolve: () => undefined,
    loadBundle: async (specifier) => ({ specifier, ok: true })
  })
  assert.deepEqual(await system.require.async('./chunk'), { specifier: './chunk', ok: true })
})

test('同一 id 重复注册：后者胜，且不报失败（T-393 刀 2：覆盖是正常路径）', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const system = host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: 'dup', factory: () => 'first' })
  host.target.load({ id: 'dup', factory: () => 'second' })
  assert.equal(system.exportsOf('dup'), 'second')
  // StrictMode 双跑、dev 热更、重装新版都会走到重复注册 —— 报到 onError 会让每条
  // 正常插件都显示「装上但没激活」，真错被淡没。所以这里断言「一条都不报」。
  assert.equal(failures.length, 0)
})

test('一个工厂抛错只坏这一个，别的照常在', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const system = host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: 'bad', factory: () => { throw new Error('boom') } })
  host.target.load({ id: 'good', factory: () => 'ok' })
  assert.deepEqual(failures, ['boom'])
  assert.equal(system.exportsOf('bad'), undefined)
  assert.equal(system.exportsOf('good'), 'ok')
})

test('注册项不合法：不吞，记一笔', () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  host.activate({ resolve: () => ({}), onError: (f) => failures.push(f.reason) })
  host.target.load({ id: '', factory: () => undefined })
  assert.match(failures[0], /缺 id 或 factory/)
})

test('dispose：产物与工厂一起撤，卸载不留账', () => {
  const host = createModuleLoaderHost()
  const system = host.activate({ resolve: () => ({}) })
  host.target.load({ id: 'gone', factory: () => 'x' })
  assert.equal(host.dispose('gone'), true)
  assert.equal(system.exportsOf('gone'), undefined)
  assert.deepEqual(host.registeredIds(), [])
  assert.equal(host.dispose('gone'), false)
})

test('挂全局：自家的旧门面会被新 host 接管（dev 热更后插件才看得见新账本）', () => {
  const first = createModuleLoaderHost()
  const scope: Record<string, unknown> = {}
  installGlobalModuleLoader(first, scope)
  // 热更 = 本模块重新执行：新 host 拿到空账本，旧 target 还挂在门面上。
  const second = createModuleLoaderHost()
  installGlobalModuleLoader(second, scope)
  assert.deepEqual(scope.__ModuleLoader__, second.target, '门面要换成新 host 的 target')
  assert.notDeepEqual(scope.__ModuleLoader__, first.target, '不能让插件继续注册到旧账本')
})

test('挂全局：别人的门面不抢（认不出账本就当第三方）', () => {
  const stranger = { load() {}, mode: 'live', pendingQueue: [] }
  const scope: Record<string, unknown> = { __ModuleLoader__: stranger }
  installGlobalModuleLoader(createModuleLoaderHost(), scope)
  assert.deepEqual(scope.__ModuleLoader__, stranger)
})

test('平台表：9 个键登记齐，只有 react 三件套就绪', () => {
  const platform = table()
  assert.deepEqual(platform.missingKeys(), [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-dockkit',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
    'react-dom',
    'react-dom/client'
  ])
  assert.equal(DSH_PLATFORM_MODULE_KEYS.length, 9)
  assert.deepEqual(platform.availableKeys(), ['react', 'react/jsx-runtime'])
  assert.equal(platform.state('react'), 'ready')
  assert.equal(platform.state('@deepseek-ai/cordis'), 'pending')
  assert.equal(platform.state('vue'), 'unknown')
})

test('平台表：运行期补实现立刻生效（vendor 后到的场景）', () => {
  const platform = table()
  assert.equal(platform.resolve('@deepseek-ai/cordis'), undefined)
  platform.register('@deepseek-ai/cordis', { Context: 'real' })
  assert.deepEqual(platform.resolve('@deepseek-ai/cordis'), { Context: 'real' })
  assert.equal(platform.missingKeys().includes('@deepseek-ai/cordis'), false)
})

test('座位名：dsh 名能反查到我们的座位，双向一致', () => {
  assert.equal(dshSlotToOurSlot('conversation.chat.turnTail'), 'message.bubble.tail')
  assert.equal(dshSlotToOurSlot('sidebar.panellist'), 'sidebar.item')
  // T-441：`sidebar` 这个座位改成接 dsh 的 `sidebar`（整块接管），`sidebar.panellist` 让给侧栏项。
  assert.equal(dshSlotToOurSlot('sidebar'), 'sidebar')
  // T-394 刀 A：`conversation.input.right` 已经开出来了，插件（resumeButton）真能落到座位上。
  assert.equal(dshSlotToOurSlot('conversation.input.right'), 'composer.input.right')
  assert.equal(ourSlotToDshSlot('composer.input.right'), 'conversation.input.right')
  assert.equal(ourSlotToDshSlot('chat.frame'), 'main.conversation')
  // T-626-5：`chat.frame` 的 dsh 名改成上游真名 `main.conversation`，旧的自造名 `conversation` 不再映射。
  assert.equal(dshSlotToOurSlot('main.conversation'), 'chat.frame')
  assert.equal(dshSlotToOurSlot('conversation'), null)
  assert.equal(implementedDshSlots().includes('main.conversation'), true)
  assert.equal(implementedDshSlots().includes('conversation'), false)
  assert.deepEqual(implementedDshSlots(), [
    // T-626-38：审批卡片·工具调用详情（single）。
    'conversation.approval.detail',
    // T-626-19：聊天旁栏（会话级 aside 层，single）。
    'conversation.chat.aside',
    // T-626-10：已落定 assistant 消息的动作条。
    'conversation.chat.assistant-actions',
    // T-626-21：聊天消息流容器（行列表，single）。
    'conversation.chat.flow',
    // T-626-39：Markdown 代码块外层（hoc）。
    'conversation.chat.markdown.fence',
    // T-626-95：assistant 消息图片组渲染器。
    'conversation.chat.message.images',
    // T-626-40：聊天节点渲染器（keyed）。
    'conversation.chat.node',
    // T-626-41：思考过程正文（single）。
    'conversation.chat.reasoning.body',
    'conversation.chat.turnTail',
    // T-626-11：durable user 消息的动作条。
    'conversation.chat.user-actions',
    // T-626-69：用户消息气泡上方的消息来源装饰（chain）。
    'conversation.chat.user.before',
    // T-626-64：用户消息图片组。
    'conversation.chat.user.images',
    // T-626-42：输入框整体（chain）。
    'conversation.composer',
    // T-626-16：输入框工具条整体容器。
    'conversation.composer.bar',
    // T-497 刀 1：新补的 8 个座位（dsh 名与座位 key 同名，故直接出现在这里）。
    'conversation.composer.dock',
    // T-626-27：会话视图顶部整条（single）。
    'conversation.header',
    // T-626-15：会话头部左侧全局导航位（single）。
    'conversation.header.leading',
    // T-626-47：首页 Agent 预设（single）。
    'conversation.hero.agentPreset',
    // T-626-45：首页 hero 品牌标（single）。
    'conversation.hero.brand.mark',
    // T-626-43：首页 hero 外框（hoc）。
    'conversation.hero.frame',
    // T-626-44：首页 hero 标题（hoc）。
    'conversation.hero.headline',
    // T-626-46：首页工作区选择器（single）。
    'conversation.hero.workspace',
    // T-626-84：目录拾取流程 · hero 工作区（single）。
    'conversation.hero.workspace.directoryFlow',
    // T-626-92：新会话工作区控件内标记（list）。
    'conversation.hero.workspace.mark',
    // T-626-1..4：新补的 4 个 dsh 座位（dsh 名与座位 key 同名）。
    'conversation.input.activity',
    // T-626-13：草稿附件栏 / 拖放目标。
    'conversation.input.attachments',
    'conversation.input.dock',
    'conversation.input.left',
    'conversation.input.model',
    'conversation.input.model.label',
    // T-626-17：模型选择菜单选项区。
    'conversation.input.model.options',
    // T-626-80：输入框模型菜单的插件二级面板（keyed）。
    'conversation.input.model.pane',
    // T-626-78：输入框模型触发器前的 Team 图标（single）。
    'conversation.input.model.teamIcon',
    // T-626-12：输入框浮层。
    'conversation.input.overlay',
    'conversation.input.permission',
    // T-626-18：输入框占位符（chain）。
    'conversation.input.placeholder',
    // T-626-9：输入框计划模式控件。
    'conversation.input.plan',
    'conversation.input.right',
    // T-626-65：计划评审动作条。
    'conversation.plan-review.actions',
    // T-626-22：会话正文视图区（single）。
    'conversation.session',
    // T-626-23：会话头部整体（single）。
    'conversation.session.header',
    'conversation.session.header.actions',
    // T-626-14：会话头部最右角控件（single）。
    'conversation.session.header.corner',
    // T-626-28：会话血缘 / 分支指示（single）。
    'conversation.session.header.lineage',
    'conversation.session.header.utilities',
    // T-626-29：会话视图切换动作（list）。
    'conversation.session.header.views.actions',
    // T-626-33：会话侧面板·活动图标（keyed）。
    'conversation.session.panel.activity.icon',
    // T-626-34：会话侧面板·活动条目动作（keyed）。
    'conversation.session.panel.activity.item.actions',
    // T-626-35：会话侧面板·活动条目展开正文（keyed）。
    'conversation.session.panel.activity.item.content',
    // T-626-36：会话侧面板·活动条目 HoverCard 详情（keyed）。
    'conversation.session.panel.activity.item.details',
    // T-626-37：会话侧面板·活动条目状态图标（keyed）。
    'conversation.session.panel.activity.item.status',
    // T-626-31：会话侧面板·环境行（list）。
    'conversation.session.panel.environment.row',
    // T-626-30：会话侧面板·分段（list）。
    'conversation.session.panel.section',
    // T-626-32：会话侧面板·段落标题尾部（keyed）。
    'conversation.session.panel.section.actions',
    // T-626-20：会话视图（一次一个，list）。
    'conversation.view',
    // T-626-96：变更文件菜单插件行（list）。
    'forge.changes.file.menu',
    // T-626-88：变更视图工具栏扩展（list）。
    'forge.changes.toolbar',
    'main',
    // T-626-5：主区会话外壳（`chat.frame` 的 dsh 名）。
    'main.conversation',
    'plugins.bundle.config',
    // T-626-81：右侧栏整列（single）。
    'rightbar',
    // T-626-48：右侧栏·会话内容（single）。
    'rightbar.session',
    // T-626-7 / T-626-8：设置页头部动作与标题文本位。
    'settings.action',
    // T-626-49：通用设置分组（list）。
    'settings.general.group',
    // T-626-50：通用设置·数据子项（list）。
    'settings.general.group.data.item',
    // T-626-51：通用设置·显示子项（list）。
    'settings.general.group.display.item',
    // T-626-52：通用设置·交互子项（list）。
    'settings.general.group.interaction.item',
    // T-626-53：通用设置·通知子项（list）。
    'settings.general.group.notifications.item',
    // T-626-54：通用设置·更新子项（list）。
    'settings.general.group.updates.item',
    'settings.header',
    // T-626-55：设置 · 模型页脚（list）。
    'settings.models.footer',
    // T-626-71：模型服务商卡片适配器扩展区（keyed）。
    'settings.models.provider-card',
    // T-626-66：模型设置·凭证编辑器前的账户登录入口（single）。
    'settings.models.sign-in',
    // T-626-93：侧栏设置启动行上方内容（single）。
    'settings.notice',
    // T-626-83：设置 · 新手引导条目（list）。
    'settings.onboarding',
    'settings.plugin.item',
    'settings.section',
    'settings.section.icon',
    // T-626-87：侧栏底部设置触发行内容（single）。
    'settings.trigger',
    // T-626-26：应用底部栏（single）。
    'shell.bottom',
    // T-626-79：壳层左侧（single）。
    'shell.leading',
    'shell.overlay',
    'sidebar',
    // T-626-56：侧栏品牌标。
    'sidebar.brand.mark',
    // T-626-57：侧栏品牌名。
    'sidebar.brand.name',
    'sidebar.footer.action',
    'sidebar.panellist',
    // T-626-58：侧栏面板列表 More 行动项。
    'sidebar.panellist.actions',
    // T-626-59：侧栏面板行尾部内联内容。
    'sidebar.panellist.trailing',
    // T-478：壁纸引擎的右侧栏 tab 座位（座位给身体，服务给 tab 类型）。
    'sidebar.right.pane.tab',
    // T-626-73：右侧栏插件 tab 的标题组件。
    'sidebar.right.pane.tab.title',
    // T-626-94：文档正文渲染器（keyed）。
    'sidebar.right.tab.document',
    // T-626-90：预览工具栏·渲染器专属控件（keyed）。
    'sidebar.right.tab.document.action',
    // T-626-89：预览工具栏尾部动作（list）。
    'sidebar.right.tab.document.actions',
    // T-626-97：Office 文档原生渲染位（single）。
    'sidebar.right.tab.document.office.native',
    // T-626-98：Office 文档工具栏原生控件位（single）。
    'sidebar.right.tab.document.office.native.action',
    // T-626-99：Office 文档保底呈现·文档类（keyed）。
    'sidebar.right.tab.document.office.pdf',
    // T-626-100：Office 文档保底呈现·表格类（keyed）。
    'sidebar.right.tab.document.office.spreadsheet',
    // T-626-91：不可预览空态贡献（list）。
    'sidebar.right.tab.document.unpreviewable',
    // T-626-67：右栏文件页·目录动作（刷新控件之后）。
    'sidebar.right.tab.files.actions',
    // T-626-68：右栏 tab 动作菜单·尾部附加项。
    'sidebar.right.tab.menu.item',
    // T-626-70：新会话行 HOC 层。
    'sidebar.session.action',
    // T-626-60：会话行 hover 卡片区段。
    'sidebar.session.row.hover',
    // T-626-24：会话行前置。
    'sidebar.session.row.leading',
    // T-626-25：会话行后置。
    'sidebar.session.row.trailing',
    // T-626-61：侧栏设置入口。
    'sidebar.settings',
    // T-626-62：工作区/会话浏览区（single）。
    'sidebar.workspaces',
    // T-626-84：目录拾取流程 · 侧栏工作区（single）。
    'sidebar.workspaces.directoryFlow',
    // T-626-6：工作区标题栏动作。
    'sidebar.workspaces.header.action',
    'sidebar.workspaces.session.menu.item',
    'sidebar.workspaces.session.row.action',
    // T-626-82：工具调用结果图片组（single）。
    'tool.call.images',
    // T-626-63：工具调用行视图（keyed）。
    'tool.call.toolview',
    // T-626-84：目录拾取流程 · workspace picker（single）。
    'workspace.picker.directoryFlow'
  ])
  // T-626-18：输入框占位符（chain）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.input.placeholder'), 'conversation.input.placeholder')
  // T-626-70：新会话行 HOC 层（hoc）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.session.action'), 'sidebar.session.action')
  // T-626-71：模型服务商卡片适配器扩展区（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.models.provider-card'), 'settings.models.provider-card')
  // T-626-58：侧栏面板列表 More 行动项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.panellist.actions'), 'sidebar.panellist.actions')
  // T-626-59：侧栏面板行尾部内联内容（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.panellist.trailing'), 'sidebar.panellist.trailing')
  // T-626-60：会话行 hover 卡片区段（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.session.row.hover'), 'sidebar.session.row.hover')
  // T-626-62：工作区/会话浏览区（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.workspaces'), 'sidebar.workspaces')
  // T-626-84：directoryFlow 三座（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.workspace.directoryFlow'), 'conversation.hero.workspace.directoryFlow')
  assert.equal(dshSlotToOurSlot('workspace.picker.directoryFlow'), 'workspace.picker.directoryFlow')
  assert.equal(dshSlotToOurSlot('sidebar.workspaces.directoryFlow'), 'sidebar.workspaces.directoryFlow')
  // T-626-63：工具调用行视图（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('tool.call.toolview'), 'tool.call.toolview')
  // T-626-82：工具调用结果图片组（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('tool.call.images'), 'tool.call.images')
  // T-626-30：会话侧面板·分段（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.section'), 'conversation.session.panel.section')
  // T-626-31：会话侧面板·环境行（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.environment.row'), 'conversation.session.panel.environment.row')
  // T-626-32：会话侧面板·段落标题尾部（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.section.actions'), 'conversation.session.panel.section.actions')
  // T-626-33：会话侧面板·活动图标（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.activity.icon'), 'conversation.session.panel.activity.icon')
  // T-626-34：会话侧面板·活动条目动作（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.activity.item.actions'), 'conversation.session.panel.activity.item.actions')
  // T-626-35：会话侧面板·活动条目展开正文（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.activity.item.content'), 'conversation.session.panel.activity.item.content')
  // T-626-36：会话侧面板·活动条目 HoverCard 详情（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.activity.item.details'), 'conversation.session.panel.activity.item.details')
  // T-626-37：会话侧面板·活动条目状态图标（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.panel.activity.item.status'), 'conversation.session.panel.activity.item.status')
  // T-626-23：会话头部整体（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.header'), 'conversation.session.header')
  // T-626-64：用户消息图片组（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.user.images'), 'conversation.chat.user.images')
  // T-626-39：Markdown 代码块外层（hoc）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.markdown.fence'), 'conversation.chat.markdown.fence')
  // T-626-40：聊天节点渲染器（keyed）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.node'), 'conversation.chat.node')
  // T-626-41：思考过程正文（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.reasoning.body'), 'conversation.chat.reasoning.body')
  // T-626-65：计划评审动作条（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.plan-review.actions'), 'conversation.plan-review.actions')
  // T-626-49：通用设置分组（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group'), 'settings.general.group')
  // T-626-50：通用设置·数据子项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group.data.item'), 'settings.general.group.data.item')
  // T-626-51：通用设置·显示子项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group.display.item'), 'settings.general.group.display.item')
  // T-626-52：通用设置·交互子项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group.interaction.item'), 'settings.general.group.interaction.item')
  // T-626-53：通用设置·通知子项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group.notifications.item'), 'settings.general.group.notifications.item')
  // T-626-54：通用设置·更新子项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.general.group.updates.item'), 'settings.general.group.updates.item')
  // T-626-55：设置 · 模型页脚（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.models.footer'), 'settings.models.footer')
  // T-626-66：模型设置·凭证编辑器前的账户登录入口（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.models.sign-in'), 'settings.models.sign-in')
  // T-626-83：设置 · 新手引导条目（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.onboarding'), 'settings.onboarding')
  // T-626-67：右栏文件页·目录动作（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.files.actions'), 'sidebar.right.tab.files.actions')
  // T-626-68：右栏 tab 动作菜单·尾部附加项（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.menu.item'), 'sidebar.right.tab.menu.item')
  // T-626-69：用户消息气泡上方的消息来源装饰（chain）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.user.before'), 'conversation.chat.user.before')
  // T-626-27：会话视图顶部整条（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.header'), 'conversation.header')
  // T-626-15：会话头部左侧全局导航位（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.header.leading'), 'conversation.header.leading')
  // T-626-47：首页 Agent 预设（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.agentPreset'), 'conversation.hero.agentPreset')
  // T-626-45：首页 hero 品牌标（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.brand.mark'), 'conversation.hero.brand.mark')
  // T-626-43：首页 hero 外框（hoc）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.frame'), 'conversation.hero.frame')
  // T-626-44：首页 hero 标题（hoc）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.headline'), 'conversation.hero.headline')
  // T-626-46：首页工作区选择器（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.hero.workspace'), 'conversation.hero.workspace')
  // T-626-28：会话血缘 / 分支指示（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.header.lineage'), 'conversation.session.header.lineage')
  // T-626-14：会话头部最右角控件（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.header.corner'), 'conversation.session.header.corner')
  // T-626-38：审批卡片·工具调用详情（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.approval.detail'), 'conversation.approval.detail')
  // T-626-19：聊天旁栏（会话级 aside 层，single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.aside'), 'conversation.chat.aside')
  // T-626-21：聊天消息流容器（行列表，single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.chat.flow'), 'conversation.chat.flow')
  // T-626-29：会话视图切换动作（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session.header.views.actions'), 'conversation.session.header.views.actions')
  // T-626-20：会话视图（一次一个，list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.view'), 'conversation.view')
  // T-626-22：会话正文视图区（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('conversation.session'), 'conversation.session')
  // T-626-26：应用底部栏（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('shell.bottom'), 'shell.bottom')
  // T-626-79：壳层左侧（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('shell.leading'), 'shell.leading')
  // T-626-48：右侧栏·会话内容（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('rightbar.session'), 'rightbar.session')
  // T-626-81：右侧栏整列（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('rightbar'), 'rightbar')
  // T-626-87：侧栏底部设置触发行内容（single）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('settings.trigger'), 'settings.trigger')
  // T-626-88：变更视图工具栏扩展（list）可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('forge.changes.toolbar'), 'forge.changes.toolbar')
  // T-626-92..96：新补五座（hero 标记 / settings.notice / document body / assistant 图片组 / 变更文件菜单）可映射。
  assert.equal(dshSlotToOurSlot('conversation.hero.workspace.mark'), 'conversation.hero.workspace.mark')
  assert.equal(dshSlotToOurSlot('settings.notice'), 'settings.notice')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document'), 'sidebar.right.tab.document')
  assert.equal(dshSlotToOurSlot('conversation.chat.message.images'), 'conversation.chat.message.images')
  assert.equal(dshSlotToOurSlot('forge.changes.file.menu'), 'forge.changes.file.menu')
  // T-626-89 / 90 / 91：预览文档三座可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.actions'), 'sidebar.right.tab.document.actions')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.action'), 'sidebar.right.tab.document.action')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.unpreviewable'), 'sidebar.right.tab.document.unpreviewable')
  // T-626-97..100：Office 文档预览族四座可映射且 dsh 名与座位 key 同名。
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.office.native'), 'sidebar.right.tab.document.office.native')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.office.native.action'), 'sidebar.right.tab.document.office.native.action')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.office.pdf'), 'sidebar.right.tab.document.office.pdf')
  assert.equal(dshSlotToOurSlot('sidebar.right.tab.document.office.spreadsheet'), 'sidebar.right.tab.document.office.spreadsheet')
  // T-391 刀 2：市场插件真写的三个座位名都能落到我们的座位上。
  assert.equal(dshSlotToOurSlot('conversation.input.left'), 'composer.input.left')
  assert.equal(dshSlotToOurSlot('settings.section'), 'settings.section')
  assert.equal(dshSlotToOurSlot('plugins.bundle.config'), 'plugins.bundle.config')
  // T-393 刀 3：会话 ID 面板的座位。
  assert.equal(dshSlotToOurSlot('sidebar.footer.action'), 'sidebar.footer')
  // T-431：`settings.general.item` 座已撤（插件设置行改走 `settings.section` 页签），
  // 这里必须归零 —— 不然同一批开关又会有两个出口。
  assert.equal(dshSlotToOurSlot('settings.general.item'), null)
})

test('未实现座位账本：去重、按插件销账、新出现才返回 true', () => {
  const ledger = createUnimplementedSlotLedger()
  assert.equal(ledger.note('conversation.input.right', 'p1'), true)
  assert.equal(ledger.note('conversation.input.right', 'p1'), false, '同一插件重复要，不算新')
  assert.equal(ledger.note('conversation.input.right', 'p2'), false, '座位已被见过')
  assert.deepEqual(ledger.entries(), [
    { dshName: 'conversation.input.right', pluginIds: ['p1', 'p2'] }
  ])
  assert.equal(ledger.forget('p1'), 1)
  assert.deepEqual(ledger.entries(), [{ dshName: 'conversation.input.right', pluginIds: ['p2'] }])
  assert.equal(ledger.forget('p2'), 1)
  assert.deepEqual(ledger.entries(), [], '两个插件都走了，账要销干净')
})

test('产物：dsh 真实形状（window.__ModuleLoader__.load + {inject, apply}）能取到导出', async () => {
  const source = `
window.__ModuleLoader__.load({
  id: 'client-resume-button',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var react = require('react')
    exports.inject = ['remote']
    exports.apply = async function (ctx) { return react.fake }
    return module.exports
  }
})
`
  const host = createModuleLoaderHost()
  const platform = table()
  const scope: Record<string, unknown> = {}
  const outcome = await evaluateClientBundle({ pluginId: 'client-resume-button', source, host, platform, scope })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (!outcome.ok) return
  assert.deepEqual(outcome.exports.inject, ['remote'])
  assert.equal(typeof outcome.exports.apply, 'function')
  assert.equal(outcome.registeredId, 'client-resume-button')
  assert.deepEqual(scope.__ModuleLoader__, host.target, '门面要真的挂到作用域上')
  outcome.dispose()
  assert.deepEqual(host.registeredIds(), [])
})

test('产物：注册 id 和我们推的扩展 id 不同也能取到（按新增项）', async () => {
  const host = createModuleLoaderHost()
  const source = `window.__ModuleLoader__.load({ id: 'real-pkg-name', factory: () => ({ apply: function () {} }) })`
  const outcome = await evaluateClientBundle({
    pluginId: 'guessed-id',
    source,
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (outcome.ok) assert.equal(outcome.registeredId, 'real-pkg-name')
})

test('产物：脚本跑了但没注册 → 明确说没注册（不报 undefined）', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'quiet',
    source: 'var x = 1',
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /没有注册任何模块/)
})

test('产物：导出里没有 apply → 说清楚，不静默当成功', async () => {
  const host = createModuleLoaderHost()
  const source = `window.__ModuleLoader__.load({ id: 'noop', factory: () => ({ hello: 1 }) })`
  const outcome = await evaluateClientBundle({ pluginId: 'noop', source, host, platform: table(), scope: {} })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /没有 apply/)
  assert.deepEqual(host.registeredIds(), [], '失败要把注册的产物撤掉')
})

test('产物：require 平台表没给的模块 → 报错落到 onError，不静默', async () => {
  const host = createModuleLoaderHost()
  const failures: string[] = []
  const source = `
window.__ModuleLoader__.load({
  id: 'needs-primitives',
  factory: (require) => {
    require('@deepseek-ai/dsh-client-ui-primitives')
    return { apply: function () {} }
  }
})
`
  const outcome = await evaluateClientBundle({
    pluginId: 'needs-primitives',
    source,
    host,
    platform: table(),
    scope: {},
    onError: (failure) => failures.push(failure.reason)
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /dsh-client-ui-primitives/)
  assert.equal(outcome.ok, false)
  // 报「没有任何导出」只能让人去检查产物是不是 dsh 插件；真正的原因（缺模块）更有用。
  if (!outcome.ok) assert.match(outcome.reason, /dsh-client-ui-primitives/)
})

test('产物：重复装载同一份 → 后者胜，不报重复', async () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const source = `window.__ModuleLoader__.load({ id: 'twice', factory: () => ({ apply: function () {} }) })`
  const first = await evaluateClientBundle({ pluginId: 'twice', source, host, platform, scope: {} })
  assert.equal(first.ok, true)
  if (first.ok) first.dispose()
  const second = await evaluateClientBundle({ pluginId: 'twice', source, host, platform, scope: {} })
  assert.equal(second.ok, true, second.ok ? '' : second.reason)
})

/*
 * T-394 刀 G：npm 包名带 scope 的那类插件。
 *
 * 产物注册的是 `@linxin666/dsh-client-ui-session-id`，清单里的扩展 id 是
 * `linxin666-dsh-client-ui-session-id` —— 按字面比永远不相等，于是第二次求值
 * （重载 / 热更 / 另一个窗口）报「没有注册任何模块」，插件进失败表就再也不激活。
 * 真机上 `linxin666-dsh-client-ui-session-id` 就是这么一直不醒的。
 */
const SCOPED_SOURCE = `window.__ModuleLoader__.load({
  id: '@linxin666/dsh-client-ui-session-id',
  factory: () => ({ inject: [], apply: function () { return function () {} } })
})`

test('产物：注册 id 带 npm scope、扩展 id 是去 scope 的 → 首次就算装上', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'linxin666-dsh-client-ui-session-id',
    source: SCOPED_SOURCE,
    host,
    platform: table(),
    scope: {}
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason)
  if (outcome.ok) assert.equal(outcome.registeredId, '@linxin666/dsh-client-ui-session-id')
})

test('产物：同一份带 scope 的产物再求值一次 → 仍算装上（不进失败表）', async () => {
  const host = createModuleLoaderHost()
  const platform = table()
  const input = {
    pluginId: 'linxin666-dsh-client-ui-session-id',
    source: SCOPED_SOURCE,
    host,
    platform,
    scope: {}
  }
  const first = await evaluateClientBundle(input)
  assert.equal(first.ok, true, first.ok ? '' : first.reason)
  if (first.ok) first.dispose()
  const second = await evaluateClientBundle(input)
  assert.equal(second.ok, true, second.ok ? '' : second.reason)
  if (second.ok) assert.equal(second.registeredId, '@linxin666/dsh-client-ui-session-id')
})

test('产物：全局门面被别的实现占着 → 当场拒，不换个假的去跑', async () => {
  const host = createModuleLoaderHost()
  const outcome = await evaluateClientBundle({
    pluginId: 'x',
    source: 'var x = 1',
    host,
    platform: table(),
    scope: { __ModuleLoader__: { load: 'not-a-function' } }
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.match(outcome.reason, /已被占用/)
})

async function main(): Promise<void> {
  let failed = 0
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(`       ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`dsh-module-loader: ${tests.length - failed}/${tests.length} 通过`)
  if (failed > 0) process.exitCode = 1
}

void main()
