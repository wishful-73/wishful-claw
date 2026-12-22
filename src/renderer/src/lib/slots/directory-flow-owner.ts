/**
 * T-626-84：目录拾取流程（directoryFlow）三座的 owner 侧会话（本仓最小映射）。
 *
 * 上游契约（`packages/client/ui-workspace/src/client/contract/slots.ts:47` `DirectoryFlowOwnerProps`）：
 * owner props `{ open, busy, onPicked, onCancel, onError }` —— `open` 由触发方翻真即开流程，
 * 占位者从 `open` 到所选路径负责一切；`onPicked(path)` 交回一条绝对路径由 owner 接纳，
 * `busy` 期间占位者禁用提交。失败时占位者调 `onError`，owner 展示自己的错误面。
 *
 * 这里只做 owner 必须做的三件事：接纳时置 `busy`、接纳结束（成功或失败）都收流程、失败弹错误提示。
 * 真正的接纳动作（建项目 / 换工作目录）仍是各落点自己的事，通过 `adopt` 传进来。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

export type DirectoryFlowOwnerProps = {
  open: boolean
  busy: boolean
  onPicked: (path: string) => void
  onCancel: () => void
  onError: (message: string) => void
}

export function useDirectoryFlowOwner(
  open: boolean,
  onOpenChange: (open: boolean) => void,
  adopt: (path: string) => void | Promise<unknown>
): DirectoryFlowOwnerProps {
  const [busy, setBusy] = useState(false)
  const adopting = useRef(false)
  const adoptRef = useRef(adopt)
  adoptRef.current = adopt

  // 流程被外部收回（open 翻假）时解锁：一次被撤掉的接纳不能把 busy 留死。
  useEffect(() => {
    if (open) return
    adopting.current = false
    setBusy(false)
  }, [open])

  const onPicked = useCallback(
    (path: string): void => {
      if (adopting.current) return
      adopting.current = true
      setBusy(true)
      void (async () => {
        try {
          await adoptRef.current(path)
          onOpenChange(false)
        } catch (error) {
          onOpenChange(false)
          toast.error(error instanceof Error ? error.message : String(error))
        } finally {
          adopting.current = false
          setBusy(false)
        }
      })()
    },
    [onOpenChange]
  )

  const onCancel = useCallback((): void => {
    if (adopting.current) return
    onOpenChange(false)
  }, [onOpenChange])

  const onError = useCallback(
    (message: string): void => {
      onOpenChange(false)
      toast.error(message)
    },
    [onOpenChange]
  )

  return useMemo(
    () => ({ open, busy, onPicked, onCancel, onError }),
    [open, busy, onPicked, onCancel, onError]
  )
}
