import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@renderer/components/ui/dropdown-menu'
import { Clock3, Pencil, Check, Copy, Ellipsis, Volume2, Share2, ChevronsUpDown, ChevronsDownUp, CornerDownRight } from 'lucide-react'
import { formatTokens } from '@renderer/lib/format-tokens'
import { formatChatTime } from '@renderer/lib/utils/chat-time'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { isSpeechSupported, speakMessage } from '@renderer/lib/speech'
import { useMemoizedTokens } from '@renderer/hooks/use-estimated-tokens'
import type { ContentBlock, MessageMeta, UnifiedMessage } from '@renderer/lib/api/types'
import {
  extractEditableUserMessageDraft,
  type EditableUserMessageDraft
} from '@renderer/lib/image-attachments'
import { expandPastedBlocks, selectFileTextToPlainText } from '@renderer/lib/select-file-tags'
import { SlotOutlet, useSlotEntries } from '@renderer/lib/slots/slot-outlet'
import { SystemCommandCard } from './SystemCommandCard'
import { SelectFileInlineText } from './SelectFileInlineText'

interface UserMessageProps {
  messageId: string
  content: string | ContentBlock[]
  meta?: MessageMeta
  source?: UnifiedMessage['source']
  isLast?: boolean
  createdAt?: number
  compact?: boolean
  onClick?: () => void
  onEdit?: (messageId: string, draft: EditableUserMessageDraft) => void
}
import { ActionIconButton, UserSkillBadge, parseUserSkillDirective, USER_MESSAGE_WIDTH_CLASS, USER_MESSAGE_BUBBLE_CLASS } from './user-message-helpers'
import { UserSelectedFileReadsView, UserImageAttachmentView, GlobalDispatchBadge, GlobalDispatchReplyBadge, copyImageSourceToClipboard } from './user-message-views'
import { ImageLightbox } from './ImageLightbox'

export function UserMessage({
  messageId,
  content,
  meta,
  source,
  createdAt,
  compact = false,
  onClick,
  onEdit
}: UserMessageProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const currentDraft = useMemo(() => extractEditableUserMessageDraft(content), [content])
  const plainText = currentDraft.text
  const allImages = currentDraft.images
  const command = currentDraft.command
  const skillDirective = useMemo(() => parseUserSkillDirective(plainText), [plainText])
  const displayText = skillDirective?.body ?? plainText
  // T-13: `displayText` keeps the `<pasted-block>` chips for the transcript;
  // every consumer that needs what the user actually wrote (copy, edit, read
  // aloud, token estimate) works on the expanded text instead.
  const expandedText = useMemo(() => expandPastedBlocks(displayText), [displayText])
  // T-681：执行中「立即插入」的落定切点在下一个 iteration_start（或本轮结束兑底）才算；
  // 在那之前这条消息按普通时间顺序贴在聊天窗最底，给一个轻提示说明还没生效。
  const insertedPending =
    Boolean(meta?.insertedIntoRun) && meta?.insertedIntoRun?.afterContentBlockCount === undefined
  const copyBodyText = selectFileTextToPlainText(expandedText)
  const copyText = command
    ? `/${command.name}${copyBodyText ? ` ${copyBodyText}` : ''}`
    : skillDirective
      ? [`[Skill: ${skillDirective.name}]`, copyBodyText].filter(Boolean).join('\n')
      : copyBodyText

  const memoizedTokens = useMemoizedTokens(expandedText)

  // T-626-11：durable user 消息的动作条座位（list）。空座 / 没有 messageId 时不渲染。
  const userActionEntries = useSlotEntries('conversation.chat.user-actions')
  // T-626-64：用户消息图片组座位（single）。空座时回落内置图片列表。
  const userImageEntries = useSlotEntries('conversation.chat.user.images')
  // T-626-69：用户消息气泡上方的消息来源装饰（chain 座；按 source / kind 选路）。
  const userBeforeEntries = useSlotEntries('conversation.chat.user.before')

  const [collapsed, setCollapsed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [previewCopied, setPreviewCopied] = useState(false)
  const [previewImageSrc, setPreviewImageSrc] = useState<string | null>(null)

  // 编辑 = 把这条消息的内容回填到底部输入框（追加），不截断、不自动重发。
  // 前缀要对齐 copyText：命令 `/名字 正文`、技能 `[Skill: 名字]\n正文`、普通为展开正文。
  const handleStartEdit = useCallback((): void => {
    onEdit?.(messageId, { text: copyText, images: allImages, command })
  }, [allImages, command, copyText, messageId, onEdit])

  const handleCopy = useCallback((): void => {
    navigator.clipboard.writeText(copyText)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }, [copyText])

  const handleSpeak = useCallback((): void => {
    const text = expandedText.trim()
    if (!text) return
    if (!isSpeechSupported()) {
      toast.error(t('messageActions.speechNotSupported'))
      return
    }
    // 在回调里读最新设置：音色 / 语速随时可改，不必让每条消息都订阅一遍。
    const { speechVoice, speechRate, speechPitch } = useSettingsStore.getState()
    speakMessage(text, {
      voice: speechVoice ?? '',
      rate: speechRate ?? 1,
      pitch: speechPitch ?? 1
    })
  }, [expandedText, t])

  const handleShare = useCallback(async (): Promise<void> => {
    const text = expandedText.trim()
    if (!text) return
    try {
      if (navigator.share) {
        await navigator.share({ text })
        return
      }
      await navigator.clipboard.writeText(text)
      toast.success(t('messageActions.copiedForShare'))
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      toast.error(t('messageActions.shareFailed'))
    }
  }, [expandedText, t])

  const handleCopyPreviewImage = useCallback(async (): Promise<void> => {
    if (!previewImageSrc) return

    try {
      await copyImageSourceToClipboard(previewImageSrc)
      setPreviewCopied(true)
      toast.success(t('userMessage.imageCopied'))
      window.setTimeout(() => setPreviewCopied(false), 1500)
    } catch (error) {
      console.error('[UserMessage] Copy preview image failed:', error)
      toast.error(t('userMessage.copyImageFailed'))
    }
  }, [previewImageSrc, t])

  return (
    <div
      className="group/user flex flex-col items-end"
      onClick={onClick}
      onKeyDown={
        onClick
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onClick()
              }
            }
          : undefined
      }
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
    >
      <div className={USER_MESSAGE_WIDTH_CLASS}>
        {insertedPending && (
          <div className="mb-1 flex justify-end pr-1">
            <span className="inline-flex items-center gap-1 text-[11px] leading-none text-muted-foreground/70">
              <Clock3 className="size-3" />
              {t('userMessage.insertedPending', { defaultValue: 'Inserted' })}
            </span>
          </div>
        )}
        {source === 'quoted' && (
          <div className="mb-1 flex justify-end pr-1">
            <span className="inline-flex items-center gap-1 text-[11px] leading-none text-muted-foreground/70">
              <CornerDownRight className="size-3" />
              {t('userMessage.quotedLabel', { defaultValue: 'Quoted' })}
            </span>
          </div>
        )}
        {/* T-626-69：dsh 的 `conversation.chat.user.before`（chain 座；气泡上方，空座/全 null 不渲染）。 */}
        {userBeforeEntries.length > 0 && (
          <SlotOutlet name="conversation.chat.user.before" props={{ source, kind: 'user' }} />
        )}
        {collapsed ? (
          <div
            className={`${USER_MESSAGE_BUBBLE_CLASS} ml-auto w-fit max-w-full text-xs text-muted-foreground`}
          >
            <div className="max-h-10 overflow-hidden whitespace-pre-wrap break-words">
              {expandedText.trim()
                ? expandedText.trim()
                : skillDirective
                  ? `${t('userMessage.skillLabel')}: ${skillDirective.name}`
                  : t('messageActions.imagesCollapsed', {
                      count: allImages.length,
                      defaultValue: `${allImages.length} images`
                    })}
            </div>
          </div>
        ) : (
          <div className={`${USER_MESSAGE_BUBBLE_CLASS} ml-auto w-fit max-w-full`}>
            <GlobalDispatchBadge meta={meta?.globalDispatch} />
            <GlobalDispatchReplyBadge meta={meta?.globalDispatchReply} />
            {command && <SystemCommandCard command={command} />}
            {skillDirective && <UserSkillBadge name={skillDirective.name} />}
            {displayText && (
              <div className="text-sm leading-relaxed">
                <SelectFileInlineText text={displayText} />
              </div>
            )}
            <UserSelectedFileReadsView reads={meta?.selectedFileReads} />
            {allImages.length > 0 &&
              (userImageEntries.length > 0 ? (
                // T-626-64：dsh 的 `conversation.chat.user.images`（single 座，取代内置图片列表）。
                <SlotOutlet
                  name="conversation.chat.user.images"
                  props={{ images: allImages, align: 'end' }}
                />
              ) : (
                <div className="mt-3 flex flex-wrap gap-2">
                  {allImages.map((img) => (
                    <UserImageAttachmentView
                      key={img.id}
                      image={img}
                      variant="display"
                      onPreview={setPreviewImageSrc}
                    />
                  ))}
                </div>
              ))}

              {/* T-592 续（老大 2026-12-08 08:44「任何图点击后弹窗预览都应该有缩小放大旋转」）：
                  这里原来自手搓一个 `Dialog` + 裸 `<img>`，既没有缩放/旋转，也没有等比适配，
                  大图直接被裁 —— T-592 当时只改了 `ImagePreview` / `ImageViewer` 两个入口，
                  漏了「用户消息里的图片附件」这第三个入口。现在统一交给 `ImageLightbox`：
                  无盘上路径（dataURL）走它的 `ImageSurface` 分支，能力与另两处同源。 */}
              <ImageLightbox
                open={Boolean(previewImageSrc)}
                src={previewImageSrc ?? ''}
                alt={t('userMessage.imagePreview')}
                copied={previewCopied}
                onClose={() => setPreviewImageSrc(null)}
                onCopy={() => void handleCopyPreviewImage()}
                onDownload={() => void handleCopyPreviewImage()}
              />
          </div>
        )}
        {!compact && createdAt && (
          <p className="mt-1 pr-1 text-right text-[10px] text-muted-foreground/50 tabular-nums">
            {formatChatTime(createdAt)}
          </p>
        )}
        {!compact && expandedText.length > 50 && (
          <p className="mt-1 pr-1 text-right text-[10px] text-muted-foreground/0 transition-colors tabular-nums group-hover/user:text-muted-foreground/40">
            {formatTokens(memoizedTokens)} {t('unit.tokens', { ns: 'common' })}
          </p>
        )}
        {!compact && (
          <div className="mt-2 flex w-full items-center justify-end gap-1 opacity-0 transition-opacity group-hover/user:opacity-100">
            <ActionIconButton
              label={copied ? t('userMessage.copied') : t('action.copy', { ns: 'common' })}
              icon={copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              onClick={handleCopy}
            />
            {onEdit && (
              <ActionIconButton
                label={t('userMessage.edit')}
                icon={<Pencil className="size-3.5" />}
                onClick={handleStartEdit}
              />
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('action.showMore', { ns: 'common' })}
                  title={t('action.showMore', { ns: 'common' })}
                  className="flex size-7 items-center justify-center rounded-md border border-border/50 bg-background/80 text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground"
                >
                  <Ellipsis className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onSelect={handleCopy}>
                  <Copy className="size-4" />
                  {t('action.copy', { ns: 'common' })}
                </DropdownMenuItem>
                {onEdit && (
                  <DropdownMenuItem onSelect={handleStartEdit}>
                    <Pencil className="size-4" />
                    {t('userMessage.edit')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={handleSpeak} disabled={!expandedText.trim()}>
                  <Volume2 className="size-4" />
                  {t('messageActions.readAloud')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => void handleShare()}
                  disabled={!expandedText.trim()}
                >
                  <Share2 className="size-4" />
                  {t('messageActions.share')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setCollapsed((value) => !value)}>
                  {collapsed ? (
                    <ChevronsDownUp className="size-4" />
                  ) : (
                    <ChevronsUpDown className="size-4" />
                  )}
                  {collapsed ? t('messageActions.expand') : t('messageActions.collapse')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {messageId && userActionEntries.length > 0 && (
              <SlotOutlet name="conversation.chat.user-actions" props={{ messageId }} />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
