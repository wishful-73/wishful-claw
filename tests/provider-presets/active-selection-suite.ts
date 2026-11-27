// T-260（旧实现 S-359）：自动挑选服务商与模型都必须「已启用」。
//
// 病根是判据分裂：输入框横幅早就写着 `enabled && (免 key || 有 key)`，
// 而 store 侧五处全不看 `enabled`。内置投影默认 `enabled: false`，
// ollama / lmstudio 又带 `requiresApiKey: false` ⇒ 空配置启动必中它们；
// 挑选结果落盘后 `activeExists` 恒真 ⇒ 永久钉死。
//
// 这一套盯三件事：
//   1. `isProviderUsable` 两层 enabled 都是硬闸（服务商 + 模型）；
//   2. `pickDefaultModel` 不再有 `models[0]` 兜底 —— 全关就该返回 undefined；
//   3. `resolveActiveProvider` 只在原选择仍可用时保留，否则重挑，必要时空。

import {
  isProviderUsable,
  pickActiveProvider,
  pickDefaultModel,
  resolveActiveProvider
} from '../../src/renderer/src/stores/provider-materialization'
import type { AIProvider, AIModelConfig } from '../../src/shared/types/provider'
import { check } from './checks'

function model(id: string, enabled: boolean, category?: AIModelConfig['category']): AIModelConfig {
  return { id, name: id, enabled, category } as AIModelConfig
}

function provider(overrides: Partial<AIProvider> & { id: string }): AIProvider {
  return {
    name: overrides.id,
    type: 'openai',
    apiKey: '',
    models: [model('m1', true)],
    enabled: true,
    ...overrides
  } as AIProvider
}

export function runActiveSelectionSuite(): void {
  // ── 1. isProviderUsable：enabled 是硬闸，两层 ──────────────────────────

  check(
    isProviderUsable(provider({ id: 'on', apiKey: 'sk-1' })),
    'T-260 启用 + 有 key + 有启用模型 ⇒ 可用'
  )
  check(
    !isProviderUsable(provider({ id: 'off', enabled: false, apiKey: 'sk-1' })),
    'T-260 服务商 enabled:false ⇒ 不可用（哪怕有 key）'
  )
  check(
    !isProviderUsable(provider({ id: 'nokey', apiKey: '' })),
    'T-260 需要 key 却没 key ⇒ 不可用'
  )
  check(
    isProviderUsable(
      provider({ id: 'nokey-ok', requiresApiKey: false, apiKey: '' })
    ),
    'T-260 免 key 的服务商（ollama 型）只要能启用就算可用'
  )
  check(
    !isProviderUsable(
      provider({ id: 'all-models-off', apiKey: 'sk-1', models: [model('m1', false)] })
    ),
    'T-260 服务商能用但模型全关 ⇒ 不可用（同一病下沉一层）'
  )
  check(
    !isProviderUsable(
      provider({ id: 'channel-auth', authMode: 'channel', apiKey: 'sk-1' })
    ),
    'T-260 channel 认证不参与模型选择判定'
  )
  check(!isProviderUsable(null), 'T-260 null 就是不可用')
  check(!isProviderUsable(undefined), 'T-260 undefined 就是不可用')
  check(
    !isProviderUsable(provider({ id: 'enabled-undefined', enabled: undefined as never })),
    'T-260 enabled 缺省视为未启用（必须是 === true）'
  )

  // ── 2. pickDefaultModel：只从启用模型里挑，没有 models[0] 兜底 ──────────

  {
    const p = provider({
      id: 'p1',
      apiKey: 'sk-1',
      defaultModel: 'off-model',
      models: [model('off-model', false), model('on-model', true)]
    })
    check(
      pickDefaultModel(p)?.id === 'on-model',
      'T-260 preset 默认模型被关掉 ⇒ 跳过它，不拨回来'
    )
  }

  {
    const p = provider({
      id: 'p2',
      apiKey: 'sk-1',
      defaultModel: 'on-model',
      models: [model('on-model', true), model('other', true)]
    })
    check(
      pickDefaultModel(p)?.id === 'on-model',
      'T-260 默认模型已启用 ⇒ 优先用它'
    )
  }

  {
    const p = provider({
      id: 'p3',
      apiKey: 'sk-1',
      models: [model('img', true, 'image'), model('chat', true, 'chat')]
    })
    check(
      pickDefaultModel(p)?.id === 'chat',
      'T-260 没有默认模型时优先 chat 类'
    )
  }

  {
    const p = provider({
      id: 'p4',
      apiKey: 'sk-1',
      models: [model('m1', false), model('m2', false)]
    })
    check(
      pickDefaultModel(p) === undefined,
      'T-260 模型全关 ⇒ undefined，不再回落到 models[0]'
    )
  }

  // ── 3. pickActiveProvider：跳过错过的、挑第一个可用的 ──────────────────

  check(pickActiveProvider([]) === null, 'T-260 空列表 ⇒ null')

  {
    const providers = [
      provider({ id: 'disabled-ollama', enabled: false, requiresApiKey: false, apiKey: '' }),
      provider({ id: 'real', apiKey: 'sk-1' })
    ]
    check(
      pickActiveProvider(providers)?.id === 'real',
      'T-260 跳过未启用的免 key 服务商，挑真正可用的'
    )
  }

  {
    const providers = [provider({ id: 'a', enabled: false, apiKey: 'sk-1' })]
    check(
      pickActiveProvider(providers) === null,
      'T-260 一家都没启用 ⇒ null（不硬选第一个）'
    )
  }

  // ── 4. resolveActiveProvider：存在 + 可用才保留 ────────────────────────

  {
    const providers = [provider({ id: 'keep', apiKey: 'sk-1' }), provider({ id: 'other', apiKey: 'sk-2' })]
    const r = resolveActiveProvider(providers, 'keep')
    check(r.providerId === 'keep' && r.changed === false, 'T-260 原选择可用 ⇒ 原样保留')
  }

  {
    const providers = [provider({ id: 'gone-replaced', apiKey: 'sk-1' })]
    const r = resolveActiveProvider(providers, 'not-there')
    check(r.changed === true, 'T-260 悬空的 active ⇒ 标记 changed')
    check(r.providerId === 'gone-replaced', 'T-260 悬空后重挑到可用的一家')
  }

  {
    // 这是最要命的一条：原选择存在但被停用，旧代码认为「存在即可」⇒ 永久钉死。
    const providers = [
      provider({ id: 'pinned-off', enabled: false, requiresApiKey: false, apiKey: '' }),
      provider({ id: 'usable', apiKey: 'sk-1' })
    ]
    const r = resolveActiveProvider(providers, 'pinned-off')
    check(r.changed === true, 'T-260 原选择被停用 ⇒ 必须重挑（旧代码这里不动）')
    check(r.providerId === 'usable', 'T-260 停用后让位给可用的那家')
  }

  {
    const providers = [provider({ id: 'all-off', enabled: false, apiKey: 'sk-1' })]
    const r = resolveActiveProvider(providers, null)
    check(r.changed === true, 'T-260 全部不可用且无原选择 ⇒ changed')
    check(r.providerId === null, 'T-260 全部不可用 ⇒ 置空，交给横幅引导配置')
  }

  {
    const providers = [
      provider({
        id: 'model-switch',
        apiKey: 'sk-1',
        defaultModel: 'off',
        models: [model('off', false), model('on', true)]
      })
    ]
    const r = resolveActiveProvider(providers, 'model-switch')
    check(
      r.providerId === 'model-switch' && r.changed === false,
      'T-260 服务商可用但默认模型关着 ⇒ 服务商不动（模型层另行校正）'
    )
    check(
      pickDefaultModel(providers[0])?.id === 'on',
      'T-260 换模型时也只从启用项里挑'
    )
  }
}
