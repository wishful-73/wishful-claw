/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'
import { useTheme } from 'next-themes'
import { useTranslation } from 'react-i18next'
import { ipcClient } from '@renderer/lib/ipc/ipc-client'
import { IPC } from '@renderer/lib/ipc/channels'
import { getTerminalTheme, resolveAppThemeMode } from '@renderer/lib/theme-presets'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@renderer/components/ui/context-menu'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { stripSentinel } from '@shared/terminal-sentinel'
import { Clipboard, Copy } from 'lucide-react'
import { toast } from 'sonner'

interface TerminalOutputChunk {
  seq?: number
  data?: string
}

interface TerminalListEntry {
  id?: string
  buffer?: TerminalOutputChunk[]
}

interface TerminalSnapshotResult {
  success?: boolean
  session?: TerminalListEntry | null
  error?: string
}

export function LocalTerminal({
  terminalId,
  readOnly = false
}: {
  terminalId: string
  readOnly?: boolean
}): React.JSX.Element {
  const { t } = useTranslation('layout')
  const { resolvedTheme } = useTheme()
  const themePreset = useSettingsStore((state) => state.themePreset)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const lastSeqRef = useRef(0)
  const initialThemeRef = useRef(getTerminalTheme(themePreset, resolveAppThemeMode(resolvedTheme)))
  const [hasSelection, setHasSelection] = useState(false)
  const terminalTheme = getTerminalTheme(themePreset, resolveAppThemeMode(resolvedTheme))

  useEffect(() => {
    if (!containerRef.current) return
    lastSeqRef.current = 0

    const term = new XTerm({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 14,
      fontFamily:
        "'Cascadia Code', 'Fira Code', 'JetBrains Mono', Consolas, 'Courier New', monospace",
      allowProposedApi: true,
      scrollback: 5000,
      convertEol: false,
      theme: initialThemeRef.current
    })

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon()
    const webLinksAddon = new WebLinksAddon()
    const unicodeAddon = new Unicode11Addon()

    term.loadAddon(fitAddon as any)
    term.loadAddon(searchAddon)
    term.loadAddon(webLinksAddon)
    term.loadAddon(unicodeAddon)
    term.unicode.activeVersion = '11'
    term.open(containerRef.current)
    termRef.current = term
    fitAddonRef.current = fitAddon
    term.focus()

    // T-274 §5.5：尺寸去重闸。
    //
    // 下面 `scheduleFit()` 有 7 个触发源（首次 / 100ms / 350ms 两个定时器 /
    // ResizeObserver / IntersectionObserver / window resize / visualViewport resize /
    // fonts.ready），而 `fit()` 在容器尺寸没变时**照样**被调用。原来 `fitTerminal`
    // 无条件 `notifyResize()`，再加上 `term.onResize` 自己也发一条，等于每轮 fit
    // 最多两条 `terminal:resize`，且**尺寸根本没变**也发。
    //
    // 代价在 Windows 上很直观：PSReadLine 收到 resize 会把当前输入行整个重画一遍。
    // 而 agent 的命令在 `createTerminalSession` 里已经打进 PTY 了，于是每一次多余的
    // resize 都往 PTY 流里追加一份「prompt + 已输入命令」，模型 `read` 回来就是
    // 「同一行吐 N 遍」。实测（scripts/probes/terminal-resize-echo.mjs）：
    // 不额外 resize 时标记出现 2 次（回显 + 输出，正常），连发 5 条 resize 后变 12 次。
    //
    // 闸的语义：初值 -1 表示「还没发过」—— 首次必须发，否则 PTY 停在 80×24，
    // 而 xterm 若恰好也算出 80×24 就永远对不上真实尺寸。
    let lastSentCols = -1
    let lastSentRows = -1
    const notifyResize = (): void => {
      if (term.cols === lastSentCols && term.rows === lastSentRows) return
      lastSentCols = term.cols
      lastSentRows = term.rows
      void ipcClient.invoke(IPC.TERMINAL_RESIZE, {
        id: terminalId,
        cols: term.cols,
        rows: term.rows
      })
    }

    const fitTerminal = (): void => {
      (fitAddon as any).fit()
      // `fit()` 改变尺寸时会同步触发下面的 `onResize`，那条已经会发；
      // 这一句是为了「fit() 没改尺寸、但这是第一次」—— 靠闸去重，两条只会出一条。
      notifyResize()
    }

    const scheduleFit = (): void => {
      requestAnimationFrame(() => {
        try {
          fitTerminal()
        } catch {
          // ignore
        }
      })
    }

    scheduleFit()

    let disposed = false
    let snapshotLoaded = false
    const pendingChunks: Array<{ seq: number; data: string }> = []

    const writeChunk = (chunk: TerminalOutputChunk): void => {
      if (!chunk.data) return
      const seq = typeof chunk.seq === 'number' ? chunk.seq : lastSeqRef.current + 1
      if (seq <= lastSeqRef.current) return
      lastSeqRef.current = seq
      // T-304 裁定 2：哨兵行两边都过滤，且用 host 那侧同一个 `stripSentinel`。
      // 这里剥是为了终端窗里看不见 `__WC_DONE_...`；host 那边剥是为了模型看不见。
      term.write(stripSentinel(chunk.data))
    }

    const selectionDisposable = term.onSelectionChange(() => {
      setHasSelection(term.getSelection().length > 0)
    })

    const dataDisposable = readOnly
      ? { dispose: () => {} }
      : term.onData((data) => {
          void ipcClient
            .invoke(IPC.TERMINAL_INPUT, { id: terminalId, data })
            .catch((err) => {
              // Without this, keystrokes die silently on a dead terminal.
              console.warn('[LocalTerminal] Failed to write terminal input:', err)
            })
        })

    // T-274 §5.5：这条也走闸。`fit()` 改了尺寸时它会先于 `fitTerminal` 里的显式
    // `notifyResize()` 触发，此时 `term.cols` 已是新值，闸放行一次；随后的显式那条
    // 看到相同的 cols/rows，被拦掉。尺寸没变时两条都被拦掉，一条都不发。
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      if (cols === lastSentCols && rows === lastSentRows) return
      lastSentCols = cols
      lastSentRows = rows
      void ipcClient.invoke(IPC.TERMINAL_RESIZE, { id: terminalId, cols, rows })
    })

    const outputCleanup = ipcClient.on(IPC.TERMINAL_OUTPUT, (payload) => {
      const data = payload as { id?: string; data?: string; seq?: number }
      if (data.id !== terminalId || !data.data) return
      if (!snapshotLoaded) {
        pendingChunks.push({
          seq:
            typeof data.seq === 'number' ? data.seq : lastSeqRef.current + pendingChunks.length + 1,
          data: data.data
        })
        return
      }
      writeChunk(data)
    })

    const loadSnapshot = async (): Promise<void> => {
      try {
        const result = (await ipcClient.invoke(IPC.TERMINAL_GET, {
          id: terminalId
        })) as TerminalSnapshotResult | undefined
        if (disposed) return
        const snapshot = Array.isArray(result?.session?.buffer) ? result.session.buffer : []
        snapshot
          .slice()
          .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
          .forEach((chunk) => writeChunk(chunk))
      } catch {
        // ignore terminal snapshot failures; live output listener remains active
      } finally {
        if (!disposed) {
          snapshotLoaded = true
          pendingChunks.sort((a, b) => a.seq - b.seq).forEach((chunk) => writeChunk(chunk))
          pendingChunks.length = 0
          scheduleFit()
        }
      }
    }

    void loadSnapshot()

    const handleWindowResize = (): void => {
      scheduleFit()
    }
    window.addEventListener('resize', handleWindowResize)

    const visualViewport = window.visualViewport
    const handleViewportResize = (): void => {
      scheduleFit()
    }
    visualViewport?.addEventListener('resize', handleViewportResize)

    const resizeObserver = new ResizeObserver(() => {
      scheduleFit()
    })
    resizeObserver.observe(containerRef.current)

    const intersectionObserver = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) {
        scheduleFit()
      }
    })
    intersectionObserver.observe(containerRef.current)

    let fontsReadyDisposed = false
    const fontReady = document.fonts?.ready
    if (fontReady) {
      void fontReady.then(() => {
        if (fontsReadyDisposed) return
        scheduleFit()
      })
    }

    const initialFitTimer = window.setTimeout(() => {
      scheduleFit()
    }, 100)
    const delayedFitTimer = window.setTimeout(() => {
      scheduleFit()
    }, 350)

    return () => {
      disposed = true
      selectionDisposable.dispose()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      outputCleanup()
      window.removeEventListener('resize', handleWindowResize)
      visualViewport?.removeEventListener('resize', handleViewportResize)
      resizeObserver.disconnect()
      intersectionObserver.disconnect()
      window.clearTimeout(initialFitTimer)
      window.clearTimeout(delayedFitTimer)
      fontsReadyDisposed = true
      term.dispose()
      termRef.current = null
      fitAddonRef.current = null
    }
  }, [readOnly, terminalId])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.theme = terminalTheme
  }, [terminalTheme])

  const handleCopy = useCallback(() => {
    const selection = termRef.current?.getSelection()
    if (!selection) return
    navigator.clipboard.writeText(selection).then(
      () => toast.success(t('terminal.copied', { defaultValue: 'Copied' })),
      () => toast.error(t('terminal.copyFailed', { defaultValue: 'Copy failed' }))
    )
  }, [t])

  const handlePaste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return
      await ipcClient.invoke(IPC.TERMINAL_INPUT, { id: terminalId, data: text })
    } catch {
      toast.error(t('terminal.pasteFailed', { defaultValue: 'Paste failed' }))
    }
  }, [terminalId, t])

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden"
      style={{ backgroundColor: terminalTheme.background as string }}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="min-h-0 flex-1 overflow-hidden p-1">
            <div
              ref={containerRef}
              className="h-full overflow-hidden"
              onClick={() => termRef.current?.focus()}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={handleCopy} disabled={!hasSelection}>
            <Copy className="mr-2 size-4" />
            {t('terminal.copy', { defaultValue: 'Copy' })}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => void handlePaste()} disabled={readOnly}>
            <Clipboard className="mr-2 size-4" />
            {t('terminal.paste', { defaultValue: 'Paste' })}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={() => termRef.current?.clear()}>
            {t('terminal.clear', { defaultValue: 'Clear' })}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => termRef.current?.selectAll()}>
            {t('terminal.selectAll', { defaultValue: 'Select All' })}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  )
}
