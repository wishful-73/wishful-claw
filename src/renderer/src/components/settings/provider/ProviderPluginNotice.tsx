/*
 * T-498 刀 2c：插件提供的服务商是**只读投影**。
 *
 * 凭据与开关都在插件自己的设置里，我们这边没有可编辑的东西。给它摆一个 apiKey
 * 输入框的后果不是「多一个框」，而是用户一改，`virtual` 就掉了、记录被写进存储 ——
 * 插件删了还剩一家点不动、发不出的假服务商。所以这里只陈述事实：谁给的、路由名、
 * 它报了哪些模型。
 *
 * 单独一个文件是因为 `ProviderPanel.tsx` 贴着 500 行门禁（见 AGENTS.md §大文件拆分）。
 */

import { useTranslation } from 'react-i18next'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import type { AIProvider } from '../../../../../shared/types/provider'

export function ProviderPluginNotice({ provider }: { provider: AIProvider }): React.JSX.Element {
  const { t } = useTranslation(['settings', 'common'])
  const owner = provider.pluginOwner
  // T-626-71：插件只读投影卡片同样按 serving adapter namespace 派发 keyed 座（无条目不渲染）。
  const providerCardEntries = useSlotEntries('settings.models.provider-card')
  const hasApiKey = provider.apiKey.trim().length > 0
  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <div>
        <h3 className="text-sm font-semibold">{provider.name}</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {t('provider.plugin.readonly')}
        </p>
      </div>
      <dl className="grid gap-2 text-xs">
        <div className="flex flex-wrap gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t('provider.plugin.extension')}</dt>
          <dd className="min-w-0 truncate">{owner?.extensionName ?? '-'}</dd>
        </div>
        <div className="flex flex-wrap gap-2">
          <dt className="w-20 shrink-0 text-muted-foreground">{t('provider.plugin.route')}</dt>
          <dd className="min-w-0 truncate font-mono">{provider.pluginProvider ?? '-'}</dd>
        </div>
        {/*
         * T-517：模型是**列表**，不能当一句话写。之前 `join('、')` 把 Trae 的 36 个模型
         * 糊成一整段，读不出边界、也数不清有几个。改成标题带数量 + chip 网格，
         * 名称原样显示（`name` 里已含「· x0.72」这类倍率）。
         */}
        <div className="flex flex-col gap-1.5">
          <dt className="text-muted-foreground">
            {provider.models.length > 0
              ? t('provider.plugin.modelsCount', { count: provider.models.length })
              : t('provider.plugin.models')}
          </dt>
          <dd className="flex flex-wrap gap-1.5">
            {provider.models.length > 0 ? (
              provider.models.map((model) => (
                <span
                  key={model.id}
                  className="rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 text-[11px] leading-5 text-foreground/80"
                >
                  {model.name}
                </span>
              ))
            ) : (
              <span className="text-muted-foreground">{t('provider.plugin.noModels')}</span>
            )}
          </dd>
        </div>
      </dl>
      {providerCardEntries.length > 0 && (
        <SlotOutlet
          name="settings.models.provider-card"
          entryKey={provider.pluginProvider ?? provider.builtinId ?? provider.id}
          props={{
            provider,
            configured: provider.requiresApiKey === false || hasApiKey,
            keyConfigured: hasApiKey
          }}
        />
      )}
    </div>
  )
}
