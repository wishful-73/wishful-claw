/**
 * T-390 刀 3：把「模块门面 + 平台表」做成**进程内唯一**的一份，并把求值分流。
 *
 * ## 为什么必须是单例
 *
 * 模块门面一旦 `create` 过就不能再 create（两份 require 表 = 插件拿到第二个 React），
 * 而每次装插件都会走一次求值。所以门面与平台表都挂在模块级，`client-host` 每次调用取同一个。
 *
 * ## 平台表为什么允许后到
 *
 * React 三件套要等渲染层真正起来才拿得到；cordis / 那 4 个 dsh 包还在 vendor 里没搬完。
 * 表先建空的，插件此刻 require 到的是「壳还没提供 X」；`primePlatformModules` 补进去之后，
 * 后装的插件立刻就能 require 到，不需要重启 —— 这正是「装完即用」的前提。
 *
 * ## 分流判据为什么是源码文本
 *
 * 插件源码有两种形状：我们自己那份是「返回插件的函数体」，dsh 产物是
 * `window.__ModuleLoader__.load({ id, factory })` 脚本。两者不能用同一个 `new Function` 包
 * （后者不 return，包成 IIFE 会得到 undefined）。判据只能看源码本身：出现注册调用就走 dsh 那条。
 */

import {
  createModuleLoaderHost,
  installGlobalModuleLoader,
  type ModuleLoaderHost
} from './dsh-module-loader'
import { DSH_PLATFORM_MODULE_KEYS, createPlatformModuleTable, type PlatformModuleTable } from './dsh-platform-modules'
import { evaluateClientBundle, type DshPluginExports } from './dsh-client-bundle'
import { createDshPrimitives } from './dsh-primitives-min'
import * as dshClientStore from '../../vendor/dsh-client-store'
import * as DshCordis from '@deepseek-ai/cordis'
// dsh 原版源码副本（T-427 步 3）：ui-slots 是座位核心（`SlotCore` + 69 个类型契约），
// ui-dockkit 是停靠面板（`DockSurface` / `FloatLayer` / 引擎）。两者与 dsh `seed.ts` 的平台单例一一对应。
import * as DshUiSlots from '../../vendor/dsh-client-ui-slots'
import * as DshUiDockkit from '../../vendor/dsh-client-ui-dockkit'
import * as React from 'react'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as JsxRuntime from 'react/jsx-runtime'
import { createDshLocale, type DshLocaleService } from './dsh-client-services'
import { createDshRemote, type DshRemoteHandlerTable, type DshRemoteService } from './dsh-remote-service'
import { createDshSessions, type DshSessionsInput, type DshSessionsService } from './dsh-sessions-service'
import {
  createDshInputTriggers,
  type DshInputTriggerSource,
  type DshInputTriggersService
} from './dsh-input-triggers'
import { createDshUiConversation } from './dsh-ui-conversation'
import { createDshConfigForms, type DshConfigFormsService } from './dsh-config-forms'
import { createHostSettingsBridge } from './dsh-config-forms-bridge'
import { sharedDshTheme } from '@renderer/lib/theme/dsh-theme-settings-port'
import { sharedDshSidebarRight, type DshSidebarRightTabSpec } from './dsh-sidebar-right'
import { sharedDshShortcuts } from './dsh-shortcuts'
import { createDshResources, type DshResourcesService } from './dsh-resources'
import {
  createDshContextMenus,
  type DshContextMenusOptions,
  type DshContextMenusService
} from './dsh-context-menus'
import { createDshUiSession, type DshUiSessionInput, type DshUiSessionService } from './dsh-ui-session'
import {
  createDshUiWorkspace,
  type DshUiWorkspaceInput,
  type DshUiWorkspaceService
} from './dsh-ui-workspace'
import { createDshUiLayout, type DshUiLayoutInput, type DshUiLayoutService } from './dsh-ui-layout'
import {
  createDshUiResponsive,
  type DshUiResponsiveInput,
  type DshUiResponsiveService
} from './dsh-ui-responsive'
import {
  createDshUiConversationService,
  type DshUiConversationInput,
  type DshUiConversationService
} from './dsh-ui-conversation-service'

let sharedHost: ModuleLoaderHost | null = null
let sharedTable: PlatformModuleTable | null = null
let sharedLocale: DshLocaleService | null = null
let sharedSessions: DshSessionsService | null = null
/**
 * `sessions` 的数据源由**应用层注入**，不由本模块自己 import store（T-393 刀 3）。
 *
 * 尝试过直接在 `sharedDshServices` 里 `useChatStore.getState()`：单测/工具脚本一 bundle
 * 就把整个聊天 store 拖进来（`@shared/messagepack/binary-ipc` 之类的 alias 在测试侧不存在）——
 * 插件加载层不该为此绑定渲染层的整张图。
 */
let sessionsSource: DshSessionsInput | null = null
/**
 * T-394 刀 A：`ctx.remote` 的宿主实现表 + 那一份**单例** remote。
 *
 * 单例的理由跟 locale 一样：插件 A `$mount` 挂上的 ns，插件 B 也要能在
 * `ctx.inject([\`remote.${'$'}{ns}\`])` 里看到。各拿一份就等于各挂各的。
 */
let remoteHandlers: DshRemoteHandlerTable = {}
let sharedRemote: DshRemoteService | null = null
let sharedUiConversation: Record<string, unknown> | null = null
/**
 * T-395：补全源服务。**全局单例** —— 插件 A 注册的 `/` 源，插件 B 的控制器也要看得见
 * （`sessionOf` 读的就是同一份快照），各拿一份等于各挂各的。
 */
let sharedInputTriggers: DshInputTriggersService | null = null
/**
 * T-463：`configForms` 服务（dsh 自己的 locale 插件与第三方插件都读它）。同样单例 ——
 * `locale` 那条表单背后是同一份 `sharedDshLocale()`，各拿一份等于各写各的。
 */
let sharedConfigForms: DshConfigFormsService | null = null

/**
 * T-626-101..107：服务面的宿主输入（
 * 与 `sessionsSource` 同一条规矩 —— 插件层不 import 渲染层 store，数据由应用注入）。
 *
 * 没注入的服务就不出现在 `sharedDshServices()` 里（插件门控会说缺哪个），不编假对象。
 * `resources` / `uiResponsive` / `contextMenus` 不需要宿主输入，永远在。
 */
export type DshUiSessionHostInput = Omit<DshUiSessionInput, 'list'>
export interface DshHostServiceInputs {
  uiSession?: DshUiSessionHostInput
  uiWorkspace?: DshUiWorkspaceInput
  layout?: DshUiLayoutInput
  contextMenus?: DshContextMenusOptions
  uiResponsive?: DshUiResponsiveInput
  conversation?: DshUiConversationInput
}
let hostServiceInputs: DshHostServiceInputs = {}
let sharedResources: DshResourcesService | null = null
let sharedContextMenus: DshContextMenusService | null = null
let sharedUiSession: DshUiSessionService | null = null
let sharedUiWorkspace: DshUiWorkspaceService | null = null
let sharedUiLayout: DshUiLayoutService | null = null
let sharedUiResponsive: DshUiResponsiveService | null = null
let sharedConversation: DshUiConversationService | null = null

/** 由 `dsh-host-wiring`（App.tsx 顶层）调用一次：把服务面的宿主输入交进来。 */
export function provideDshHostServiceInputs(inputs: DshHostServiceInputs): void {
  hostServiceInputs = { ...hostServiceInputs, ...inputs }
  sharedUiSession = null
  sharedUiWorkspace = null
  sharedUiLayout = null
  sharedUiResponsive = null
  sharedConversation = null
  // contextMenus / resources 的选项在首次创建时定下来（它们是单例，跨插件共享）。
  sharedContextMenus = null
  sharedResources = null
}

/** 宿主能力卖给 remote 层：`{ 'resumeButton/resume': async ([sessionId]) => … }`。 */
export function installDshRemoteHandlers(table: DshRemoteHandlerTable): void {
  remoteHandlers = { ...remoteHandlers, ...table }
}

/** 已经注册的宿主能力名（面板/分类器可以拿它说「壳支持哪些」）。 */
export function dshRemoteHandlerNames(): string[] {
  return Object.keys(remoteHandlers)
}

/** 由 `App.tsx` 在启动时调用一次：把「会话列表从哪读」交给服务层。 */
export function provideDshSessions(input: DshSessionsInput): void {
  sessionsSource = input
  sharedSessions = null
}

/** 这个源码是不是 dsh 的 `__ModuleLoader__.load(...)` 产物。 */
export function usesDshModuleLoader(source: string): boolean {
  return /__ModuleLoader__\s*\.\s*load\s*\(/.test(source)
}

export function sharedModuleHost(scope: object = globalThis): ModuleLoaderHost {
  if (sharedHost === null) {
    // 不认领 `window.__ModuleLoader__` 上的旧账本：那份账本里的插件是用**上一份 platform 表**
    // 求值的，复用等于把旧的 primitives（缺图标的占位）一直挂在插件身上，新补的模块永远到不了手。
    // 新 host + 覆盖门面（installGlobalModuleLoader 会接管自家的旧 target）＝ 插件重新装载一次。
    sharedHost = createModuleLoaderHost()
    installGlobalModuleLoader(sharedHost, scope)
  }
  return sharedHost
}

export function sharedPlatformTable(): PlatformModuleTable {
  if (sharedTable === null) {
    sharedTable = createPlatformModuleTable({}, DSH_PLATFORM_MODULE_KEYS)
    // React 三件套必须现在就位：插件第一个 require 就是它们，晚一步就是「undefined is not a function」。
    // primitives / store 也一并给上 —— 实测 10 个市场 ui 插件里，除了 react 就只有这两个。
    sharedTable.register('react', React)
    sharedTable.register('react/jsx-runtime', JsxRuntime)
    sharedTable.register('react-dom', ReactDom)
    // 市场插件把它的 Modal/Toast 挂到 body 上时要 `react-dom/client`，React 19 里这个子路径还在。
    sharedTable.register('react-dom/client', ReactDomClient)
    sharedTable.register('@deepseek-ai/dsh-client-store', dshClientStore)
    sharedTable.register('@deepseek-ai/dsh-client-ui-primitives', createDshPrimitives())
    // dsh 的 `seed.ts:29-37` 把 cordis 也列为平台单例（9 个之一）。插件里 `require` 它来
    // 建子 Context / 判 `instanceof Service` 的写法都存在，缺了就是「undefined is not a function」。
    // 用 node_modules 里那份 4.1.0（宿主侧 extension-cordis-loader 也用它，但那是独立进程的另一份，
    // 渲染层这份只服务插件，两者不共享状态）。
    sharedTable.register('@deepseek-ai/cordis', DshCordis)
    sharedTable.register('@deepseek-ai/dsh-client-ui-slots', DshUiSlots)
    sharedTable.register('@deepseek-ai/dsh-client-ui-dockkit', DshUiDockkit)
    installGlobalReactAliases()
  }
  return sharedTable
}

/**
 * 把 React 三件套同时挂成全局别名。
 *
 * dsh 的渲染层把 React 当 externals 挂在 `window` 上，所以市场上不少插件的组件里写的是
 * **裸 `React`**（非严格模式下落到全局）或 `window.React`，而不是 `require('react')` ——
 * 例如 dsh-composer-ease 的 `SettingsSeatRow`：拿不到 React 就 `return null`。
 * 结果就是座位注册成功、界面一片空白（T-396 卡的就是这一跳）。
 *
 * 只占还没被占的键：别家的全局不覆盖，多次调用幂等（测试 reset 后重建表会再走一遍）。
 */
function installGlobalReactAliases(): void {
  const scope = globalThis as unknown as Record<string, unknown>
  const aliases: Array<[string, unknown]> = [
    ['React', React],
    ['ReactDOM', ReactDom],
    ['ReactDOMClient', ReactDomClient]
  ]
  for (const [name, value] of aliases) {
    if (scope[name] === undefined) scope[name] = value
  }
}

/**
 * 补平台实现。React 三件套、cordis、vendor 进来的 dsh 包都从这里进。
 *
 * 传 `undefined` 等于撤回（插件会回到「还没提供」）。
 */
export function primePlatformModules(modules: Record<string, unknown>): void {
  const table = sharedPlatformTable()
  for (const [specifier, value] of Object.entries(modules)) table.register(specifier, value)
}

/** 测试用：把单例还原，免得上一条用例的模块表影响下一条。 */
export function resetDshClientRuntime(): void {
  sharedHost = null
  sharedTable = null
  sharedLocale = null
  sharedSessions = null
  sessionsSource = null
  sharedRemote = null
  sharedUiConversation = null
  sharedInputTriggers = null
  sharedConfigForms = null
  sharedResources = null
  sharedContextMenus = null
  sharedUiSession = null
  sharedUiWorkspace = null
  sharedUiLayout = null
  sharedUiResponsive = null
  sharedConversation = null
  hostServiceInputs = {}
  remoteHandlers = {}
}

/** 渲染层唯一的 locale 服务（插件注册的字典要跨插件共享，不能各拿一份）。 */
export function sharedDshLocale(): DshLocaleService {
  if (sharedLocale === null) sharedLocale = createDshLocale()
  return sharedLocale
}

/**
 * `sessions` 服务（T-393 刀 3）—— 数据源由应用层注入。
 *
 * 只在第一次被要时建，之后共用一份：插件之间共享同一套 `list` 快照，
 * 各自 `subscribe` 各自收通知（服务内部按签名去重，流式帧不会把它们按帧重渲染）。
 *
 * 没注入时返回 `null`（= 壳没这服务）：插件 `inject` 了就会停在自己的依赖检查上，
 * 分类器也会如实报 `needs-missing-service`。
 */
function sharedDshSessions(): DshSessionsService | null {
  if (sessionsSource === null) return null
  if (sharedSessions === null) sharedSessions = createDshSessions(sessionsSource)
  return sharedSessions
}

/**
 * `inputTriggers` 服务（T-395）—— 注册成功的每条源都喊一句实话：
 * 壳还没有 `/` 与 `@` 弹层，收起注册不等于用户能看见。
 */
export function sharedDshInputTriggers(): DshInputTriggersService {
  if (sharedInputTriggers === null) {
    sharedInputTriggers = createDshInputTriggers({
      onRegister: (source: DshInputTriggerSource, total: number) => {
        console.info(
          `[dsh-input] 收到补全源 ${source.trigger}${source.name}（共 ${total} 条）—— ` +
            '壳还没有 / 与 @ 菜单，暂时不会弹'
        )
      }
    })
  }
  return sharedInputTriggers
}

/**
 * `configForms` 服务（T-463 / T-507）—— `get(ns)`、那条真实的 `locale` 表单，
 * 以及跨命名空间的 `describe()` 镜像（数据来自宿主官方 `settings`，见 `dsh-config-forms-bridge`）。
 * 背后是 `sharedDshLocale()`，两者永远同一份语言状态。
 */
export function sharedDshConfigForms(): DshConfigFormsService {
  if (sharedConfigForms === null) {
    sharedConfigForms = createDshConfigForms(sharedDshLocale(), createHostSettingsBridge())
  }
  return sharedConfigForms
}

/** 渲染层唯一的 remote 服务（挂载表要跨插件共享）。 */
export function sharedDshRemote(): DshRemoteService {
  if (sharedRemote === null) sharedRemote = createDshRemote(() => remoteHandlers)
  return sharedRemote
}

/**
 * T-478：`sidebarRightTabs` 面 —— 只给注册面。
 *
 * 与 `sidebarRight` 共用同一个底层实例（注册的 tab 即控制器要找的那一个），但**分成两个名字**
 * 递给插件：壁纸引擎分别 `ctx.get('sidebarRightTabs')` 和 `ctx.get('sidebarRight')`，
 * 合成一个对象也能跑，但「拿注册面当控制器用」的误用在这里就不会发生。
 */
let sidebarRightTabsFace: Record<string, unknown> | null = null
let sidebarRightFace: Record<string, unknown> | null = null

export function sharedDshSidebarRightTabsFace(): Record<string, unknown> {
  if (sidebarRightTabsFace === null) {
    const service = sharedDshSidebarRight()
    sidebarRightTabsFace = {
      register: (spec: DshSidebarRightTabSpec) => service.register(spec),
      listTabs: () => service.listTabs(),
      // T-626-85：上游 rc4 插件实际调用这三个成员（get 5 / candidates 1 / subscribe 1）。
      get: (kind: string) => service.get(kind),
      candidates: (address: string) => service.candidates(address),
      subscribe: (listener: () => void) => service.subscribe(listener)
    }
  }
  return sidebarRightTabsFace
}

export function sharedDshSidebarRightFace(): Record<string, unknown> {
  if (sidebarRightFace === null) {
    const service = sharedDshSidebarRight()
    sidebarRightFace = {
      isExpanded: () => service.isExpanded(),
      active: () => service.active(),
      openTab: (kind: string, options?: Parameters<typeof service.openTab>[1]) => service.openTab(kind, options),
      openResource: (address: string, options?: Parameters<typeof service.openResource>[1]) =>
        service.openResource(address, options),
      activeResource: () => service.activeResource(),
      resourceForKind: (kind: string) => service.resourceForKind(kind),
      closeTab: (kind: string) => service.closeTab(kind),
      toggleExpanded: () => service.toggleExpanded(),
      subscribe: (listener: () => void) => service.subscribe(listener),
      // T-626-86：会话作用域成员（形状对齐上游 `SidebarRightService`，账在 dsh-sidebar-right-session-api.ts）。
      mounted: service.mounted,
      openTabs: service.openTabs,
      tabDomain: service.tabDomain,
      tabsIn: (sessionId: string) => service.tabsIn(sessionId),
      openTabIn: (sessionId: string, kind: string, options?: Parameters<typeof service.openTabIn>[2]) =>
        service.openTabIn(sessionId, kind, options),
      openResourceIn: (
        sessionId: string,
        address: string,
        options?: Parameters<typeof service.openResourceIn>[2]
      ) => service.openResourceIn(sessionId, address, options),
      openContent: (kind: string, content: Record<string, unknown>, options?: Parameters<typeof service.openContent>[2]) =>
        service.openContent(kind, content, options),
      closeIn: (sessionId: string, tabId: string) => service.closeIn(sessionId, tabId),
      commandTarget: (element?: Element | null) => service.commandTarget(element),
      openTabFromTarget: (kind: string, target: Parameters<typeof service.openTabFromTarget>[1]) =>
        service.openTabFromTarget(kind, target),
      registerCloseHandler: (kind: string, handler: Parameters<typeof service.registerCloseHandler>[1]) =>
        service.registerCloseHandler(kind, handler)
    }
  }
  return sidebarRightFace
}

/**
 * `ctx` 服务表 —— 市场类插件能拿到的那几项。
 *
 * 只有 `locale` / `remote` / `sessions`：`slots` 是**座位**不是服务，由 `client-host` 单独递；
 * 两个表合起来才是 dsh 插件 `inject` 里写的那串名字。
 *
 * T-430：`theme` 从座位升为「座位 + 服务」—— 插件除了 `overrideTokens`，还要 `getTheme()` /
 * `setTheme()` 与 `theme/change` 事件。两个面是同一个对象（见 `lib/theme/dsh-theme-service.ts`），
 * 否则插件改完主题读到的还是旧快照。
 *
 * T-394 刀 A：已经 `$mount` 上的 ns 额外展开成 `remote.<ns>`（dsh 的 typert 就是这么把它们
 * 变成可 `inject` 的服务名的），否则成对插件的 `ctx.inject(['remote.resumeButton'], …)` 永远等不到。
 *
 * T-395：补上 `inputTriggers` —— 之后分类器不再把依赖它的插件判成 `needs-missing-service`。
 *
 * 新加服务只往这里添一行 —— 装载路径不认名单，只认 `ctx.services`。
 */
export function sharedDshServices(): Record<string, unknown> {
  const sessions = sharedDshSessions()
  const remote = sharedDshRemote()
  const namespaces: Record<string, unknown> = {}
  for (const name of remote.mountedNamespaces()) {
    const face = remote.namespace(name)
    if (face !== undefined) namespaces[`remote.${name}`] = face
  }
  return {
    locale: sharedDshLocale(),
    remote,
    ...namespaces,
    // T-394 刀 D：只把它当依赖的插件（如 client-resume-button）靠这一行才跑得起来；
    // 真调成员会抛人话，详见 dsh-ui-conversation.ts。
    uiConversation: (sharedUiConversation ??= createDshUiConversation()),
    // T-395：`/` 与 `@` 的补全源。注册收下、菜单未接 —— 每收一条都有 onRegister 喊实话。
    inputTriggers: sharedDshInputTriggers(),
    // T-463：设置表单服务。dsh 自己的 locale 插件 inject 它，第三方插件（composer-plus）也 inject 它。
    configForms: sharedDshConfigForms(),
    // T-430：主题的服务面（getTheme / setTheme / exportInspectTokens），座位面是同一个对象上的 overrideTokens。
    theme: sharedDshTheme(),
    // T-478：右侧栏的 tab 类型注册表与控制器（两个名字、同一个底层实例）。
    sidebarRightTabs: sharedDshSidebarRightTabsFace(),
    sidebarRight: sharedDshSidebarRightFace(),
    // T-478：全局键位注册表（真监听在 `installDshShortcutListener`）。
    shortcuts: sharedDshShortcuts(),
    ...(sessions === null ? {} : { sessions }),
    // T-626-103：资源协议注册表（不需要宿主输入，永远在）。
    resources: (sharedResources ??= createDshResources()),
    // T-626-106：`useMediaQuery` / `useMobile`（不需要宿主输入）。
    uiResponsive: (sharedUiResponsive ??= createDshUiResponsive(hostServiceInputs.uiResponsive)),
    // T-626-105：菜单贡献注册表（需要宿主 notify 才有反馈；没有就 console）。
    contextMenus: (sharedContextMenus ??= createDshContextMenus(hostServiceInputs.contextMenus)),
    // T-626-101：`useSessions` / `useSession`（跑在 `sessions` 同一份快照上）。
    ...(sessions !== null && hostServiceInputs.uiSession !== undefined
      ? {
          uiSession: (sharedUiSession ??= createDshUiSession({
            ...hostServiceInputs.uiSession,
            list: sessions.list
          }))
        }
      : {}),
    // T-626-102：会话导航。
    ...(hostServiceInputs.uiWorkspace !== undefined
      ? { uiWorkspace: (sharedUiWorkspace ??= createDshUiWorkspace(hostServiceInputs.uiWorkspace)) }
      : {}),
    // T-626-104：面板/侧栏/右栏。
    ...(hostServiceInputs.layout !== undefined
      ? { layout: (sharedUiLayout ??= createDshUiLayout(hostServiceInputs.layout)) }
      : {}),
    // T-626-107：发送 / 取消 / 加载更早（不是上面的 `uiConversation` 会说话 stub）。
    ...(hostServiceInputs.conversation !== undefined
      ? {
          conversation: (sharedConversation ??= createDshUiConversationService(
            hostServiceInputs.conversation
          ))
        }
      : {})
  }
}

export type DshClientEvaluation =
  | { ok: true; plugin: DshPluginExports; dispose: () => void }
  | { ok: false; reason: string }

/**
 * 跑一份 dsh 产物的源码，取出 `{ inject, apply }`。
 *
 * 不 `await apply` —— 挂载由 `client-host` 做，这里只管求值。
 */
export async function evaluateDshClientHalf(input: {
  pluginId: string
  source: string
  host?: ModuleLoaderHost
  platform?: PlatformModuleTable
  scope?: Record<string, unknown>
  onError?: (failure: { pluginId: string; reason: string }) => void
}): Promise<DshClientEvaluation> {
  const bundle = await evaluateClientBundle({
    pluginId: input.pluginId,
    source: input.source,
    host: input.host ?? sharedModuleHost(),
    platform: input.platform ?? sharedPlatformTable(),
    scope: input.scope,
    onError: input.onError
  })
  if (!bundle.ok) return { ok: false, reason: bundle.reason }
  return { ok: true, plugin: bundle.exports, dispose: bundle.dispose }
}
