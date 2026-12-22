/*
 * T-706 刀 3：会话结束自动抽取记忆（重建 T-637 删掉的 Phase1 抽取链）。
 *
 * 触发：chat-store `loop_end`（一轮真正跑完）→ `scheduleMemoryAutoExtraction`。
 * 落点：普通记忆 `memory_entries`（`memory/append`），**不写**热记忆 `MEMORY.md`
 *      —— 热记忆仍由 agent 主动 `memory_hot_write` / 用户面板维护。
 * scope：与 `memory_append` 同一套判定（`MemoryToolHelpers.ResolveScope` →
 *      `MemoryPathResolver.ResolveScope`）：有 sshConnectionId / workingFolder 就是
 *      project（worker `GetScope` 再拼 `project:ssh:{id}` / `project:{folder}`），
 *      否则 global。这里只传 `scope='project'` + 三个提示字段，拼串交给 worker。
 * 去重：与同 scope 已有条目按 `normalizeMemoryText` 比对（相等或互相包含即视为已有）。
 * 模型：优先「记忆整理模型」（`memoryOrganizationModel`）；没配就回落到该会话自己
 *      解析出来的模型（`resolveSendModel`），保证默认安装就能跑起来。
 *
 * 纯函数（摘录 / 提示词 / 去重）在 `memory-auto-extract-prompt.ts`。
 */

import { useChatStore } from '@renderer/stores/chat-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { memoryAppend, memoryEntries } from '@renderer/stores/chat-store/memory-helpers'
import { runSidecarTextRequest } from '@renderer/lib/ipc/agent-bridge'
import { resolveSendModel } from '@renderer/lib/send-model-resolution'
import type { ProviderConfig } from '@renderer/lib/api/types'
import { buildProviderPayload } from './provider-payload'
import { _maState, runningSessionAutomations } from './memory-automation-internal'
import {
  getErrorMessage,
  hasUsableProvider,
  normalizeMemoryText,
  resolveAutomationProvider,
  sanitizeMemoryPayload
} from './memory-automation-utils'
import { parseMemoryExtractionJson } from './memory-json-parsers'
import {
  buildConversationExcerpt,
  buildMemoryExtractionPrompt,
  isDuplicateMemory
} from './memory-auto-extract-prompt'

const MAX_EXISTING_ENTRIES = 200
const AUTO_EXTRACT_DEBOUNCE_MS = 5000

/** 抽取用模型：记忆整理模型优先，没配就回落到该会话的模型。 */
function resolveExtractionProvider(sessionId: string): ProviderConfig | null {
  const automation = resolveAutomationProvider()
  if (hasUsableProvider(automation)) return automation
  const resolved = resolveSendModel(sessionId)
  if (!resolved) return null
  const provider = resolved.provider
  if (!(provider.apiKey || provider.requiresApiKey === false)) return null
  const model = provider.models.find((candidate) => candidate.id === resolved.modelId)
  const requestType = model?.type ?? provider.type
  if (model?.category && model.category !== 'chat') return null
  if (requestType === 'openai-images' || requestType === 'seedance-video' || requestType === 'xai-video') {
    return null
  }
  const payload = buildProviderPayload(provider, resolved.modelId, useSettingsStore.getState())
  return payload as unknown as ProviderConfig
}

/**
 * 会话结束自动抽取。返回本轮新写入的条目数。
 *
 * 任何失败都只记 console.warn —— 这是后台辅助链，不能影响对话收尾。
 */
export async function runMemoryAutoExtraction(sessionId: string): Promise<number> {
  const runKey = `auto-extract:${sessionId}`
  if (runningSessionAutomations.has(runKey)) return 0
  runningSessionAutomations.add(runKey)
  try {
    const session = useChatStore.getState().sessions.find((candidate) => candidate.id === sessionId)
    if (!session) return 0
    const excerpt = buildConversationExcerpt(session.messages)
    if (!excerpt) return 0

    const provider = resolveExtractionProvider(sessionId)
    if (!provider) return 0

    const workingFolder = session.workingFolder ?? undefined
    const projectId = session.projectId ?? undefined
    const sshConnectionId = session.sshConnectionId ?? undefined
    const scope = sshConnectionId || workingFolder ? 'project' : 'global'

    let existingTexts: string[] = []
    let existingTitles: string[] = []
    try {
      const existing = await memoryEntries(
        scope,
        workingFolder,
        MAX_EXISTING_ENTRIES,
        projectId,
        sshConnectionId
      )
      const entries = existing.entries ?? []
      existingTexts = entries.map((entry) => normalizeMemoryText(entry.content)).filter(Boolean)
      existingTitles = entries
        .map((entry) => entry.title ?? '')
        .filter((title): title is string => title.trim().length > 0)
    } catch (error) {
      console.warn('[MemoryAutoExtract] 读取已有记忆失败，继续抽取:', getErrorMessage(error))
    }

    const raw = await runSidecarTextRequest({
      provider,
      messages: [
        {
          id: `memory-extract-${sessionId}`,
          role: 'user',
          content: buildMemoryExtractionPrompt({ excerpt, existingTitles }),
          createdAt: Date.now()
        }
      ],
      maxIterations: 1
    })

    const items = parseMemoryExtractionJson(raw)
    let written = 0
    for (const item of items) {
      const sanitized = sanitizeMemoryPayload(item.content)
      if (!sanitized.content) continue
      const normalized = normalizeMemoryText(sanitized.content)
      if (isDuplicateMemory(normalized, existingTexts)) continue
      const result = await memoryAppend(scope, sanitized.content, 'standard', workingFolder, {
        projectId: projectId ?? null,
        sshConnectionId: sshConnectionId ?? null,
        title: item.title
      })
      if (result.ok) {
        existingTexts.push(normalized)
        written += 1
      }
    }
    if (written > 0) {
      console.info(`[MemoryAutoExtract] 会话 ${sessionId} 自动写入 ${written} 条普通记忆（scope=${scope}）`)
    }
    return written
  } catch (error) {
    console.warn('[MemoryAutoExtract] 自动抽取失败:', getErrorMessage(error))
    return 0
  } finally {
    runningSessionAutomations.delete(runKey)
  }
}

/** loop_end 入口：同会话 5s 防抖，异步执行不阻塞收尾。 */
export function scheduleMemoryAutoExtraction(sessionId: string): void {
  const now = Date.now()
  const last = _maState.lastAutoRunBySession.get(sessionId) ?? 0
  if (now - last < AUTO_EXTRACT_DEBOUNCE_MS) return
  _maState.lastAutoRunBySession.set(sessionId, now)
  void runMemoryAutoExtraction(sessionId)
}
