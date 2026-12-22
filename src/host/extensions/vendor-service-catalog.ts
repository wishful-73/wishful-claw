/**
 * T-491 刀 4：官方 `@deepseek-ai/*` 包**实测** provide 的服务名快照。
 *
 * ## 为什么是快照，不是现场扫描
 *
 * vendor 树是运行期从 `dsh-host` 解出来的（`<数据目录>/dsh-host/node_modules/@deepseek-ai`），
 * CI 和别人的机器上不一定有。契约自检必须在任何一台机器上都能跑，所以把实测结果固化成快照，
 * 测试拿快照比对；要刷新时跑 `.wishful-claw/notes/gen-vendor-catalog.mjs` 重新生成。
 *
 * ## 扫描口径
 *
 * 两处都算「官方 provide 了这个服务」：
 * - `super(ctx, "name")` —— cordis 的 `Service` 子类在构造里登记名字；
 * - `ctx.provide("name", …)` —— 直接登记（`dsh` 主包、`cordis-plugin-loader` 这类）。
 *
 * 只扫各包 `lib/*.js`，不解析 d.ts —— 名字是运行期事实，类型文件会滞后。
 */
export const VENDOR_SERVICES_SNAPSHOT: readonly string[] = [
  'actionCards', // dsh-action-cards
  'agentLoop', // dsh-agent-loop
  'agentPresets', // dsh-agent-preset-registry
  'agentTeams', // dsh-agent-team
  'agents', // dsh-agent
  'appExit', // dsh-cmdline
  'appReady', // dsh-cmdline
  'approval', // dsh-user-approval
  'attachments', // dsh-attachment
  'authorization', // dsh-authorization
  'clientModules', // dsh-client-modules
  'cmdlineArgs', // dsh-cmdline
  'commands', // dsh-commands
  'compaction', // dsh-compaction
  'computerUse', // dsh-computer-use
  'connection', // dsh-client-connection
  'cordisInspect', // dsh-cordis-host-runner
  'cotTranslation', // dsh-experimental-client-ui-cot-translation
  'credentials', // dsh-credentials
  'credentialsController', // dsh-api-settings-controller
  'cuaAccess', // dsh-cua
  'deepseekAccount', // dsh-deepseek-account
  'deepseekChatImport', // dsh-deepseek-chat-import
  'deepseekLlmApiExtensions', // dsh-deepseek-llm-api-extensions
  'directoryPicker', // dsh-host-directory-picker
  'directoryPickerController', // dsh-api-workspace-controller
  'dshHomePath', // dsh-app-boot
  'dynamicCordisRunner', // dsh-cordis-host-runner
  'fileReferences', // dsh-file-reference
  'fileUploads', // dsh-client-file-upload
  'forge', // dsh-experimental-forge
  'forgePanel', // dsh-experimental-client-ui-forge
  'forgeSession', // dsh-experimental-forge-session
  'fs', // dsh-fs
  'goals', // dsh-goal
  'hmr', // dsh-hmr
  'inspector', // dsh-experimental-inspector
  'jobController', // dsh-api-job-controller
  'jobs', // dsh-jobs
  'liveshareShares', // dsh-experimental-liveshare
  'llm', // dsh-llm, dsh-repeat-tool-reminder, dsh-tmux-context
  'loader', // cordis-plugin-loader
  'mcpManager', // dsh-mcp-manager
  'mcpResources', // dsh-mcp-resources
  'messageFeedback', // dsh-message-feedback
  'officeKit', // dsh-office-kit
  'otel', // dsh-otel
  'permissionPresets', // dsh-permission-presets
  'planMode', // dsh-plan-mode
  'pluginInventory', // dsh-host-plugin-inventory
  'pluginManager', // dsh-plugin-manager
  'pluginMarket', // dsh-plugin-market
  'pluginPackages', // dsh-app-boot
  'pluginRecommendations', // dsh-plugin-recommendations
  'pluginRegistryProbe', // dsh-client-ui-plugin-manager
  'productAnalytics', // dsh-client-product-analytics
  'productTelemetry', // dsh-host-product-telemetry-otel
  'profileContext', // dsh
  'ptcRuntime', // dsh-ptc-runtime
  'remote', // dsh-api-gateway
  'remoteAccess', // dsh-api-remote-access
  'sandbox', // dsh-sandbox
  'sandboxPolicy', // dsh-sandbox-policy
  'schedule', // dsh-schedule
  'sdkSessionActivation', // dsh-sdk-jsonrpc-server
  'sessionController', // dsh-api-session-controller
  'sessionFeedback', // dsh-command-feedback
  'sessionFileReferences', // dsh-api-session-controller
  'sessionLogDeepSeek', // dsh-session-log-deepseek
  'sessionPersistence', // dsh-session-persistence
  'sessionProjectionCache', // dsh-session-projection-cache
  'sessionProjections', // dsh-session-projection
  'sessionQuery', // dsh-session-query
  'sessionReferenceResolver', // dsh-session-reference
  'sessionSkillCatalog', // dsh-api-session-controller
  'sessionTelemetry', // dsh-session-telemetry
  'sessionTitle', // dsh-session-title
  'sessionToolResults', // dsh-client-ui-trajectory
  'sessions', // dsh-session
  'settingsController', // dsh-api-settings-controller
  'shell', // dsh-shell
  'shellEnv', // dsh-shell-env
  'skills', // dsh-skill
  'speechController', // dsh-experimental-api-speech-to-text
  'speechToText', // dsh-experimental-speech-to-text
  'spillStore', // dsh-spill
  'storage', // dsh-storage
  'storageDomain', // dsh-storage-domain
  'subagentModelSelection', // dsh-tool-subagent
  'subagents', // dsh-subagent
  'subprocess', // dsh-subprocess
  'systemPrompt', // dsh-system-prompt
  'terminalController', // dsh-api-terminal-controller
  'terminals', // dsh-terminal
  'timer', // cordis-plugin-timer
  'tokenMeter', // dsh-token-meter
  'toolResultPruner', // dsh-compaction-tool-result-pruner
  'tools', // dsh-tools
  'translator', // dsh-experimental-translator
  'typert', // dsh-typert-registry
  'typertGateway', // dsh-api-gateway
  'userQuestions', // dsh-user-questions
  'web', // dsh-web
  'webApp', // dsh-web-app
  'webServer', // dsh-host-webserver
  'workflowEngine', // dsh-workflow
  'workingDirectory', // dsh-working-directory
  'workspaceChanges', // dsh-workspace-changes
  'workspaceController', // dsh-api-workspace-controller
  'workspaceFiles', // dsh-api-workspace-files
  'workspaceRegistry', // dsh-workspace
  'worktrees', // dsh-experimental-worktree
]

/**
 * 宿主实际 provide 的服务分三本账 —— `tests/host-service-contract` 按这三本对账，任何一边漂了都红。
 *
 * 为什么要分账而不是一张平铺名单：战略铁律那条「dsh 已实现的一律挂官方包」必须能被机器检查。
 * 一张名单证明不了「我们是挂的还是自己写的」，于是每个迭代都可能悄悄退回自研 ——
 * 而外观上看（插件能加载）没有任何区别。T-491 之前 webServer 就是这么歪的。
 */

/** ① 官方包直接提供、宿主只挂上去的 —— 铁律的正例。 */
export const OFFICIAL_IMPLEMENTED_SERVICES: readonly string[] = [
  'credentials',
  'connection',
  'fs',
  'llm',
  'skills',
  'subprocess',
  'webServer'
]

/**
 * ② 官方**确实有**同名服务，宿主却是手写镜像 —— 已登记偏差，不是「可以用」的借口。
 *
 * 每条都要能回答「为什么现在不换」。换不动的原因必须是真的（运行时形状 / 我们的内核不同），
 * 不许写「以后再说」—— 审计时看的就是这一列。
 */
export const HOST_MIRRORED_OFFICIAL_SERVICES: readonly {
  name: string
  official: string
  note: string
}[] = [
  {
    name: 'commands',
    official: 'dsh-commands',
    note: '插件注册的斜杠命令落进宿主自己的命令表（`command-loader` 读它），由渲染层的输入框消费；官方那份绑定 dsh 的命令路由器，我们不用那套。'
  },
  {
    name: 'loader',
    official: 'cordis-plugin-loader',
    note: '市场要的是「清单 + 启停 + fiber 真假」（LoaderEntryView）。官方 loader 是 cordis 的加载器本体，而每个插件自带一份 cordis（T-248 的决定），挂官方 loader 会把运行时钉成单例。'
  },
  {
    name: 'profileContext',
    official: 'dsh',
    note: '市场只要 `installAnchor` 一个位置（T-447），官方实现在 dsh 主包里、连带整套 profile 体系；我们只报位置不编版本。'
  },
  {
    name: 'sessionProjections',
    official: 'dsh-session-projection',
    note: '投影是插件写给「宿主会话」的，宿主会话是壳自己的（不是 dsh 的会话库），官方实现接不上。'
  },
  {
    name: 'systemPrompt',
    official: 'dsh-system-prompt',
    note: '插件追加的提示片段要进壳自己的 system prompt 拼装，官方实现拼的是 dsh 的提示结构。'
  },
  {
    name: 'workingDirectory',
    official: 'dsh-working-directory',
    note: '官方依赖 fs / sessionProjections 与 dsh 会话事件模型，本仓不认；按插件实际读取面实现 get/set/ensure，目录取 session.header.cwd。'
  },
  {
    name: 'tools',
    official: 'dsh-tools',
    note: '插件注册的工具必须进壳的工具表（`use_capability` 那个面），official 的那份属于 dsh 的 agent 循环。'
  }
]

/**
 * ③ 官方树里**没有**、由宿主按插件实际读取面补的服务。
 *
 * 名字若哪天出现在官方快照里，自检就红 —— 那说明 dsh 已经有了，我们该换成挂官方包。
 */
export const HOST_ONLY_SERVICES: readonly { name: string; reason: string }[] = [
  {
    name: 'agentDefaultModel',
    reason: '宿主的默认模型（T-468）：插件按 dsh 契约读它决定用哪个模型，dsh 里是宿主注入的实例，不是官方包的服务名。'
  },
  {
    name: 'desktopPnpm',
    reason: 'dshmarket 的第三方壳分支（T-426）：它先探 `desktopProfiles` 分流，再在这个分支里嵌套 inject `desktopPnpm`；少一个就回落 CLI 分支。'
  },
  {
    name: 'desktopProfiles',
    reason: '同上（T-426）：dshmarket 用它判断「跑在桌面壳里」，是它自己约定的宿主扩展点。'
  }
]
