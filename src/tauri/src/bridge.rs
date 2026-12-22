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
//!
//! 具体链路见 `bridge/dispatch.rs` —— 那个文件按上面四段顺序写，顺序即契约。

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

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value as JsonValue;
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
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
    /// 「剪贴板面板打开前，前台是哪个窗口」（T-333）。
    ///
    /// 旧实现叫 `previousForegroundWindow` / `previousFocusWindow`，靠 Electron 的
    /// `getForegroundWindow()` 拿。壳侧没有那套东西，所以自己在**显示面板之前**
    /// `GetForegroundWindow()` 存一份。
    ///
    /// 为什么必须在显示前存：面板一旦 `show()` + `set_focus()`，前台就是我们自己了，
    /// 那时候再问「之前的窗口是谁」只能得到 Wishful Claw。
    ///
    /// 存的是裸句柄（`isize`）。**不能跨很久用** —— 窗口关掉后句柄会被系统回收复用，
    /// 所以用之前必须 `IsWindow` 再验一次（见 `clipboard.rs::paste_to_previous_window`）。
    pub clipboard_prev_window: Arc<std::sync::atomic::AtomicIsize>,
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

mod dispatch;
mod external;
mod forwarders;
mod local_channel;
mod provider_store;
mod settings_store;
mod value;
mod worker_call;

// 测试用 `use super::*`，所以搬走的符号要从这里再导出一次；
// 生产代码走的也是这条路径（dispatch 里调 read_settings / write_settings）。
use dispatch::dispatch;
use forwarders::Wire;

pub use value::{json_to_mp, mp_to_json};
pub(crate) use external::open_external_str;
pub(crate) use external::open_path_value;
pub(crate) use provider_store::read_provider_store;
// T-356：签到调度器要按 provider id 定位单个文件并只 patch `oauth`，
// 不能走 `write_provider_store`（那是整库重写，会跟渲染层抢写）。
// 这两个函数只在 `provider_store` 内部按需使用，不经 `bridge` 再导出 —— 早先那条
// `pub(crate) use` 已无消费方，留着只会带一条 unused import 告警。
pub(crate) use settings_store::read_settings_map;
pub(crate) use value::{map_get, map_str};
pub(crate) use worker_call::call_worker_public;
use value::{decode_args, encode_mp, error_value};

// 只被 `tests.rs` 的 `use super::*` 消费，生产代码走各自模块内部路径。
#[cfg(test)]
pub(crate) use dispatch::unsupported_worker_method;
#[cfg(test)]
pub(crate) use external::is_allowed_external_url;
#[cfg(test)]
pub(crate) use forwarders::THIN_FORWARDERS;
#[cfg(test)]
pub(crate) use settings_store::{read_settings, strip_bom, write_settings, SettingsRead};
#[cfg(test)]
pub(crate) use worker_call::is_renderable_http_url;
#[cfg(test)]
use rmpv::Value as MpValue;
#[cfg(test)]
use std::path::Path;

/// T-670：`bridge_invoke` 的隐藏入参 —— 发起这次 IPC 的那一帧带来的 `Origin` 头。
///
/// 为什么不直接收 `tauri::ipc::Request<'_>`：Tauri 2.12 的 `Request` 只有 `body()` /
/// `headers()`（读不到发件页 URL）；而且 async command 的 future 必须 `'static`，
/// 借来的 `Request` 进不了 `respond_async_serialized`。在 `CommandArg` 的同步阶段
/// 把头拷成自有字节，就能交给 async 主体按 [`crate::app_protocol::sender_allowed`] 判定。
pub struct InvokeOrigin(Option<Vec<u8>>);

impl<'de, R: tauri::Runtime> CommandArg<'de, R> for InvokeOrigin {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let origin = command
            .message
            .headers()
            .get(tauri::http::header::ORIGIN)
            .map(|value| value.as_bytes().to_vec());
        Ok(Self(origin))
    }
}

/// 前端 → Rust 的唯一入口。
///
/// `webview` 是 Tauri 注入的**调用者**（T-576）。不接它也能跑，但窗口控制那组通道
/// （`window:minimize` / `maximize` / `close` / `isMaximized` / `start-drag`）就只能
/// 一律打在 `main` 上 —— 免费对话独立窗口一旦去掉系统标题栏、改自绘按钮，点最小化
/// 会去缩主窗，那扇窗自己纹丝不动。
///
/// `sender` 是 T-670 的来源边界：只认我方页面 origin（`wishful.localhost`），
/// 缺 `Origin` 也拒；非我方页面的 invoke 在进 `dispatch` 之前就停下。
#[tauri::command]
pub async fn bridge_invoke(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    channel: String,
    payload: Option<JsonValue>,
    state: State<'_, AppState>,
    sender: InvokeOrigin,
) -> Result<JsonValue, String> {
    // 调用者窗口 label。主窗是 `main`，免费对话是 `free-chat`。
    //
    // 取 `label()` 而不是判断「是不是主窗」：以后再加独立窗口不用回来改这里。
    // 拿不到（理论不会）就退回 `main`，窗口控制仍有去处，不会变成点了没反应。
    let caller_window = webview.label().to_string();
    let wire = if channel.ends_with(":msgpack") {
        Wire::MessagePack
    } else {
        Wire::Json
    };
    let base = channel
        .strip_suffix(":msgpack")
        .unwrap_or(&channel)
        .to_string();

    // T-670：来源边界（对齐上游 `assertDesktopSender`）。
    if !crate::app_protocol::sender_allowed(sender.0.as_deref()) {
        let origin_text = sender
            .0
            .as_deref()
            .map(|bytes| String::from_utf8_lossy(bytes).trim().to_string())
            .unwrap_or_else(|| "<missing>".to_string());
        crate::log::log_from(
            "bridge",
            &format!(
                "错误：拒绝来源不明的 IPC 调用（channel={base}, window={caller_window}, origin={origin_text}）"
            ),
        );
        return Err(format!(
            "rejected IPC from an unowned renderer (window={caller_window}, channel={base})"
        ));
    }

    let args = decode_args(payload.unwrap_or(JsonValue::Null))?;
    // T-264：崩溃前最后一条 channel 打点。
    //
    // `0xC0000374` 走 `RaiseFailFastException`，panic hook 和 SEH filter 都接不住
    // （T-262 实测确认），崩溃现场永远是空文件。**唯一能留痕的是「死在哪一步」**。
    //
    // 为什么写进独立的 `crash/trace.txt` 而不是主日志：
    //   1. 主日志按天切、有清理逻辑，崩溃现场不该被顺手删掉；
    //   2. 主日志每次写要拿到文件锁 + 格式化，这里每调一次 channel 都记一条，
    //      用最省的写法（一次 `write` + `seek(0)`），把对热路径的影响压到最低；
    //   3. 这个文件**不轮转、不累积**，永远只有一行 —— 崩溃后打开就是最后那一下。
    //
    // 不记 payload：可能含密钥、可能几百 KB，写它反而会让崩溃更容易发生。
    crate::crash_guard::note_channel(&base);

    let outcome = dispatch(&app, &state, &caller_window, &base, args).await;

    match (wire, outcome) {
        (Wire::Json, Ok(value)) => Ok(mp_to_json(&value)),
        (Wire::Json, Err(err)) => Err(err),
        // Electron 侧出错时返回的也是「编码过的 { error }」，渲染端的解包逻辑才走得通
        (Wire::MessagePack, Ok(value)) => Ok(encode_mp(&value)),
        (Wire::MessagePack, Err(err)) => Ok(encode_mp(&error_value(err))),
    }
}

#[cfg(test)]
mod tests;
