/**
 * T-391 刀 2：primitives 里那 5 个**控件**的最小实现。
 *
 * ## 为什么这 5 个不能再用占位
 *
 * `dsh-agent-plugins-market` 在 `apply` 里先做一件事：
 *
 * ```js
 * const REQUIRED_PRIMITIVES = ['Button', 'Input', 'Modal', 'Toast', 'Tooltip']
 * if (missingPrimitives(primitives).length > 0) return   // ← 整个市场 section 直接不渲染
 * ```
 *
 * 占位组件能骗过 `!== undefined` 这一关，但画出来是空 span —— 市场和没装一样。
 * 所以这 5 个必须有真实现；图标继续走 Proxy 占位（用的是几十个，缺哪个报哪个）。
 *
 * ## 为什么全用内联样式
 *
 * 这些控件的 DOM 长在**插件的容器**里，不是我们的组件树里。我们那套 className
 * （tailwind 之外还有壳自己的 `.wc-*`）在插件容器里未必命中，而 dsh 插件自己写的
 * `className` 又必须原样保留。内联样式是唯一「不被任何一边覆盖」的写法。
 *
 * 视觉基准对齐 dsh 的 primitives（圆角 8、边框 1px、hover 抬一档），不追求像素级一致：
 * 目标是**看着像同一套东西**，而不是抄它 12700 行。
 */

import { createPortal } from 'react-dom'
import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react'

/* ── 共用样式 ───────────────────────────────────────────────────────────── */

const RADIUS = 8
const BORDER = '1px solid rgb(0 0 0 / 0.12)'
const TEXT = 'rgb(24 24 27)'
const MUTED = 'rgb(113 113 122)'
const PRIMARY = 'rgb(234 88 12)'

const baseFont: CSSProperties = {
  font: 'inherit',
  fontSize: 13,
  lineHeight: '20px',
  color: TEXT
}

/* ── Button ─────────────────────────────────────────────────────────────── */

export type DshButtonVariant = 'primary' | 'outline' | 'ghost' | 'danger'

export interface DshButtonProps {
  variant?: DshButtonVariant
  size?: 'sm' | 'md'
  disabled?: boolean
  className?: string
  onClick?: (event: unknown) => void
  children?: ReactNode
  [key: string]: unknown
}

function buttonStyle(variant: DshButtonVariant, size: 'sm' | 'md', disabled: boolean): CSSProperties {
  const shared: CSSProperties = {
    ...baseFont,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: RADIUS,
    border: BORDER,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.55 : 1,
    padding: size === 'sm' ? '2px 8px' : '6px 14px',
    minHeight: size === 'sm' ? 24 : 32,
    background: 'transparent',
    whiteSpace: 'nowrap'
  }
  if (variant === 'primary') return { ...shared, background: PRIMARY, borderColor: 'transparent', color: '#fff' }
  if (variant === 'danger') return { ...shared, background: '#dc2626', borderColor: 'transparent', color: '#fff' }
  if (variant === 'ghost') return { ...shared, borderColor: 'transparent', color: MUTED }
  return shared
}

export function DshButton(props: DshButtonProps): ReactNode {
  const { variant = 'outline', size = 'md', disabled = false, className, onClick, children, ...rest } = props
  return createElement(
    'button',
    {
      ...rest,
      type: 'button',
      className,
      disabled,
      onClick,
      style: { ...buttonStyle(variant, size, disabled), ...(rest.style as CSSProperties | undefined) }
    },
    children as ReactNode
  )
}

/* ── Input ──────────────────────────────────────────────────────────────── */

export interface DshInputProps {
  value?: string
  icon?: ReactNode
  className?: string
  onChange?: (event: { target: { value: string } }) => void
  [key: string]: unknown
}

export function DshInput(props: DshInputProps): ReactNode {
  const { value, icon, className, onChange, ...rest } = props
  return createElement(
    'span',
    {
      className,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        borderRadius: RADIUS,
        border: BORDER,
        background: 'rgb(255 255 255 / 0.9)',
        padding: '0 8px',
        minHeight: 32,
        width: '100%',
        boxSizing: 'border-box'
      }
    },
    icon ?? null,
    createElement('input', {
      ...rest,
      value: value ?? '',
      onChange,
      style: {
        ...baseFont,
        flex: 1,
        minWidth: 0,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        padding: '6px 0'
      }
    })
  )
}

/* ── Modal ──────────────────────────────────────────────────────────────── */

export interface DshModalProps {
  open?: boolean
  title?: ReactNode
  description?: ReactNode
  closeLabel?: string
  footer?: ReactNode
  className?: string
  contentClassName?: string
  onClose?: () => void
  children?: ReactNode
  [key: string]: unknown
}

export function DshModal(props: DshModalProps): ReactNode {
  const { open = false, title, description, closeLabel = 'Close', footer, className, contentClassName, onClose, children } = props

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open || typeof document === 'undefined') return null

  return createPortal(
    createElement(
      'div',
      {
        'data-dsh-modal': 'true',
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 9000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgb(0 0 0 / 0.35)'
        },
        onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
          if (event.target === event.currentTarget) onClose?.()
        }
      },
      createElement(
        'div',
        {
          className,
          role: 'dialog',
          'aria-modal': 'true',
          style: {
            width: 'min(880px, 92vw)',
            maxHeight: '86vh',
            display: 'flex',
            flexDirection: 'column',
            background: '#fff',
            border: BORDER,
            borderRadius: 12,
            boxShadow: '0 24px 64px rgb(0 0 0 / 0.28)',
            overflow: 'hidden'
          }
        },
        createElement(
          'header',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '12px 16px',
              borderBottom: BORDER
            }
          },
          createElement(
            'div',
            { style: { flex: 1, minWidth: 0 } },
            createElement('div', { style: { ...baseFont, fontSize: 15, fontWeight: 600 } }, title as ReactNode),
            description === undefined
              ? null
              : createElement('div', { style: { ...baseFont, color: MUTED, marginTop: 2 } }, description as ReactNode)
          ),
          createElement(
            'button',
            {
              type: 'button',
              'aria-label': closeLabel,
              onClick: onClose,
              style: {
                ...baseFont,
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                color: MUTED,
                fontSize: 16,
                lineHeight: '20px',
                padding: '0 4px'
              }
            },
            '×'
          )
        ),
        createElement(
          'div',
          {
            className: contentClassName,
            style: { flex: 1, minHeight: 0, overflow: 'auto', padding: 16 }
          },
          children as ReactNode
        ),
        footer === undefined
          ? null
          : createElement(
              'footer',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: 8,
                  padding: '10px 16px',
                  borderTop: BORDER
                }
              },
              footer as ReactNode
            )
      )
    ),
    document.body
  )
}

/* ── Toast ──────────────────────────────────────────────────────────────── */

export interface DshToastProps {
  text?: ReactNode
  tone?: 'success' | 'warning' | 'danger'
  holdMs?: number
  onDone?: () => void
  [key: string]: unknown
}

export function DshToast(props: DshToastProps): ReactNode {
  const { text, tone, holdMs = 3000, onDone } = props
  const done = useRef(onDone)
  done.current = onDone

  useEffect(() => {
    if (typeof setTimeout !== 'function') return undefined
    const timer = setTimeout(() => done.current?.(), Math.max(0, holdMs))
    return () => clearTimeout(timer)
  }, [holdMs, text])

  if (text === undefined || text === null || typeof document === 'undefined') return null

  const accent = tone === 'success' ? '#16a34a' : tone === 'danger' ? '#dc2626' : tone === 'warning' ? '#d97706' : TEXT

  return createPortal(
    createElement(
      'div',
      {
        'data-dsh-toast': 'true',
        style: {
          ...baseFont,
          position: 'fixed',
          left: '50%',
          bottom: 40,
          transform: 'translateX(-50%)',
          zIndex: 9100,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          maxWidth: '70vw',
          padding: '8px 14px',
          borderRadius: RADIUS,
          border: BORDER,
          borderLeft: `3px solid ${accent}`,
          background: '#fff',
          boxShadow: '0 8px 28px rgb(0 0 0 / 0.18)',
          color: TEXT
        }
      },
      text as ReactNode
    ),
    document.body
  )
}

/* ── Tooltip ────────────────────────────────────────────────────────────── */

export interface DshTooltipProps {
  label?: ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
  delayMs?: number
  portal?: boolean
  children?: ReactNode
  [key: string]: unknown
}

export function DshTooltip(props: DshTooltipProps): ReactNode {
  const { label, side = 'top', delayMs = 300, children } = props
  const [shown, setShown] = useState(false)
  const anchor = useRef<HTMLSpanElement | null>(null)
  const [box, setBox] = useState<{ x: number; y: number } | null>(null)
  const tipId = useId()

  const open = useCallback(() => {
    const element = anchor.current
    if (element === null) return
    const rect = element.getBoundingClientRect()
    const offset = 6
    const point =
      side === 'bottom'
        ? { x: rect.left + rect.width / 2, y: rect.bottom + offset }
        : side === 'left'
          ? { x: rect.left - offset, y: rect.top + rect.height / 2 }
          : side === 'right'
            ? { x: rect.right + offset, y: rect.top + rect.height / 2 }
            : { x: rect.left + rect.width / 2, y: rect.top - offset }
    setBox(point)
    setShown(true)
  }, [side])

  const close = useCallback(() => setShown(false), [])

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
    },
    []
  )

  if (label === undefined || label === null) return children as ReactNode

  const transform =
    side === 'bottom'
      ? 'translate(-50%, 0)'
      : side === 'left'
        ? 'translate(-100%, -50%)'
        : side === 'right'
          ? 'translate(0, -50%)'
          : 'translate(-50%, -100%)'

  return createElement(
    'span',
    {
      ref: anchor,
      style: { display: 'inline-flex' },
      onMouseEnter: () => {
        if (timer.current !== null) clearTimeout(timer.current)
        timer.current = setTimeout(open, Math.max(0, delayMs))
      },
      onMouseLeave: () => {
        if (timer.current !== null) clearTimeout(timer.current)
        close()
      },
      onFocus: open,
      onBlur: close,
      'aria-describedby': shown ? tipId : undefined
    },
    children as ReactNode,
    shown && box !== null && typeof document !== 'undefined'
      ? createPortal(
          createElement(
            'span',
            {
              id: tipId,
              role: 'tooltip',
              style: {
                ...baseFont,
                position: 'fixed',
                left: box.x,
                top: box.y,
                transform,
                zIndex: 9200,
                padding: '4px 8px',
                borderRadius: 6,
                background: 'rgb(24 24 27 / 0.94)',
                color: '#fff',
                fontSize: 12,
                lineHeight: '16px',
                pointerEvents: 'none',
                whiteSpace: 'nowrap'
              }
            },
            label as ReactNode
          ),
          document.body
        )
      : null
  )
}

/** 这 5 个是 `dsh-agent-plugins-market` 的准入清单，少一个它整个 section 就不渲染。 */
export const DSH_PRIMITIVE_CONTROLS: Record<string, unknown> = {
  Button: DshButton,
  Input: DshInput,
  Modal: DshModal,
  Toast: DshToast,
  Tooltip: DshTooltip
}
