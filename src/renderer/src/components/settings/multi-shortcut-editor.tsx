import { useCallback, useEffect, useState } from 'react'
import { Keyboard, Plus, Trash2 } from 'lucide-react'

import { ipcClient } from '@renderer/lib/ipc/ipc-client'

interface MultiShortcutEditorProps {
  accelerators: string[]
  onChange: (accelerators: string[]) => Promise<void> | void
  label: string
  description: string
  recordingLabel?: string
  saveLabel?: string
  cancelLabel?: string
  modifyLabel?: string
  addLabel?: string
  previewLabel?: string
  onPreview?: () => void
  disabled?: boolean
}

interface ShortcutDraft {
  index: number
  accelerator: string
}

// 标点 / 符号主键：与 Rust 侧 `shortcut_keys::PUNCTUATION` 词表保持一致。
// 含 Shift 后的符号写法（如 `~`、`_`、`+`）；`+` 必须落到 `Equal`，不能作为名字。
const PUNCTUATION_KEY_NAMES: Record<string, string> = {
  '`': 'Backquote', '~': 'Backquote',
  '-': 'Minus', '_': 'Minus',
  '=': 'Equal', '+': 'Equal',
  '[': 'BracketLeft', '{': 'BracketLeft',
  ']': 'BracketRight', '}': 'BracketRight',
  '\\': 'Backslash', '|': 'Backslash',
  ';': 'Semicolon', ':': 'Semicolon',
  "'": 'Quote', '"': 'Quote',
  ',': 'Comma', '<': 'Comma',
  '.': 'Period', '>': 'Period',
  '/': 'Slash', '?': 'Slash'
}

// 展示用：存盘是 `Backquote` 这类规范名（给壳侧解析），界面上要换回老百姓看得懂的符号，
// 否则设置页出现 `Ctrl+Backquote` 会让人懵（T-678）。
const DISPLAY_KEY_SYMBOLS: Record<string, string> = {
  backquote: '`',
  minus: '-',
  equal: '=',
  bracketleft: '[',
  bracketright: ']',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  slash: '/'
}

function formatAcceleratorForDisplay(accelerator: string): string {
  return accelerator
    .split('+')
    .map((part) => DISPLAY_KEY_SYMBOLS[part.trim().toLowerCase()] ?? part)
    .join('+')
}

function toAccelerator(event: KeyboardEvent): string {
  const parts: string[] = []
  if (event.ctrlKey) parts.push('Ctrl')
  if (event.metaKey) parts.push('Super')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')

  if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return ''

  let keyName: string
  switch (event.key) {
    case ' ': keyName = 'Space'; break
    case 'ArrowUp': keyName = 'Up'; break
    case 'ArrowDown': keyName = 'Down'; break
    case 'ArrowLeft': keyName = 'Left'; break
    case 'ArrowRight': keyName = 'Right'; break
    case 'Enter': keyName = 'Return'; break
    case 'Escape': keyName = 'Escape'; break
    case 'Backspace': keyName = 'Backspace'; break
    case 'Tab': keyName = 'Tab'; break
    default: {
      const mapped = PUNCTUATION_KEY_NAMES[event.key]
      keyName = mapped ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key)
    }
  }
  parts.push(keyName)
  return parts.join('+')
}

function MultiShortcutEditor({
  accelerators,
  onChange,
  label,
  description,
  recordingLabel = '请按下快捷键...',
  saveLabel = '保存',
  cancelLabel = '取消',
  modifyLabel = '修改',
  addLabel = '添加快捷键',
  previewLabel = '唤起预览',
  onPreview,
  disabled = false
}: MultiShortcutEditorProps): React.JSX.Element {
  const [recordingIndex, setRecordingIndex] = useState<number | null>(null)
  const [draft, setDraft] = useState<ShortcutDraft | null>(null)

  useEffect(() => {
    if (disabled) {
      setRecordingIndex(null)
      setDraft(null)
    }
  }, [disabled])

  useEffect(() => {
    if (disabled || recordingIndex === null) return

    // —— T-330：先请壳侧钩子接管（捕获模式）——
    //
    // `Alt+Space` 这类系统硬编码的键位在进消息队列前就被 `DefWindowProc`
    // 吃成 `SC_KEYMENU`（弹出窗口菜单），页面根本收不到 keydown ——
    // 实测现象就是「系统菜单弹出来了，输入框一动不动」。
    // 所以录制期间改由壳侧底层钩子抓键，抓到后以 `shortcut:captured` 推回来。
    let released = false
    let stopShell = (): void => {}
    const releaseShell = (): void => {
      if (released) return
      released = true
      void Promise.resolve(ipcClient.invoke('shortcut-capture-stop')).catch(() => {})
    }

    const finish = (accelerator: string): void => {
      setDraft({ index: recordingIndex, accelerator })
      setRecordingIndex(null)
    }

    stopShell = ipcClient.on('shortcut:captured', (raw: unknown) => {
      const payload = raw as { accelerator?: string; cancel?: boolean } | undefined
      releaseShell()
      if (payload?.cancel) {
        setRecordingIndex(null)
        return
      }
      const accelerator = payload?.accelerator ?? ''
      // 壳侧拼出 `vk数字` 说明那是我们不收录的键（小键盘等），当没听到。
      if (!accelerator || /\+vk\d+$/.test(accelerator)) return
      finish(accelerator)
    })

    void Promise.resolve(ipcClient.invoke('shortcut-capture-start'))
      .then((ok) => {
        // 钩子装不上（安全软件拦了 `SetWindowsHookExW`）：不报错，
        // 下面的页面级监听还能录普通键位，只是 `Alt+Space` 录不了。
        if (!ok) releaseShell()
      })
      .catch(() => releaseShell())

    // —— 页面级兜底 ——
    // 钩子车道在上的前提下，这条对普通键位是重复的（钩子会先吞掉）；
    // 保留它是因为钩子可能装不上，而且它是 Esc 取消的快速路径。
    const handleCapture = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') {
        releaseShell()
        setRecordingIndex(null)
        return
      }
      const accelerator = toAccelerator(event)
      if (!accelerator) return
      releaseShell()
      finish(accelerator)
    }
    window.addEventListener('keydown', handleCapture, true)
    return () => {
      window.removeEventListener('keydown', handleCapture, true)
      stopShell()
      releaseShell()
    }
  }, [disabled, recordingIndex])

  const startCapture = useCallback((index: number): void => {
    setDraft(null)
    setRecordingIndex(index)
  }, [])

  const saveDraft = useCallback(async (): Promise<void> => {
    if (!draft) return
    const next = [...accelerators]
    if (draft.index < next.length) next[draft.index] = draft.accelerator
    else next.push(draft.accelerator)
    const deduplicated = next.filter((value, index) => next.indexOf(value) === index)
    await onChange(deduplicated)
    setDraft(null)
  }, [accelerators, draft, onChange])

  const removeShortcut = useCallback(async (index: number): Promise<void> => {
    if (accelerators.length <= 1) return
    await onChange(accelerators.filter((_, itemIndex) => itemIndex !== index))
    setDraft(null)
    setRecordingIndex(null)
  }, [accelerators, onChange])

  return (
    <fieldset disabled={disabled} className={disabled ? 'opacity-50' : undefined}>
      <label className="mb-1.5 block text-sm text-foreground">{label}</label>
      <p className="mb-2 text-[11px] text-muted-foreground">{description}</p>
      <div className="space-y-1.5">
        {accelerators.map((accelerator, index) => {
          const rowDraft = draft?.index === index ? draft : null
          return (
            <div key={`${accelerator}-${index}`} className="flex items-center gap-2">
              <div className="flex flex-1 items-center gap-2 rounded-md border border-input bg-muted px-3 py-1.5">
                <Keyboard className="size-3.5 text-muted-foreground" />
                <span className={`flex-1 text-sm ${recordingIndex === index ? 'text-primary' : rowDraft ? 'text-amber-400' : 'text-foreground'}`}>
                  {recordingIndex === index
                    ? recordingLabel
                    : formatAcceleratorForDisplay(rowDraft?.accelerator ?? accelerator)}
                </span>
              </div>
              {rowDraft ? (
                <>
                  <button onClick={() => void saveDraft()} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90">
                    {saveLabel}
                  </button>
                  <button onClick={() => setDraft(null)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent">
                    {cancelLabel}
                  </button>
                </>
              ) : recordingIndex === index ? (
                <button onClick={() => setRecordingIndex(null)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent">
                  {cancelLabel}
                </button>
              ) : (
                <button onClick={() => startCapture(index)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
                  {modifyLabel}
                </button>
              )}
              {accelerators.length > 1 && recordingIndex !== index && !rowDraft && (
                <button onClick={() => void removeShortcut(index)} className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive" aria-label="删除快捷键">
                  <Trash2 className="size-3" />
                </button>
              )}
            </div>
          )
        })}

        {recordingIndex === accelerators.length && (
          <div className="flex items-center gap-2 rounded-md border border-input bg-muted px-3 py-1.5">
            <Keyboard className="size-3.5 text-muted-foreground" />
            <span className="flex-1 text-sm text-primary">{recordingLabel}</span>
            <button onClick={() => setRecordingIndex(null)} className="rounded-md border border-border px-3 py-1 text-xs text-muted-foreground hover:bg-accent">
              {cancelLabel}
            </button>
          </div>
        )}

        {draft?.index === accelerators.length && (
          <div className="flex items-center gap-2">
            <div className="flex flex-1 items-center gap-2 rounded-md border border-input bg-muted px-3 py-1.5">
              <Keyboard className="size-3.5 text-muted-foreground" />
              <span className="flex-1 text-sm text-amber-400">{formatAcceleratorForDisplay(draft.accelerator)}</span>
            </div>
            <button onClick={() => void saveDraft()} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90">
              {saveLabel}
            </button>
            <button onClick={() => setDraft(null)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent">
              {cancelLabel}
            </button>
          </div>
        )}

        {recordingIndex === null && !draft && (
          <div className="flex items-center gap-2">
            <button onClick={() => startCapture(accelerators.length)} className="flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
              <Plus className="size-3" />
              {addLabel}
            </button>
            {onPreview && (
              <button onClick={onPreview} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
                {previewLabel}
              </button>
            )}
          </div>
        )}
      </div>
    </fieldset>
  )
}

export { MultiShortcutEditor }
