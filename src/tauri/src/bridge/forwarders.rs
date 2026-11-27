//! 通道名的编码方式与薄转发表（T-239 从 `bridge.rs` 拆出）。
//!
//! 这 200 行是**纯数据 + 两个枚举**，没有任何分支逻辑。留在 `dispatch` 旁边会把
//! 「分派怎么走」压到一屏半的表之后才看得见。
//!
//! ## 表 KEY 的坑
//!
//! KEY 一律**不带** `:msgpack` 后缀：`bridge_invoke` 先剥后缀再分派，带后缀的 key
//! 永远匹配不上 —— 曾因此让整张表失效、全靠兜底猜测（噪音刷屏）。

/// 线上的编码方式，由通道名后缀决定。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wire {
    Json,
    MessagePack,
}

/// 标量 payload 需要包一层再给 worker —— 照抄 electron 侧 handler 的写法。
#[derive(Clone, Copy)]
pub(crate) enum ParamShape {
    /// 原样作为 params
    AsIs,
    /// 标量包成 `{ <key>: payload }`
    Wrap(&'static str),
    /// **完全不包装**，payload 原样作为 params 发出去。
    ///
    /// 与 `AsIs` 的区别：`AsIs` 走 `call_worker_mp`，那里会把非 map 的标量兜底包成
    /// `{ value: ... }`；`Bare` 直接下发原始值（裸字符串、裸数组）。
    ///
    /// 为什么需要它（T-151）：`plugin-asset:*` 在 electron 侧由**主进程自己**用
    /// `readId(args)` 归一化，支持裸字符串；worker 侧 C# 的 `ReadId` 也支持裸字符串，
    /// 但两者之间隔着 `call_worker_mp` 的 `{ value }` 兜底 —— 裸字符串变成
    /// `{ value: "demo/logo.png" }`，C# 只认裸字符串 / `{ id }` / `{ assetId }`，
    /// 于是读到空串。表现是 `plugin-asset:verify` 返回 `id: ""`、`state: "unknown"`，
    /// **不抛错、不报错**，静默失效。
    Bare,
}

/// `src/main/ipc/worker-forward-handlers.ts` 的完整映射。
///
/// KEY 一律**不带** `:msgpack` 后缀：`bridge_invoke` 先剥后缀再分派，
/// 带后缀的 key 永远匹配不上 —— 曾因此让整张表失效、全靠兜底猜测（噪音刷屏）。
pub(crate) const THIN_FORWARDERS: &[(&str, &str, ParamShape)] = &[
    ("agent-history:read-by-tool-use-id", "db/sub-agent-read-by-tool-use-id", ParamShape::AsIs),
    ("agent-history:index", "db/sub-agent-index", ParamShape::AsIs),
    ("agent-history:read", "db/sub-agent-read-session", ParamShape::AsIs),
    ("agent-history:apply", "db/sub-agent-apply", ParamShape::AsIs),
    ("agent-history:replace", "db/sub-agent-replace", ParamShape::AsIs),
    ("db:messages:list-locator", "db/messages-list-locator", ParamShape::Wrap("sessionId")),
    ("db:goals:list", "db/goals-list", ParamShape::AsIs),
    ("db:goals:list-page", "db/goals-list-page", ParamShape::AsIs),
    ("db:goals:get", "db/goals-get", ParamShape::Wrap("sessionId")),
    ("db:goals:create", "db/goals-create", ParamShape::AsIs),
    ("db:goals:set", "db/goals-set", ParamShape::AsIs),
    ("db:goals:update", "db/goals-update", ParamShape::AsIs),
    ("db:goals:account", "db/goals-account", ParamShape::AsIs),
    ("agent:drain-sub-agent-notifications", "agent/drain-sub-agent-notifications", ParamShape::AsIs),
    ("sandbox:clear-elevation", "sandbox/clear-elevation", ParamShape::AsIs),
    ("db:goal-events:list", "db/goal-events-list", ParamShape::AsIs),
    ("db:goal-events:list-page", "db/goal-events-list-page", ParamShape::AsIs),
    ("db:goal-events:add", "db/goal-events-add", ParamShape::AsIs),
    ("db:goal-plan-tasks:list", "db/goal-plan-tasks-list", ParamShape::AsIs),
    ("goal:live", "goal/live", ParamShape::AsIs),
    ("db:tasks:list-by-session", "db/tasks-list-by-session", ParamShape::Wrap("sessionId")),
    ("db:tasks:get", "db/tasks-get", ParamShape::Wrap("id")),
    ("db:tasks:create", "db/tasks-create", ParamShape::AsIs),
    ("db:tasks:update", "db/tasks-update", ParamShape::AsIs),
    ("db:tasks:delete", "db/tasks-delete", ParamShape::Wrap("id")),
    ("db:tasks:delete-by-session", "db/tasks-delete-by-session", ParamShape::Wrap("sessionId")),
    ("db:goal-plans:list", "db/goal-plans-list", ParamShape::AsIs),
    ("db:goal-plans:get", "db/goal-plans-get", ParamShape::AsIs),
    ("db:goal-plans:update-status", "db/goal-plans-update-status", ParamShape::AsIs),
    ("db:goal-plans:update-retry", "db/goal-plans-update-retry", ParamShape::AsIs),
    ("db:goal-tasks:list", "db/goal-tasks-list", ParamShape::AsIs),
    ("db:goal-tasks:get", "db/goal-tasks-get", ParamShape::AsIs),
    ("db:goal-tasks:update-status", "db/goal-tasks-update-status", ParamShape::AsIs),
    ("db:goal-execution-runs:insert", "db/goal-execution-runs-insert", ParamShape::AsIs),
    ("db:goal-execution-runs:finish", "db/goal-execution-runs-finish", ParamShape::AsIs),
    ("db:goal-execution-runs:list", "db/goal-execution-runs-list", ParamShape::AsIs),
    ("goal:pause", "goal/pause", ParamShape::AsIs),
    ("goal:resume", "goal/resume", ParamShape::AsIs),
    ("goal:abort", "goal/abort", ParamShape::AsIs),
    ("goal:status", "goal/status", ParamShape::AsIs),
    ("goal:confirm", "goal/confirm", ParamShape::AsIs),
    ("shell:abort", "shell/abort", ParamShape::AsIs),
    // ── 插件资产（T-151）──
    //
    // 这 7 条此前全靠兜底猜，方法名猜对了、**参数全丢**：`call_worker_mp` 把裸字符串
    // 包成 `{ value }`，而 worker 侧 `PluginAssetModule.ReadId` 只认裸字符串 / `{ id }`
    // / `{ assetId }`。症状是 `verify` 返回 `id: ""`、`state: "unknown"`，不抛错。
    //
    // renderer 实际调用（`lib/plugins/plugin-assets.ts`）传的都是裸值：
    //   `invoke(PLUGIN_ASSET_VERIFY, id)`、`invoke(PLUGIN_ASSET_STATUS_OF, ids)`
    // ⇒ 必须用 `Bare`，不能用 `AsIs`。
    ("plugin-asset:catalog", "plugin-asset/catalog", ParamShape::Bare),
    ("plugin-asset:status", "plugin-asset/status", ParamShape::Bare),
    ("plugin-asset:status-of", "plugin-asset/status-of", ParamShape::Bare),
    ("plugin-asset:download", "plugin-asset/download", ParamShape::Bare),
    ("plugin-asset:cancel", "plugin-asset/cancel", ParamShape::Bare),
    ("plugin-asset:verify", "plugin-asset/verify", ParamShape::Bare),
    ("plugin-asset:remove", "plugin-asset/remove", ParamShape::Bare),
    // ── 以下此前靠 guess_worker_method 兜底猜中（实测全部可用），转正以消掉日志噪音。
    //    ⚠️ 其中 `fs:stat-path` 在 Electron 侧是**主进程本地实现**（fs.promises.stat），
    //    这里转发到 worker 是等价路径，功能可跑。`mcp:list` 当年也被写在这段里，
    //    但那是**错的** —— worker 零注册 `mcp/list`，已改成本地实现（T-076）。
    //    **教训**：写「实测全部可用」之前必须逐个核 worker 注册表，不能因为「看着有映射」就算过。
    //
    //    `input-draft:*` 已从中移除（T-012）：worker 侧**根本没有** `input-draft/*` 方法，
    //    那三条映射转发出去必然失败。改成壳的本地文件实现，见 `draft.rs`。
    ("skills:list", "skills/list", ParamShape::AsIs),
    // T-095：技能面板剩下六条。全部是纯透传（参数就是 `{ name }` / `{ name, content }`
    // / `{ name, enabled }` / `{ sourcePath }` 这些对象），照 Electron
    // `src/main/ipc/skill-handlers.ts:75-108` 逐条对齐。
    // **worker 注册表逐个核过**：`src/runtime/WishfulClaw.Agent/Modules/Skills/SkillModule.cs:27-33`
    // 确实注册了 `skills/read`、`skills/list-files`、`skills/delete`、
    // `skills/add-from-folder`、`skills/save`、`skills/set-enabled`。
    //
    // 没在这里补 `skills/ensure-builtins`：它需要 `bundledDirCandidates`，
    // 而仓库里没有内置技能源目录，旧实现那发同样是空操作 —— 详见 `skills.rs` 顶部注释。
    // 这条纪律来自本文件上面几次教训：映射写对了名字、worker 却没有那个方法，
    // 症状是「面板一片空白且不报错」。
    //
    // 三条**有 worker 实现但零调用方**的没加：`skills:load`、`skills:scan`、
    // `skills:cleanup-temp`。渲染层一次都没调过（`skills/scan` 只在主进程内部用），
    // 加了只是多三行没人走的死代码。
    ("skills:read", "skills/read", ParamShape::AsIs),
    ("skills:list-files", "skills/list-files", ParamShape::AsIs),
    ("skills:delete", "skills/delete", ParamShape::AsIs),
    ("skills:add-from-folder", "skills/add-from-folder", ParamShape::AsIs),
    ("skills:save", "skills/save", ParamShape::AsIs),
    ("skills:set-enabled", "skills/set-enabled", ParamShape::AsIs),
    // `mcp:list` 原来映射到 `mcp/list` —— worker 零注册，转发出去必失败。
    // 旧实现是**主进程本地读** `{dataDir}/mcp-servers.json`，改为壳本地实现（T-076）。
    ("extension:list", "extension/list", ParamShape::AsIs),
    // ── 扩展管理剩下四条（T-163）──
    //
    // 旧实现 `extension-handlers.ts` 这几条都是 `nativeExtensionRequest('extension/xxx')`
    // 的转发，而 `nativeExtensionRequest` 最终调 `getNativeWorker().request(...)`
    // —— **同一个 C# worker**，不是另起一个原生进程。
    // worker 侧在 `ExtensionModule.cs:25-29` 全部注册过，所以壳这边只差转发条目。
    //
    // 参数形状逐个对过渲染层的实际调用：
    //   `extension-store.ts:120`  → `{ sourcePath }`
    //   `extension-store.ts:138`  → `{ id, patch }`
    //   `extension-store.ts:155`  → **裸 id**
    //   `extension-tool-renderers.tsx:44` → `{ id, path }`
    // 只有 remove 是裸值 —— 用 `AsIs` 会把它包成 `{ value }`，而
    // `ExtensionManifestStore.Remove:140-143` 只认裸字符串或 `{ id }`，症状是
    // 「删除点了没反应」。
    //
    // **两处旧实现副作用刻意没跟**：`install-from-folder` 成功后旧实现还会
    // `reconcileExtensionSync(getMcpManager())`，`update` 启用时还会
    // `syncExtensionResources` 并把 `syncWarnings` 带回来。那个同步是**给 MCP
    // 运行时准备资源**的，而壳侧 MCP 运行时还没做（`mcp:connect` 那批仍未接）。
    // 换句话说现在同步出去也没人消费，等 MCP 运行时就位再补，别提前造一个
    // 半截状态出来。渲染层对 `syncWarnings` 缺失是容忍的（可选字段）。
    //
    // 也没注入 `bundledDirCandidates`：那是 `extension/list` 与 `skills/*` 用的
    // （`ExtensionStateStore.cs:212` / `SkillCatalog.cs:322`），这四条一个都不读。
    ("extension:install-from-folder", "extension/install-from-folder", ParamShape::AsIs),
    ("extension:update", "extension/update", ParamShape::AsIs),
    ("extension:remove", "extension/remove", ParamShape::Bare),
    ("extension:read-asset", "extension/read-asset", ParamShape::AsIs),
    // ── 扩展键值存储三条（T-236，2026-11-10）──
    //
    // 旧实现 `extension-handlers.ts:152-167` 是纯转发 `nativeExtensionRequest('extension/storage-*')`,
    // 而 `nativeExtensionRequest` 最终调的**就是本仓这个 C# worker**
    // （`ExtensionManifestStore.StorageGet/Set/Delete`，`ExtensionModule.cs` 已注册三条）。
    // 所以和上面四条一样，壳侧只差转发条目 —— 不是新功能，是漏接线。
    //
    // 参数形状 `{ extensionId, key, value? }`，worker 侧
    // `StorageGet:253-254` 读 `extensionId` + `key`，`StorageSet:277-278` 同形，
    // 走 `AsIs` 原样透传。
    //
    // 当前渲染层**零调用方**（只有 `channels.ts` 与路由表里的声明），补它是为了让
    // 旧实现对账归零、以及给以后插件用 `storage` API 留通路。零调用方不等于不该补：
    // 这三条 worker 侧代码是活的，壳缺一条就是一个真实的能力洞。
    ("extension:storage-get", "extension/storage-get", ParamShape::AsIs),
    ("extension:storage-set", "extension/storage-set", ParamShape::AsIs),
    ("extension:storage-delete", "extension/storage-delete", ParamShape::AsIs),
    // T-179：`plugin:sessions:list-all` —— 插件会话全量列表。
    //
    // 纯转发。worker 侧 `DbModule.cs:209` 注册了 `db/plugin-sessions-list-all`，
    // 旧实现 `channel-plugin-session-handlers.ts:64` 也是同一条链（`requestNativeDb`
    // 直接透传，无入参整形）。本仓壳此前零实现，落进兜底猜成
    // `plugin/sessions-list-all`，worker 不认识 ⇒ 一片空白且不报错。
    //
    // **渲染层当前零调用方**（`channels.ts:172` 只声明了常量）。补它的理由写进
    // `docs/plans/t3-iter-3/requirements/T-179.md`：这条通道属「插件会话」功能族，
    // 同族还有 `list` / `messages` / `create` / `clear` / `delete` / `rename` /
    // `find-by-chat` 共 7 条**本仓壳也全缺**。本轮只补这一条是因为需求单只登记了这一条；
    // 其余七条要补得先确认渲染层谁会调，不能凭「旧实现有」就照搬。
    ("plugin:sessions:list-all", "db/plugin-sessions-list-all", ParamShape::AsIs),
    // `session-follow-up:renderer-ready` 原来映射到 `session-follow-up/renderer-ready`
    // —— worker 零注册（真实方法是 `db/session-follow-ups-*`，差两层名字，
    // 渲染层还 `catch` 得很干净，失败完全不可见）。
    // 七条 `session-follow-up:*` 现已全部由 `follow_up.rs` 接管（T-088）。
    //
    // `fs:stat-path` 原来也在这张表里 —— 它**从来没走到过这里**：
    // `fs.rs:114` 的 `fs:stat-path => Ok(stat_path(args))` 排在 `THIN_FORWARDERS`
    // 之前的本地段，永远是前者先命中。这条映射是纯死代码，删掉以免误导
    // （"既然表里有，就一定有人在用"是错的）。见 `fs.rs` 头注释的功能约定。
    // `agent:changes:list-session` 原来映射到这里写的 `agent/changes-list-session`，
    // 那个方法 worker 压根没有（真实名是 `agent-changes/list-session-hydrated`）。
    // 四条 `agent:changes:*` 全部由 `agent_changes.rs` 接管（T-075）。
    // `agent-runtime:sync` 原来映射到 `agent-runtime/sync` —— worker 零注册。
    // 进一步核实：Electron 侧**也没有接收方**（旧实现 `src/main` 全树 `ipcMain.on`
    // 命中数为 0，本仓同理），它是 `MESSAGEPACK_SEND_CHANNELS` 里的 fire-and-forget，
    // 渲染层 `agent-runtime-sync.ts:67` 发出去之后就没人接。
    // 换句话说这条映射转发给 worker 只是在制造一个注定失败的 RPC 和一条噪音日志，
    // 删掉即可 —— 壳**不需要**为它补任何实现，不要当回归去救。
];
