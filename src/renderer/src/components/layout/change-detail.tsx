import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FileCode } from 'lucide-react'

export function ReviewEmptyState(): React.JSX.Element {
  const { t } = useTranslation('layout')
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
      <div className="grid size-16 place-items-center rounded-2xl border border-border/60 bg-muted/20">
        <FileCode className="size-7 text-muted-foreground/50" />
      </div>
      <div>
        <p className="text-sm font-medium text-foreground">
          {t('rightPanel.reviewEmptyTitle', { defaultValue: 'No file changes yet' })}
        </p>
        <p className="mt-1 max-w-[280px] text-xs leading-5 text-muted-foreground">
          {t('rightPanel.reviewEmptyDesc', {
            defaultValue:
              'Latest diffs are unavailable. File changes for this session will appear here.'
          })}
        </p>
      </div>
    </div>
  )
}
