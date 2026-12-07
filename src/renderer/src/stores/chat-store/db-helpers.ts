// 500 行豁免（2026-10-20 立，2026-10-28，行数以实际为准）：22 个围绕同一套 `workerRequest` 通道的 DB 薄封装，
// 共享 `SessionUsageStatsRow` 等类型与同一条初始化/错误约定；拆开只会让每个调用方 import
// 四五个模块。豁免依据：AGENTS.md §大文件拆分 第 5 条第 2 类（高度内聚）。

import type { Session, Project, ChatMessage } from './types'
import { normalizeSessionContext } from '@renderer/lib/session-context'
import { stripImagePayloads } from '@renderer/lib/image-payload'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { isCompressionOperationKnown } from './compression-status-registry'

/**
 * DB persistence helpers — SQLite via Worker IPC (workerRequest → db/*).
 *
 * Architecture:
 *   Renderer → window.api.workerRequest('db/xxx', params)
 *   → Electron Main 'worker:request' handler
 *   → .NET Worker DbModule handler
 *   → SqlSugar ORM → SQLite (~/.wishful-claw/index.db)
 */

// ─── DB Row Types (from backend, snake_case) ───

interface ProjectRow {
  id: string
  name: string
  workingFolder: string | null
  sshConnectionId: string | null
  pluginId: string | null
  pinned: boolean
  createdAt: number
  updatedAt: number
  sessionCount: number
}

interface SessionRow {
  id: string
  title: string
  icon: string | null
  mode: string
  scope: string | null
  collaborationMode: string | null
  permissionMode: string | null
  contextCapTokens: number
  contextCapModelId: string | null
  compressionThreshold: number
  createdAt: number
  updatedAt: number
  messageCount: number
  projectId: string | null
  workingFolder: string | null
  sshConnectionId: string | null
  planId: string | null
  pinned: boolean
  pluginId: string | null
  pluginType: string | null
  externalChatId: string | null
  externalChatType: string | null
  providerId: string | null
  modelId: string | null
  modelSelectionMode: string | null
  personaId: string | null
}

interface MessageRow {
  id: string
  sessionId: string
  role: string
  content: string
  meta: string | null
  createdAt: number
  updatedAt: number | null
  usage: string | null
  sortOrder: number
}

export interface SessionRestoreFailure {
  sessionId: string
  snapshotId: string | null
  reason: string
  recoverable: boolean
  requiresUserAction: boolean
}

export interface SessionContextManifest {
  sessionId: string
  currentSnapshotId: string | null
  contextRevision: number
  hasSnapshot: boolean
  snapshotVersion: number | null
  snapshotCreatedAt: number | null
  snapshotUpdatedAt: number | null
  throughCreatedAt: number | null
  throughSortOrder: number | null
  originalCount: number | null
  newCount: number | null
  messagesSummarized: number | null
  summarizerFailed: boolean | null
  prefixMessageCount: number
  incrementalMessageCount: number
  restoreSource: 'snapshot' | 'full' | 'blocked'
  restoreReason: string | null
  failure: SessionRestoreFailure | null
}

interface SessionContextManifestResult {
  success: boolean
  manifest: SessionContextManifest | null
  error: string | null
}

// ─── Serialization helpers ───

/**
 * Serialize a ChatMessage to DB format.
 * content = message text
 * meta = JSON string of { thinking, toolCalls, isStreaming, error }
 * usage = JSON string of usage data
 */
function serializeMessage(msg: ChatMessage, sortOrder: number): {
  id: string
  sessionId: string
  role: string
  content: string
  meta: string | null
  createdAt: number
  usage: string | null
  sortOrder: number
} {
  const meta: Record<string, unknown> = {}
  if (msg.thinking) meta.thinking = msg.thinking
  // S-224：图片字节已落盘，库里只留 filePath —— 三处会带块结构的容器都要过一遍。
  if (msg.toolCalls && msg.toolCalls.length > 0) meta.toolCalls = stripImagePayloads(msg.toolCalls)
  if (msg.segments && msg.segments.length > 0) meta.segments = stripImagePayloads(msg.segments)
  if (msg.error) meta.error = msg.error
  if (msg.preToolPhase) meta.preToolPhase = msg.preToolPhase
  if (msg.content) meta.content = stripImagePayloads(msg.content)
  if (msg.meta) Object.assign(meta, msg.meta)

  return {
    id: msg.id,
    sessionId: '', // filled by caller
    role: msg.role,
    content: msg.text,
    meta: Object.keys(meta).length > 0 ? JSON.stringify(meta) : null,
    createdAt: msg.createdAt,
    usage: msg.usage ? JSON.stringify(msg.usage) : null,
    sortOrder
  }
}

/**
 * Deserialize a DB MessageRow back to ChatMessage.
 */
function deserializeMessage(row: MessageRow): ChatMessage {
  const msg: ChatMessage = {
    id: row.id,
    role: row.role as 'user' | 'assistant' | 'system',
    text: row.content,
    createdAt: row.createdAt,
    ...(row.updatedAt != null ? { updatedAt: row.updatedAt } : {})
  }

  if (row.meta) {
    try {
      const meta = JSON.parse(row.meta) as Record<string, unknown>
      if (meta.thinking) msg.thinking = meta.thinking as string
      if (meta.toolCalls) msg.toolCalls = meta.toolCalls as ChatMessage['toolCalls']
      if (meta.segments) msg.segments = meta.segments as ChatMessage["segments"]
      if (meta.error) msg.error = meta.error as string
      if (meta.preToolPhase) msg.preToolPhase = meta.preToolPhase as boolean
      if (Array.isArray(meta.content)) msg.content = meta.content as ChatMessage['content']
      const messageMeta = { ...meta }
      delete messageMeta.thinking
      delete messageMeta.toolCalls
      delete messageMeta.segments
      delete messageMeta.error
      delete messageMeta.preToolPhase
      delete messageMeta.content
      if (Object.keys(messageMeta).length > 0) msg.meta = messageMeta as ChatMessage['meta']
    } catch {
      // ignore parse errors
    }
  }

  if (row.usage) {
    try {
      msg.usage = JSON.parse(row.usage)
    } catch {
      // ignore
    }
  }

  return msg
}

/**
 * Convert DB SessionRow to frontend Session type.
 */
function sessionContextNeedsMigration(row: SessionRow, session: Session): boolean {
  return row.scope !== session.scope ||
    row.collaborationMode !== session.collaborationMode ||
    row.permissionMode !== session.permissionMode ||
    row.contextCapTokens !== session.contextCapTokens ||
    row.contextCapModelId !== session.contextCapModelId ||
    Math.abs(row.compressionThreshold - session.compressionThreshold) > 1e-9 ||
    (session.scope === 'global' && row.projectId !== null)
}

function persistNormalizedSessionContext(row: SessionRow, session: Session): void {
  if (!sessionContextNeedsMigration(row, session)) return
  void dbUpdateSession(session.id, {
    scope: session.scope,
    collaborationMode: session.collaborationMode,
    permissionMode: session.permissionMode,
    contextCapTokens: session.contextCapTokens,
    contextCapModelId: session.contextCapModelId,
    compressionThreshold: session.compressionThreshold,
    updatedAt: row.updatedAt,
    projectId: session.projectId ?? null
  }).catch((err) => {
    console.warn('[DB] Failed to persist normalized session context:', err)
  })
}

function rowToSession(row: SessionRow): Session {
  const settings = useSettingsStore.getState()
  // T-594 §2.6：渠道会话固定 fullAccess（S-59 定案，且定案里明确「不给开关」）。
  //
  // 这一列被历史迁移写成 'default' 的会话，读回来强制归一成 fullAccess，紧接着
  // persistNormalizedSessionContext 会把归一结果写回库 —— 等于一次自动补写，
  // 不需要额外的迁移表，也不会每次启动覆盖用户的选择（渠道会话本来就不允许选）。
  // 渠道那头没有桌面弹窗，档位掉到 default 就是每个写工具都挂到超时。
  const isChannelSessionRow = Boolean(row.pluginId || row.externalChatId)
  const context = normalizeSessionContext(
    {
      scope: row.scope as Session['scope'] | null,
      collaborationMode: row.collaborationMode as Session['collaborationMode'] | null,
      permissionMode: isChannelSessionRow
        ? 'fullAccess'
        : (row.permissionMode as Session['permissionMode'] | null),
      contextCapTokens: row.contextCapTokens,
      contextCapModelId: row.contextCapModelId,
      compressionThreshold: row.compressionThreshold,
      projectId: row.projectId
    },
    {
      projectCollaborationMode: settings.projectSessionDefaultCollaborationMode,
      coworkPermissionMode:
        row.permissionMode == null
          ? settings.autoApprove ? 'fullAccess' : 'default'
          : settings.coworkDefaultPermissionMode
    }
  )

  const session: Session = {
    id: row.id,
    title: row.title,
    icon: row.icon ?? undefined,
    mode: row.mode as Session['mode'],
    ...context,
    messages: [],
    messageCount: row.messageCount,
    messagesLoaded: false,
    loadedRangeStart: 0,
    loadedRangeEnd: 0,
    lastKnownMessageCount: row.messageCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    workingFolder: context.scope === 'project' ? row.workingFolder ?? undefined : undefined,
    sshConnectionId: context.scope === 'project' ? row.sshConnectionId ?? undefined : undefined,
    planId: row.planId ?? undefined,
    pinned: row.pinned,
    pluginId: row.pluginId ?? undefined,
    pluginType: row.pluginType ?? undefined,
    externalChatId: row.externalChatId ?? undefined,
    providerId: row.providerId ?? undefined,
    modelId: row.modelId ?? undefined,
    modelSelectionMode: (row.modelSelectionMode ?? 'inherit') as Session['modelSelectionMode'],
    personaId: row.personaId ?? undefined
  }
  persistNormalizedSessionContext(row, session)
  return session
}

/**
 * Convert DB ProjectRow to frontend Project type.
 */
function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    workingFolder: row.workingFolder ?? undefined,
    sshConnectionId: row.sshConnectionId ?? undefined,
    pluginId: row.pluginId ?? undefined,
    pinned: row.pinned,
    sessionCount: row.sessionCount
  }
}

// ─── DB Initialize ───

let dbInitPromise: Promise<void> | null = null

export async function ensureDbInitialized(): Promise<void> {
  dbInitPromise ??= window.api.workerRequest<{ success: boolean; dbPath: string; error: string | null }>('db/initialize', {})
    .then((result) => {
      if (!result.success) {
        dbInitPromise = null
        throw new Error(result.error || 'DB initialization failed')
      }
    })
    .catch((err) => {
      dbInitPromise = null
      throw err
    })
  return dbInitPromise
}

// ─── Session DB Operations ───

/** Tracks in-flight session creation promises so callers can await them
 *  before issuing updates (prevents race condition where db/sessions-update
 *  reaches the worker before db/sessions-create, causing a silent no-op). */
const sessionCreatePromises = new Map<string, Promise<void>>()

export async function dbCreateSession(session: Session): Promise<void> {
  const promise = (async () => {
    await ensureDbInitialized()
    await window.api.workerRequest('db/sessions-create', {
    id: session.id,
    title: session.title,
    icon: session.icon ?? null,
    mode: session.mode,
    scope: session.scope,
    collaborationMode: session.collaborationMode,
    permissionMode: session.permissionMode,
    contextCapTokens: session.contextCapTokens ?? 0,
    contextCapModelId: session.contextCapModelId ?? null,
    compressionThreshold: session.compressionThreshold ?? 0,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    projectId: session.projectId ?? null,
    workingFolder: session.workingFolder ?? null,
    sshConnectionId: session.sshConnectionId ?? null,
    planId: session.planId ?? null,
    pinned: session.pinned ?? false,
    providerId: session.providerId ?? null,
    modelId: session.modelId ?? null,
    modelSelectionMode: session.modelSelectionMode ?? 'inherit',
    personaId: session.personaId ?? null
    })
  })()
  sessionCreatePromises.set(session.id, promise)
  promise.finally(() => sessionCreatePromises.delete(session.id))
  return promise
}

/** Await a pending dbCreateSession for the given session id.
 *  No-op if creation already completed or was never initiated. */
export async function awaitSessionCreated(sessionId: string): Promise<void> {
  const promise = sessionCreatePromises.get(sessionId)
  if (promise) await promise
}

export async function dbDeleteSession(sessionId: string): Promise<void> {
  await window.api.workerRequest('db/sessions-delete', { id: sessionId })
}

type SessionDbPatch = Omit<Partial<Session>, 'projectId' | 'workingFolder' | 'sshConnectionId'> & {
  projectId?: string | null
  workingFolder?: string | null
  sshConnectionId?: string | null
}

export async function dbUpdateSession(
  sessionId: string,
  patch: SessionDbPatch
): Promise<void> {
  const dbPatch: Record<string, unknown> = {}
  if (patch.title !== undefined) dbPatch.title = patch.title
  if (patch.icon !== undefined) dbPatch.icon = patch.icon
  if (patch.mode !== undefined) dbPatch.mode = patch.mode
  if (patch.scope !== undefined) dbPatch.scope = patch.scope
  if (patch.collaborationMode !== undefined) dbPatch.collaborationMode = patch.collaborationMode
  if (patch.permissionMode !== undefined) dbPatch.permissionMode = patch.permissionMode
  if (patch.contextCapTokens !== undefined) dbPatch.contextCapTokens = patch.contextCapTokens
  if (patch.contextCapModelId !== undefined) dbPatch.contextCapModelId = patch.contextCapModelId
  if (patch.compressionThreshold !== undefined) dbPatch.compressionThreshold = patch.compressionThreshold
  if (patch.updatedAt !== undefined) dbPatch.updatedAt = patch.updatedAt
  if (patch.projectId !== undefined) dbPatch.projectId = patch.projectId
  if (patch.workingFolder !== undefined) dbPatch.workingFolder = patch.workingFolder
  if (patch.pinned !== undefined) dbPatch.pinned = patch.pinned
  if (patch.providerId !== undefined) dbPatch.providerId = patch.providerId
  if (patch.modelId !== undefined) dbPatch.modelId = patch.modelId
  if (patch.modelSelectionMode !== undefined) dbPatch.modelSelectionMode = patch.modelSelectionMode
  if (patch.personaId !== undefined) dbPatch.personaId = patch.personaId

  await window.api.workerRequest('db/sessions-update', { id: sessionId, patch: dbPatch })
}

// ─── Project DB Operations ───

export async function dbCreateProject(project: Project): Promise<void> {
  await ensureDbInitialized()
  await window.api.workerRequest('db/projects-create', {
    id: project.id,
    name: project.name,
    workingFolder: project.workingFolder ?? null,
    sshConnectionId: project.sshConnectionId ?? null,
    pinned: project.pinned ?? false,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt
  })
}

export async function dbDeleteProject(projectId: string): Promise<void> {
  await window.api.workerRequest('db/projects-delete', { id: projectId })
}

export async function dbUpdateProject(
  projectId: string,
  patch: Partial<Project>
): Promise<void> {
  const dbPatch: Record<string, unknown> = {}
  if (patch.name !== undefined) dbPatch.name = patch.name
  if (patch.workingFolder !== undefined) dbPatch.workingFolder = patch.workingFolder
  if (patch.sshConnectionId !== undefined) dbPatch.sshConnectionId = patch.sshConnectionId
  if (patch.pinned !== undefined) dbPatch.pinned = patch.pinned
  if (patch.updatedAt !== undefined) dbPatch.updatedAt = patch.updatedAt

  await window.api.workerRequest('db/projects-update', { id: projectId, patch: dbPatch })
}

// ─── Message DB Operations ───

/**
 * Per-message upsert queue. Tool-completion, message_end and loop_end
 * boundaries all fire-and-forget upserts of the same assistant message;
 * chaining them per message id guarantees commit order (later snapshots
 * always carry the superset of earlier results), so duplicate events,
 * provider retries and concurrent tools never regress the row — even when
 * the Worker dispatches requests concurrently.
 */
const messageUpsertChains = new Map<string, Promise<void>>()

/**
 * Upsert a message to DB. Called during streaming (message_end), at each
 * tool-completion boundary and for user messages.
 */
export function dbUpsertMessage(
  sessionId: string,
  msg: ChatMessage,
  sortOrder: number
): Promise<void> {
  const previous = messageUpsertChains.get(msg.id) ?? Promise.resolve()
  const write = previous.then(async () => {
    await ensureDbInitialized()
    const data = serializeMessage(msg, sortOrder)
    data.sessionId = sessionId
    await window.api.workerRequest('db/messages-upsert', data)
  })
  // A single failure must not break the per-message chain — later snapshots
  // are supersets and still need to commit — so the chained copy swallows the
  // rejection. The returned promise still carries the real error to awaiting
  // callers, while fire-and-forget callers get an explicit log.
  const chain = write.catch((error) => {
    console.error('[chat-store] message upsert failed', sessionId, msg.id, error)
  })
  messageUpsertChains.set(msg.id, chain)
  void chain.finally(() => {
    if (messageUpsertChains.get(msg.id) === chain) {
      messageUpsertChains.delete(msg.id)
    }
  })
  return write
}

const STALE_COMPRESSION_ERROR = 'Compression did not complete before the application closed.'

function reconcileLoadedMessages(sessionId: string, rows: MessageRow[]): ChatMessage[] {
  const messages = rows.map(deserializeMessage)
  const repairedAt = Date.now()

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    const status = message.meta?.compressionStatus
    if (!status || status.state !== 'compressing' || isCompressionOperationKnown(status.operationId)) {
      continue
    }

    const repairedMessage: ChatMessage = {
      ...message,
      meta: {
        ...(message.meta ?? {}),
        compressionStatus: {
          ...status,
          state: 'failed',
          completedAt: status.completedAt ?? repairedAt,
          error: status.error ?? STALE_COMPRESSION_ERROR
        }
      }
    }
    messages[index] = repairedMessage
    void dbUpsertMessage(sessionId, repairedMessage, rows[index]?.sortOrder ?? index)
  }

  return messages
}

/**
 * Load the authoritative session context manifest without snapshot payloads.
 */
export async function dbLoadContextManifest(sessionId: string): Promise<SessionContextManifest> {
  await ensureDbInitialized()
  const result = await window.api.workerRequest<SessionContextManifestResult>(
    'db/session-context-manifest',
    { sessionId }
  )
  if (!result.success || !result.manifest) {
    throw new Error(result.error || 'Failed to load session context manifest')
  }
  return result.manifest
}

/**
 * Load messages for a session from DB.
 */
export async function dbLoadMessages(sessionId: string): Promise<ChatMessage[]> {
  await ensureDbInitialized()
  const rows = await window.api.workerRequest<MessageRow[]>('db/messages-list', { sessionId })
  return reconcileLoadedMessages(sessionId, rows)
}

/**
 * T-036：只取该会话**最新一张压缩摘要卡**（0 或 1 行）。
 *
 * 用途是右侧上下文面板（SessionSummaryPanel）的兜底：已加载的轮次窗口里没有摘要时，
 * 才需要去库里翻。原来那条路走的是 dbLoadMessages → db/messages-list，没有 LIMIT，
 * 会把整个会话（含 base64 图片、内嵌 segments）搬进渲染层，只为了其中一张卡。
 * 现在判据下沉到 SQL，命中一行才返回。
 */
export async function dbLoadLatestSummary(sessionId: string): Promise<ChatMessage[]> {
  await ensureDbInitialized()
  const rows = await window.api.workerRequest<MessageRow[]>('db/messages-latest-summary', {
    sessionId
  })
  return reconcileLoadedMessages(sessionId, rows ?? [])
}

/**
 * Load a page of messages from DB (like WishfulClaw's dbListMessagesPage).
 */
export async function dbListMessagesPage(args: {
  sessionId: string
  limit: number
  offset: number
}): Promise<ChatMessage[]> {
  await ensureDbInitialized()
  const rows = await window.api.workerRequest<MessageRow[]>('db/messages-list-page', {
    sessionId: args.sessionId,
    limit: args.limit,
    offset: args.offset
  })
  return reconcileLoadedMessages(args.sessionId, rows)
}

/**
 * Load messages by conversation turns (e.g. 5 most recent user→assistant rounds).
 * If beforeSortOrder is omitted, loads from the latest message.
 * Returns messages + rangeStart (earliest sort_order) + hasMore.
 */
export async function dbListMessagesByTurns(args: {
  sessionId: string
  turns?: number
  beforeCreatedAt?: number
}): Promise<{ messages: ChatMessage[]; rangeStart: number; hasMore: boolean; totalTurns: number }> {
  await ensureDbInitialized()
  const result = await window.api.workerRequest<{
    success: boolean
    messages: MessageRow[]
    rangeStart: number
    hasMore: boolean
    totalTurns?: number
    error: string | null
  }>('db/messages-list-by-turns', {
    sessionId: args.sessionId,
    turns: args.turns ?? 5,
    beforeCreatedAt: args.beforeCreatedAt
  })
  return {
    messages: reconcileLoadedMessages(args.sessionId, result.messages ?? []),
    rangeStart: result.rangeStart ?? 0,
    hasMore: result.hasMore ?? false,
    totalTurns: result.totalTurns ?? 0
  }
}

/**
 * Get message count for a session.
 */
export async function dbGetMessageCount(sessionId: string): Promise<number> {
  const result = await window.api.workerRequest<{ success: boolean; count: number }>('db/messages-count', { sessionId })
  return result.count
}

/**
 * Whole-session usage rollup from the DB (assistant messages only).
 *
 * This is the baseline for the composer status bar: sessions load messages
 * lazily (last N turns), so summing only the loaded messages under-reports the
 * session after a restart. Returns null when the endpoint fails or reports no
 * usage, in which case callers fall back to a zero baseline.
 */
export interface SessionUsageStatsRow {
  success: boolean
  hasUsage: boolean
  totalInput: number
  totalOutput: number
  totalCacheCreation: number
  totalCacheRead: number
  totalReasoning: number
  totalDurationMs: number
  requestCount: number
  assistantReplies: number
  firstCreatedAt: number | null
  lastCreatedAt: number | null
  error: string | null
}

export async function dbGetSessionUsageStats(
  sessionId: string
): Promise<SessionUsageStatsRow | null> {
  try {
    const result = await window.api.workerRequest<SessionUsageStatsRow>(
      'db/messages-usage-stats',
      { sessionId }
    )
    return result?.success && result.hasUsage ? result : null
  } catch {
    return null
  }
}

/**
 * Delete a single message by id. Safe no-op when the row was never persisted.
 */
export async function dbDeleteMessage(sessionId: string, messageId: string): Promise<void> {
  await window.api.workerRequest('db/messages-delete', { sessionId, messageId })
}

/**
 * Clear all messages for a session.
 *
 * S-204：返回 worker 的 success，供调用方区分「删干净了」与「被拒了」——
 * 这是用户点过的不可逆动作，失败不能静默吞掉（口径同 dbResetSessionUsageStats）。
 */
export async function dbClearMessages(sessionId: string): Promise<{ success: boolean }> {
  const result = await window.api.workerRequest<{ success: boolean }>('db/messages-clear', { sessionId })
  return { success: !!result?.success }
}

/**
 * S-193：把会话的底部用量统计清零。
 * 只写一个起点时间戳（sessions.usage_stats_reset_at），不删消息、不动 messages.usage ——
 * 聚合端点 db/messages-usage-stats 会据此跳过更早的消息，所以重启后依然生效。
 */
export async function dbResetSessionUsageStats(
  sessionId: string
): Promise<{ success: boolean; resetAt: number }> {
  const result = await window.api.workerRequest<{
    success: boolean
    found: boolean
    resetAt: number
    error: string | null
  }>('db/session-reset-usage-stats', { sessionId })
  return { success: !!result?.success, resetAt: result?.resetAt ?? 0 }
}

// ─── Load All (startup) ───

/** Fetch a single session row (channel metadata included) by id. */
export async function dbGetSession(sessionId: string): Promise<Session | null> {
  await ensureDbInitialized()
  const result = await window.api.workerRequest<{ success: boolean; session: SessionRow | null }>(
    'db/sessions-get',
    { id: sessionId }
  )
  return result?.session ? rowToSession(result.session) : null
}

export async function dbLoadAll(): Promise<{ projects: Project[]; sessions: Session[] } | null> {
  try {
    await ensureDbInitialized()

    const [projectRows, sessionRows] = await Promise.all([
      window.api.workerRequest<ProjectRow[]>('db/projects-list', {}),
      window.api.workerRequest<SessionRow[]>('db/sessions-list', {})
    ])

    return {
      projects: projectRows.map(rowToProject),
      sessions: sessionRows.map(rowToSession)
    }
  } catch (err) {
    console.error('[DB] dbLoadAll failed:', err)
    return null
  }
}

// ─── Reload Projects ───

/**
 * Re-reads the project list on its own, without touching sessions.
 *
 * The store's `projects` is otherwise only ever moved by the renderer's own edits, so a project
 * created from the agent side (or anywhere else outside this window) stays invisible until a
 * reload happens. Returns `null` rather than an empty list on failure, so a broken read cannot
 * silently wipe the sidebar.
 */
export async function dbListProjects(): Promise<Project[] | null> {
  try {
    await ensureDbInitialized()
    const rows = await window.api.workerRequest<ProjectRow[]>('db/projects-list', {})
    return rows.map(rowToProject)
  } catch (err) {
    console.error('[DB] dbListProjects failed:', err)
    return null
  }
}

// ─── Ensure Default Project ───

export async function dbEnsureDefaultProject(): Promise<Project | null> {
  await ensureDbInitialized()
  const row = await window.api.workerRequest<ProjectRow>('db/projects-ensure-default', {})
  return row ? rowToProject(row) : null
}
