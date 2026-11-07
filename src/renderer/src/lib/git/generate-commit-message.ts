/*
 * AI-assisted commit message generation — renderer-side.
 *
 * Single-shot `provider/complete` call, same shape as the prompt optimizer
 * (`lib/prompt-optimizer/optimizer.ts`) and the persona generator
 * (`lib/persona/generator.ts`): this file owns the system prompt, the request
 * shape and the response cleanup, and the Worker owns nothing git-specific.
 *
 * T-146：这里原先两个函数无条件 `return ''`，UI 按钮是真实可点的，点下去
 * 必然走 `aiCommitEmpty` / `aiCommitFailed` 分支。空串比抛异常更隐蔽 ——
 * 抛异常至少日志里有堆栈，返回 `''` 只会静默走到「生成失败」，看起来像
 * 「模型没生成出来」。现在按真实链路实现，并把「没有可提交内容」与
 * 「模型调用失败」分成两种可区分的结果。
 */

export type CommitMessageResult =
  | { ok: true; message: string }
  | { ok: false; reason: 'no-changes' | 'provider' | 'empty'; error: string }

/** Single-shot completion result as the Worker returns it. */
interface CompletionResult {
  ok: boolean
  text?: string | null
  error?: string | null
}

const MAX_SUBJECT_LENGTH = 72
const MAX_BODY_PATCH_CHARS = 12000

const SYSTEM_PROMPT = `You write git commit messages from a staged diff.

## Rules

- First line is the subject: ≤ 72 characters, imperative mood, no trailing period.
- Say what the change *does* and why it matters — not a file-by-file transcript.
- If the change is small and obvious, the subject alone is enough.
- If it needs context, add a blank line and then a short body (wrap at 72 characters).
- Match the commit conventions already visible in the diff when they exist.
- Use a conventional-commit prefix (feat/fix/refactor/docs/test/chore) only when it clearly fits.
- Never invent changes that are not in the diff.

Return ONLY the commit message. No code fences, no quotes, no explanation.`

function buildUserMessage(args: {
  stat: string
  patch: string
  lang: string
  branch?: string
}): string {
  const patch = args.patch.length > MAX_BODY_PATCH_CHARS
    ? args.patch.slice(0, MAX_BODY_PATCH_CHARS) + '\n... (diff truncated)'
    : args.patch

  const sections = [
    `Write the commit message in ${args.lang}.`,
    args.branch ? `Current branch: ${args.branch}` : '',
    args.stat ? `## Staged stat\n\n${args.stat}` : '',
    `## Staged diff\n\n${patch}`
  ]

  return sections.filter(Boolean).join('\n\n')
}

/**
 * Normalizes whatever the model returned into a commit message that git will
 * accept: strips code fences / wrapping quotes, drops a leading "commit
 * message:" label, and hard-caps the subject line at 72 characters.
 */
export function normalizeCommitMessage(raw: string): string {
  let text = raw.trim()

  // ```...``` fence
  if (text.startsWith('```')) {
    const firstNewline = text.indexOf('\n')
    if (firstNewline >= 0) text = text.slice(firstNewline + 1)
    const lastFence = text.lastIndexOf('```')
    if (lastFence >= 0) text = text.slice(0, lastFence)
    text = text.trim()
  }

  // Wrapping quotes
  if (text.length > 1) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      text = text.slice(1, -1).trim()
    }
  }

  // "Commit message:" style label on the first line
  text = text.replace(
    /^(?:commit\s*message|message|提交(?:信息|说明|消息)?)\s*[:：]\s*/i,
    ''
  )

  const lines = text.split(/\r?\n/)
  const subject = (lines[0] ?? '').trim().replace(/\.$/, '')
  if (subject.length > MAX_SUBJECT_LENGTH) {
    lines[0] = subject.slice(0, MAX_SUBJECT_LENGTH).trimEnd()
  } else {
    lines[0] = subject
  }

  // Collapse >2 consecutive blank lines and trim trailing whitespace per line.
  return lines
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Resolves the global active provider/model as a ready-to-send payload.
 *
 * The Git panel is not tied to a single chat session (a repo can be opened from
 * the right-hand panel without any session context), so there is no session to
 * inherit a binding from — the global active model is the correct source here.
 * Returns null when the user has not configured a usable provider.
 */
async function resolveGlobalProviderPayload(): Promise<{
  provider: Record<string, unknown>
  providerId: string
  modelId: string
} | null> {
  const { useProviderStore } = await import('@renderer/stores/provider-store')
  const { useSettingsStore } = await import('@renderer/stores/settings-store')
  const { buildProviderPayload } = await import('@renderer/lib/agent/provider-payload')

  const store = useProviderStore.getState()
  const provider = store.getActiveProvider()
  if (!provider) return null

  const modelId =
    store.activeModelId || provider.defaultModel || provider.models.find((m) => m.enabled)?.id
  if (!modelId) return null

  return {
    provider: buildProviderPayload(provider, modelId, useSettingsStore.getState()) as unknown as Record<
      string,
      unknown
    >,
    providerId: provider.id,
    modelId
  }
}

/**
 * Generates a commit message from the staged diff bundle.
 *
 * `provider` is the shared provider payload (`buildProviderPayload`). When it
 * is omitted the global active provider is resolved here — the same model the
 * user is chatting with, so the generated wording matches the conversation.
 */
export async function generateCommitMessageFromStagedDiff(
  stat: string | undefined,
  patch: string | undefined,
  lang: string | undefined,
  branch: string | undefined,
  provider?: Record<string, unknown> | undefined,
  _repoPath?: string | undefined
): Promise<CommitMessageResult> {
  const statText = (stat ?? '').trim()
  const patchText = (patch ?? '').trim()

  // Nothing staged → this is not a model failure, say so precisely.
  if (!patchText && !statText) {
    return { ok: false, reason: 'no-changes', error: 'Nothing staged' }
  }

  const { agentBridge } = await import('../ipc/agent-bridge')
  const initialized = await agentBridge.initialize()
  if (!initialized) {
    return { ok: false, reason: 'provider', error: 'Sidecar unavailable' }
  }

  let payload: Record<string, unknown> | undefined = provider
  let providerId = payload ? String(payload.providerId ?? payload.id ?? '') : ''
  let modelId = payload ? String(payload.model ?? '') : ''

  if (!payload) {
    const resolved = await resolveGlobalProviderPayload()
    if (!resolved) {
      return {
        ok: false,
        reason: 'provider',
        error: 'No model configured — pick a provider/model in Settings first'
      }
    }
    payload = resolved.provider
    providerId = resolved.providerId
    modelId = resolved.modelId
  }

  let result: CompletionResult | null
  try {
    result = await window.api.workerRequest<CompletionResult | null>('provider/complete', {
      provider: payload,
      requestKind: 'commitMessage',
      globalActiveModel: providerId && modelId ? { providerId, modelId } : undefined,
      model: modelId || undefined,
      systemPrompt: SYSTEM_PROMPT,
      message: buildUserMessage({
        stat: statText,
        patch: patchText,
        lang: (lang ?? '').trim() || 'English',
        branch: (branch ?? '').trim() || undefined
      })
    })
  } catch (error) {
    return {
      ok: false,
      reason: 'provider',
      error: error instanceof Error ? error.message : String(error)
    }
  }

  if (!result) {
    return { ok: false, reason: 'provider', error: 'Empty response from worker' }
  }
  if (!result.ok) {
    return { ok: false, reason: 'provider', error: result.error ?? 'Provider request failed' }
  }

  const message = normalizeCommitMessage(result.text ?? '')
  if (!message) {
    return { ok: false, reason: 'empty', error: 'Model returned an empty message' }
  }

  return { ok: true, message }
}
