/**
 * T-711：队列项「立即插入」不再丢图片。
 *
 * 现场：agent 执行中从输入框发带图消息 → 走 handleSendMessage 排队分支（不带 rawParams）
 * → 点队列面板「立即插入」→ 过去只把纯文本 item.text 塞给 Worker 并回显，图片块整块丢。
 * 钉住的契约：
 *   1. 无 rawParams + 有 images：append-messages 的 content 是「文本块 + 图片块」数组，
 *      图片块带落盘后的 filePath，base64 保留；回显进聊天窗的消息 content 同形；
 *   2. 无 rawParams + 无图：content 仍是纯文本字符串（原路径不变）；
 *   3. 有 rawParams：rawParams.messages 原文优先，即使 item.images 非空也不覆盖；
 *   4. 纯函数：queuedImageAttachmentToBlock 保留既有 filePath（attachChatImagePaths 会跳过重落盘），
 *      buildQueuedInsertContent 无图退回纯文本；
 *   5. 只有 filePath 的附件（oc-media 地址）经 fs:read-file-binary 读回 base64，且不重复落盘；
 *   6. 落盘失败降级为内联 base64（无 filePath），仍能插入；
 *   7. 纯图（text 为空）同样拼出文本块 + 图片块；
 *   8. 图片全失效且无文本 → 放弃插入（return false，不发 append-messages，留在队列）；
 *   9. 落库 meta.content 保留 filePath、剥离 base64 data。
 */

import type { ContentBlock } from '../../src/renderer/src/lib/api/types'
import type { Session } from '../../src/renderer/src/stores/chat-store/types'
import type { ImageAttachment } from '../../src/renderer/src/lib/image-attachments'
import { buildQueuedInsertContent, queuedImageAttachmentToBlock } from '../../src/renderer/src/lib/queued-message-content'

let passed = 0
let failed = 0

function assert(condition: boolean, label: string): void {
  if (condition) {
    passed += 1
  } else {
    failed += 1
    console.error(`  FAIL: ${label}`)
  }
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual === expected) {
    passed += 1
  } else {
    failed += 1
    console.error(
      `  FAIL: ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`
    )
  }
}

const PERSISTED_PATH = 'C:/data/images/2026-12/a.png'

async function main(): Promise<void> {
  // 与 tests/chat-run-attribution 同一套垫片：只为让 store / hook 的模块图在 node 下能加载。
  const g = globalThis as unknown as {
    window: unknown
    localStorage: unknown
    document: unknown
  }
  const workerRequests: Array<{ channel: string; payload: unknown }> = []
  const persistCalls: Array<{ data: string; mediaType?: string }> = []
  let persistShouldFail = false
  let readBinaryError: string | undefined
  const headStub = { appendChild: () => undefined }
  g.window = {
    electron: {
      ipcRenderer: {
        invoke: async (channel: string) => {
          if (channel.includes('agent-history:index')) {
            const { encodeMessagePackPayload } = await import(
              '../../src/shared/messagepack/binary-ipc'
            )
            return encodeMessagePackPayload({ total: 0, sessions: [] })
          }
          if (channel === 'fs:read-file-binary:msgpack') {
            const { encodeMessagePackPayload } = await import(
              '../../src/shared/messagepack/binary-ipc'
            )
            return encodeMessagePackPayload(
              readBinaryError ? { error: readBinaryError } : { data: 'iVBORw0KGgo=' }
            )
          }
          return undefined
        },
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    },
    api: {
      invoke: async () => undefined,
      workerRequest: async (channel: string, payload?: unknown) => {
        workerRequests.push({ channel, payload })
        if (channel === 'db/initialize') {
          return { success: true, dbPath: ':memory:', error: null }
        }
        if (channel === 'agent/append-messages') {
          return { appended: true, count: 1 }
        }
        if (channel === 'agent/cancel') {
          return { cancelled: true }
        }
        return { success: true }
      },
      persistChatImage: async (args: { data: string; mediaType?: string }) => {
        persistCalls.push(args)
        return persistShouldFail ? { error: 'disk full' } : { filePath: PERSISTED_PATH }
      },
      dbMessagesUpsert: async () => undefined,
      dbUpdateSession: async () => undefined,
      dbDeleteMessage: async () => undefined,
      dbCreateSession: async () => undefined,
      listSessions: async () => []
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined
    })
  }
  g.localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined
  }
  g.document = {
    hasFocus: () => true,
    visibilityState: 'visible',
    head: headStub,
    body: { appendChild: () => undefined },
    createElement: () => ({ setAttribute: () => undefined, appendChild: () => undefined, textContent: '' }),
    createTextNode: (text: string) => ({ textContent: text }),
    getElementsByTagName: () => [headStub],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  }

  const { useChatStore } = await import('../../src/renderer/src/stores/chat-store')
  const chatActions = await import('../../src/renderer/src/hooks/use-chat-actions')

  const S = 'sess-queued-image'
  const R = 'wc-agent-run-1'

  const resetStores = (): void => {
    useChatStore.setState({
      activeSessionId: S,
      sessions: [
        {
          id: S,
          title: 'T-711',
          messages: [],
          createdAt: 0,
          updatedAt: 0
        } as unknown as Session
      ],
      streamingMessages: { [S]: R },
      streamingMessageId: R,
      lastRunEnds: {}
    })
    workerRequests.length = 0
    persistCalls.length = 0
    persistShouldFail = false
    readBinaryError = undefined
    chatActions.clearPendingSessionMessages(S)
  }

  const appendPayload = (): { runId: string; messages: Array<{ role: string; content: unknown }> } | undefined =>
    workerRequests.find((r) => r.channel === 'agent/append-messages')?.payload as
      | { runId: string; messages: Array<{ role: string; content: unknown }> }
      | undefined

  // ── 场景 1：无 rawParams + 有图 → content 是文本块 + 图片块（带 filePath、保留 base64）──
  resetStores()
  const image: ImageAttachment = {
    id: 'img-1',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    mediaType: 'image/png'
  }
  chatActions.enqueuePendingSessionMessage({ text: '看图', images: [image], sessionId: S }, S)
  const queued = chatActions.getPendingSessionMessages(S)
  assertEqual(queued.length, 1, '前置：排队项已入队')
  assertEqual(queued[0].rawParams, undefined, '前置：输入框排队项不带 rawParams')
  assertEqual(queued[0].images.length, 1, '前置：排队项带 1 张图（队列面板同源）')

  const inserted = await chatActions.insertPendingSessionMessageNow(S, queued[0].id)
  assertEqual(inserted, true, '立即插入返回 true')
  assertEqual(persistCalls.length, 1, '图片走过一次落盘')
  assertEqual(persistCalls[0]?.data, 'iVBORw0KGgo=', '落盘入参：剥离 data: 前缀后的 base64')
  assertEqual(persistCalls[0]?.mediaType, 'image/png', '落盘入参带 mediaType')
  const sent = appendPayload()
  assertEqual(sent?.runId, R, 'append-messages 带当前 runId')
  const sentContent = sent?.messages[0]?.content
  assert(Array.isArray(sentContent), '发给 Worker 的 content 是数组而不是纯文本')
  const blocks = (sentContent ?? []) as ContentBlock[]
  assertEqual(blocks.length, 2, 'content = 文本块 + 图片块')
  assertEqual(blocks[0]?.type, 'text', '首块是文本')
  assertEqual((blocks[0] as { text?: string }).text, '看图', '文本块内容为 item.text')
  const imgBlock = blocks[1] as { type?: string; source?: { type?: string; mediaType?: string; data?: string; filePath?: string } }
  assertEqual(imgBlock?.type, 'image', '次块是图片')
  assertEqual(imgBlock?.source?.type, 'base64', '图片块仍是 base64 源（发给模型）')
  assertEqual(imgBlock?.source?.data, 'iVBORw0KGgo=', '图片 base64 保留')
  assertEqual(imgBlock?.source?.filePath, PERSISTED_PATH, '图片块带上落盘 filePath')

  const echoed = useChatStore.getState().sessions.find((s) => s.id === S)?.messages ?? []
  assertEqual(echoed.length, 1, '回显一条用户消息进聊天窗')
  const echoedContent = echoed[0]?.content as ContentBlock[] | undefined
  assert(Array.isArray(echoedContent), '回显消息的 content 也是数组（聊天窗能渲染图）')
  assert(
    Array.isArray(echoedContent) &&
      echoedContent.some(
        (b) =>
          b.type === 'image' &&
          (b as { source?: { filePath?: string } }).source?.filePath === PERSISTED_PATH
      ),
    '回显消息的图片块带 filePath'
  )

  // 落库（dbUpsertMessage 异步链）：meta.content 保留 filePath、剥离 base64 data。
  await new Promise((resolve) => setTimeout(resolve, 10))
  const upsertPayload = workerRequests.find((r) => r.channel === 'db/messages-upsert')?.payload as
    | { meta?: string | null; content?: string }
    | undefined
  assert(upsertPayload !== undefined, '回显消息走 db/messages-upsert 落库')
  const upsertMeta = upsertPayload?.meta ? (JSON.parse(upsertPayload.meta) as { content?: unknown }) : undefined
  const persistedContent = upsertMeta?.content as
    | Array<{ type?: string; source?: { filePath?: string; data?: string } }>
    | undefined
  assert(Array.isArray(persistedContent), '落库 meta.content 是数组')
  assert(
    Array.isArray(persistedContent) &&
      persistedContent.some((b) => b.type === 'image' && b.source?.filePath === PERSISTED_PATH),
    '落库 meta.content 保留图片块 filePath'
  )
  assert(
    Array.isArray(persistedContent) &&
      !persistedContent.some((b) => b.source && typeof b.source.data === 'string' && b.source.data.length > 0),
    '落库 meta.content 已剥离 base64 data'
  )

  // ── 场景 2：无 rawParams + 无图 → content 仍是纯文本 ──
  resetStores()
  chatActions.enqueuePendingSessionMessage({ text: '纯文本插话', sessionId: S }, S)
  const plainQueued = chatActions.getPendingSessionMessages(S)
  const insertedPlain = await chatActions.insertPendingSessionMessageNow(S, plainQueued[0].id)
  assertEqual(insertedPlain, true, '纯文本排队项插入成功')
  assertEqual(persistCalls.length, 0, '无图不调落盘')
  assertEqual(appendPayload()?.messages[0]?.content, '纯文本插话', '无图 content 仍是纯文本字符串')

  // ── 场景 3：有 rawParams → 原文优先，不被 item.images 覆盖 ──
  resetStores()
  chatActions.enqueuePendingSessionMessage(
    {
      text: '原文',
      images: [image],
      sessionId: S,
      rawParams: {
        messages: [{ role: 'user', content: [{ type: 'text', text: '原文（含选中文件上下文）' }] }]
      } as unknown as { messages: Array<{ role: string; content: string | ContentBlock[] }> }
    } as unknown as Parameters<typeof chatActions.enqueuePendingSessionMessage>[0],
    S
  )
  const rawQueued = chatActions.getPendingSessionMessages(S)
  const insertedRaw = await chatActions.insertPendingSessionMessageNow(S, rawQueued[0].id)
  assertEqual(insertedRaw, true, 'rawParams 排队项插入成功')
  assertEqual(persistCalls.length, 0, '有 rawParams 时不再用 item.images 重造')
  const rawContent = appendPayload()?.messages[0]?.content
  assert(
    Array.isArray(rawContent) &&
      rawContent.length === 1 &&
      (rawContent[0] as { text?: string }).text === '原文（含选中文件上下文）',
    'rawParams 原文优先，不被 item.images 覆盖'
  )

  // ── 场景 4：纯函数契约 ──
  assertEqual(buildQueuedInsertContent('x', []), 'x', '无图退回纯文本')
  const keptPath: ImageAttachment = { ...image, filePath: 'C:/already.png' }
  const blockWithPath = queuedImageAttachmentToBlock(keptPath)
  assertEqual(blockWithPath.source.filePath, 'C:/already.png', '既有 filePath 原样保留')
  const blockNoPath = queuedImageAttachmentToBlock(image)
  assertEqual(blockNoPath.source.filePath, undefined, '未落盘附件不带 filePath')

  // ── 场景 5：只有 filePath 的附件 → fs:read-file-binary 读回 base64，不重复落盘 ──
  resetStores()
  const diskOnly: ImageAttachment = {
    id: 'img-disk',
    dataUrl: 'oc-media://local/C:/data/images/2026-12/x.png',
    mediaType: 'image/png',
    filePath: 'C:/data/images/2026-12/x.png'
  }
  chatActions.enqueuePendingSessionMessage({ text: '从盘里读', images: [diskOnly], sessionId: S }, S)
  const diskQueued = chatActions.getPendingSessionMessages(S)
  const insertedDisk = await chatActions.insertPendingSessionMessageNow(S, diskQueued[0].id)
  assertEqual(insertedDisk, true, '只有 filePath 的排队图插入成功')
  assertEqual(persistCalls.length, 0, '已落过盘的附件不再调落盘')
  const diskBlocks = appendPayload()?.messages[0]?.content as ContentBlock[] | undefined
  assert(Array.isArray(diskBlocks) && diskBlocks.length === 2, '读回后 content = 文本块 + 图片块')
  const diskImg = diskBlocks?.[1] as { source?: { data?: string; filePath?: string } } | undefined
  assertEqual(diskImg?.source?.data, 'iVBORw0KGgo=', 'hydrate 从 fs:read-file-binary 读回 base64')
  assertEqual(diskImg?.source?.filePath, 'C:/data/images/2026-12/x.png', '读回后保留 filePath')

  // ── 场景 6：落盘失败降级为内联 base64（无 filePath），仍能插入 ──
  resetStores()
  persistShouldFail = true
  chatActions.enqueuePendingSessionMessage({ text: '落盘失败', images: [image], sessionId: S }, S)
  const failQueued = chatActions.getPendingSessionMessages(S)
  const insertedFail = await chatActions.insertPendingSessionMessageNow(S, failQueued[0].id)
  assertEqual(insertedFail, true, '落盘失败仍插入成功（降级内联 base64）')
  const failBlocks = appendPayload()?.messages[0]?.content as ContentBlock[] | undefined
  const failImg = failBlocks?.[1] as { source?: { data?: string; filePath?: string } } | undefined
  assertEqual(failImg?.source?.data, 'iVBORw0KGgo=', '落盘失败保留 base64')
  assertEqual(failImg?.source?.filePath, undefined, '落盘失败不带 filePath')

  // ── 场景 7：纯图（text 为空）同样拼出文本块 + 图片块 ──
  resetStores()
  chatActions.enqueuePendingSessionMessage({ text: '', images: [image], sessionId: S }, S)
  const imageOnlyQueued = chatActions.getPendingSessionMessages(S)
  const insertedImageOnly = await chatActions.insertPendingSessionMessageNow(S, imageOnlyQueued[0].id)
  assertEqual(insertedImageOnly, true, '纯图排队项插入成功')
  const imageOnlyBlocks = appendPayload()?.messages[0]?.content as ContentBlock[] | undefined
  assert(Array.isArray(imageOnlyBlocks) && imageOnlyBlocks.length === 2, '纯图 content = 文本块 + 图片块')
  assertEqual((imageOnlyBlocks?.[0] as { text?: string })?.text, '', '纯图文本块 text 为空串')
  const echoedImageOnly = useChatStore.getState().sessions.find((s) => s.id === S)?.messages[0]
  assertEqual(echoedImageOnly?.text, '', '纯图回显 text 为空串')

  // ── 场景 8：图片全失效且无文本 → 放弃插入，留在队列 ──
  resetStores()
  readBinaryError = 'not found'
  const missing: ImageAttachment = {
    id: 'img-missing',
    dataUrl: 'oc-media://local/C:/data/images/2026-12/missing.png',
    mediaType: 'image/png',
    filePath: 'C:/data/images/2026-12/missing.png'
  }
  chatActions.enqueuePendingSessionMessage({ text: '', images: [missing], sessionId: S }, S)
  const missingQueued = chatActions.getPendingSessionMessages(S)
  const insertedMissing = await chatActions.insertPendingSessionMessageNow(S, missingQueued[0].id)
  assertEqual(insertedMissing, false, '图片全失效且无文本 → 放弃插入')
  assertEqual(appendPayload(), undefined, '放弃插入时不发 agent/append-messages')
  assertEqual(chatActions.getPendingSessionMessages(S).length, 1, '放弃插入时消息留在队列里')

  console.log(`queued-image-insert: ${passed} 断言通过, ${failed} 失败`)
  process.exit(failed > 0 ? 1 : 0)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
