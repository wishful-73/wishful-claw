/*
 * 聊天窗里的「唤醒回执卡」：后台子 agent 回执 / 终端长任务回执。
 *
 * 从 MessageItem.tsx 拆出（500 行门禁），行为不变：两条卡片都只是
 * 「按消息内容判定是不是回执 → 渲染可折叠卡片」，不依赖 MessageItem 的 props。
 */

import * as React from 'react'
import Markdown from 'react-markdown'
import { Users, CircleUserRound, ChevronDown, Terminal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  formatWorkerEnvelopeForDisplay,
  resolveBackgroundWakeTitle,
  resolveWorkerEnvelopeStatus,
  stripBackgroundWakeTrailer,
  type EnvelopeTone
} from '@renderer/lib/agent/sub-agents/background-wake-message'
import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS,
  SAFE_LINK_COMPONENTS
} from '@renderer/lib/preview/viewers/markdown-components'
import { parseTerminalTaskWakeMessage } from '@renderer/lib/agent/terminal-wake-message'

/**
 * 回执卡标题后的结局徽标配色（老大 2026-12-11 定：「取消的是灰色，报错的那种是红色，已完成的颜色不变」）。
 *
 * 三态：完成绿 / 没跑完（取消、轮次上限）中性灰 / 出事红。
 * 灰不是“没颜色”，是“这一轮就这么散了，不值得抢眼”—— 带色调会让人误以为出了事。
 */
const ENVELOPE_STATUS_CLASS: Record<EnvelopeTone, string> = {
  done: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  cancelled: 'bg-foreground/5 text-muted-foreground',
  warn: 'bg-foreground/5 text-muted-foreground',
  danger: 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
}

export function AgentWakeNotification({ content }: { content: string }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const subAgentMatch = content.match(/^\[Background sub-agent (.+?)\]:\n?/)
  const match = subAgentMatch
  const from = match?.[1] ?? 'agent'
  const isStandaloneSubAgent = Boolean(subAgentMatch)
  // 尾部那句「请继续处理」是写给模型的指令，卡片里显示出来是噪音。
  const rawBody = match ? content.slice(match[0].length) : content
  // T-631：worker 信封头部是英文，展示时翻成中文（落库原文不动）；
  // 结局（已取消 / 已完成 / …）做为标题后的徽标，不进正文第一行。
  const strippedBody = isStandaloneSubAgent ? stripBackgroundWakeTrailer(rawBody) : rawBody
  const body = isStandaloneSubAgent ? formatWorkerEnvelopeForDisplay(strippedBody) : strippedBody
  const status = isStandaloneSubAgent ? resolveWorkerEnvelopeStatus(strippedBody) : null
  const Icon = isStandaloneSubAgent ? CircleUserRound : Users

  return (
    <div
      className={`my-4 rounded-lg border ${
        isStandaloneSubAgent
          ? 'border-violet-500/25 bg-violet-500/5'
          : 'border-cyan-500/30 bg-cyan-500/5'
      }`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left cursor-pointer"
      >
        <Icon
          className={`size-3.5 shrink-0 ${isStandaloneSubAgent ? 'text-violet-500' : 'text-cyan-500'}`}
        />
        <span
          className={`shrink-0 text-[11px] font-medium ${
            isStandaloneSubAgent
              ? 'text-violet-600 dark:text-violet-400'
              : 'text-cyan-600 dark:text-cyan-400'
          }`}
        >
          {isStandaloneSubAgent ? resolveBackgroundWakeTitle(content, from) : from}
        </span>
        {status && (
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${ENVELOPE_STATUS_CLASS[status.tone]}`}
          >
            {status.text}
          </span>
        )}
        <span className="flex-1" />
        <ChevronDown
          className={`size-3.5 text-muted-foreground/50 shrink-0 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
        />
      </button>
      <div
        className="grid transition-[grid-template-rows] duration-200 ease-in-out"
        style={{ gridTemplateRows: expanded ? '1fr' : '0fr' }}
      >
        <div className="overflow-hidden">
          <div
            className={`border-t px-3 py-2 text-xs text-muted-foreground prose prose-sm dark:prose-invert max-w-none [&_h2]:text-sm [&_h2]:mt-3 [&_h2]:mb-1 [&_p]:my-1 [&_ul]:my-1 [&_li]:my-0 ${
              isStandaloneSubAgent ? 'border-violet-500/20' : 'border-cyan-500/20'
            }`}
          >
            {body.trim() ? (
              <Markdown
                remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                components={SAFE_LINK_COMPONENTS}
              >
                {body}
              </Markdown>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function TerminalTaskWakeNotification({
  content
}: {
  content: string
}): React.JSX.Element | null {
  const { t } = useTranslation('chat')
  const [expanded, setExpanded] = React.useState(false)
  const parsed = parseTerminalTaskWakeMessage(content)
  if (!parsed) return null

  const reasonLabel =
    parsed.reason === 'exited'
      ? t('terminalWake.reasonExited')
      : parsed.reason === 'idle'
        ? t('terminalWake.reasonIdle')
        : parsed.reason === 'stopped'
          ? t('terminalWake.reasonStopped')
          : parsed.reason === 'closed'
            ? t('terminalWake.reasonClosed')
            : parsed.reason
  const reasonTone =
    parsed.reason === 'exited'
      ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
      : parsed.reason === 'idle'
        ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400'
        : 'bg-foreground/5 text-muted-foreground'
  const title = parsed.title || parsed.terminalId || 'terminal'
  const tail = parsed.tail === '(no output)' ? '' : parsed.tail

  return (
    <div className="my-4 rounded-lg border border-cyan-500/30 bg-cyan-500/5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left cursor-pointer"
      >
        <Terminal className="size-3.5 shrink-0 text-cyan-500" />
        <span className="shrink-0 text-[11px] font-medium text-cyan-600 dark:text-cyan-400">
          {t('terminalWake.title')}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{title}</span>
        {reasonLabel && (
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${reasonTone}`}>
            {reasonLabel}
          </span>
        )}
        {parsed.exitCode !== null && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {t('terminalWake.exitCode', { code: parsed.exitCode })}
          </span>
        )}
        <ChevronDown
          className={`size-3.5 text-muted-foreground/50 shrink-0 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
        />
      </button>
      <div
        className="grid transition-[grid-template-rows] duration-200 ease-in-out"
        style={{ gridTemplateRows: expanded ? '1fr' : '0fr' }}
      >
        <div className="overflow-hidden">
          <div className="border-t border-cyan-500/20 px-3 py-2 text-xs text-muted-foreground">
            <div className="mb-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
              {parsed.terminalId && <span>terminalId: {parsed.terminalId}</span>}
              {parsed.until && <span>until: {parsed.until}</span>}
            </div>
            {tail ? (
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-background/60 p-2 font-mono text-[11px]">
                {tail}
              </pre>
            ) : (
              <span>{t('terminalWake.noOutput')}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
