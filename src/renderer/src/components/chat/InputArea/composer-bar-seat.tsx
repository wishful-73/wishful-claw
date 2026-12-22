/**
 * T-626-16：dsh 的 `conversation.composer.bar`（输入框工具条整体容器，`single` / `session-maybe`）。
 *
 * 薄 wrapper：有插件条目时整体交给座位渲染（取代内置 `InputArea`，其内部子座随之消失）；
 * 无条目时原样渲染内置 `InputArea`，界面/行为与改动前完全一致。
 * 不往 `InputArea` 内部塞 hooks，四个调用点统一改用它，内置输入框一字不变。
 */

import * as React from 'react'
import type { InputAreaProps } from './types'
import { InputArea } from './index'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'

export interface ComposerBarSeatProps extends InputAreaProps {
  /** 上游 `ComposerBarOwnerProps['variant']`：会话页/浮窗 `composer`，首页/项目首页 `hero`。 */
  composerVariant: 'hero' | 'composer'
  /**
   * 调用方会话 id；无 session 传 `undefined`。
   * 浮窗传给 `InputArea` 的 `'floating-pending'` 只是草稿键，不是真 session，不可当作 owner `sessionId`。
   */
  ownerSessionId?: string
}

export function ComposerBarSeat({
  composerVariant,
  ownerSessionId,
  ...inputProps
}: ComposerBarSeatProps): React.JSX.Element {
  const entries = useSlotEntries('conversation.composer.bar')
  if (entries.length === 0) return <InputArea {...inputProps} />
  return (
    <SlotOutlet
      name="conversation.composer.bar"
      props={{
        variant: composerVariant,
        disabled: inputProps.disabled,
        sessionId: ownerSessionId,
        ...(inputProps.onSelectFolder === undefined
          ? {}
          : { onRequestWorkspace: inputProps.onSelectFolder })
      }}
    />
  )
}
