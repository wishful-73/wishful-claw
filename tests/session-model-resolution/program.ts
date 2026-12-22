/*
 * Session model resolution — which provider/model a session will actually use.
 *
 * Pins the `auto` branch in particular. `auto` means "let a quota failure hand this
 * session over", so a usable session binding has to win over the global selection:
 * that binding is what the user picked, and it is what a handover writes. The whole
 * "switched provider but the next message went back to the limited one" defect came
 * from this branch ignoring the binding and reading the global selection instead.
 */

import assert from 'node:assert/strict'
import { resolveSessionModelSelection } from '../../src/renderer/src/lib/session-model-resolution'
import type { AIProvider } from '../../src/shared/types/provider'

let checks = 0

function eq(actual: unknown, expected: unknown, message: string): void {
  checks++
  assert.deepStrictEqual(actual, expected, `${message} (got ${JSON.stringify(actual)})`)
}

function provider(id: string, modelIds: string[]): AIProvider {
  return {
    id,
    name: `Provider ${id}`,
    type: 'openai-chat',
    apiKey: 'sk-test',
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: modelIds.map((modelId) => ({ id: modelId, name: modelId, enabled: true })),
    createdAt: 0
  } as unknown as AIProvider
}

const providers = [provider('a', ['a1', 'a2']), provider('b', ['b1'])]

function resolve(session: Record<string, unknown> | null, globalProviderId = 'b', globalModelId = 'b1') {
  return resolveSessionModelSelection({
    session: session as never,
    providers,
    activeProviderId: globalProviderId,
    activeModelId: globalModelId,
    globalMode: 'manual'
  })
}

// ── auto: the session's own binding wins ─────────────────────────────────────
{
  const bound = resolve({ modelSelectionMode: 'auto', providerId: 'a', modelId: 'a1' })
  eq(bound.providerId, 'a', 'auto with a binding uses the bound provider')
  eq(bound.modelId, 'a1', 'auto with a binding uses the bound model')
  eq(bound.isAutoModeActive, true, 'auto stays auto mode')
  eq(bound.mode, 'auto', 'the mode is reported as auto, not collapsed to manual')
  eq(bound.isSessionBound, true, 'a bound auto session counts as session-bound')
}

// ── auto: no binding yet falls back to the global selection ──────────────────
{
  const fresh = resolve({ modelSelectionMode: 'auto' })
  eq(fresh.providerId, 'b', 'a fresh auto session follows the global provider')
  eq(fresh.modelId, 'b1', 'a fresh auto session follows the global model')
  eq(fresh.isSessionBound, false, 'a fresh auto session is not session-bound')
  eq(
    fresh.isAutoModeActive,
    true,
    'a fresh auto session is still in auto mode — it can take a handover'
  )
}

// ── auto: a binding that no longer resolves must not strand the session ──────
{
  const dangling = resolve({ modelSelectionMode: 'auto', providerId: 'a', modelId: 'gone' })
  eq(dangling.providerId, 'b', 'an unresolvable bound model falls back to the global provider')

  const missingProvider = resolve({
    modelSelectionMode: 'auto',
    providerId: 'nope',
    modelId: 'x'
  })
  eq(missingProvider.providerId, 'b', 'an unknown bound provider falls back to the global one')

  const halfBound = resolve({ modelSelectionMode: 'auto', providerId: 'a' })
  eq(halfBound.providerId, 'b', 'a provider without a model is not a usable binding')
}

// ── inherit / manual / plugin keep their meanings ────────────────────────────
{
  const inherit = resolve({ modelSelectionMode: 'inherit' })
  eq(inherit.providerId, 'b', 'inherit follows the global selection')
  eq(inherit.mode, 'inherit', 'inherit reports inherit')
  eq(inherit.isSessionBound, false, 'inherit is not session-bound')

  const manual = resolve({ modelSelectionMode: 'manual', providerId: 'a', modelId: 'a2' })
  eq(manual.providerId, 'a', 'manual uses its own binding')
  eq(manual.modelId, 'a2', 'manual uses its own model')
  eq(manual.isAutoModeActive, false, 'manual is not auto')

  const plugin = resolveSessionModelSelection({
    session: { pluginId: 'feishu', modelSelectionMode: 'inherit' } as never,
    providers,
    activeProviderId: 'b',
    activeModelId: 'b1',
    globalMode: 'manual',
    channelProviderId: 'a',
    channelModelId: 'a1'
  })
  eq(plugin.providerId, 'a', 'a channel-bound session uses the channel binding')
  eq(plugin.source, 'plugin', 'the channel binding is reported as the plugin source')
}

// ── manual: a binding that no longer resolves must not strand the session ────
// T-145（旧实现 S-318 刀 3）：服务商被移除后（公开面剔除了 preset 的记录不进列表），
// 会话还绑着它。此前 manual 分支不做检查，直接返回 provider: undefined ——
// 这条会话每次发消息都拿不到 provider，模型选择器只显示空名，且没有任何退路。
{
  const danglingModel = resolve({ modelSelectionMode: 'manual', providerId: 'a', modelId: 'gone' })
  eq(danglingModel.providerId, 'b', 'manual + unresolvable model falls back to the global provider')
  eq(danglingModel.modelId, 'b1', 'manual + unresolvable model falls back to the global model')
  eq(danglingModel.source, 'global', 'a fallback is reported as the global source, not session')
  eq(danglingModel.isSessionBound, false, 'a fallback is not session-bound any more')
  eq(danglingModel.mode, 'manual', 'the fallback still reports the manual mode')

  const missingProvider = resolve({ modelSelectionMode: 'manual', providerId: 'nope', modelId: 'x' })
  eq(missingProvider.providerId, 'b', 'manual + unknown provider falls back to the global one')
  eq(missingProvider.source, 'global', 'unknown provider fallback is the global source')
  eq(missingProvider.isSessionBound, false, 'unknown provider fallback is not session-bound')

  // 反方向：绑定仍然有效时，必须原样返回，不许被回落逻辑顺手改掉。
  const healthy = resolve({ modelSelectionMode: 'manual', providerId: 'a', modelId: 'a1' })
  eq(healthy.providerId, 'a', 'a resolvable manual binding is kept as-is')
  eq(healthy.source, 'session', 'a resolvable manual binding keeps the session source')
  eq(healthy.isSessionBound, true, 'a resolvable manual binding stays session-bound')
}

// ── T-702：插件 provider 目录暂缺时保留绑定回显，不回落全局 ────────────────
// `plugin-llm:` 投影是异步拉的（应用重启后首屏可能还没回来）。此时 manual / auto
// 会话的绑定仍然有效 —— 继续回显会话选中的 provider/model id，而不是换成全局模型。
{
  const pluginId = 'plugin-llm:ext-trae:trae'
  const missingManual = resolve({
    modelSelectionMode: 'manual',
    providerId: pluginId,
    modelId: 'glm-5.3-flash'
  })
  eq(missingManual.providerId, pluginId, 'manual plugin binding keeps its provider id while the directory is missing')
  eq(missingManual.modelId, 'glm-5.3-flash', 'manual plugin binding keeps its model id (no global fallback)')
  eq(missingManual.provider, null, 'manual plugin binding reports no provider until the directory arrives')
  eq(missingManual.model, null, 'manual plugin binding reports no model until the directory arrives')
  eq(missingManual.source, 'session', 'manual plugin binding keeps the session source')
  eq(missingManual.effectiveMode, 'manual', 'manual plugin binding stays effective manual')
  eq(missingManual.isSessionBound, true, 'manual plugin binding stays session-bound')
  eq(missingManual.isAutoModeActive, false, 'manual plugin binding is not auto')

  const missingAuto = resolve({
    modelSelectionMode: 'auto',
    providerId: pluginId,
    modelId: 'glm-5.3-flash'
  })
  eq(missingAuto.providerId, pluginId, 'auto plugin binding keeps its provider id while the directory is missing')
  eq(missingAuto.modelId, 'glm-5.3-flash', 'auto plugin binding keeps its model id (no global fallback)')
  eq(missingAuto.provider, null, 'auto plugin binding reports no provider until the directory arrives')
  eq(missingAuto.model, null, 'auto plugin binding reports no model until the directory arrives')
  eq(missingAuto.source, 'session', 'auto plugin binding keeps the session source')
  eq(missingAuto.mode, 'auto', 'auto plugin binding stays auto mode')
  eq(missingAuto.effectiveMode, 'auto', 'auto plugin binding stays effective auto')
  eq(missingAuto.isSessionBound, true, 'auto plugin binding stays session-bound')
  eq(missingAuto.isAutoModeActive, true, 'auto plugin binding stays auto-active')
}

// ── The handover property: writing the binding is enough to make it stick ────
// This is exactly what the old design got wrong — it wrote the session and then
// resolved against a different table, so the next message used the limited provider.
{
  const session = { modelSelectionMode: 'auto' }
  eq(resolve(session).providerId, 'b', 'before a handover the session follows the global provider')

  const handedOver = { ...session, providerId: 'a', modelId: 'a1' }
  eq(
    resolve(handedOver).providerId,
    'a',
    'after writing the handover target, resolution returns it — the switch sticks'
  )
  eq(
    resolve(handedOver).isAutoModeActive,
    true,
    'the session is still auto, so a later quota failure can hand it over again'
  )
}

console.log(`session model resolution checks passed: ${checks}`)
