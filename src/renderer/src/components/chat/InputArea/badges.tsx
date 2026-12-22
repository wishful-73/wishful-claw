// Badge components: read-only model indicator

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ModelIcon } from '@renderer/components/settings/provider-icons'
import type { MessageRequestModelMeta } from '@renderer/lib/api/types'

export function ReadOnlyModelBadge({
  model
}: {
  model?: MessageRequestModelMeta | null
}): React.JSX.Element {
  const { t } = useTranslation('chat')
  const modelName =
    model?.modelName?.trim() ||
    model?.modelId?.trim() ||
    t('input.modelResolving', { defaultValue: 'Model pending' })
  const providerName =
    model?.providerName?.trim() ||
    model?.providerBuiltinId?.trim() ||
    model?.providerId?.trim() ||
    ''
  const title = providerName
    ? t('input.readOnlyModelWithProvider', {
        defaultValue: 'Sub-agent model: {{model}} · {{provider}}',
        model: modelName,
        provider: providerName
      })
    : t('input.readOnlyModel', {
        defaultValue: 'Sub-agent model: {{model}}',
        model: modelName
      })

  return (
    <div
      className="composer-control inline-flex h-8 max-w-[14rem] cursor-default items-center gap-2 rounded-lg border border-border/65 bg-muted/35 px-2 text-left text-foreground/85"
      title={title}
      aria-label={title}
      aria-readonly="true"
    >
      <ModelIcon
        icon={model?.modelIcon ?? undefined}
        modelId={model?.modelId ?? undefined}
        providerBuiltinId={model?.providerBuiltinId ?? undefined}
        size={16}
        className="shrink-0"
      />
      <span className="min-w-0 truncate text-xs font-medium">{modelName}</span>
    </div>
  )
}

