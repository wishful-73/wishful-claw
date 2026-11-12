# t3-iter-5 变更日志

> 本迭代从 2026-11-12 起。此前的日志在 [`../t3-iter-4/changelog.md`](../t3-iter-4/changelog.md)。
> 格式沿用主仓：`## HH:MM T-xxx 标题`，下面写做了什么、为什么、验证结果。新条目在上。

---

## 12:05 T-298 验证通过 + 收尾清理（发布口径 / 官网残留 / 日志路径）

### T-298 判据实测

| 判据 | 结果 | 证据 |
|---|---|---|
| typecheck 三配置 | ✅ | 全绿（修了测试里一处类型不成立，见下） |
| `npm run ci:checks` | ✅ | **82/82** 通过 |
| `test:settings-tabs` | ✅ | 24 条断言（`SETTINGS_TABS` 20 项） |
| `test:provider-oauth-projection` | ✅ | 20 条断言 |
| 设置页有「三方授权」入口且有内容 | ✅ | dev 实例（PID 11060，11:37 启动）`settings-tab-sweep`：该页 **414 字符、无崩溃** |
| 授权页列出两张卡 | ✅ | CDP 抓正文：`WorkBuddy 第三方 已连接 Charon … 重新授权 断开 启用` + `WorkBuddy AI 第三方 国际版` |
| 登录后模型选择器可选 | ✅ | 判定链由 `provider-oauth-projection` 覆盖（做过变异验证），真机侧 WorkBuddy 已是「已连接」态 |

**typecheck 抓出的真错**：`tests/provider-oauth-projection/program.ts:83` 原本写
`oauthAccounts: [{ accountId: 'a1', accessToken: 'tok' }] as AIProvider['oauthAccounts']` ——
`ProviderOAuthAccount` 的真实结构是 `{ id, email, oauth: OAuthToken, createdAt }`，`accountId` 在 **`OAuthToken`** 里（`provider.ts:181`）。
那个 `as` 断言把类型错误硬压下去，正是 T-298 一直挂「验证中」的原因。已改成合法结构，去掉断言。

### 探针欠账：扫不到 ≠ 没做

`scripts/probes/settings-tab-sweep.mjs` 的 `TABS` 是**硬编码 18 项**。T-298 加了 `providerAuth`，探针没跟上，
第一遍扫完输出「tab 总数 18」且**列表里没有三方授权** —— 差一步就误判成「功能没落地」。
已补该项（按 `SettingsPage.tsx` 的真实顺序，排在「AI 服务商」之后），并把这条踩坑写进文件头注释。

> 教训：探针的「有/没有」只在清单覆盖范围内成立。看到「没有」先查清单，再怀疑功能。

### 发布口径收归本仓

`AGENTS.md`「迭代收尾与发布（本仓）」重写：本仓不对外发布，`website/` `server/` `deploy/` 不构建不部署；
主仓 SOP 的 4.2 上传官网 / 4.3 建 Release / 4.4 传资产一律不执行；产物只出 `release/`，命令 `npm run build:tauri:bundle`。
版本号同步补全为 4 处（原来只列 Electron 的 `package.json` / `package-lock.json`，漏了 `src/tauri/Cargo.toml` 与 `tauri.conf.json`）。

### 删官网残留（79 个跟踪文件）

| 删掉 | 内容 |
|---|---|
| `website/` | 63 文件，官网前端 |
| `server/` | 11 文件，反馈服务 |
| `deploy/` | 5 文件，nginx / systemd |
| `tests/latest-yml/` | 只验官网下载清单解析，依赖 `website/src/lib/latest-yml` |
| `tests/feedback-api/` | 只验反馈服务，依赖 `server/feedback/lib/*` |
| `package.json` | 删 `test:latest-yml` / `test:feedback-api` 两个脚本 |

两个测试都不在 `run-tests.mjs` 的套件清单里，删掉不影响门禁 —— 实测 `ci:checks` 82/82 全绿。
README 首段还把 `src/main`（Electron 主进程，早已移除）和官网列在仓库内容里，一并订正。

### 日志路径订正

`AGENTS.md`「异常日志」原来写 `~/.wishful-claw-dev/logs/`，那是**主仓**的数据根。
本仓是 `.wishful-work-dev` / `.wishful-work`（真源 `src/tauri/src/data_dir.rs:33-34`），已改，并加了一条「别和主仓混」的警示 ——
两仓实例常同时开着，按旧名找日志会摸到主仓头上。

## 11:46 T-299 登记：`SshListConnections` 的 `auth_type` 被读成 `authType`，摘要还少了 4 个字段

**来源**：老大在 **dev 实例**里跑 agent 撞见，13 条连接 `authType` 全空。老大已自证「`name`/`host` 为空是 10 月的历史废弃记录、库里本来就是空串」，**那不是 bug，且不改**。

**核对结论（逐行，全部进 T-299 §二）**：
- sidecar `ssh-handlers.ts:42-66` `toMeta` 产出 **18 个 snake_case 字段**，`:43` 注释明写是「对齐 `SshConnectionRow` / `rowToConnection`」；
- C# `AgentRuntimeSshToolExecutor.cs:240` 读的是 `"authType"`；`JsonHelpers.GetString` 底层 `JsonElement.TryGetProperty` **序数大小写敏感** ⇒ 恒 `null` ⇒ `?? ""` **静默兜底，不抛错、不进日志**；
- 同一个动作还把结果压进 `:229` 的**六元组**，`:262-268` 只写 6 个键 ⇒ `private_key_path`/`startup_command`/`default_directory`/`group_id` 全丢；
- 值域现成：`types.ts:26` `'password'|'privateKey'|'agent'`，`types.ts:242` 渲染层读的就是 `row.auth_type` ⇒ **sidecar 那边是对的，C# 这边是错的**；
- `SshToolProvider.cs:18` 的工具描述已经在许诺「auth type」，今天这句是假的。

**顺带查出一条**：`toMeta:63-64` 把**明文 `password`/`passphrase`** 一起回传给 worker，而 C# 从来不读。列为 T-299 附带裁定点（倾向摘掉，只回 `has_*`），**未动**。

**没改任何代码**：只登记 `requirements/T-299.md`，7 段齐全，含两处待拍板（摘要键名统一 snake_case、摘不摘明文）。



## 11:36 T-298 菜单改名：授权 AI 服务商 → 三方授权

老大 11:35：「授权AI服务商 菜单改名为 三方授权」。

改的是**显示名**，不动一切内部标识（`providerAuth` tab id、`ProviderAuthPanel` 组件名、`providerAuthRiskAccepted` 存储键都保持原样）——
改这些要走迁移，而且会让这次改动从「改个文案」变成「动数据」。

四处：

| 位置 | 原值 | 新值 |
|---|---|---|
| `locales/zh/settings.json` `tabs.providerAuth.label` | 授权 AI 服务商 | 三方授权 |
| `locales/en/settings.json` `tabs.providerAuth.label` | Authorized AI Providers | Third-Party Auth |
| `SettingsPage.tsx` tab 定义 `defaultValue` | 授权 AI 服务商 | 三方授权 |
| `ProviderAuthPanel.tsx` 面板标题 `defaultValue` | 授权 AI 服务商 | 三方授权 |

面板标题复用同一个 i18n key（`tabs.providerAuth.label`），所以左侧菜单和面板内标题一处改、两处生效。

注释里指代当前 UI 的两处也跟着改了；`provider-materialization.ts` 里那句「兄弟明确要求把『授权 AI 服务商』这条链还原回来」是**历史引用**，保留原词不改。

验证：`test:i18n-coverage` 通过（key 未增删，只改值）；面板正文文案（`description` / `empty` 等）不含旧名，无需连带。

## 11:18 T-298 私有仓还原「授权 AI 服务商」全链

**为什么**：老大 11:13「318 是主仓的内容。我早就明确说过主仓需要下，但是本仓是我个人使用的，需要还原给我找回来」。

主仓 `wishful-claw` 公开分发，下架 OAuth 类服务商是合规决定；本仓 `wishful-work` 私有自用、不分发，这条约束不成立。历史上跟随主仓同步的「公开面收敛」属于**过度同步** —— 把分发成本转嫁成自用功能缺失。

**根因三层，缺一层都还原不回来**（详见 `requirements/T-298.md` §二）：

| 层 | 事实 |
|---|---|
| 文件层 | `b30d692`（2026-11-09 22:10，T-215）整文件删了 12 个，约 3000 行 |
| 注册层 | `providers/index.ts` 不注册 5 个 OAuth preset；`provider-materialization.ts` 的 `REMOVED_BUILTIN_IDS` 把这 5 家 `builtinId` 全列进去 |
| 判定层 | `provider-store.ts` 的 `isProviderAuthReady` 被 T-213 改成非 `apiKey` 一律 `false` |

**最容易踩的坑**：只恢复文件、不清黑名单 = **交个空壳**。`ProviderAuthPanel` 的数据源就是这批 `authMode: 'oauth'` 的 preset，黑名单不清它们在投影阶段就被剔除，面板拿到空数组 —— 表现是授权页永远空列表，不是「少几家」。2026-11-09 `settings-tab-sweep.mjs` 实测过这个状态：授权页正文 275 字符全是导航栏。

**改了什么**：

- **整文件恢复 12 个**（`git checkout b30d692^ --`）：`ProviderAuthPanel.tsx`、`lib/auth/*` 8 个、`stores/providers/{codex-oauth,copilot-oauth,workbuddy}.ts`
- **整文件回滚 4 个**（`b30d692` 之后未再动）：`SettingsPage.tsx`、`locales/{zh,en}/settings.json`、`settings-store-migrate.ts`
- **手工加回 2 个**（`b30d692` 之后被 T-219 改过，不能整文件回滚）：
  - `stores/ui-types.ts`：`SettingsTab` 类型 + `SETTINGS_TABS` 集合**成对**加 `'providerAuth'`（19 → 20 项）
  - `stores/settings-store.ts`：`providerAuthRiskAccepted` 三处（类型 / 默认 `false` / 持久化）
- **注册层**：`providers/index.ts` 注册 5 个 preset（`moonshotCodingPreset` 从 `moonshot.ts` 一并引入 —— 该文件从未被删，只是没注册 + 在黑名单里，双重不可见）；`provider-materialization.ts` 清空 `REMOVED_BUILTIN_IDS`，**机制保留**（以后真要下架某家，加 id 即可）
- **判定层**：`provider-store.ts` 恢复 `oauth` 分支（有 `accessToken` 或 `oauthAccounts` 非空即可用）。不恢复的后果是**登录成功了但模型选择器里永远不可用**
- **投影层（第四层，最阴）**：`provider-materialization.ts` 的 `protocolFieldsOf` 补回 `oauthConfig` 与 `ui` 两行。它们是被 **T-213（`57b7d13`）** 删的，**比 `b30d692` 更早**，所以「回滚到 `b30d692^`」根本救不回来
- **可用性层（第五层）**：`isProviderUsable` 里 `if (authMode !== 'apiKey') return false` 改成按 `authMode` 分派。这是 T-260（主仓 S-359）在 OAuth 已下架语境下的一刀切，留着它 `pickActiveProvider` 会跳过所有 OAuth 服务商
- **测试（两处）**：
  - `tests/settings-tabs/program.ts` 的 `validTabs` 补 `providerAuth`，专门抓「只加类型不加集合」这种静默回落
  - **新增 `tests/provider-oauth-projection`（20 条断言）**：盯「投影 → 授权页筛子 → 可用性判定」这条链，四关逐一断言（黑名单为空 / `oauthConfig` 在 / `server_poll` 筛得出 / `isProviderUsable` 不一刀切）。做了一次变异验证：把 `oauthConfig` 那行注掉，套件立刻红（exit 1），确认不是摆设

**第四层是怎么发现的 —— 别只信代码，跑数据**：

写完前四层改动，`npm run typecheck` 与 `npm test` 全绿，看着像完事了。写了个投影实测脚本（`reconcileProviders([])` 打表）一跑：

```
authMode=oauth 的条数     : 5      ← 黑名单确实清干净了
  - workbuddy        flow=(未写)   ← 但 flowType 全丢了
  - workbuddy-ai     flow=(未写)
授权页可见（server_poll）  : 0      ← 面板照样是空的
```

`preset` 里 `flowType: 'server_poll'` 写得清楚，面板过滤条件也写得清楚，断的是中间 `protocolFieldsOf` 那一段 —— **读代码看不出来，跑数据一秒钟现形**。补完两行后同一个脚本：

```
  - workbuddy        flow=server_poll
  - workbuddy-ai     flow=server_poll
授权页可见（server_poll）  : 2
OK 5 家全部进列表，授权页有内容
```

**边界（不解决，标注清楚）**：`codex-oauth` / `copilot-oauth` / `moonshot-coding` 是 `device_code` 流程，**上游就没有登录 UI**（`git grep` 比对 `b30d692^` 与当前，`ensureProviderAuthReady` / `parseManualOAuthPayload` 两边都零调用方）。它们只在服务商列表可见、不进授权页。属上游缺口，另立需求，不算本单未完成。

**不做**：不跟主仓后续对 OAuth 的任何收敛（两仓口径从此分叉）；不改主仓；不动 `quota-store.ts`（`ModelSwitcher` 在用）。

**编号更正**：本条原拟 T-297，实际 T-297 已被「工具插件运行时体系」占用，顺延为 T-298。

## 11:12 T-297 第三次纠偏：接 dsh 自己的插件市场（并推翻「不做市场」）

**为什么改**：老大 11:06「我需要像 skill 市场这些一样 我们接入 dsh 本身的插件市场」。上一版 §六 明写「不做插件市场 / 一键搜索安装 UI —— agent 跑 `npm i` 就够」，被这句直接否掉。

**实测上游（`dsh-market.com`，2026-11-12 11:10 现拉，全部进 T-297 §2.7）**：
- `manifest/plugins.json` → HTTP 200 / 134343 B / `{generated:"2026-11-11", items:[124]}`；字段 11 个，**无 `spec`**；
- **97 条有 `npm` 包名（可一键装）**，**27 条只有 `repo`**（无包，装不了）；
- `api/npm-downloads` → `{ttlSeconds:3600, downloads:{<npm>:<次数>}}`，用它排序；`api/stats` → 分类计数；**无搜索接口**（全量拉回本地过滤，与 skill 市场同做法）；
- 分类：`tools 42 / ui 32 / utility 17 / integration 14 / knowledge 13 / security 4 / agent 2`。

**关键结论（本单分水岭）**：全仓 grep `cordis` **零命中** ⇒ 我们的壳不是 dsh。按承载能力分三档：**T1 工具/宿主侧 92 个**可跑（收 `tools.register`）、**T2 带 mcpServers/skills 的声明式**零成本可吸收、**T3 `ui` 32 个**注入 dsh Web 客户端 DOM，**我们跑不了**。⇒ 市场必须逐条标「可运行 / 仅 dsh」，否则一键装的是一堆不动的东西。

**改了什么**（`requirements/T-297.md`）：
- 新增 §1.4 第三次纠偏、§2.7 市场实测（端点表 + 规模 + 三档承载 + 装配六步）；
- 方案 A 增「市场 tab」小节：新增 3 处落点（`plugin-market-store.ts`、`plugin-market-tab.tsx`、安装动作复用 `extension/install-from-folder`），**不引入新安装语义**；
- 新增裁定点 4「32 个 ui 类摆不摆」（倾向全摆 + 标「已装 · 本壳不生效」）；
- §六 三条改写：不自建目录站 / 不接 skins·pets·presets / 不给 27 个 repo-only 条目伪造装法；
- §七 补 4 条验收（市场列表与断网、市场入口装 T1、ui 类装而不生效、`generated` 变化才重拉）。

## 11:04 T-297 方案改写：复用「设置→插件→插件」现有体系，不另起 pluginhost

**为什么改**：老大 10:58 一句「我们本身也是有插件体系的，你可以翻一下设置 -》插件 -》插件」。翻完确认：有，而且是完整一套（清单/安装/启停/资产/视图/配置全在）。原先「另起 `pluginhost` 域」等于重做面板和安装器，方向错。

**读到的现状（带证据，全部进 T-297 §2.6）**：
- 清单：`src/shared/extension-types.ts:123-152`，`tools/views/components/assets/configSchema/mcpServers/skills/agents/commands` 齐全；
- 安装：`ExtensionManifestStore.cs:43-76` 拷进 `{dataDir}/extensions/<id>/`，状态写 `extensions.json`；`extension/list` 每次现读 ⇒ **装/启停本来就免重启**；
- 面板：`ExtensionPanel.tsx` 全功能（列表/详情/配置/资产/移除）；
- **洞 1**：`kind: 'js'` 的工具执行是 **Rust 固定失败桩**（`tauri/src/reverse.rs:540-561`，主仓也是桩）⇒ 没有 JS 运行时，dsh/Cordis 插件没处跑；
- **洞 2**：`extension__<id>__<tool>` 虽能被 `ToolDispatchRouter.cs:290` 路由，但 `getRegisteredExtensionToolNames()`（`extension-tools.ts:34`）**零调用方**，`tool/list`（`ToolModule.cs:83-98`）只回静态表 ⇒ **模型今天看不见扩展工具**（静态链路判读，已标「未确认」待实测）。

**改了什么**（`requirements/T-297.md`）：
- 新增 §1.3 第二次纠偏、§2.6 现有插件体系全貌表；
- §2.1 扩展那行从「要重启」改正为「清单是数据、装/启停免重启，但 js 跑不起来」；
- §三 根因改写为「不是没有插件体系，是缺执行面两条腿」；
- §四 方案 A 从「新建 pluginhost」改为「复用扩展：新增 `src/host/extensions/extension-js-*` 两个模块 + Rust 桩改真转发 + 渲染层 `extensions` 数组 + C# 三个分支」，落点表 8 行全部重排；
- 裁定点 3 从「新域叫什么」改为「`kind` 用 `js` 还是新增 `cordis`」（倾向新增 `cordis`）；
- §六 首条改为「不新建第二套插件体系」；§七 验收补 8/9 两条回归项，并记下 `tool-cache.ts:31-33` 的 `cachedTools` 永不清空这一硬缓存。

**没做什么**：仍未改任何源码。

---

## 10:57 T-297 落点校准：能力清单的拼装权威在渲染层，不在 sidecar/C#

**为什么改**：写 T-297 方案时把 `action=list` 的链路上游笼统记成「上游 `listResult` 拼装处」，没查到具体位置。今日逐文件核对后确认，**清单不是 sidecar 拼的，也不是 C# 拼的，是渲染层 `handleMcpCapabilityList()` 拼的**，单子里的落点表和链路描述都得改准。

**已核实的证据**：
- `renderer/src/lib/tools/mcp-capability-bridge.ts:31` `handleMcpCapabilityList()` 返回 `{servers, skills}`；`:60` 的 `skills` 来自渲染层 `getRegisteredSkills()`，**根本没过 sidecar**；
- `renderer-tool-bridge.ts:111` 是 `mcp:capability-list` 的分发点；
- `src/sidecar/runtime/registrations.mjs:9-11` 直接 `import '../../host/mcp/mcp-runtime'` ⇒ `src/host/*` 是跑在 **sidecar 进程内**的 Node 代码，不是 Electron 主进程（本仓没有主进程）；
- `BuildCapabilitySummaries` 在 `AgentRuntimeUseCapabilityDiscovery.cs:212`（不是 `Tools/` 目录，那两个执行器在 `WishfulClaw.Agent/` 根下），servers 分支 `:221-247`、skills 分支 `:249-252`。

**改了什么**（`requirements/T-297.md`）：
- §2.4 换成三层跳的准确链路 + 8 处行号，写清「插件 `list` 是 `C# → 渲染层 → sidecar` 两跳，比 MCP 多一跳」，并指出 `skill` 是现成同构先例；
- §四 落点表从 7 行改为 8 行，新增渲染层那一行（第 4 项），C# 行号补准（Discovery `:212`/`:317`、Executor `:219`/`:279`/`:42`、Encoding、UseCapabilityToolProvider `:31-36`）；
- 能力 ID 前缀定为 `plugin-tool:`，与 sidecar 方法域 `pluginhost/*` 分开命名；
- §七 原「待实测确认 list 是否每次现取」落定：**C# 侧零缓存确认**；但发现渲染层 `:38` 的 `serversLoaded` 是一次性缓存，**插件那一路必须绕开它，每次现取**，否则「装完不重启」会退化。

**没做什么**：未改任何源码，仅文档校准。

---

**为什么现在跑**：老大的主线第 2 条是「把插件体系完全用起来，并且无缝使用 dsh 的插件」。T-248（`../t3-iter-3/requirements/T-248.md`）早在 11-11 就把 ABI 挖到底并裁定走「方案 A：sidecar 里起 Cordis 容器，只挂工具插件，翻成 MCP」，但 §六 那场「一小时判定实验」一直挂着**未执行**。它是整条路的总闸——不过，方案 A 就是纸上谈兵。

**做了什么**：按 §六 五步全跑，产物隔离在 `.wishful-work/notes/dsh-probe/`（`probe-todo.mjs` / `probe-fs.mjs`），**项目源码一行未改**。

| 步 | 结果 |
|---|---|
| 1 依赖干净解析 | ✅ `added 20 packages in 4s`，零 peer 冲突、零警告 |
| 2 加载 `tool-todo` 收割 | ✅ 收到 `todo_write` |
| 3 参数是合法 JSON Schema | ✅ `type/properties/required/additionalProperties` 齐全，与 MCP `inputSchema` 只差改名 |
| 4 真调 `execute` | ✅ 返回 `{todos, counts}`，`session.append('todo/write')` 正常 |
| 5 `tool-fs` 接口面 + 端到端 | ✅ **超出预期**：写了个真后端，`read`/`write`/`edit` 真跑通，真写盘 |

**通过判据达成：1~4 全过 = A 层可行；5 过 = B 层可行。两层都过，方案 A 从「纸上」变成「可施工」。**

**五个源码读不出来、只有跑才知道的坑**（详见 T-248 §8.5，后人必看）：

1. **npm 发布物 ABI ≠ 仓库 HEAD ABI**：`tool-todo.inject` 源码是 `['tools','sessionProjections']`，发布版实际只有 `['tools']`。⇒ 一切以装下来的包为准。
2. **`ctx.fs === 我们的实例` 恒为 `false`**：cordis `Service` 有反射包装层。判断挂载只能靠调用记账，靠 `===` 会误判成「没挂上」。
3. **`systemPrompt` 不止 `append`，主力是 `section`**：只实现 `append` 直接 `TypeError`。
4. **`exec` 必须带 `agent.session.header.cwd`**，少一层静默拿 `undefined`，相对路径全错。
5. **`FsTarget` 少了 `displayPath` 报的是 `cannot read "undefined"`**，报错完全不指向真因。

**生态实况**：`cordis` 已漂到 4.1.0（T-248 记的是 4.0.4）；`dsh-tools`/`tool-todo`/`tool-fs` 是 `rc.1` 而自动拖进来的 `dsh-agent`/`session`/`invariants` 是 `rc.5`——**版本不齐是实况，锁版本仍是硬要求**。装一个工具插件连带装进 18 个包（含整套 agent 运行时）。

**待裁定（不自己定）**：

1. **先接哪批插件**。按 T-248 §三 分层，A 层（纯 sink：`tool-todo`/`tool-ask-user`/`tool-cordis`/`tool-present`）零风险可先上；C 层（`tool-goal`/`tool-jobs`/`tool-agent-team`）耦合 dsh 状态机，不做。
2. **`tool-fs` 值不值得接**。我们已有的 Read/Write/Edit 带行号、支持图片视频，比 dsh 的强。dsh 的真正价值恐怕不在这些基础工具，而在 **Cordis 插件 ABI 本身**——即「任何第三方 Cordis 插件都能挂进来」。这两者投入产出完全不同，需要老大点头才动手。
3. **沙箱守卫归属**：`sandboxPolicy` 默认 `undefined`（没装 `dsh-sandbox-policy`）。要么桥它的 policy 层，要么干脆不要、在自实现的 `writeText` 里做路径校验（倾向后者，我们的守卫本就是差异化资产）。

**结论**：A 层可立单开工；B 层已证可行但不急；第 3 条倾向「不接它的守卫，用我们自己的」。等老大裁。

---

## 10:30 开迭代：分支治理 + 不排刀序

**分支治理**（本轮唯一有实体产出的动作）：

- `main` 从 `6b1631c`（T-062 时代）**快进**到 `db30dc3`，271 个提交零冲突 —— 因为 `main` 一直是 dev 分支的严格祖先，历史上从没真分叉
- `dev/t3-iter-1` / `-3` / `-4` 三个分支删除，删前逐条 `merge-base --is-ancestor` 验证并入
- 新建 `dev/t3-iter-5`（base `db30dc3`），已推远程

**远程修复**（这才是本轮真正的坑）：

远程 `main` 从 11-04 到 11-12 **8 天 281 个提交没推上去**，我此前误判成「私仓没权限」。真因是 **git 不继承 Windows 系统代理**，而 git 自己的 `http.proxy` 和 `HTTP(S)_PROXY` 环境变量都空 ⇒ 走真直连 ⇒ 21s 后 `Could not connect to server`。

**约定仍是「默认直连，一次不通立即转代理」**（老大 10:21 纠正），因此**不写全局 proxy 配置** —— 写了「默认直连」就名存实亡。要推时临时带：

```bash
git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 push origin <branch>
```

结果 `bbd99db..db30dc3` 一次推完（22 MiB / 129s，pre-push 门禁 83 条 TS 测试全绿），远程确认 `refs/heads/main = db30dc3`。教训已固化进 `AGENTS.md`「推送与远程」小节。

**另一个纠正**：我一度写「Clash Verge 平时就开着」，老大说「Clash 并没有开」。查进程发现 **GUI 关了但 `verge-mihomo` 内核 + `clash-verge-service` 都还常驻，7897 端口照样在听** —— 所以「GUI 关了」和「代理停了」是两码事，判断代理可用只看端口有没有人听。

**为什么这一刀不排刀序**：

t3-iter-3 排 12 刀长成 112 条，t3-iter-4 排 10 刀其中 5 刀早修完。两次同一个病根 —— **没掌握证据就先定计划**。所以本迭代改成实测驱动：问题从真实使用里冒，登记必带证据，登记前先回查老单状态行。详见 `plan.md` §三。

**起点**：需求从 **T-297** 起。移交清单四条（T-284 装机确认 / T-271 手测 / T-265 复核 / T-279 判不做）等实测认领。
