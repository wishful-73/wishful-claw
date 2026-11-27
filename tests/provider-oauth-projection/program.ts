// T-298 回归：OAuth 服务商必须能穿过「投影 → 授权页筛子 → 可用性判定」三道关。
//
// 为什么要有这个套件：T-213 跟随旧实现 S-318 删 OAuth 时，改动散在四个文件里
// （preset 注册 / 黑名单 / protocolFieldsOf / isProviderUsable），单看任何一个都「合理」。
// 四处一起看才会发现：授权页的数据源是 `providers.filter(flowType === 'server_poll')`，
// 而 `oauthConfig` 正是被 `protocolFieldsOf` 丢掉的那个字段 —— 中间断了一节，
// 两头的代码各自都是对的，typecheck 也全绿。
//
// 本套件专门盯这条链，任何一环再被同步掉就会红。
import { reconcileProviders, isProviderUsable } from '../../src/renderer/src/stores/provider-materialization'
import type { AIProvider } from '../../src/shared/types/provider'

let assertions = 0
function assert(condition: boolean, message: string): void {
  assertions += 1
  if (!condition) throw new Error(message)
}

const { providers } = reconcileProviders([])

const oauthProviders = providers.filter((p) => p.authMode === 'oauth')
const oauthIds = oauthProviders.map((p) => p.builtinId)

// ── 第一关：黑名单（REMOVED_BUILTIN_IDS）必须为空 ──────────────────────────
// 只要还有 id 在黑名单里，投影阶段就被剔除，后面两关根本走不到。
const EXPECTED_OAUTH_IDS = ['codex-oauth', 'copilot-oauth', 'workbuddy', 'workbuddy-ai', 'moonshot-coding']
for (const id of EXPECTED_OAUTH_IDS) {
  assert(oauthIds.includes(id), `OAuth preset 必须进投影列表：${id} 缺失（REMOVED_BUILTIN_IDS 没清干净？）`)
}
assert(oauthProviders.length === EXPECTED_OAUTH_IDS.length, `OAuth 服务商应恰好 ${EXPECTED_OAUTH_IDS.length} 家，实际 ${oauthProviders.length}`)

// ── 第二关：protocolFieldsOf 必须带上 oauthConfig ─────────────────────────
// 这是 T-213 删掉的那一行。丢了它，Preset 里写得好好的 flowType 到不了 provider 记录上。
for (const p of oauthProviders) {
  assert(
    p.oauthConfig !== undefined,
    `投影必须带 oauthConfig：${String(p.builtinId)} 的 oauthConfig 是 undefined（protocolFieldsOf 少了那一行）`
  )
}

// `ui` 是同一批被删的字段，`ProviderUiConfig` 类型一直在。
const workbuddyAi = oauthProviders.find((p) => p.builtinId === 'workbuddy-ai')
assert(workbuddyAi !== undefined, 'workbuddy-ai 应存在')

// ── 第三关：授权页的筛子必须筛得出东西 ────────────────────────────────────
// 判据与 `ProviderAuthPanel.isServerPollProvider` 完全一致，改一边必须改另一边。
const serverPoll = oauthProviders.filter((p) => p.authMode === 'oauth' && p.oauthConfig?.flowType === 'server_poll')
assert(serverPoll.length > 0, '授权页数据源为空 —— 面板会渲染成空列表')
assert(
  serverPoll.every((p) => p.builtinId === 'workbuddy' || p.builtinId === 'workbuddy-ai'),
  `server_poll 只应是 WorkBuddy 两家，实际：${serverPoll.map((p) => String(p.builtinId)).join(', ')}`
)

// `device_code` 那三家上游就没有登录 UI（详见 T-298 §六），但 flowType 声明确实在。
const deviceCode = oauthProviders.filter((p) => p.oauthConfig?.flowType === 'device_code')
assert(deviceCode.length === 2, `device_code 应有 copilot-oauth / moonshot-coding 两家，实际 ${deviceCode.length}`)

// ── 第四关：isProviderUsable 不能把 OAuth 一刀切掉 ────────────────────────
// 原来那句 `if (authMode !== 'apiKey') return false`（T-260）会让登录过的服务商
// 在 `pickActiveProvider` 阶段被跳过 —— 用户看到「已连接」但模型选择器里没有它。
const base = (over: Partial<AIProvider>): AIProvider =>
  ({
    id: 'probe',
    name: 'probe',
    type: 'openai-chat',
    apiKey: '',
    baseUrl: 'https://example.invalid',
    enabled: true,
    models: [{ id: 'm1', name: 'm1', enabled: true }],
    ...over
  }) as AIProvider

assert(
  !isProviderUsable(base({ authMode: 'oauth', oauth: undefined })),
  'OAuth 未登录时不可用'
)
assert(
  isProviderUsable(base({ authMode: 'oauth', oauth: { accessToken: 'tok' } as AIProvider['oauth'] })),
  'OAuth 已登录 + 已启用 + 有启用模型时应可用（否则登录成功也选不到）'
)
assert(
  isProviderUsable(
    base({
      authMode: 'oauth',
      oauthAccounts: [
        {
          id: 'a1',
          email: 'a1@example.invalid',
          // accountId 属于 OAuthToken，不在账户对象上（provider.ts:181）
          oauth: { accessToken: 'tok', accountId: 'a1' },
          createdAt: 0
        }
      ]
    })
  ),
  '仅有 oauthAccounts 记录也应算已登录'
)
assert(
  !isProviderUsable(
    base({ authMode: 'oauth', oauth: { accessToken: 'tok' } as AIProvider['oauth'], models: [{ id: 'm1', name: 'm1', enabled: false }] })
  ),
  'OAuth 已登录但没有启用模型时不可用'
)
assert(
  !isProviderUsable(base({ authMode: 'oauth', oauth: { accessToken: 'tok' } as AIProvider['oauth'], enabled: false })),
  'OAuth 已登录但服务商未启用时不可用'
)

console.log(`Provider OAuth projection checks passed (${assertions} assertions).`)
