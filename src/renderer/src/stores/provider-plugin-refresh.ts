/*
 * T-498 刀 2c：从宿主拉一次插件模型目录，并进 provider store。
 *
 * 为什么单独一个文件：`provider-store.ts` 已经贴着 500 行门禁，而这段是**唯一**
 * 需要 `ipcClient` 的地方 —— 把 IPC 留在 store 里，等于让整个 store 依赖宿主通道。
 * 分开之后方向是单向的（本文件 → store），不会形成环：
 * 调用方是 App 启动与「打开设置页 / 打开模型选择器」。
 *
 * 失败不动现有列表：目录读不出来不代表插件模型消失了，拿空目录覆盖会把用户
 * 正在用的插件模型凭空抹掉（§六「不给假模型」的另一面 —— 也不假装它没了）。
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { useProviderStore } from '@renderer/stores/provider-store'
import type { PluginLlmDirectoryView } from '@renderer/stores/provider-plugin-directory'

// T-702：同一时间只跑一趟目录读取。App 启动、插件就绪、sidecar 重连、打开选择器 /
// 设置页都会叫它；并发时后到调用排队再跑一趟（在途那趟读到的可能是变化前的快照）。
let inFlightRefresh: Promise<void> | null = null
let refreshAgain = false

export function refreshPluginProviders(): Promise<void> {
  if (inFlightRefresh) {
    refreshAgain = true
    return inFlightRefresh
  }
  const task = (async () => {
    do {
      refreshAgain = false
      await refreshPluginProvidersOnce()
    } while (refreshAgain)
  })().finally(() => {
    if (inFlightRefresh === task) inFlightRefresh = null
  })
  inFlightRefresh = task
  return task
}

async function refreshPluginProvidersOnce(): Promise<void> {
  try {
    const answer = (await ipcClient.invoke('extension-js/llm-directory', {})) as
      | (Partial<PluginLlmDirectoryView> & { success?: boolean; error?: string })
      | undefined
    if (!answer || answer.success === false) {
      console.warn('[provider-plugin-directory] 读插件模型目录失败：', answer?.error ?? '宿主没有返回')
      return
    }
    const directory: PluginLlmDirectoryView = {
      providers: Array.isArray(answer.providers) ? answer.providers : [],
      failures: Array.isArray(answer.failures) ? answer.failures : []
    }
    useProviderStore.getState().syncPluginProviders(directory)
    // 读不出来的部分只留痕，不拿「没有模型」冒充它：插件照旧算存在。
    for (const failure of directory.failures ?? []) {
      console.warn(
        `[provider-plugin-directory] 扩展 ${failure.extensionId} 的 provider 列表读不出来：${failure.error}`
      )
    }
    for (const provider of directory.providers) {
      if (provider.modelsError) {
        console.warn(
          `[provider-plugin-directory] ${provider.extensionName}/${provider.provider} 的模型目录读不出来：${provider.modelsError}`
        )
      }
    }
  } catch (error) {
    console.warn('[provider-plugin-directory] 读插件模型目录抛错：', error)
  }
}
