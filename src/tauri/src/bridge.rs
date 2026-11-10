// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。四件互相独立的事挤在一起：① 薄转发表 `THIN_FORWARDERS`（173 行纯数据）；② `dispatch` 与 `local_channel` 的通道分派；③ settings / ai-provider 两组文件存储；④ MessagePack ⇄ JSON 值转换。
// 拆分方向：`bridge/forwarders.rs`（表 + 薄转发）、`bridge/dispatch.rs`（分派）、`bridge/settings_store.rs`、`bridge/provider_store.rs`、`bridge/value.rs`（值转换与 map_get/map_str）。
// 未拆原因：分派函数直接吃 `&AppState`，搬动要连带搬状态访问，需要先给 store/worker 依赖收窄成窄接口；本轮只做测试段抽取，不动生产逻辑。
//! 前端 `window.api` 到 C# worker 的分派桥。
//!
//! 前端一行不改，靠 `shim/api-shim.js` 注入出与 Electron preload 一致的形状；
//! 这里负责把每个 `invoke(channel, payload)` 落到正确的位置。
//!
//! ## 两种线格式（这一层最容易被忽略的地方）
//!
//! 渲染层的 `ipcClient.invoke()` 分两条路（见 `lib/ipc/messagepack-channel-routing.ts`）：
//!
//! - **MessagePack 二进制**：通道名加 `:msgpack` 后缀，参数是 `encodeMessagePackPayload(args)`
//!   产出的字节，返回值也必须是字节（调用方紧接着 `decodeMessagePackPayload`）。
//!   `app:is-development` / `settings:get` / `db:*` 全走这条。
//! - **普通 JSON**：通道名原样，参数是结构化克隆能过的普通对象。
//!
//! 所以 `bridge_invoke` 必须先看后缀决定怎么解、怎么回。把二进制当 JSON 传的话，
//! 参数会变成 `{0:...,1:...}` 这种垃圾，前端再解码 MessagePack 直接抛错 —— 表现就是
//! 「设置读不到 / 判定不出 dev / 一进界面就让初始化」。
//!
//! ## 分派顺序
//!
//! 1. `worker:request*` / `worker/ping` —— 前端自拼方法名的直通通道
//! 2. 壳自己实现的能力（窗口控制 / 环境判定 / settings / ai-provider / …）
//! 3. `THIN_FORWARDERS` 表里按 electron 侧 `worker-forward-handlers.ts` 的映射转发
//! 4. 兜底：按 worker 命名规律推断，失败就明确报错，便于逐个补

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine;
use rmpv::Value as MpValue;
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tauri::State;

use crate::worker::Worker;

pub struct AppState {
    pub worker: Arc<Worker>,
    /// dev 构建 —— 对应 Electron 的 `!app.isPackaged`。
    pub is_dev: bool,
    /// 项目级数据目录名（`.wishful-claw` / `.wishful-claw-dev`）。
    ///
    /// 渲染层拿到的是**注入进 shim 的** `__WISHFUL_PROJECT_DIR__`（`main.rs` 里
    /// `include_str!` 时替换），不是从这儿读的。保留字段是为了诊断时能直接看
    /// 「这个壳认为自己是哪个项目目录」，避免排查时到处翻环境变量。
    pub project_dir: String,
    /// 数据目录绝对路径（`%USERPROFILE%\.wishful-claw[-dev]`）。
    pub data_dir: PathBuf,
    /// worker 反向请求里「已经发给渲染端、还在等回执」的那些。
    /// 见 `reverse.rs` —— 渲染端回执要靠这张表找回 worker 原来的 id。
    pub reverse: crate::reverse::ReversePending,
    /// 最近一次内存采样。5 秒一采、5 分钟一落盘，面板读缓存而不是每次现采。
    /// 用 `Arc` 是因为采样循环 `start_monitor` 也要持有同一份 —— 各拿一份的话
    /// 面板永远读不到循环写进去的数。
    pub memory: Arc<crate::memory::Latest>,
    /// 文件监听表（`fs:watch-dir` / `fs:watch-file`）。
    /// 放在 AppState 里而不是 fs 模块的 static：监听是「壳级资源」，
    /// 生命周期必须跟应用一致，static 在测试里无法隔离。
    pub watchers: crate::fs::Watchers,
    /// 插件视图窗口注册表（T-084）。同样放 AppState：窗口是壳级资源，
    /// 而 `plugin-view:open` 判「已开着就提到前面」必须读到同一份表。
    /// `Arc` 是因为关窗回调（`'static`）也要持有它去摘条目。
    pub plugin_views: Arc<crate::plugin_view::PluginViews>,
    /// 内置浏览器 / 免费对话的原生子 WebView 注册表（T-102）。
    /// 与 `plugin_views` 的差别：那些是独立窗口，这些是**挂在主窗口里的子 WebView**，
    /// 由 JS 侧 `<webview>` polyfill 驱动位置与可见性。
    pub panes: crate::pane::Panes,
    /// 渠道运行时 sidecar 的懒启动槽（T-150）。
    ///
    /// 放槽不放实例：渠道是「配了才用」的功能，常驻一个 Node 进程就是白给
    /// 40–60 MB。第一次真需要运行时才 fork，见 `sidecar::Slot::ensure`。
    ///
    /// **是 `Arc<Slot>` 不是 `Slot`**（T-159）：反向请求的 sink 是同步 `Fn`，
    /// 而 `ensure` 要 `await`，只能 `spawn` 一个 task 去做 —— 那个 task 必须
    /// `'static`，拿不到 `State<'_, AppState>` 里的借用。`Slot` 内部是
    /// `tokio::sync::Mutex`，不是 `Clone`，所以只能在外面包一层 `Arc`。
    pub sidecar: Arc<crate::sidecar::Slot>,
    /// 剪贴板历史（T-174）。
    ///
    /// 放 `Arc` 是因为捕获线程（250 ms 轮询系统剪贴板）和定时落盘任务都要持有
    /// 同一份 —— 各拿一份的话，面板读到的和轮询写进去的不是同一个列表。
    ///
    /// 内部是 `Mutex`：面板每次显示只是读一遍整份列表，与写的持锁时长相当，
    /// 用 `RwLock` 省不下什么。
    pub clipboard: Arc<crate::clipboard_history::Store>,
    /// 主窗口快捷键配置（T-177，设置 → 快捷键 → **主窗口**）。
    ///
    /// 单独一份而不是塞进剪贴板那份：两个面板各存各的 JSON 文件，字段完全不同
    /// （那份有 `maxItems` / `maxDays`，这份有 `hideWindowOnLaunch`）。
    /// 合并成一个结构只会让两边都开始忽略自己不认识的字段。
    pub main_window: crate::main_window_config::Store,
    /// 快捷启动配置（T-175，设置 → 快捷键 → **快速搜索**）。
    ///
    /// 又要一份而不是塞进上面两个：这份有 `customApps` / `launchHistory` /
    /// Everything 路径四个槽位，与那两份字段完全不相交。
    pub launcher: crate::launcher::Store,
    /// 快捷启动的应用索引（T-175）。
    ///
    /// 放 AppState 而不是做成 `static`：索引带 5 分钟缓存与失效标记，
    /// 一份进程级实例就够，但放 `static` 会在单测里跨用例串味。
    pub launcher_index: crate::launcher::Index,
    /// 定时任务的调度状态（T-192）。
    ///
    /// 只存「已发出、还没等到 `cron:run-complete` 的 fireId」—— 用来确认回执
    /// 对应的是我们真发过的触发，防止渲染层拿旧 id 误删任务。
    /// 放 `Arc` 是因为后台 15 秒循环和 `cron:run-complete` 必须看同一张表：
    /// 各持一份的话，回执永远查不到，一次性任务就永远归档不掉。
    pub cron: Arc<crate::cron_scheduler::Scheduler>,
}

/// 线上的编码方式，由通道名后缀决定。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Wire {
    Json,
    MessagePack,
}

/// 标量 payload 需要包一层再给 worker —— 照抄 electron 侧 handler 的写法。
#[derive(Clone, Copy)]
enum ParamShape {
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
const THIN_FORWARDERS: &[(&str, &str, ParamShape)] = &[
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
    // 而仓库里没有内置技能源目录，主仓那发同样是空操作 —— 详见 `skills.rs` 顶部注释。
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
    // 主仓是**主进程本地读** `{dataDir}/mcp-servers.json`，改为壳本地实现（T-076）。
    ("extension:list", "extension/list", ParamShape::AsIs),
    // ── 扩展管理剩下四条（T-163）──
    //
    // 主仓 `extension-handlers.ts` 这几条都是 `nativeExtensionRequest('extension/xxx')`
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
    // **两处主仓副作用刻意没跟**：`install-from-folder` 成功后主仓还会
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
    // 主仓 `extension-handlers.ts:152-167` 是纯转发 `nativeExtensionRequest('extension/storage-*')`,
    // 而 `nativeExtensionRequest` 最终调的**就是本仓这个 C# worker**
    // （`ExtensionManifestStore.StorageGet/Set/Delete`，`ExtensionModule.cs` 已注册三条）。
    // 所以和上面四条一样，壳侧只差转发条目 —— 不是新功能，是漏接线。
    //
    // 参数形状 `{ extensionId, key, value? }`，worker 侧
    // `StorageGet:253-254` 读 `extensionId` + `key`，`StorageSet:277-278` 同形，
    // 走 `AsIs` 原样透传。
    //
    // 当前渲染层**零调用方**（只有 `channels.ts` 与路由表里的声明），补它是为了让
    // 主仓对账归零、以及给以后插件用 `storage` API 留通路。零调用方不等于不该补：
    // 这三条 worker 侧代码是活的，壳缺一条就是一个真实的能力洞。
    ("extension:storage-get", "extension/storage-get", ParamShape::AsIs),
    ("extension:storage-set", "extension/storage-set", ParamShape::AsIs),
    ("extension:storage-delete", "extension/storage-delete", ParamShape::AsIs),
    // T-179：`plugin:sessions:list-all` —— 插件会话全量列表。
    //
    // 纯转发。worker 侧 `DbModule.cs:209` 注册了 `db/plugin-sessions-list-all`，
    // 主仓 `channel-plugin-session-handlers.ts:64` 也是同一条链（`requestNativeDb`
    // 直接透传，无入参整形）。本仓壳此前零实现，落进兜底猜成
    // `plugin/sessions-list-all`，worker 不认识 ⇒ 一片空白且不报错。
    //
    // **渲染层当前零调用方**（`channels.ts:172` 只声明了常量）。补它的理由写进
    // `docs/plans/t3-iter-3/requirements/T-179.md`：这条通道属「插件会话」功能族，
    // 同族还有 `list` / `messages` / `create` / `clear` / `delete` / `rename` /
    // `find-by-chat` 共 7 条**本仓壳也全缺**。本轮只补这一条是因为需求单只登记了这一条；
    // 其余七条要补得先确认渲染层谁会调，不能凭「主仓有」就照搬。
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
    // 进一步核实：Electron 侧**也没有接收方**（主仓 `src/main` 全树 `ipcMain.on`
    // 命中数为 0，本仓同理），它是 `MESSAGEPACK_SEND_CHANNELS` 里的 fire-and-forget，
    // 渲染层 `agent-runtime-sync.ts:67` 发出去之后就没人接。
    // 换句话说这条映射转发给 worker 只是在制造一个注定失败的 RPC 和一条噪音日志，
    // 删掉即可 —— 壳**不需要**为它补任何实现，不要当回归去救。
];

/// 前端 → Rust 的唯一入口。
#[tauri::command]
pub async fn bridge_invoke(
    app: tauri::AppHandle,
    channel: String,
    payload: Option<JsonValue>,
    state: State<'_, AppState>,
) -> Result<JsonValue, String> {
    let wire = if channel.ends_with(":msgpack") {
        Wire::MessagePack
    } else {
        Wire::Json
    };
    let base = channel
        .strip_suffix(":msgpack")
        .unwrap_or(&channel)
        .to_string();

    let args = decode_args(payload.unwrap_or(JsonValue::Null))?;
    let outcome = dispatch(&app, &state, &base, args).await;

    match (wire, outcome) {
        (Wire::Json, Ok(value)) => Ok(mp_to_json(&value)),
        (Wire::Json, Err(err)) => Err(err),
        // Electron 侧出错时返回的也是「编码过的 { error }」，渲染端的解包逻辑才走得通
        (Wire::MessagePack, Ok(value)) => Ok(encode_mp(&value)),
        (Wire::MessagePack, Err(err)) => Ok(encode_mp(&error_value(err))),
    }
}

async fn dispatch(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: MpValue,
) -> Result<MpValue, String> {
    // ── 1. worker 直通 ──
    match channel {
        "worker/ping" => return call_worker(&state.worker, "worker/ping", json!({})).await,
        // T-135：**渲染进程内的状态广播，壳这里直接接住丢掉**。
        //
        // 它由 `agent-store/slices/session-slice.ts` 的 `setRunning` /
        // `setSessionStatus` 发出（经 `ipcClient.send`，走 MESSAGEPACK_SEND_CHANNELS），
        // 设计用途是「把一个窗口的状态同步给别处」。
        //
        // 但这条链路**在 Electron 侧就是死的**（已核实，不是推测）：
        //   - `src/main` 全树 `ipcMain.on(` 命中数 **0**，没有任何接收方；
        //   - 渲染层 `on(IPC.AGENT_RUNTIME_SYNC)` 订阅方 **0**（只有 emit 方）。
        // 也就是说它发出去之后谁也不接，是纯粹的空转。
        //
        // 在壳里不接的后果不是「功能缺失」，而是**每 7 秒刷两条 WARN**：
        // `未登记 channel` + `兜底猜错 agent-runtime:sync → agent-runtime/sync`。
        // 因为兜底会把它转发给 worker，而 worker 没有这个方法 —— 一次注定失败的
        // RPC，还会把 `unhandledChannels` 诊断计数顶起来，让真正没接的域被淹没。
        //
        // 所以这里显式接住、返回 null，**语义与 Electron 完全一致**（发了没人接）。
        // 不删渲染层那条：那样会和主仓分叉，将来同步主仓时又要合回去。
        "agent-runtime:sync" => return Ok(MpValue::Nil),
        // T-039：会话缓存驻留规模。诊断用，走显式映射而不是靠 guessing ——
        // 这条通道的用途就是「确认 static 字典有没有无限膨胀」，它自己不能是猜出来的。
        "worker/session-cache" => {
            return call_worker(&state.worker, "worker/session-cache", json!({})).await
        }
        // ── sidecar 诊断（T-150 步骤 1）──
        //
        // 三条通道，职责严格分开：
        //   `sidecar:status`  **只看不动**（不会因为有谁看一眼就 fork 进程）
        //   `sidecar:start`   显式拉起
        //   `sidecar:ping`    拉起后走一遍 `壳 → sidecar → worker` 全链，验证转发桥
        //
        // 分开的原因：合并成一条「status 顺手启动」会让懒启动名存实亡 ——
        // 界面上一刷新状态就常驻一个 Node 进程，白给 40–60 MB。
        "sidecar:status" => return Ok(json_to_mp(&state.sidecar.status_json().await)),
        "sidecar:start" => {
            return match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => Ok(json_to_mp(&json!({
                    "ok": true,
                    "pid": live.pid(),
                }))),
                Err(error) => Ok(json_to_mp(&json!({ "ok": false, "error": error }))),
            };
        }
        "sidecar:ping" => {
            let live = match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => live,
                Err(error) => {
                    return Ok(json_to_mp(&json!({ "ok": false, "error": error })));
                }
            };
            // 这一段是转发桥的**端到端证据**：ping 由 sidecar 应答（证明壳→sidecar 通），
            // worker-echo 由 sidecar 反过来请壳转给 worker（证明 sidecar→壳→worker 通）。
            let ping = live.invoke("sidecar/ping", MpValue::Map(vec![])).await;
            let echo = live
                .invoke(
                    "sidecar/worker-echo",
                    MpValue::Map(vec![(
                        MpValue::from("method"),
                        MpValue::from("worker/ping"),
                    )]),
                )
                .await;

            return Ok(json_to_mp(&json!({
                "ok": ping.is_ok() && echo.is_ok(),
                "pid": live.pid(),
                "ping": ping.map(|v| mp_to_json(&v)).map_err(|e| e),
                "workerEcho": echo.map(|v| mp_to_json(&v)).map_err(|e| e),
            })));
        }
        // `sidecar:channels` 是**真运行时**（`runtime.mjs`）才有的方法。
        // 拿它当判据，比看进程在不在准 —— 进程活着但跑的是骨架入口时，
        // 这里会明确回「未实现方法」，一眼看出加载的是哪一套。
        "sidecar:channels" => {
            let live = match state.sidecar.ensure(Arc::clone(&state.worker)).await {
                Ok(live) => live,
                Err(error) => {
                    return Ok(json_to_mp(&json!({ "ok": false, "error": error })));
                }
            };
            return match live.invoke("sidecar/channels", MpValue::Map(vec![])).await {
                Ok(value) => Ok(json_to_mp(&json!({ "ok": true, "channels": mp_to_json(&value) }))),
                Err(error) => Ok(json_to_mp(&json!({ "ok": false, "error": error }))),
            };
        }
        "worker:request" => {
            let method = map_str(&args, "method").ok_or("worker:request 缺 method")?;
            let params = map_get(&args, "params").cloned().unwrap_or_else(empty_map);
            return call_worker_mp(&state.worker, &method, params).await;
        }
        "worker:request:with-id" => {
            let method = map_str(&args, "method").ok_or("with-id 缺 method")?;
            let params = map_get(&args, "params").cloned().unwrap_or_else(empty_map);
            return call_worker_mp(&state.worker, &method, params).await;
        }
        "worker:request:cancel" => {
            let cancel_id = map_str(&args, "cancelId").unwrap_or_default();
            // worker 对 worker/cancel 不回包，这里直接返回已提交
            let _ = call_worker(&state.worker, "worker/cancel", json!({ "cancelId": cancel_id })).await;
            return Ok(json_to_mp(&json!({ "cancelled": true })));
        }
        // 渲染端反向请求的回执（`reverse.rs` 那条链的最后一跳）：
        // 前端 `renderer-tool-bridge.ts` 的 `sendRendererToolResponse` 发到这里。
        // channel 带 `:msgpack` 后缀，`bridge_invoke` 已剥掉 —— 这里匹配的是裸名。
        "sidecar:renderer-tool-response" => {
            return crate::reverse::complete(app, &args).map(|value| json_to_mp(&value));
        }
        _ => {}
    }

    // ── 2. 诊断：必须 await worker（托管堆只有 worker 自己知道），
    //       所以放在这里而不是 `local_channel`（那个是同步的）。 ──
    if channel == "diagnostics:memory" {
        let mut snapshot = state.memory.json_or_capture(&state.worker).await;
        // 顺带挂上「未登记 channel」统计：内存面板是唯一一个一直在看的诊断入口，
        // 把壳的健壮性指标放这儿，坏掉一块时不用翻日志就能看出是哪一域。
        let unhandled: Vec<serde_json::Value> = crate::log::unhandled_summary()
            .into_iter()
            .map(|(domain, count)| json!({ "domain": domain, "count": count }))
            .collect();
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("unhandledChannels".to_string(), json!(unhandled));
            // 活着的原生子 WebView 数（T-102）。泄漏排查要看得到它：
            // 每块面板都是一个独立 WebView2，只加不减就是内存曲线持续抬头的原因。
            object.insert("paneCount".to_string(), json!(state.panes.len()));
            // sidecar 状态（T-150）。**不触发启动** —— 诊断入口不能因为被看一眼
            // 就 fork 一个 Node 进程，那样「懒启动」就名存实亡了。
            object.insert("sidecar".to_string(), state.sidecar.status_json().await);
        }
        return Ok(json_to_mp(&snapshot));
    }

    // ── 3. 壳自己实现的能力 ──
    // 文件监听走单独入口：要 emit 事件，得拿 AppHandle，签名跟 local_channel 不同。
    if let Some(result) = crate::fs::handle_watch(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 文件读写 / glob / grep 等请求-响应型（T-006）。
    // 必须排在 local_channel 之前：`shell:openWithApp` 两处都想要，
    // 由 fs 模块统一收口，避免两个地方各写一份语义。
    if let Some(result) = crate::fs::handle(channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 目录 / 文件选择对话框（T-006）。会阻塞到用户选完，所以也不能放同步的 local_channel。
    if let Some(result) = crate::dialog::handle(app, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // Git（T-008）：32 个 channel 压到 5 个 worker 方法，必须 await，所以放在同步段之后。
    if let Some(result) = crate::git::handle(&state.worker, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 输入框草稿（T-012）：纯本地文件，**必须早于 THIN_FORWARDERS**。
    // 那三条 `input-draft*` 映射已经删了，但留这条注释防止有人再"顺手"加回去 ——
    // worker 侧没有 `input-draft/*` 方法，转发只会失败。
    if let Some(result) = crate::draft::handle(&state.data_dir, channel, &args) {
        return result;
    }
    // 定时任务（T-013 / T-192）：DB 半边在 `cron.rs`，调度器在 `cron_scheduler.rs`。
    // 必须在 THIN_FORWARDERS 之前 —— 否则 `cron:list` 会被猜成 `cron/list`（worker 无此方法）。
    if let Some(result) =
        crate::cron::handle(app, &state.worker, &state.cron, channel, &args).await
    {
        return result.map(|value| json_to_mp(&value));
    }
    // 会话跟进（T-088）：七条通道要在壳里做「写库 + claim + 推事件」三件事，
    // 不是纯透传 —— `renderer-ready` 还要立刻扫一轮。必须在 THIN_FORWARDERS 之前，
    // 否则会被兜底猜成 `session-follow-up/create`（worker 真实名是
    // `db/session-follow-ups-create`，差两层，必失败）。
    if let Some(result) = crate::follow_up::handle(app, &state.worker, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // Web fetch（T-010）：worker 有 `web/fetch`，但返回可能是**字符串化的 JSON**
    // （`web-fetch-handlers.ts:26` 的 `normalizeNativeResult`），必须在这里解开。
    if channel == "web:fetch" {
        let result = call_worker_mp(&state.worker, "web/fetch", args).await;
        return Ok(json_to_mp(&normalize_web_fetch(result)));
    }
    // 浏览器渲染抓取（T-096）：主仓开隐藏 BrowserWindow 载页再取 outerHTML，
    // 只服务 `renderMode: 'rendered'` 的两个引擎 —— 百度（`engines.ts:19-27`）
    // 与 GitHub（`:72-80`）。壳这边不起 webview，理由见 `fetch_rendered` 的注释。
    if channel == "web:fetch-rendered" {
        return Ok(json_to_mp(&fetch_rendered(&state.worker, &args).await));
    }
    // 通用 HTTP 转发（T-015）：oauth / copilot / workbuddy 四处登录相关调用全靠它。
    // worker 的 `web/fetch` 顶不上（GET-only、只认 urls 数组），必须壳自己出网。
    if let Some(result) = crate::http::handle(channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 远程图片抓取（T-208）：`http::handle` 的 body 走 `from_utf8_lossy`，图片字节
    // 会被替换成 U+FFFD，所以另起一条只做「抓字节 → base64」。必须在
    // THIN_FORWARDERS 之前 —— 否则 `image:fetch-base64` 会被猜成
    // `image/fetch-base64`，worker 没有这个方法。
    if let Some(result) = crate::image_fetch::handle(channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 插件管理里壳要动手的两条（T-068）：open-folder 要先问 worker 路径再开目录，
    // aggregate-info 要读 manifest 与同步状态。早于兜底 ——
    // 否则会被猜成 `extension/open-folder`、`extension/aggregate-info`，worker 都没有。
    if let Some(result) = crate::extension::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 生成图片落盘（T-068）：截图没给 targetPath 时由壳决定落点，
    // 必须落在会话沙箱内，否则 agent 读不回自己刚产出的文件。
    // 早于兜底 —— 否则会被猜成 `image/persist-generated`，worker 没这个方法。
    if let Some(result) = crate::image::handle(state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 剪贴板图片（T-074）：read 读本目录文件转 data URL，write 解码后写系统剪贴板。
    // 两条都**永远返回 Ok + { error }**，跟主仓一致 —— 抛 Err 会让 msgpack 线上的
    // `result?.error` 拿到 undefined，错误被彻底吞掉。
    // 早于兜底 —— 否则会被猜成 `clipboard/read-image`，worker 没这个方法，
    // 表现是剪贴板窗口图片全成占位图标、复制图片静默失败。
    if let Some(result) = crate::clipboard::handle(app, state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // MCP 服务器清单（T-076）：**壳本地读** `{dataDir}/mcp-servers.json`。
    // 主仓就是主进程直接读文件，不经 worker。早于兜底 —— 否则会猜成 `mcp/list`，
    // worker 零注册，表现是 MCP 面板永远「一个 server 都没配」，内置代码图谱也消失。
    if let Some(result) = crate::mcp::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // SSH（T-181）：整域转发给 sidecar —— 连接池与 SFTP 都在 Node `ssh2` 上。
    // 必须早于兜底 —— 否则会被猜成 `ssh/connection/list` 发给 worker，worker 零注册，
    // 表现是设置页 SSH 面板一片空白、新建连接保存不了，而且**不报错**。
    if let Some(result) = crate::ssh::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 终端（T-182）：整域转发给 sidecar —— `node-pty` 是 native 模块，只能在 Node 里跑。
    // 必须早于兜底 —— 否则会被猜成 `terminal/create` 发给 worker，worker 零注册，
    // 表现是终端 dock 打不开、或者打开了但输入没有任何回显，而且**不报错**。
    if let Some(result) = crate::terminal::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 文件变更集（T-075）：四条 `agent:changes:*`。前两条转发到 worker 的
    // `agent-changes/*`（真实方法名带横线，旧映射全错），后两条要**多步编排**
    // （先 get-hydrated 拿整棵，再逐个 rollback），不能走透传。
    // 早于兜底 —— 否则会被猜成 `agent/changes-diff-content` 之类，worker 全没有，
    // 表现是变更卡片 diff 打不开、「撤销这个文件 / 撤销整轮」点了没反应且不报错。
    if let Some(result) = crate::agent_changes::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 技能目录（T-068）：`skills:open-folder` 要**先 await worker 拿路径、再开文件夹**，
    // 所以不能放同步的 `local_channel`。必须早于兜底 —— 否则会被猜成
    // `skills/open-folder`，worker 没这个方法，表现是「点开文件夹没反应」。
    if let Some(result) = crate::skills::handle(state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 渠道配置层（T-153）：`plugin:list` / `add` / `update` / `remove` /
    // `settings-get` / `settings-set` / `list-providers`。
    // 这些只读写 worker 的 `plugins.json`，不需要渠道运行时，所以能在壳里做完。
    // 必须早于兜底 —— 否则会被猜成 `plugin/list`，worker 零注册，
    // 表现是整个渠道面板打不开（实测抛「channel 在壳侧没有实现」）。
    if let Some(result) = crate::channel::handle(app, &state.worker, &state.sidecar, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 插件视图窗口（T-084）：点侧边栏里插件声明的 views[] 要真开一个窗口。
    // 必须早于兜底 —— 否则会被猜成 `plugin/open`，worker 零注册，
    // 表现是点了毫无反应（渲染层 `result` 是 undefined，连 toast 都不弹）。
    if let Some(result) = crate::plugin_view::handle(app, state, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 应用更新（T-190）：查版本 / 下载 / 安装全交给 `tauri-plugin-updater`，
    // 壳侧只做快照翻译与进度节流（详见 `updater.rs` 头注释）。
    // 必须早于兜底 —— 否则 `update:status` 会被猜成 `update/status` 发给 worker，
    // 而 `use-app-updater.ts:68` 的 catch 会把这个错误静默吞掉。
    if let Some(result) = crate::updater::handle(app, channel, &args).await {
        return result.map(|value| json_to_mp(&value));
    }
    // 桌面控制（T-037 的正向入口）：`reverse.rs` 那条是 worker 反向请求，这里补渲染层
    // 直接 invoke 的那条。四条通道都登记在 `MESSAGEPACK_INVOKE_CHANNELS` 里
    //（`messagepack-channel-routing.ts:127-130`），是正经的 invoke 面 —— 不接的话会落到
    // 兜底猜成 `desktop/screenshot-capture`，worker 零注册，报 `Unsupported method`，
    // 看着像 worker 缺方法，实际是壳少一个分支。
    //
    // 必须 `spawn_blocking`：4K 全屏 `BitBlt` + PNG 编码几百毫秒，`type` 还能带上
    // 按键间隔，就地做完会把这条 IPC 的 async 执行器占住。
    if crate::desktop::is_desktop_method(channel) {
        let app = app.clone();
        let method = channel.to_string();
        let args = args.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            crate::desktop::handle_reverse(&app, &method, &args)
        })
        .await
        .map_err(|error| format!("桌面操作执行失败：{error}"))?;
        return Ok(json_to_mp(&result));
    }
    // 内置浏览器 / 免费对话的原生子 WebView（T-102）。必须早于兜底 ——
    // `pane:*` 在 worker 侧没有对应方法，兜底会猜成 `pane/create` 直接失败。
    // 也必须是**同步段**：`add_child` 自己要跑一次主线程往返，放在 async 里没有好处；
    // 它内部已经有同步等回执。
    if let Some(result) = crate::pane::handle(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    // 快捷启动（T-175）：`launcher:*` 共 21 条，壳本地全实现。
    // **必须早于兜底** —— 否则会被猜成 `launcher/get-config`，worker 零注册，
    // 渲染层把 `{error}` 当配置对象读，设置页空白且按快捷键无反应，日志无异常。
    // 也早于 `local_channel`：这里要读写 `state.launcher` / `state.launcher_index`，
    // 那两个字段只有本模块认识，塞进 `local_channel` 会让那个匹配臂继续变长。
    if let Some(result) = crate::launcher::handle(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }
    if let Some(result) = local_channel(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }

    // ── 4. 映射表 ──
    if let Some((_, method, shape)) = THIN_FORWARDERS.iter().find(|(ch, _, _)| *ch == channel) {
        return match shape {
            ParamShape::AsIs => call_worker_mp(&state.worker, method, args).await,
            ParamShape::Wrap(key) => {
                let params = MpValue::Map(vec![(MpValue::from(*key), args)]);
                call_worker_mp(&state.worker, method, params).await
            }
            // 不包装：直接下发原始 payload（裸字符串 / 裸数组）。
            // 不能走 `call_worker_mp` —— 它会把标量兜成 `{ value }`，正是 T-151 的坑。
            ParamShape::Bare => state.worker.request(method, args, None).await,
        };
    }

    // ── 5. 兜底：按 worker 命名规律推断 ──
    //
    // ⚠️ 这一层是**已知的债**。实测 365 个 channel 里只有少数能靠猜命中
    //    worker 的真实方法名（见 `docs/tauri-ipc-coverage.md`）。
    //
    // 行为从「静默假成功」收紧成「显式失败」，理由见下：worker 对不存在的方法
    // 回的是 `{ error: "Unsupported method: x/y" }`，**HTTP/管道层面是一次成功调用**。
    // 渲染层拿到一个对象、`catch` 不触发、`result.ok` 也不是 false —— 于是
    // `window.api.invoke('launcher:get-config')` 会「成功」返回一个 `{error}`，
    // 界面把它当成配置对象读，字段全是 undefined。用户看到的是点了没反应，
    // 日志里也没有异常。CDP 实测 14 条分母外通道里 11 条是这种形态。
    //
    // 现在把这种「猜错」转成 Err，让渲染层的 catch 能兜住、能 toast、能报日志。
    // 仍然**不**把未知 channel 一律判死 —— 只有 worker 明确说不认识这个方法才算失败，
    // 真正的业务错误（worker 回了别的 error）原样透传，不改语义。
    let guessed = guess_worker_method(channel);
    crate::log::log_unhandled_channel(channel, &guessed);
    match call_worker_mp(&state.worker, &guessed, args).await {
        Ok(value) => {
            if let Some(missing) = unsupported_worker_method(&value) {
                crate::log::log_from(
                    "bridge",
                    &format!("兜底猜错 {channel} → {guessed}：worker 不认识这个方法（{missing}）"),
                );
                Err(format!(
                    "channel `{channel}` 在壳侧没有实现（兜底猜成 `{guessed}`，worker 不认识）"
                ))
            } else {
                Ok(value)
            }
        }
        Err(error) => Err(error),
    }
}

/// worker 回 `{ error: "Unsupported method: x/y" }` 时取出那句话。
///
/// 判据收紧到前缀 `Unsupported method`：worker 的业务错误也是 `{error: "..."}`，
/// 那些必须原样透传，不能被这里误判成「通道不存在」。
fn unsupported_worker_method(value: &MpValue) -> Option<String> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    for (key, val) in entries {
        if key.as_str() != Some("error") {
            continue;
        }
        let text = val.as_str()?;
        if text.starts_with("Unsupported method") {
            return Some(text.to_string());
        }
        return None;
    }
    None
}

/// 由壳自己回答的 channel。返回 `None` 表示不归它管。
///
/// 每个实现都对应 `src/main/ipc/*.ts` 里的同名 handler，语义照抄，
/// 因为这些形状是渲染层直接消费的，改一点界面就崩。
fn local_channel(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    use tauri::Manager;

    let window = || app.get_webview_window("main").ok_or("主窗口不存在".to_string());

    let result: Result<JsonValue, String> = match channel {
        // ── 环境判定（`WorkspaceSidebar` 用它决定显示「Wishful Claw」还是「开发版」）──
        "app:is-development" => Ok(json!(state.is_dev)),
        "app:homedir" => Ok(json!(home_dir_string())),
        "app:global-memory-home" => Ok(json!(path_string(&state.data_dir))),
        // T-079：Kimi（Moonshot）OAuth 的设备指纹请求头靠它取值。
        // 之前没有本地实现，会落进 `guess_worker_method` 发给 worker（worker 无此方法），
        // 前端 catch 后只兜出 `{ platform }` —— `X-Msh-Device-Name` 变 `unknown`、
        // `X-Msh-Os-Version` 全空、`X-Msh-Device-Model` 退化成 `Windows 10 Unknown`。
        // 服务端不校验这些，所以「能登录」会把这条缺口永久藏起来。
        "app:system-info" => Ok(crate::sysinfo_channel::system_info()),

        // ── 渲染层设置持久化（Zustand persist 的落盘端）──
        "settings:get" | "config:get" => Ok(read_settings_key(&state.data_dir, args)),
        "settings:set" | "config:set" => write_settings(&state.data_dir, args),

        // ── 每日记忆整理的「设置已变更」通知（T-082）──
        //
        // 调用方是 `App.tsx:182` ← `notifyMemoryOrganizationSettingsChanged`，
        // 用户在设置页改了整理时间/开关时发一次。
        //
        // 主仓这里是「重算一次性定时器 + 日志打印」，真正的重算逻辑在
        // `memory-organization-scheduler.ts:171`。壳侧的调度器是 30 秒轮询、
        // **每轮都重读设置**，所以这里不需要重算任何东西 —— 但必须回 `{ ok: true }`
        // 并且**不能落进兜底**：猜成 `memory-organization/settings-changed`
        // 发给 worker 会失败，前端 `catch(() => {})` 把它静默吞掉。
        "memory-organization:settings-changed" => {
            let (settings, watermark) = crate::memory_organization::read_org_settings(&state.data_dir);
            crate::log::log_from(
                "memory-organization",
                &format!(
                    "设置已变更，下一轮轮询生效: enabled={} schedule={:?} nightlyMinute={} watermark={}",
                    settings.enabled, settings.schedule, settings.nightly_minute, watermark
                ),
            );
            Ok(json!({ "ok": true }))
        }

        // ── 服务商配置（拆分成 index.json + provider-*.json）──
        "ai-provider:get" => Ok(read_provider_store(&state.data_dir)),
        "ai-provider:set" => write_provider_store(&state.data_dir, args),

        // ── 登录 / 更新 / 通知这类「有界面消费，但壳侧暂时没有等价实现」的 ──
        // 返回结构性占位而不是报错：报错会在界面上弹一堆 toast，掩盖真正的问题。
        "agents:list" | "commands:list" | "prompts:list" => Ok(json!([])),
        "log:write" => Ok(json!(null)),
        "log:read" => Ok(json!("")),
        // ── 日志文件管理（设置 → 日志页，T-004）──
        // 语义照 `src/main/lib/logger.ts`。不实现的话会落进 `guess_worker_method`
        // 猜成 `log/list-files` 发给 worker —— worker 没这个方法，**报错但不弹窗**，
        // 表现就是「日志页一直空白」。
        "log:list-files" => Ok(json!(crate::log::list_log_files(&state.data_dir))),
        "log:read-file" => {
            let name = map_str(args, "name").unwrap_or_default();
            Ok(match crate::log::read_log_file(&state.data_dir, &name) {
                Some(value) => value,
                // 名字不合法 / 文件不在 ⇒ null（前端按「读不到」处理）
                None => JsonValue::Null,
            })
        }
        "log:cleanup" => {
            let days = map_get(args, "days")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            Ok(crate::log::cleanup_old_log_files(&state.data_dir, days))
        }
        // ── 桌面通知（T-069）──
        // 此前这里固定返回 `{success:true}`，界面以为弹出去了、实际什么都没发生。
        // 通知是窗口不在前台时唯一能把用户拉回来的通道，静默假成功比报错更恶劣。
        "notify:desktop" | "notification:show" => crate::notify::show_from_args(app, args),
        // ── 开机自启（T-070）──
        // 这两条不在权威分母（`MESSAGEPACK_INVOKE_CHANNELS`）里：`window.api.invoke`
        // 会给任意通道拼 `:msgpack`，不查表。所以审计一直看不见它们，
        // 设置页的开关从落地起就是坏的。见 `login_item.rs` 顶部。
        //
        // T-177：多传一个 `hideWindowOnLaunch` —— 注册表里存的是**一条写死的
        // 命令行**，`--hidden` 要不要带取决于当前配置。由这里从
        // `main_window_config` 读出来交给 `login_item`，两个模块不用互相依赖。
        "app:get-login-item-settings" | "app:set-login-item-settings" => {
            let hide_window = state.main_window.config().hide_window_on_launch;
            crate::login_item::handle(app, channel, args, hide_window)
                .unwrap_or_else(|| Err(channel.into()))
        }
        // ── 主窗口快捷键配置（T-177）──
        //
        // 这两条**不在权威分母**里，原因与 `app:*` 那两条相同：`window.api.invoke`
        // 给任意通道拼 `:msgpack` 后直接发，不查表。T-177 之前它们一直落进
        // `guess_worker_method` 被猜成 `main-window/get-config` 发给 worker，
        // worker 没有这个方法 ⇒ 设置 → 快捷键 → **主窗口**（面板默认 tab）全空白。
        //
        // `update` 的语义照主仓 `registerMainWindowHandlers`：合并 patch → 落盘 →
        // **按需重注册快捷键 / 重写自启项** → 返回整份配置 + `shortcutRegistered`。
        // 三件事缺一不可：
        //   - 只存不重注册 ⇒ 用户把键位从 A 改成 B，按 B 没反应、按 A 还能用；
        //   - 只存不重写自启项 ⇒ 注册表里那条命令行没变，改 `hideWindowOnLaunch`
        //     要等到下次开机才生效，而它恰恰只在下次开机才有意义。
        "main-window:get-config" => Ok(crate::main_window_config::config_to_json(
            &state.main_window.config(),
        )),
        "main-window:update-config" => {
            let patch = crate::bridge::mp_to_json(args);
            let next = state.main_window.update(&patch);
            let mut shortcut_registered = true;
            if patch.get("enabled").is_some() || patch.get("accelerators").is_some() {
                shortcut_registered = crate::shortcuts::apply(app).main_window_ok;
            }
            // 注册表是快照，不是对配置的引用 —— 改了必须重写，否则要等下次开机。
            // 判据用「patch 里有没有这个字段」（照主仓 `patch.hideWindowOnLaunch
            // !== undefined`），不是「值变没变」：用户把开关点成原值也是一次
            // 明确意图，顺手把条目修对没有坏处。
            if patch.get("hideWindowOnLaunch").is_some() {
                // `reconcile` 内部只对**已存在**的自启项重写：不能因为改了个
                // 隐藏开关就替用户创建他没要求的自启项。
                crate::login_item::reconcile(app, next.hide_window_on_launch);
            }
            let mut value = crate::main_window_config::config_to_json(&next);
            if let Some(object) = value.as_object_mut() {
                object.insert("shortcutRegistered".into(), json!(shortcut_registered));
            }
            Ok(value)
        }
        // `diagnostics:memory` 不在这里 —— 它要 await worker 且读缓存，
        // 放在 dispatch 的异步段（见 `crate::memory`）。返回全 0 的占位
        // 会让面板显示「一切正常」，比不实现更糟。
        "browser:emulation-status" => Ok(json!({
            "success": true,
            "status": { "reuseEnabled": false, "userAgent": "" }
        })),

        // ── 内置浏览器的两条设备/缓存操作（T-207）──
        //
        // 名字和参数形状都是渲染层原有的（`{ webContentsId, mode, custom }` /
        // `{ webContentsId }`），落地在 `pane.rs`。此前两条都没有实现，一路落到
        // `guess_worker_method` 兜底，猜成 `browser/set-device` 发给 worker ——
        // worker 不认识，渲染层拿到的是「壳侧没有实现」。表现：
        // 「清除浏览数据」按钮点了没反应；agent 工具 `browser-device-native`
        // 切设备永远失败。
        "browser:set-device" => crate::pane::set_device(state, args),
        "browser:clear-cache" => crate::pane::clear_cache(state, args),

        // ── 窗口控制（无边框窗口的必要配套）──
        // T-060v2：最小化就是最小化（任务栏图标保留）。T-060 初版的「最小化转隐藏」
        // 行为错误已回滚：隐藏会让任务栏图标消失，与兄弟定义的预期相反
        // ——「点缩小任务栏还在，只有点关闭才只有托盘」。
        "window:minimize" => window().map(|w| {
            let _ = w.minimize();
            json!(null)
        }),
        "window:maximize" => window().and_then(|w| {
            let maximized = w.is_maximized().map_err(|e| e.to_string())?;
            // T-060 顺手修 bug：已最大化时应还原（unmaximize），原实现写成
            // unminimize —— 点最大化按钮收不回来。
            let _ = if maximized { w.unmaximize() } else { w.maximize() };
            Ok(json!(null))
        }),
        "window:isMaximized" => window()
            .and_then(|w| w.is_maximized().map_err(|e| e.to_string()))
            .map(|maximized| json!(maximized)),
        "window:close" => window().map(|w| {
            let _ = w.close();
            json!(null)
        }),
        // 前端 `-webkit-app-region: drag` 在 WebView2 里无效，标题栏拖动由这里接管
        "window:start-drag" => window().map(|w| {
            let _ = w.start_dragging();
            json!(null)
        }),

        // ── 外部链接 / 本地文件交给系统（授权、官网、产物目录都走这三个）──
        // `workbuddy-signin.ts` 靠 `shell:openExternal` 拉起浏览器完成授权，
        // `BashArtifactsCard` 靠 `shell:openPath` 打开产物；壳侧没有等价实现时
        // 点击就是一路静默失败 —— 没有报错，也没有窗口。
        "shell:openExternal" => open_external(args),
        "shell:openPath" => open_path(args),
        "shell:showItemInFolder" => show_item_in_folder(args),

        _ => return None,
    };

    Some(result)
}

// ───────────────────────── shell：把活交给系统 ─────────────────────────

/// 允许离开应用的安全协议。
///
/// `file:` / `javascript:` 一律拦掉，避免一条构造出来的链接顺手拉起本地可执行文件。
///
/// `tel:` 是 2026-11-09 补的（T-201）：渲染层的 `EXTERNAL_APP_SCHEME_RE`
/// （`markdown-components.tsx:25`）判的就是 `mailto|tel` 两种，白名单里没有 `tel:`
/// 时，拨号链接会被这里拦下 —— 表现为「点了完全没反应」，和渲染层压根没接住没区别。
/// `tel:` 不携带可执行负载，交给 `url.dll,FileProtocolHandler` 是最坏情况弹一次
/// 「没有关联的应用」，不会拉起任何本地程序。
const ALLOWED_EXTERNAL_PROTOCOLS: &[&str] = &["http:", "https:", "mailto:", "tel:"];

/// 起一个不等的子进程，三个标准流全部不接（不接管、不阻塞、不留管道）。
fn spawn_detached(program: &str, args: &[&str]) -> Result<(), String> {
    use std::process::{Command, Stdio};
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法启动 {program}: {e}"))
}

/// 用系统默认程序打开一个 URL。
///
/// 走 `rundll32 url.dll,FileProtocolHandler` 而不是 `cmd /C start`：后者要过一遍
/// cmd 解析，OAuth 回调之类的 URL 里随便一个 `&` 就会被截断，而且拼命令字符串本身
/// 就是注入面。这里参数原样交给进程，前面再用协议白名单兜一层。
fn open_external(args: &MpValue) -> Result<JsonValue, String> {
    let url = match args {
        MpValue::String(value) => value.as_str().map(str::to_string),
        other => map_str(other, "url"),
    }
    .ok_or_else(|| "缺少 url 参数".to_string())?;

    open_external_str(&url)?;
    Ok(json!(null))
}

/// 协议白名单 + 拉起系统浏览器的本体。
///
/// 单独拆出来是因为 **T-067 的导航守卫也要走同一套判据**：`on_navigation` 拿到的是
/// `&tauri::Url` 而不是 MessagePack 值，但它拦下的外链归宿必须和 `shell:openExternal`
/// 完全一致 —— 两份各自维护的白名单，迟早一份加了 `mailto:` 另一份没加。
pub(crate) fn open_external_str(url: &str) -> Result<(), String> {
    if !is_allowed_external_url(url) {
        return Err(format!("已拦截非安全协议的外部链接: {url}"));
    }

    spawn_detached("rundll32", &["url.dll,FileProtocolHandler", url])
}

/// 白名单判定本身，**纯函数**。
///
/// 从 `open_external_str` 里抽出来只为可测：`open_external_str` 命中就 `spawn_detached`
/// 真拉起系统程序，单测里不能碰（T-202 刚在同一类坑里栽过 —— 测试不该制造真实副作用）。
pub(crate) fn is_allowed_external_url(url: &str) -> bool {
    let lowered = url.to_ascii_lowercase();
    ALLOWED_EXTERNAL_PROTOCOLS
        .iter()
        .any(|protocol| lowered.starts_with(protocol))
}

/// 用系统默认关联程序打开本地路径。
///
/// 与 electron 侧同语义：成功返回空串，失败返回错误文案 —— 渲染层拿这个字符串
/// 决定要不要弹 toast，所以路径不存在不能 `Err`。
/// 用系统默认程序打开一个本地路径。
///
/// 公开给 `fs.rs`（`shell:openWithApp`）复用 —— Electron 侧那两个 channel
/// 走的是同一个 `shell.openPath`（`misc-handlers.ts:139` 注释写得很直白：
/// 「appId ignored for now, uses OS default」）。
pub(crate) fn open_path_value(args: &MpValue) -> Result<JsonValue, String> {
    open_path(args)
}

fn open_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = map_str(args, "path").ok_or_else(|| "缺少 path 参数".to_string())?;
    if !Path::new(&path).exists() {
        return Ok(json!(format!("路径不存在: {path}")));
    }
    spawn_detached("rundll32", &["url.dll,FileProtocolHandler", path.as_str()])?;
    Ok(json!(""))
}

/// 在资源管理器里定位到某个文件。
fn show_item_in_folder(args: &MpValue) -> Result<JsonValue, String> {
    let path = map_str(args, "path").ok_or_else(|| "缺少 path 参数".to_string())?;
    // explorer 的 /select 只认反斜杠
    let select_arg = format!("/select,{}", path.replace('/', "\\"));
    spawn_detached("explorer", &[select_arg.as_str()])?;
    Ok(json!(null))
}

// ───────────────────────── settings / config 落盘 ─────────────────────────

const SETTINGS_DIRECTORY_NAME: &str = "settings";
const SETTINGS_FILE_NAME: &str = "general.json";

fn settings_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SETTINGS_DIRECTORY_NAME).join(SETTINGS_FILE_NAME)
}

/// 剥掉 UTF-8 BOM。
///
/// **这是 T-083 的根因，不是洁癖。** `serde_json` 不认 BOM，字节流以
/// `EF BB BF` 开头时 `from_str` 直接报 `expected value at line 1 column 1`。
/// 而 Windows 上一堆工具会“顺手”加上 BOM —— PowerShell 5.1 的
/// `Set-Content -Encoding UTF8`、记事本另存为 UTF-8、部分编辑器默认配置。
///
/// 2026-11-05 实测踩穿：我用 PowerShell 改了 `settings/general.json` 里一个字段，
/// 文件被加上 BOM → 壳解析失败 → 当成空表 → 下一次 `config:set` 把整份设置
/// （`wishfulclaw-settings` / `wishfulclaw-agent` / 水位线全在内）写成只剩 2 个键。
fn strip_bom(raw: &str) -> &str {
    raw.strip_prefix('\u{feff}').unwrap_or(raw)
}

/// `read_settings_map` 的结果。
///
/// 三种状态必须分开，**不能都塌成「空表」**（T-083 的教训）：
///
/// | 变体 | 含义 | 写回时该怎么做 |
/// |---|---|---|
/// | `Missing` | 文件不存在（首次启动） | 正常写新文件 |
/// | `Ok(map)` | 解析成功 | 正常合并写回 |
/// | `Corrupt` | 文件存在但解析失败 | **拒绝写回** —— 否则等于拿空表覆盖用户全部设置 |
pub enum SettingsRead {
    Missing,
    Ok(JsonMap<String, JsonValue>),
    Corrupt(String),
}

impl SettingsRead {
    /// 拿到表就返回，拿不到（缺失 / 损坏）都给空表。
    ///
    /// 只给**只读**调用方用（`settings:get` / 调度器读配置）。
    /// 写路径必须用 `into_map_for_write` —— 它会把 `Corrupt` 变成错误。
    pub fn map_or_empty(self) -> JsonMap<String, JsonValue> {
        match self {
            SettingsRead::Ok(map) => map,
            _ => JsonMap::new(),
        }
    }

    /// 写路径专用：损坏时返回错误，**绝不返回空表**。
    ///
    /// 拿空表去 `write_settings` 就是整份设置清零 —— 这正是 T-083 丢掉
    /// 5 个键里 3 个的机制。
    pub fn into_map_for_write(self) -> Result<JsonMap<String, JsonValue>, String> {
        match self {
            SettingsRead::Ok(map) => Ok(map),
            SettingsRead::Missing => Ok(JsonMap::new()),
            // ⚠️ 这里**必须**是 Err。改成 `Ok(JsonMap::new())` 就是 T-083 丢数据的
            // 机制本身：损坏文件被当成空表，随后一次 config:set 把整份设置写没。
            // 反向验证跑过：改回去 `corrupt_file_refuses_overwrite` 与
            // `config_set_refuses_to_touch_corrupt_file` 立刻变红。
            SettingsRead::Corrupt(why) => Err(format!(
                "设置文件解析失败，拒绝覆盖以免清空已有配置：{why}"
            )),
        }
    }
}

/// 读整个设置表（带状态）。
///
/// `pub` 是给 `memory_organization.rs` 用的（T-082）：记忆整理调度器要读渲染层
/// persist 的 `wishfulclaw-settings`，必须跟 `settings:get` 走**同一个文件解析器**，
/// 否则两处对 legacy 格式的处理会分叉，表现是「设置页能改、调度器读不到」。
pub fn read_settings(data_dir: &Path) -> SettingsRead {
    let raw = match std::fs::read_to_string(settings_path(data_dir)) {
        Ok(raw) => raw,
        // 文件不存在是正常状态（首次启动），其它 IO 错误按损坏处理 ——
        // 权限不足 / 被独占锁住时也不该拿空表去覆盖。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return SettingsRead::Missing,
        Err(e) => return SettingsRead::Corrupt(format!("读取失败: {e}")),
    };

    match serde_json::from_str::<JsonValue>(strip_bom(&raw)) {
        Ok(JsonValue::Object(map)) => {
            // legacy：整个文件就是单个 `{ state, version }`，按 Electron 侧的做法搬到默认键下
            if map.contains_key("state") && !map.keys().any(|k| k == "providers") {
                let mut wrapped = JsonMap::new();
                wrapped.insert("__legacy__".to_string(), JsonValue::Object(map));
                SettingsRead::Ok(wrapped)
            } else {
                SettingsRead::Ok(map)
            }
        }
        Ok(_) => SettingsRead::Corrupt("顶层不是 JSON 对象".to_string()),
        Err(e) => SettingsRead::Corrupt(e.to_string()),
    }
}

/// 读整个设置表，拿不到给空表。**只读用途**，写路径见 `read_settings`。
pub fn read_settings_map(data_dir: &Path) -> JsonMap<String, JsonValue> {
    read_settings(data_dir).map_or_empty()
}

fn write_settings_map(data_dir: &Path, map: &JsonMap<String, JsonValue>) -> Result<(), String> {
    let path = settings_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建设置目录失败: {e}"))?;
    }
    let text = serde_json::to_string_pretty(&JsonValue::Object(map.clone()))
        .map_err(|e| format!("序列化设置失败: {e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("写设置失败: {e}"))
}

/// `settings:get` / `config:get`：参数是键名字符串，返回该键对应的值（没有则 null）。
fn read_settings_key(data_dir: &Path, args: &MpValue) -> JsonValue {
    let key = args.as_str().map(|s| s.to_string());
    let map = read_settings_map(data_dir);
    match key {
        Some(key) => map.get(&key).cloned().unwrap_or(JsonValue::Null),
        // 老调用方不传键，要整张表
        None => {
            if map.is_empty() {
                JsonValue::Null
            } else {
                JsonValue::Object(map)
            }
        }
    }
}

/// `settings:set` / `config:set`：参数是 `{ key, value }`，value 为 null 即删除该键。
///
/// ⚠️ 读用 `read_settings().into_map_for_write()`，**不能用 `read_settings_map()`**：
/// 后者把「文件损坏」塌成空表，而下一步就是拿这张空表覆盖整个文件 ——
/// 用户的全部设置会在一次 `config:set` 里消失（T-083 实测丢过 3 个键）。
fn write_settings(data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let key = map_str(args, "key").ok_or("settings:set 缺 key")?;
    let value = map_get(args, "value").cloned().unwrap_or(MpValue::Nil);
    let mut map = read_settings(data_dir).into_map_for_write()?;
    if value.is_nil() {
        map.remove(&key);
    } else {
        map.insert(key, mp_to_json(&value));
    }
    if map.is_empty() {
        let path = settings_path(data_dir);
        let _ = std::fs::remove_file(path);
    } else {
        write_settings_map(data_dir, &map)?;
    }
    Ok(json!({ "success": true }))
}

// ───────────────────────── ai-provider 拆分存储 ─────────────────────────

const PROVIDER_DIRECTORY_NAME: &str = "ai-provider";
const PROVIDER_INDEX_FILE_NAME: &str = "index.json";
const PROVIDER_FILE_PREFIX: &str = "provider-";
const PROVIDER_FILE_SUFFIX: &str = ".json";
const PROVIDER_STORAGE_FORMAT_VERSION: u64 = 1;

/// `encodeURIComponent` 的等价实现：文件名要跟前端写的完全一致，否则读不到已有配置。
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte);
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn provider_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(PROVIDER_DIRECTORY_NAME)
}

fn provider_file(data_dir: &Path, provider_id: &str) -> PathBuf {
    provider_dir(data_dir).join(format!(
        "{PROVIDER_FILE_PREFIX}{}{PROVIDER_FILE_SUFFIX}",
        encode_uri_component(provider_id)
    ))
}

fn read_json_file(path: &Path) -> Option<JsonValue> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<JsonValue>(&raw).ok()
}

/// T-136：软删。把文件挪进 `ai-provider/.trash/<毫秒时间戳>/` 而不是物理删除。
///
/// 为什么必须这样：这个目录存的是用户的 API key，是全项目最难重建的数据。
/// 2026-11-07 一次误调用用 `remove_dir_all` 把 11 个 provider（5 个带 key）删光，
/// 不进回收站、无法恢复。删除动作必须有中间态。
///
/// 返回被移动到的路径；源文件不存在时返回 None。
fn soft_delete_provider_file(data_dir: &Path, path: &Path, stamp: u128) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?.to_string();
    let trash_dir = provider_dir(data_dir).join(".trash").join(stamp.to_string());
    std::fs::create_dir_all(&trash_dir).ok()?;
    let target = trash_dir.join(&name);
    std::fs::rename(path, &target).ok()?;
    Some(target)
}

/// 单个服务商文件里必须有 string 类型的 `id`，否则视为脏数据（同 Electron 侧 normalizeProvider）。
fn read_provider_file(path: &Path, expected_id: Option<&str>) -> Option<JsonValue> {
    let value = read_json_file(path)?;
    let JsonValue::Object(map) = &value else {
        return None;
    };
    let id = map.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    if let Some(expected) = expected_id {
        if expected != id {
            return None;
        }
    }
    Some(value)
}

/// 读不到任何服务商时返回 null —— 渲染层靠这个判断「还没配过」。
///
/// `pub(crate)` 是给 `image_generate.rs` 用的：生图要按同一份 provider store
/// 解析端点（当前对话的服务商优先），两边读同一份数据才不会出现
/// 「设置里配了、生图说没有」。
pub(crate) fn read_provider_store(data_dir: &Path) -> JsonValue {
    let dir = provider_dir(data_dir);

    if let Some(JsonValue::Object(index)) = read_json_file(&dir.join(PROVIDER_INDEX_FILE_NAME)) {
        let mut providers = Vec::new();
        if let Some(JsonValue::Array(ids)) = index.get("providerIds") {
            for id in ids.iter().filter_map(|v| v.as_str()) {
                if let Some(provider) = read_provider_file(&provider_file(data_dir, id), Some(id)) {
                    providers.push(provider);
                }
            }
        }
        let mut state = match index.get("state") {
            Some(JsonValue::Object(map)) => map.clone(),
            _ => JsonMap::new(),
        };
        state.insert("providers".to_string(), JsonValue::Array(providers));
        return json!({
            "state": JsonValue::Object(state),
            "version": index.get("version").cloned().unwrap_or(json!(0))
        });
    }

    // 没有 index 就扫目录兜底（前端曾直接写过 provider-*.json）
    let mut providers = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| {
                        name.starts_with(PROVIDER_FILE_PREFIX) && name.ends_with(PROVIDER_FILE_SUFFIX)
                    })
                    .unwrap_or(false)
            })
            .collect();
        paths.sort();
        for path in paths {
            if let Some(provider) = read_provider_file(&path, None) {
                providers.push(provider);
            }
        }
    }

    if providers.is_empty() {
        return JsonValue::Null;
    }
    json!({ "state": { "providers": providers }, "version": 0 })
}

fn write_provider_store(data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let value = map_get(args, "value").cloned().unwrap_or(MpValue::Nil);

    // T-136：清空改成软删，并且把「清空」和「参数缺失」彻底分开。
    //
    // 踩过的坑（2026-11-07）：原来的判据是 `value.is_nil()` 就 remove_dir_all。
    // 但渲染层正常写入是 `{ key, value }`，`value === undefined` 只在 removeItem 时出现；
    // 而任何**不带 value 字段**的调用（参数形状不对、上游漏传、探针写错）同样落成 Nil，
    // 结果一次误调就把整个目录连同用户的 API key 物理删光，回收站里都没有。
    // 这个目录里存的是项目里最难重建的数据，删除动作不能没有中间态。
    if value.is_nil() {
        return Err("missing provider store payload: value is required".into());
    }

    let value = mp_to_json(&value);
    let JsonValue::Object(persisted) = &value else {
        return Err("Invalid provider store payload".into());
    };
    let Some(JsonValue::Object(state)) = persisted.get("state") else {
        return Err("Invalid provider store payload".into());
    };

    // providers 拆成独立文件，其余字段进 index.json
    let mut metadata = state.clone();
    let providers = match metadata.remove("providers") {
        Some(JsonValue::Array(items)) => items,
        _ => Vec::new(),
    };

    let dir = provider_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建服务商目录失败: {e}"))?;

    let mut ids = Vec::new();
    let mut expected = Vec::new();
    for provider in providers {
        let JsonValue::Object(map) = &provider else {
            continue;
        };
        let Some(id) = map.get("id").and_then(|v| v.as_str()).map(|s| s.trim().to_string()) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let path = provider_file(data_dir, &id);
        let text = serde_json::to_string_pretty(&provider)
            .map_err(|e| format!("序列化服务商失败: {e}"))?;
        std::fs::write(&path, text).map_err(|e| format!("写服务商失败: {e}"))?;
        expected.push(path);
        ids.push(JsonValue::String(id));
    }

    let index = json!({
        "formatVersion": PROVIDER_STORAGE_FORMAT_VERSION,
        "providerIds": ids,
        "state": JsonValue::Object(metadata),
        "version": persisted.get("version").cloned().unwrap_or(json!(0))
    });
    let text = serde_json::to_string_pretty(&index).map_err(|e| format!("序列化索引失败: {e}"))?;
    std::fs::write(dir.join(PROVIDER_INDEX_FILE_NAME), text)
        .map_err(|e| format!("写索引失败: {e}"))?;

    // 清掉不再是权威来源的孤儿文件。
    //
    // T-136：这里原来是 `std::fs::remove_file(path)` 且用 `let _ =` 吞掉错误 ——
    // 只要某个 provider 因为 id 字段缺失 / 类型不对没能进 `expected`，就会被顺手物理删掉，
    // 连报错都没有。改成软删，理由同上。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut trashed = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.filter_map(|entry| entry.ok()) {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let is_provider_file =
                name.starts_with(PROVIDER_FILE_PREFIX) && name.ends_with(PROVIDER_FILE_SUFFIX);
            if is_provider_file && !expected.contains(&path) {
                if let Some(target) = soft_delete_provider_file(data_dir, &path, stamp) {
                    trashed.push(path_string(&target));
                }
            }
        }
    }

    // T-136：写操作必须留痕。原来清空/删孤儿都不打日志，出事连时间点都查不出来。
    crate::log::log_from(
        "provider-store",
        &format!(
            "write dir={} kept={} trashed={}",
            path_string(&dir),
            ids.len(),
            trashed.len()
        ),
    );

    Ok(json!({ "success": true, "kept": ids.len(), "trashed": trashed }))
}

// ───────────────────────── worker 转发 ─────────────────────────

/// `web:fetch` 的结果归一化。
///
/// worker 有时返回**字符串化的 JSON**（历史原因，见 `web-fetch-handlers.ts:26`），
/// 有时返回真正的对象。渲染层读的是对象，所以这里统一：字符串能 parse 就 parse，
/// parse 不了当成 `{error: <原文>}` —— 与 Electron 的 `normalizeNativeResult` 一致。
///
/// 失败（worker 报错）也走 `{error}`，而不是抛给渲染层：
/// 调用方（浏览器搜索工具）靠 `result.error` 判断，抛异常会让它整条搜索挂掉。
fn normalize_web_fetch(result: Result<MpValue, String>) -> JsonValue {
    match result {
        Ok(value) => {
            let json_value = mp_to_json(&value);
            match json_value {
                JsonValue::String(text) => {
                    serde_json::from_str(&text).unwrap_or_else(|_| json!({ "error": text }))
                }
                other => other,
            }
        }
        Err(err) => json!({ "error": err }),
    }
}

/// `web:fetch-rendered` 的实现（T-096）。永远返回 `{ content }` 或 `{ error }`，
/// 形状对齐主仓 `fetchRenderedPage`（`web-fetch-handlers.ts:96-108`）—— 调用方
/// `search.ts:25-33` 只认这两个字段。
///
/// ## 为什么不起一个隐藏 webview
///
/// 2026-11-06 实测：两家 `rendered` 引擎的搜索结果页**都是服务端直出**。
/// 用 Chrome UA + `Accept-Language: zh-CN` 直接取 HTML，百度有 98 个 `c-container`、
/// 有 20 个 `class="result`，GitHub 21 个结果块，两家都没有验证页 / 挑战页。
/// 而 worker 的 `web/fetch` 出网时本来就是「桌面 Chrome UA + zh-CN」
/// （`search.ts:35-37` 的注释也是按这个写的），拿到的就是同一份 DOM。
///
/// 反过来，起 webview 要把 JS 结果拿回来，只能走 WebView2 的
/// `ExecuteScriptAsync` 回调 —— 为一条「跑不跑 JS 结果都一样」的通道，
/// 换一份 COM 手柄 + 线程编组 + 一个常驻 guest 进程，代价远超收益
/// （内存那条主线也不答应多挂常驻 webview）。所以这里转 worker。
///
/// ## 已知差异
///
/// **不执行页面 JS。** 哪天真出现「纯 JS 才出内容」的引擎，这条要重做；
/// 别在别的模块偷偷假设它跑过 JS。
async fn fetch_rendered(worker: &Arc<Worker>, args: &MpValue) -> JsonValue {
    let url = map_str(args, "url").unwrap_or_default();
    // 主仓在这里拒绝 `file://` / `javascript:` / 自定义 scheme
    // （`web-fetch-handlers.ts:42-52`）。壳必须同样拒绝 —— 这条 URL 会被直接取出网。
    if !is_renderable_http_url(&url) {
        return json!({ "error": "Only http(s) URLs can be fetched" });
    }
    let payload = json!({ "url": url.trim(), "format": "html" });
    let fetched = normalize_web_fetch(call_worker_mp(worker, "web/fetch", json_to_mp(&payload)).await);
    if let Some(err) = fetched.get("error").and_then(|v| v.as_str()) {
        return json!({ "error": err });
    }
    // worker 回 `{ results: [{ content }] }`，这里摊平成 `{ content }`。
    let Some(first) = fetched
        .get("results")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
    else {
        return json!({ "error": "worker 未返回结果" });
    };
    if let Some(err) = first.get("error").and_then(|v| v.as_str()) {
        return json!({ "error": err });
    }
    match first.get("content").and_then(|v| v.as_str()) {
        Some(html) => json!({ "content": html }),
        None => json!({ "error": "worker 未返回 content" }),
    }
}

/// 只放行 http/https，且必须带主机名。与主仓 `isRenderableHttpUrl` 等价
/// （`web-fetch-handlers.ts:44-52`，那个版本用 `new URL()` 解析，这里不引 url crate）。
fn is_renderable_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.split_whitespace().count() != 1 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = match lower.strip_prefix("https://") {
        Some(rest) => rest,
        None => match lower.strip_prefix("http://") {
            Some(rest) => rest,
            None => return false,
        },
    };
    // 至少要有个主机名字符，`http://` 这种不算。
    rest.chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
}

fn guess_worker_method(channel: &str) -> String {    let base = channel.strip_suffix(":msgpack").unwrap_or(channel);
    let parts: Vec<&str> = base.split(':').collect();

    match parts.as_slice() {
        // db:实体:动作[:更多] → db/实体-动作-…
        ["db", rest @ ..] if rest.len() >= 2 => {
            let (last, head) = rest.split_last().expect("非空");
            let mut joined = head.join("-");
            joined.push('-');
            joined.push_str(last);
            format!("db/{joined}")
        }
        // 域:动作 → 域/动作
        [domain, rest @ ..] if !rest.is_empty() => format!("{}/{}", domain, rest.join("-")),
        [single] => (*single).to_string(),
        _ => base.replace(':', "/"),
    }
}

async fn call_worker(worker: &Worker, method: &str, params: JsonValue) -> Result<MpValue, String> {
    call_worker_mp(worker, method, json_to_mp(&params)).await
}

/// 给其他模块（`git.rs`）用的 worker 调用入口。
///
/// 为什么要开这个口子：`git.rs` 需要在调用前后**加工**结果（拼 `okMutation`
/// 形状、裁剪字段），不能走 `THIN_FORWARDERS` 那种「原样透传」。
/// 直接把 `call_worker_mp` 暴露出去比在每个模块里各写一份 `Worker::request`
/// 更安全 —— 参数编码/错误包装只有一处。
pub(crate) async fn call_worker_public(
    worker: &Worker,
    method: &str,
    params: MpValue,
) -> Result<MpValue, String> {
    call_worker_mp(worker, method, params).await
}

async fn call_worker_mp(worker: &Worker, method: &str, params: MpValue) -> Result<MpValue, String> {
    let params = match params {
        MpValue::Map(_) => params,
        // worker 侧按对象取参数，标量统一兜一层
        other => MpValue::Map(vec![(MpValue::from("value"), other)]),
    };
    worker.request(method, params, None).await
}

// ───────────────────────── 小工具 ─────────────────────────

fn empty_map() -> MpValue {
    MpValue::Map(vec![])
}

pub(crate) fn map_get<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

pub(crate) fn map_str(value: &MpValue, key: &str) -> Option<String> {
    map_get(value, key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn error_value(err: String) -> MpValue {
    MpValue::Map(vec![(MpValue::from("error"), MpValue::from(err))])
}

fn home_dir_string() -> String {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default()
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

// ───────────────────────── JSON ↔ MessagePack ─────────────────────────

/// 解前端送来的参数：`{ __mpBin }` 就是 MessagePack 字节，其余按 JSON 处理。
fn decode_args(payload: JsonValue) -> Result<MpValue, String> {
    if let JsonValue::Object(map) = &payload {
        if let Some(JsonValue::String(encoded)) = map.get("__mpBin") {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| format!("MessagePack base64 解码失败: {e}"))?;
            return rmpv::decode::read_value(&mut bytes.as_slice())
                .map_err(|e| format!("MessagePack 解码失败: {e}"));
        }
    }
    Ok(json_to_mp(&payload))
}

fn encode_mp(value: &MpValue) -> JsonValue {
    let mut buf = Vec::new();
    if rmpv::encode::write_value(&mut buf, value).is_err() {
        return json!({ "__mpBin": "" });
    }
    json!({ "__mpBin": base64::engine::general_purpose::STANDARD.encode(buf) })
}

pub fn json_to_mp(value: &JsonValue) -> MpValue {
    match value {
        JsonValue::Null => MpValue::Nil,
        JsonValue::Bool(b) => MpValue::Boolean(*b),
        JsonValue::Number(n) => {
            if let Some(u) = n.as_u64() {
                MpValue::from(u)
            } else if let Some(i) = n.as_i64() {
                MpValue::from(i)
            } else {
                MpValue::from(n.as_f64().unwrap_or(0.0))
            }
        }
        JsonValue::String(s) => MpValue::from(s.as_str()),
        JsonValue::Array(items) => MpValue::Array(items.iter().map(json_to_mp).collect()),
        JsonValue::Object(map) => MpValue::Map(
            map.iter()
                .map(|(k, v)| (MpValue::from(k.as_str()), json_to_mp(v)))
                .collect(),
        ),
    }
}

pub fn mp_to_json(value: &MpValue) -> JsonValue {
    match value {
        MpValue::Nil => JsonValue::Null,
        MpValue::Boolean(b) => json!(b),
        MpValue::Integer(i) => {
            if let Some(u) = i.as_u64() {
                json!(u)
            } else if let Some(n) = i.as_i64() {
                json!(n)
            } else {
                JsonValue::Null
            }
        }
        MpValue::F32(f) => json!(f),
        MpValue::F64(f) => json!(f),
        MpValue::String(s) => json!(s.as_str().unwrap_or_default()),
        // 二进制跨 JSON IPC 只能走 base64，shim 侧按 `__mpBin` 标记还原成 Uint8Array
        MpValue::Binary(bytes) => {
            json!({
                "__mpBin": base64::engine::general_purpose::STANDARD.encode(bytes)
            })
        }
        MpValue::Array(items) => JsonValue::Array(items.iter().map(mp_to_json).collect()),
        MpValue::Map(entries) => {
            let mut out = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                let key = match k {
                    MpValue::String(s) => s.as_str().unwrap_or_default().to_string(),
                    other => format!("{other}"),
                };
                out.insert(key, mp_to_json(v));
            }
            JsonValue::Object(out)
        }
        _ => JsonValue::Null,
    }
}

#[cfg(test)]
mod tests;
