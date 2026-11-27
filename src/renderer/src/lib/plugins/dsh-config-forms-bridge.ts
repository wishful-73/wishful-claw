/*
 * T-507：`configForms.describe()` 的真通道 —— 宿主官方 `settings` 服务的渲染层入口。
 *
 * 为什么单独一个文件：`dsh-config-forms.ts` 是纯逻辑（node 里跑单测，不能碰 `ipcClient`），
 * 这一份只做「把 `extension-js/settings-*` 的答案原样搬过来」。形状、条目、revision 一个都不改 ——
 * 插件的卡片会拿 `entry.schema` 去 `new Schema(json)` 重建 schema，我们在中间加工一笔，
 * 它就炸在插件里，账还算在我们头上。
 *
 * 通道缺席（宿主没挂官方 `settings`）时如实 `success:false`：插件据此停在只读，
 * 而不是把「宿主没有 settings」误读成「这台机器没有可配置的插件」。
 */

import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import type { DshConfigFormsBridge, DshSettingsNamespaceView } from './dsh-config-forms'

interface DescribeAnswer {
  success?: boolean
  writable?: boolean
  hasDocument?: boolean
  namespaces?: DshSettingsNamespaceView[]
  error?: string
}

interface MutateAnswer {
  success?: boolean
  code?: string | null
  error?: string
}

export function createHostSettingsBridge(): DshConfigFormsBridge {
  return {
    describe: async () => {
      const answer = (await ipcClient.invoke('extension-js/settings-describe', {})) as DescribeAnswer | undefined
      if (!answer) return { success: false, error: '宿主没有回 extension-js/settings-describe' }
      return {
        success: answer.success !== false,
        writable: answer.writable === true,
        hasDocument: answer.hasDocument === true,
        namespaces: answer.namespaces ?? [],
        error: answer.error
      }
    },
    mutate: async (input) => {
      const answer = (await ipcClient.invoke('extension-js/settings-mutate', {
        ns: input.ns,
        ops: input.ops,
        revision: input.revision
      })) as MutateAnswer | undefined
      if (!answer) return { success: false, error: '宿主没有回 extension-js/settings-mutate' }
      // `SETTINGS_CONFLICT` 等机器码原样带回去，插件按它分支，不翻译成散文。
      return { success: answer.success === true, code: answer.code ?? null, error: answer.error }
    }
  }
}
