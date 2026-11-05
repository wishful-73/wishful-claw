import type { ImageBlock } from '@renderer/lib/api/types'
import { filePathToMediaUrl } from '@renderer/lib/local-media-url'

export interface ResolvedImageSource {
  /** What an `<img src>` takes: a data URL, or the remote URL. */
  src: string
  /** The persisted local copy, when the producer left one on disk. */
  filePath?: string
}

/**
 * One image block → the `src` / `filePath` pair an `ImagePreview` needs
 * (iter-37 S-162).
 *
 * Extracted because several cards built this pair by hand, and the mistake it
 * hides is silent: handing image #1's bytes to image #2's button looks exactly
 * right on screen. One pure mapping is testable; inline copies are not.
 *
 * S-284：`filePath` 现在是**兜底**来源。落库时 base64 会被剥掉（只留 `filePath`），
 * 所以从库里重新加载的消息走的是 `oc-media://`，而不是 `data:`。三个来源的优先级：
 * 内联 base64（正在执行的那一份） → 远程 `url` → 本地文件。
 *
 * Returns `null` when the block carries neither a source nor a file path —
 * there is nothing to render, and callers already skip such blocks.
 */
export function resolveImageBlockSource(image: ImageBlock): ResolvedImageSource | null {
  const { source } = image
  const filePath = source.filePath

  const src =
    source.type === 'base64' && source.data
      ? `data:${source.mediaType || 'image/png'};base64,${source.data}`
      : (source.url ?? (filePath ? filePathToMediaUrl(filePath) : ''))

  if (!src && !filePath) return null
  return filePath ? { src, filePath } : { src }
}

/**
 * T-042：`resolveImageBlockSource` 的记忆化版本。
 *
 * **为什么需要**：上面那个函数每次调用都会拼 `data:${mediaType};base64,${data}`。
 * 截图 / 生成图的 `data` 动辄几百 KB 到几 MB，于是**每次调用都新建一条同样大小的
 * 字符串**。而它有多个调用点落在 React render 体内（`DesktopActionToolCard` 的
 * `images.map`、`content-renderer` 的 `case 'image'`），流式输出期间每个 token 都重渲染
 * —— 一秒几十次、一次几 MB，分配速率远超新生代回收速度，堆就一路堆高。
 *
 * **缓存键是 `source` 对象本身**（WeakMap）：消息对象在 store 里是原地改字段、引用不变，
 * 所以同一张图的 `source` 引用天然稳定，命中率接近 100%。消息被移出 store 后
 * 条目随 GC 释放，不需要任何清理逻辑。
 *
 * **判据必须带 `data` / `url` / `filePath` 三个值**：`source` 引用稳定不等于内容稳定
 * —— 图片从「内联 base64」转成「已落盘只剩 filePath」时，`source` 可能是同一个对象被
 * 原地改写（`attachChatImagePaths` 返回的是新对象，但别处有原地写）。只比引用会拿到
 * 上一个状态的旧 src，表现为图片显示空白或错图。
 */
const resolvedSourceCache = new WeakMap<
  object,
  { data: unknown; url: unknown; filePath: unknown; mediaType: unknown; resolved: ResolvedImageSource | null }
>()

export function resolveImageBlockSourceMemoized(image: ImageBlock): ResolvedImageSource | null {
  const { source } = image
  if (!source || typeof source !== 'object') return resolveImageBlockSource(image)

  const cached = resolvedSourceCache.get(source)
  if (
    cached &&
    cached.data === source.data &&
    cached.url === source.url &&
    cached.filePath === source.filePath &&
    cached.mediaType === source.mediaType
  ) {
    return cached.resolved
  }

  const resolved = resolveImageBlockSource(image)
  resolvedSourceCache.set(source, {
    data: source.data,
    url: source.url,
    filePath: source.filePath,
    mediaType: source.mediaType,
    resolved
  })
  return resolved
}
