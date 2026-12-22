/**
 * 全仓悬浮提示的统一实现（T-644）。
 *
 * 以前这里是一个「薄壳」：`TooltipContent` 渲染 null，`Tooltip` 把内容拍平成字符串，
 * 最后落成 trigger 上的原生 `title` 属性 —— 画气泡的是操作系统，样式改不动、
 * 约 1s 延迟、流式输出期间元素重渲染会把气泡闪掉，4 处富内容调用方（额度圆环等）
 * 也一个像素都渲染不出来。
 *
 * 现在换成 radix-ui 的 Tooltip：真浮层（Portal + 主题 token），`side / align / sideOffset`
 * 真的生效，`delayDuration` 真的生效（Provider 下发，默认 250ms —— 老大 2026-12-17 确认）。
 * 原生 `title` 属性不再写进 DOM（否则会出现「原生黑框 + 新浮层」双气泡）。
 */

import * as React from 'react'
import { Tooltip as TooltipPrimitive } from 'radix-ui'

import { cn } from '@renderer/lib/utils'

const DEFAULT_DELAY_MS = 250

type TooltipProviderProps = {
  children: React.ReactNode
  delayDuration?: number
  skipDelayDuration?: number
}

type TooltipProps = {
  children: React.ReactNode
  delayDuration?: number
}

type TooltipTriggerProps = React.ComponentProps<typeof TooltipPrimitive.Trigger> & {
  children: React.ReactNode
  /**
   * 保留为「无 TooltipContent 时的兜底文案」：不再写进 DOM 的 `title` 属性
   * （否则原生黑框和新浮层会同时出现）。真浮层优先用 TooltipContent。
   */
  tooltipLabel?: string
}

type TooltipContentProps = React.ComponentProps<typeof TooltipPrimitive.Content> & {
  children: React.ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
}

function TooltipProvider({
  children,
  delayDuration = DEFAULT_DELAY_MS,
  skipDelayDuration = 300
}: TooltipProviderProps): React.JSX.Element {
  return (
    <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
      {children}
    </TooltipPrimitive.Provider>
  )
}

function Tooltip({ children, delayDuration }: TooltipProps): React.JSX.Element {
  return <TooltipPrimitive.Root delayDuration={delayDuration}>{children}</TooltipPrimitive.Root>
}

function TooltipTrigger({
  asChild = false,
  children,
  tooltipLabel,
  ...props
}: TooltipTriggerProps): React.JSX.Element {
  // 不再向子元素写入 title（避免原生黑框）；tooltipLabel 仅作为无 Content 时的语义占位。
  void tooltipLabel
  if (asChild && React.isValidElement(children)) {
    return (
      <TooltipPrimitive.Trigger asChild {...props}>
        {children}
      </TooltipPrimitive.Trigger>
    )
  }

  return (
    <TooltipPrimitive.Trigger asChild>
      <span
        {...props}
        data-slot="tooltip-trigger"
        className={typeof props.className === 'string' ? props.className : undefined}
      >
        {children}
      </span>
    </TooltipPrimitive.Trigger>
  )
}

function TooltipContent({
  children,
  className,
  side = 'top',
  align = 'center',
  sideOffset = 6,
  ...props
}: TooltipContentProps): React.JSX.Element {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        side={side}
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'bg-[var(--dsw-alias-tooltip-bg,rgb(23_32_51_/_0.92))] text-[var(--dsw-alias-tooltip-label,#fff)] z-50 max-w-[260px] rounded-[var(--dsw-radius-sm,6px)] px-[7px] py-[3px] text-[13px] leading-5 whitespace-pre-line break-words outline-hidden',
          'data-[state=open]:animate-in data-[state=closed]:animate-out',
          'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
          'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
          'data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2',
          'data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
          className
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
