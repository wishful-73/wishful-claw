import * as React from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ImageAttachment } from '@renderer/lib/image-attachments'
import { ImageLightbox } from '../ImageLightbox'
import { copyImageSourceToClipboard } from '../user-message-views'

interface ImagePreviewStripProps {
  attachedImages: ImageAttachment[]
  animationsEnabled: boolean
  imagePreviewRef: React.RefObject<HTMLDivElement | null>
  setPreviewImage: (img: ImageAttachment | null) => void
  removeImage: (id: string) => void
  previewImage: ImageAttachment | null
}

export function ImagePreviewStrip({
  attachedImages,
  animationsEnabled,
  imagePreviewRef,
  setPreviewImage,
  removeImage,
  previewImage
}: ImagePreviewStripProps) {
  const { t } = useTranslation('chat')
  const [copied, setCopied] = React.useState(false)

  // T-592 续：没盘上路径的图回到 blob 下载（与 `ImagePreview` 的兜底同口径）。
  const handleCopy = React.useCallback(async (): Promise<void> => {
    if (!previewImage) return
    try {
      await copyImageSourceToClipboard(previewImage.dataUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch (error) {
      console.error('[ImagePreviewStrip] copy failed:', error)
    }
  }, [previewImage])

  const handleDownload = React.useCallback((): void => {
    if (!previewImage) return
    const ext = (previewImage.mediaType || 'image/png').split('/')[1] || 'png'
    const link = document.createElement('a')
    link.href = previewImage.dataUrl
    link.download = `image-${Date.now()}.${ext}`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  }, [previewImage])

  return (
    <>
      {attachedImages.length > 0 && (
        <div
          ref={imagePreviewRef}
          className="shrink-0 flex gap-2 overflow-x-auto px-3 pt-3 pb-1"
        >
          <AnimatePresence initial={false}>
            {attachedImages.map((img) => (
              <motion.div
                key={img.id}
                layout={animationsEnabled}
                initial={animationsEnabled ? { opacity: 0, scale: 0.9 } : false}
                animate={{ opacity: 1, scale: 1 }}
                exit={animationsEnabled ? { opacity: 0, scale: 0.9 } : undefined}
                transition={
                  animationsEnabled ? { duration: 0.15, ease: 'easeOut' } : { duration: 0 }
                }
                className="relative group/img shrink-0"
              >
                <button
                  type="button"
                  className="block cursor-zoom-in rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t('userMessage.imagePreview')}
                  title={t('userMessage.imagePreview')}
                  onClick={() => setPreviewImage(img)}
                >
                  <img
                    src={img.dataUrl}
                    alt=""
                    className="composer-image-thumb size-16 rounded-xl object-cover transition-transform group-hover/img:scale-[1.03]"
                  />
                </button>
                <button
                  type="button"
                  className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-destructive text-destructive-foreground shadow-md opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center"
                  aria-label={t('userMessage.removeImage')}
                  title={t('userMessage.removeImage')}
                  onClick={() => removeImage(img.id)}
                >
                  <X className="size-3" />
                </button>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}

      {/* T-592 续：这里原来也是手搓 `Dialog` + 裸 `<img>`（无缩放/旋转、大图被裁）。
          并发给 `ImageLightbox`（无盘上路径 → `ImageSurface` 分支），与另两处能力同源。 */}
      <ImageLightbox
        open={Boolean(previewImage)}
        src={previewImage?.dataUrl ?? ''}
        alt={t('userMessage.imagePreview')}
        copied={copied}
        onClose={() => setPreviewImage(null)}
        onCopy={() => void handleCopy()}
        onDownload={handleDownload}
      />
    </>
  )
}
