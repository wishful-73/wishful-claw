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
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { getPluginStyleRegistry } from '@renderer/lib/plugins/style-registry'
import { sharedDshServices } from '@renderer/lib/plugins/dsh-client-runtime'
import { createDshHostHandlers } from '@renderer/lib/plugins/dsh-host-api'
import { installDshHostHandlers } from '@renderer/lib/plugins/dsh-host-routes'
import { overrideTokens } from '@renderer/lib/theme/runtime'
import { initExtensionStore, useExtensionStore } from '@renderer/stores/extension-store'
import { fetchDshMarket } from './dsh-market'
import {
  createClientPluginLoader,
  type ClientBundleFetch,
  type ClientPluginLoader
} from './client-plugin-loader'

export interface ClientPluginBootOptions {
  /** 取浏览器半源码。默认走宿主 `extension-js/client-bundle`。 */
  fetchBundle?: (extensionId: string) => Promise<ClientBundleFetch>
  onFailure?: (failure: { extensionId: string; reason: string }) => void
}

let loader: ClientPluginLoader | null = null

/** 当前装载器（面板可以读它拿「哪些真的在跑」）。 */
export function clientPluginLoader(): ClientPluginLoader | null {
  return loader
}

/**
 * 启动装载：拉一次清单，装一遍，然后订阅变化。
 *
 * 幂等 —— StrictMode 下 effect 会跑两遍，第二遍直接返回。
 */
export async function startClientPluginLoading(options: ClientPluginBootOptions = {}): Promise<void> {
  if (loader !== null) return

  // T-392 期 1：先把宿主能力挂上（`overview` / `tab-layout` / `progress`），
  // 否则市场插件拉 `/api/agent-plugins/*` 只能拿到 404，界面停在「读不到状态」。
  installDshHostHandlers(
    createDshHostHandlers({
      catalog: async () => ({ items: (await fetchDshMarket()).items }),
      installed: () =>
        useExtensionStore.getState().extensions.map((extension) => ({
          id: extension.id,
          name: extension.manifest?.name,
          enabled: extension.enabled
        }))
    })
  )

  const fetchBundle =
    options.fetchBundle ??
    (async (extensionId: string): Promise<ClientBundleFetch> => {
      const result = (await ipcClient.invoke('extension-js/client-bundle', { extensionId })) as
        | ClientBundleFetch
        | null
        | undefined
      if (!result) return { ok: false, code: 'no-manifest', reason: '宿主没有返回浏览器半' }
      return result
    })

  const created = createClientPluginLoader({
    styles: getPluginStyleRegistry(),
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
    onFailure: options.onFailure
  })
  loader = created

  const sync = async (): Promise<void> => {
    const state = useExtensionStore.getState()
    if (!state.loaded) return
    await created.sync(state.extensions.map((extension) => ({ id: extension.id, enabled: extension.enabled })))
  }

  useExtensionStore.subscribe((state, previous) => {
    if (state.extensions !== previous.extensions) void sync()
  })

  await initExtensionStore()
  await sync()
}
