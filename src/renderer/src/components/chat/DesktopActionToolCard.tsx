/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AnimatePresence, motion } from 'motion/react'
import {
  AppWindow,
  ChevronDown,
  Keyboard,
  Loader2,
  Monitor,
  MousePointerClick,
  MoveVertical,
  Clock3,
  TriangleAlert
} from 'lucide-react'
import type { ToolCallStatus } from '@renderer/lib/agent/types'
import type { ToolResultContent } from '@renderer/lib/api/types'
import { decodeStructuredToolResult } from '@renderer/lib/tools/tool-result-format'
import {
  resolveScreenshotDimensions,
  splitDesktopToolBlocks
} from '@renderer/lib/tools/desktop-tool-blocks'
import { resolveToolDisplayName } from '@renderer/lib/tools/tool-display-name'
import { resolveImageBlockSourceMemoized } from '@renderer/lib/tools/image-block-source'
import { ImagePreview } from './ImagePreview'
import { useDensityPolicy } from './use-density-override'

interface DesktopActionToolCardProps {
  name: string
  input: Record<string, unknown>
  output?: ToolResultContent
  status: ToolCallStatus | 'completed'
  error?: string
  forceOpen?: boolean
}

const CONTENT_TRANSITION = {
  duration: 0.22,
  ease: 'easeInOut' as const
}

const ITEM_TRANSITION = {
  duration: 0.2,
  ease: 'easeOut' as const
}

function parseErrorMessage(output: ToolResultContent | undefined): string | null {
  if (typeof output !== 'string') return null
  const parsed = decodeStructuredToolResult(output)
  if (parsed && !Array.isArray(parsed) && typeof parsed.error === 'string' && parsed.error.trim()) {
    return parsed.error
  }
  // Only an explicit `error` field counts as a failure. The raw output is a
  // successful payload (structured JSON object) most of the time — treating it
  // as an error message marked every successful call as failed.
  return null
}

function parseStructuredOutput(
  output: ToolResultContent | undefined
): Record<string, unknown> | null {
  if (typeof output !== 'string') return null
  const parsed = decodeStructuredToolResult(output)
  return parsed && !Array.isArray(parsed) ? parsed : null
}

function getToolIcon(name: string): React.JSX.Element {
  if (name === 'DesktopScreenshot') return <Monitor className="size-4" />
  // S-294：窗口截图拍的是本应用自己的窗口，用 AppWindow 跟整屏截图区分开。
  if (name === 'CaptureAppWindow') return <AppWindow className="size-4" />
  if (name === 'DesktopClick') return <MousePointerClick className="size-4" />
  if (name === 'DesktopScroll') return <MoveVertical className="size-4" />
  if (name === 'DesktopWait') return <Clock3 className="size-4" />
  return <Keyboard className="size-4" />
}

export function DesktopActionToolCard({
  name,
  input,
  output,
  status,
  error,
  forceOpen = false
}: DesktopActionToolCardProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const canceledMessage =
    status === 'canceled'
      ? t('toolCall.noResult', { defaultValue: 'No tool result available' })
      : null
  const parsedError = error || parseErrorMessage(output) || canceledMessage
  const isRunning = status === 'streaming' || status === 'pending_approval' || status === 'running'
  const [collapsed, setCollapsed] = useState(!forceOpen)
  const hasError = status === 'error' || status === 'canceled' || Boolean(parsedError)
  const jsonOutput = parseStructuredOutput(output)

  useEffect(() => {
    if (forceOpen) setCollapsed(false)
  }, [forceOpen, isRunning])

  const { images, notes } = useMemo(
    () => splitDesktopToolBlocks(output, decodeStructuredToolResult),
    [output]
  )

  /**
   * T-042：图片的 `src`（完整 data URL）**必须在这里算一次**，不能落到 render 里的
   * `images.map` 里。`resolveImageBlockSource` 每次调用都做 `data:…;base64,${data}`
   * 字符串拼接 —— 一张 2520×1680 的截图就是约 670 KB 的新字符串。
   *
   * 原来它在 JSX 里逐次调用：流式期间每个 token 都重渲染这张卡，
   * 一秒几十个 token ⇒ 一秒几十份 670 KB 临时串。分配完虽可回收，但
   * 分配速率轻易压过新生代回收速度，堆就会一路堆高。这就是「反复截图 + 读图」
   * 场景里渲染层暴涨的直接来源之一。
   *
   * `key` 也换成 `filePath ?? index`：原来拿 `src` 拼 key，等于把一个几 MB 的
   * 字符串常驻在 React 的 key 上，而且它每次都变 —— key 不稳定还会导致整棵子树重挂。
   */
  const imageSources = useMemo(
    () => images.map((image) => resolveImageBlockSourceMemoized(image)),
    [images]
  )

  // 2026-10-29 15:46：老大在极简档展开这张卡，只看到「输入 {"require_active_window": false}」——
  // 桌面工具的入参对用户几乎永远没有意义（截图那条本身就是空的）。原始入参只在详情档露出，
  // 紧凑 / 极简档靠标题行的 summary 说明这次做了什么。
  const { density } = useDensityPolicy()
  const showRawInput = density === 'detail'

  const summary = (() => {
    // S-294：CaptureAppWindow 的备注开头是 `Captured the Wishful Claw window (WxH)`，
    // 与桌面截图同形的「图片尺寸」在前，同一个正则直接能取到，复用同一条文案。
    if (name === 'DesktopScreenshot' || name === 'CaptureAppWindow') {
      return t('toolCall.desktop.screenshot.summary', resolveScreenshotDimensions(notes))
    }
    if (name === 'DesktopClick') {
      return t('toolCall.desktop.click.summary', {
        x: jsonOutput?.x ?? input.x ?? '?',
        y: jsonOutput?.y ?? input.y ?? '?',
        action: jsonOutput?.action ?? input.action ?? 'click'
      })
    }
    if (name === 'DesktopScroll') {
      return t('toolCall.desktop.scroll.summary', {
        scrollX: jsonOutput?.scrollX ?? input.scrollX ?? 0,
        scrollY: jsonOutput?.scrollY ?? input.scrollY ?? 0
      })
    }
    if (name === 'DesktopWait') {
      return t('toolCall.desktop.wait.summary', {
        delayMs: jsonOutput?.delayMs ?? input.delayMs ?? 0
      })
    }
    return t('toolCall.desktop.type.summary', {
      mode: jsonOutput?.mode ?? (input.text ? 'text' : input.key ? 'key' : 'hotkey')
    })
  })()

  return (
    <motion.div
      layout
      className="overflow-hidden rounded-xl border bg-background shadow-sm transition-shadow hover:shadow-md"
      transition={CONTENT_TRANSITION}
    >
      <div className="flex items-center justify-between border-b bg-muted/30 px-4 py-3">
        <div className="flex items-center gap-2">
          <motion.span
            className="rounded-lg bg-primary/10 p-2 text-primary"
            animate={
              isRunning
                ? {
                    scale: [1, 1.06, 1],
                    rotate: [0, -4, 4, 0]
                  }
                : { scale: 1, rotate: 0 }
            }
            transition={
              isRunning ? { duration: 1.8, repeat: Infinity, ease: 'easeInOut' } : ITEM_TRANSITION
            }
          >
            {getToolIcon(name)}
          </motion.span>
          <div>
            {/* S-270：原来没有 defaultValue，缺 key 会直接把 `toolCall.desktop.Xxx.title` 顶上去。 */}
            <p className="text-sm font-medium">
              {t(`toolCall.desktop.${name}.title`, {
                defaultValue: resolveToolDisplayName(name, t)
              })}
            </p>
            <motion.p
              key={`${name}-${status}-${hasError ? 'error' : 'ok'}`}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={ITEM_TRANSITION}
              className="text-[11px] text-muted-foreground"
            >
              {isRunning
                ? t('toolCall.desktop.running')
                : hasError
                  ? t('toolCall.desktop.failed')
                  : t('toolCall.desktop.completed')}
            </motion.p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
            {summary}
          </span>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            onClick={() => {
              if (forceOpen) return
              setCollapsed((value) => !value)
            }}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <span>
              {collapsed ? t('showMore', { ns: 'common' }) : t('showLess', { ns: 'common' })}
            </span>
            <motion.span animate={{ rotate: collapsed ? 0 : 180 }} transition={ITEM_TRANSITION}>
              <ChevronDown className="size-3" />
            </motion.span>
          </motion.button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {!collapsed ? (
          <motion.div
            key="desktop-tool-content"
            layout
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={CONTENT_TRANSITION}
            className="overflow-hidden"
          >
            <div className="space-y-4 px-4 py-4">
              {isRunning ? (
                <motion.div
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={ITEM_TRANSITION}
                  className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm text-muted-foreground"
                >
                  <Loader2 className="size-4 animate-spin" />
                  <span>{t('toolCall.desktop.executing')}</span>
                </motion.div>
              ) : null}

              {hasError ? (
                <motion.div
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={ITEM_TRANSITION}
                  className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-3 text-sm text-destructive"
                >
                  <div className="flex items-center gap-2">
                    <TriangleAlert className="size-4" />
                    <span>{parsedError}</span>
                  </div>
                </motion.div>
              ) : null}

              {images.length > 0 ? (
                <div className="space-y-3">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('toolCall.desktop.screenshot.preview')}
                  </p>
                  {images.map((image, index) => {
                    // S-284：落库副本里 base64 会被剥掉，重开会话只剩 filePath。
                    const resolved = imageSources[index]
                    const src = resolved?.src ?? ''
                    if (!src && !image.source.filePath) return null
                    return (
                      <ImagePreview
                        key={image.source.filePath ?? `desktop-shot-${index}`}
                        src={src}
                        alt={`Desktop screenshot ${index + 1}`}
                        filePath={image.source.filePath}
                      />
                    )
                  })}
                </div>
              ) : null}

              {showRawInput ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('toolCall.desktop.input')}
                  </p>
                  <pre className="overflow-x-auto rounded-lg bg-muted/20 px-3 py-2 text-xs text-foreground whitespace-pre-wrap break-words">
                    {JSON.stringify(input, null, 2)}
                  </pre>
                </div>
              ) : null}

              {jsonOutput ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('toolCall.desktop.output')}
                  </p>
                  <pre className="overflow-x-auto rounded-lg bg-muted/20 px-3 py-2 text-xs text-foreground whitespace-pre-wrap break-words">
                    {JSON.stringify(jsonOutput, null, 2)}
                  </pre>
                </div>
              ) : null}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.div>
  )
}
