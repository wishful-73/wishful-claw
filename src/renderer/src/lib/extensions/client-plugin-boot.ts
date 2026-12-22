/**
 * T-390 刀 5 的接线：应用启动时把「已启用插件」装进渲染层，之后跟着列表自动增删。
 *
 * ## 为什么挂在 App 而不是插件中心里
 *
 * 插件要在**打开插件中心之前**就生效 —— 皮肤、座位上的按钮都属于「应用的一部分」，
 * 不是「插件中心的界面」。放在面板里，就等于用户不点那个按钮皮肤就不生效。
 *
 * ## 为什么订阅 store 而不是每次渲染算一遍
 *
 * 列表变化只发生在装/卸/启用/禁用四个动作上。订阅一次，变化才同步一次；
 * 放在 React 渲染里就是每个无关状态变化都算一遍差集，还容易和 StrictMode 的双调用打架
 * （`client-plugin-loader` 的不变式扛得住，但它本来不该被叫那么多次）。
 *
 * ## 路由转接不在这里
 *
 * `fetch` 转给宿主那一整块（路由表缓存、`/<包名>/…`、`/api/*` 兜底）已拆到
 * `./client-plugin-routes.ts`。拆的理由：那两块 handler 读的是宿主路由表，与「启动时
 * 把插件装进渲染层」不是一件事，挤在一个文件里被 T-452 的转发辅助顶破了 500 行硬线。
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import * as React from 'react'
import { getPluginStyleRegistry } from '@renderer/lib/plugins/style-registry'
import { sharedDshServices } from '@renderer/lib/plugins/dsh-client-runtime'
import { installDshShortcutListener } from '@renderer/lib/plugins/dsh-shortcuts'
import { createDshHostHandlers } from '@renderer/lib/plugins/dsh-host-api'
import {
  installDshHostHandlers,
  installDshPluginRouteHandlers
} from '@renderer/lib/plugins/dsh-host-routes'
import { overrideTokens } from '@renderer/lib/theme/runtime'
import { initExtensionStore, useExtensionStore } from '@renderer/stores/extension-store'
import { fetchDshMarket } from './dsh-market'
import {
  createClientPluginLoader,
  type ClientBundleFetch,
  type ClientPluginLoader
} from './client-plugin-loader'
import type { DshHostSuiteRef, DshHostWriteResult } from '@renderer/lib/plugins/dsh-host-api'
import { createConnectionRouteHandler, createPluginRouteHandler } from './client-plugin-routes'
import { refreshIndexInjections } from './index-injections'
import { capabilitySnapshot } from './plugin-capability'
import {
  dispatchPluginEventsFrame,
  PLUGIN_EVENTS_BASELINE,
  PLUGIN_EVENTS_CHANNEL,
  type PluginEventsFrame,
  type PluginGraphShape
} from './plugin-events'

/** 安装终态 —— 与 `plugin-install-progress` 的 `InstallResult['phase']` 同一口径。 */
const TERMINAL_INSTALL_PHASES = ['done', 'failed', 'cancelled']

function newRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * 交给 T-389 的装配线，**等它真的结束**再回 HTTP。
 *
 * 插件那边的写请求是 `{ ok, error }` 语义，超时给的是 10 分钟，所以这里可以等；
 * 不能像插件中心那样「返回即开始」—— 插件拿到 `ok: true` 就会去重读概览，
 * 早返回会让它刷新到「还没装上」。
 */
async function runInstallAndWait(spec: string): Promise<DshHostWriteResult> {
  const requestId = newRequestId()
  return await new Promise<DshHostWriteResult>((resolve) => {
    let settled = false
    const finish = (result: DshHostWriteResult): void => {
      if (settled) return
      settled = true
      off()
      resolve(result)
    }
    const off = ipcClient.on('extension:install-progress', (payload: unknown) => {
      const data = payload as {
        requestId?: string
        extensionId?: string
        phase?: string
        note?: string
        error?: string
      }
      if (data?.requestId !== requestId) return
      if (data.phase === 'done') {
        // 1) 已装清单重拉一遍再回 ok：插件拿到 ok 立即重读 overview，晚一步就刷到「还没装上」。
        // 2) 新装的默认是停用，这里直接启用——「装完就能用」才是 dsh 那边的手感，
        //    否则市场卡片会显示「已安装」而面板里什么都没有。
        void (async () => {
          const store = useExtensionStore.getState()
          await store.loadExtensions()
          const extensionId = data.extensionId ?? ''
          const installed = useExtensionStore
            .getState()
            .extensions.find((entry) => entry.id === extensionId)
          if (installed && !installed.enabled) {
            await useExtensionStore.getState().updateExtension(extensionId, { enabled: true })
          }
          finish({ ok: true })
        })()
        return
      }
      if (data.phase !== undefined && TERMINAL_INSTALL_PHASES.includes(data.phase)) {
        finish({ ok: false, error: data.note ?? data.error ?? '安装没成功' })
      }
    })
    void ipcClient.invoke('extension-js:install-from-spec', { requestId, spec }).catch((error: unknown) => {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    })
  })
}

/** 市场里的套件 id → 真的安装 spec（包名优先，没包名就走仓库）。 */
async function specOfSuite(suiteId: string): Promise<string> {
  const catalog = await fetchDshMarket()
  const item = catalog.items.find((entry) => entry.id === suiteId)
  return item?.npm?.trim() || item?.repo?.trim() || ''
}

/** 已装清单里按包名找 —— suiteId 是市场条目 id，装上的 id 是包名。 */
async function extensionIdOf(suiteId: string): Promise<string | null> {
  const wanted = new Set([suiteId])
  try {
    const spec = await specOfSuite(suiteId)
    if (spec) wanted.add(spec)
  } catch {
    // 目录拉不到就只按 suiteId 找
  }
  const match = useExtensionStore.getState().extensions.find((extension) => wanted.has(extension.id))
  return match?.id ?? null
}

export interface ClientPluginBootOptions {
  /** 取浏览器半源码。默认走宿主 `extension-js/client-bundle`。 */
  fetchBundle?: (extensionId: string) => Promise<ClientBundleFetch>
  onFailure?: (failure: { extensionId: string; reason: string }) => void
}

let loader: ClientPluginLoader | null = null
/**
 * 正在跑的那一轮启动装载。
 *
 * T-399：门帘要等「这一轮真的结束」，所以调用方拿到必须是**同一个 promise** ——
 * StrictMode 下 effect 跑两遍，以前第二遍走到 `loader !== null` 就立即 resolve，
 * 看着像「装完了」，实际第一遍还在取 1.8MB 的市场包。
 */
let bootPromise: Promise<void> | null = null

/** 当前装载器（面板可以读它拿「哪些真的在跑」）。 */
export function clientPluginLoader(): ClientPluginLoader | null {
  return loader
}

/**
 * 启动装载：拉一次清单，装一遍，然后订阅变化。
 *
 * 幂等 —— StrictMode 下 effect 会跑两遍，第二遍直接返回。
 */
export function startClientPluginLoading(options: ClientPluginBootOptions = {}): Promise<void> {
  if (bootPromise !== null) return bootPromise
  bootPromise = runClientPluginBoot(options)
  return bootPromise
}

async function runClientPluginBoot(options: ClientPluginBootOptions = {}): Promise<void> {
  if (loader !== null) return

  // T-655：两模式同源（都是 http://wishful.localhost），壳侧 wishful 协议按路径分流：
  // 资产由壳出，其余转发 sidecar（extension-js/http）。不再注入 `<base>`；
  // sidecar 未就绪的窗口由壳侧 GET/HEAD 重试（3×200ms）与 20s 等待兜住。

  // T-478：插件键位（`shortcuts` 服务）的全局监听。幂等，装一次。
  // 放在插件装载前：壁纸引擎在 `apply` 里就注册键位，监听晚到的话第一次按键会漏。
  installDshShortcutListener()

  // T-392 期 1：先把宿主能力挂上（`overview` / `tab-layout` / `progress`），
  // 否则市场插件拉 `/api/agent-plugins/*` 只能拿到 404，界面停在「读不到状态」。
  installDshHostHandlers([
    ...createDshHostHandlers({
      catalog: async () => ({ items: (await fetchDshMarket()).items }),
      installed: () =>
        useExtensionStore.getState().extensions.map((extension) => ({
          id: extension.id,
          name: extension.manifest?.name,
          enabled: extension.enabled
        })),
      // 期 2：装 / 卸 / 启停。全部落到我们已经在用的那套 IPC，没有第二条路。
      install: async ({ suiteId }: DshHostSuiteRef): Promise<DshHostWriteResult> => {
        // 目录里没有这条与「这条没有可装的来源」是两回事，分开说
        const item = (await fetchDshMarket()).items.find((entry) => entry.id === suiteId)
        if (!item) return { ok: false, error: `市场目录里没有「${suiteId}」` }
        const spec = item.npm?.trim() || item.repo?.trim() || ''
        if (!spec) return { ok: false, error: `「${item.name}」既没有包名也没有仓库地址` }
        return await runInstallAndWait(spec)
      },
      uninstall: async ({ suiteId }: DshHostSuiteRef): Promise<DshHostWriteResult> => {
        const extensionId = await extensionIdOf(suiteId)
        if (!extensionId) return { ok: false, error: `没装「${suiteId}」，无从卸载` }
        const result = await useExtensionStore.getState().removeExtension(extensionId)
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '移除失败' }
      },
      setEnabled: async ({
        suiteId,
        enabled
      }: DshHostSuiteRef & { enabled: boolean }): Promise<DshHostWriteResult> => {
        const extensionId = await extensionIdOf(suiteId)
        if (!extensionId) return { ok: false, error: `没装「${suiteId}」，谈不上启停` }
        const result = await useExtensionStore.getState().updateExtension(extensionId, { enabled })
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '改启用状态失败' }
      }
    }),
    // T-444：没被上面那几条认领的 `/api/*`（插件自己 `ctx.connection.fetch.register` 的）
    // 在这里落到 connection 分发器。放在最后：市场那几条优先，插件路由只接剩下的。
    createConnectionRouteHandler()
  ])

  // T-407 刀 1：插件私有路由（`/<包名>/…`）的转接。
  // 与上面那层并存：`/api/*` 归宿主管，其余只有插件认领时才拦。
  installDshPluginRouteHandlers([createPluginRouteHandler()])

  const fetchBundle =
    options.fetchBundle ??
    (async (extensionId: string): Promise<ClientBundleFetch> => {
      try {
        const result = (await ipcClient.invoke('extension-js/client-bundle', { extensionId })) as
          | ClientBundleFetch
          | null
          | undefined
        if (!result) return { ok: false, code: 'no-manifest', reason: '宿主没有返回浏览器半' }
        return result
      } catch (error) {
        // T-490：取源码失败必须收成「这一个插件失败」。裸 `await` 冒出去的话，
        // 会穿过 loader 的 for 循环把**整批**插件都带停 —— 一个插件连累全部。
        return {
          ok: false,
          code: 'fetch-failed',
          reason: error instanceof Error ? error.message : String(error)
        }
      }
    })

  const created = createClientPluginLoader({
    styles: getPluginStyleRegistry(),
    // 老式（非 dsh 产物）插件的 `factory({ React, host, styles })` 座位。
    // 之前一直没传 —— 这类插件拿到 `undefined` 就当「宿主没给 React」什么都不画。
    React,
    // 主题座位就是 T-383 的 runtime：它的 overrideTokens 按 source 记账，卸载时由我们自己撤。
    theme: {
      // guard 已经保证 token 名带 `--` 前缀，这里只是把 unknown 收窄成 runtime 认的形状。
      overrideTokens: (source, tokens) =>
        overrideTokens(source, tokens as Parameters<typeof overrideTokens>[1])
    },
    host: {
      // 插件通过 `ctx.host.call(method, args)` 回到宿主 —— 走同一套 runtime 方法表。
      call: (method, args) => ipcClient.invoke(method, args)
    },
    // `ctx.locale` / `ctx.remote`（T-391 刀 2）。函数而不是对象：装载时取一次，
    // 这样插件注册的字典都落在同一个 locale 实例上。
    services: () => sharedDshServices(),
    fetchBundle,
    // T-393 刀 2：装上但没激活的要把原因说出来。不传这一项时以前是静默，
    // 用户只能看到「装完了什么都没发生」；现在至少日志里能查到是缺什么。
    onFailure:
      options.onFailure ??
      ((failure) => {
        console.warn(`[dsh-client] ${failure.extensionId} 装上但没激活：${failure.reason}`)
      })
  })
  loader = created

  // 调试口：HMR 之后 CDP 里 `import()` 拿到的是另一份模块实例，
  // `clientPluginLoader()` 会回 null，看不见插件到底装成什么样。
  // 挂到 globalThis 的是**正在跑的那一份**，真机取证一律读这里。
  ;(
    globalThis as unknown as {
      __wcDshClient?: { loader: ClientPluginLoader; capabilities: typeof capabilitySnapshot }
    }
  ).__wcDshClient = { loader: created, capabilities: capabilitySnapshot }

  const sync = async (): Promise<void> => {
    const state = useExtensionStore.getState()
    if (!state.loaded) return
    try {
      await created.sync(
        state.extensions.map((extension) => ({ id: extension.id, enabled: extension.enabled }))
      )
    } catch (error) {
      // T-490：订阅里是 `void sync()`，这里若不接，失败会变成一条没有上下文的
      // unhandled rejection。刀 2 之后 loader 已逐条兜住，这条是最后一道网。
      console.warn(
        '[dsh-client] 同步插件清单失败：',
        error instanceof Error ? error.message : String(error)
      )
    }
  }

  useExtensionStore.subscribe((state, previous) => {
    if (state.extensions !== previous.extensions) void sync()
  })

  // T-461：宿主半改了启用状态（市场点「停止/启用」走 loader entry 的 update）。
  // 本子的 store 是另一本账，不重拉就会「市场说停了、侧栏入口还在」。
  // 重拉后落回上面的 subscribe ⇒ `sync()` ⇒ 浏览器半卸载/装载，一次通知两步都到位。
  ipcClient.on('extension:state-changed', () => {
    void useExtensionStore.getState().loadExtensions()
    // T-692：注入表只在首屏拉一次，装/启/卸带 index-inject 的插件后要补拉并只应用新增行。
    void refreshIndexInjections().catch((error: unknown) => {
      console.warn(
        '[index-injections] 刷新注入表失败：',
        error instanceof Error ? error.message : String(error)
      )
    })
  })

  // T-694：宿主插件事件流（上游 `pluginEvents.follow` 同形）。
  // `graph` 帧交 loader.sync（增删条目），`rebuilt` 帧只重载那一条（产物重建）。
  const enabledOf = (extensionId: string): boolean =>
    useExtensionStore
      .getState()
      .extensions.some((extension) => extension.id === extensionId && extension.enabled)
  const applyFrame = (frame: PluginEventsFrame): void => {
    void dispatchPluginEventsFrame(frame, created, enabledOf).catch((error: unknown) => {
      console.warn(
        '[dsh-client] 处理插件事件失败：',
        error instanceof Error ? error.message : String(error)
      )
    })
  }
  ipcClient.on(PLUGIN_EVENTS_CHANNEL, (payload: unknown) => {
    applyFrame(payload as PluginEventsFrame)
  })

  await initExtensionStore()
  await sync()

  // 基线图：补齐「启动完到监听注册之间」的窗口（宿主事件是增量，不保证重放）。
  try {
    const baseline = (await ipcClient.invoke(PLUGIN_EVENTS_BASELINE)) as
      | { ok?: boolean; graph?: PluginGraphShape; error?: string }
      | null
    if (baseline?.ok === false) {
      console.warn(`[dsh-client] 拉插件事件基线失败：${baseline.error ?? '未知原因'}`)
    } else if (baseline?.graph !== undefined) {
      applyFrame({ type: 'graph', graph: baseline.graph })
    }
  } catch (error) {
    console.warn(
      '[dsh-client] 拉插件事件基线失败：',
      error instanceof Error ? error.message : String(error)
    )
  }
}
