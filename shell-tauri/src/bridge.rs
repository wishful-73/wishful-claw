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
    pub project_dir: String,
    /// 数据目录绝对路径（`%USERPROFILE%\.wishful-claw[-dev]`）。
    pub data_dir: PathBuf,
    /// worker 反向请求里「已经发给渲染端、还在等回执」的那些。
    /// 见 `reverse.rs` —— 渲染端回执要靠这张表找回 worker 原来的 id。
    pub reverse: crate::reverse::ReversePending,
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
    // ── 以下此前靠 guess_worker_method 兜底猜中（实测全部可用），转正以消掉日志噪音。
    //    ⚠️ 其中 fs:stat-path / input-draft:* / mcp:list 在 Electron 侧是**主进程本地实现**
    //    （fs.promises.stat / 草稿文件 / readServers），这里转发到 worker 只是同语义的
    //    等价路径，功能可跑；真要对齐 Electron 应改成本地实现，单独记一笔。
    ("skills:list", "skills/list", ParamShape::AsIs),
    ("mcp:list", "mcp/list", ParamShape::AsIs),
    ("extension:list", "extension/list", ParamShape::AsIs),
    ("session-follow-up:renderer-ready", "session-follow-up/renderer-ready", ParamShape::AsIs),
    ("input-draft:get", "input-draft/get", ParamShape::AsIs),
    ("input-draft:set", "input-draft/set", ParamShape::AsIs),
    ("input-draft:remove", "input-draft/remove", ParamShape::AsIs),
    ("fs:stat-path", "fs/stat-path", ParamShape::AsIs),
    ("agent:changes:list-session", "agent/changes-list-session", ParamShape::AsIs),
    ("agent-runtime:sync", "agent-runtime/sync", ParamShape::AsIs),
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

    // ── 2. 壳自己实现的能力 ──
    if let Some(result) = local_channel(app, state, channel, &args) {
        return result.map(|value| json_to_mp(&value));
    }

    // ── 3. 映射表 ──
    if let Some((_, method, shape)) = THIN_FORWARDERS.iter().find(|(ch, _, _)| *ch == channel) {
        let params = match shape {
            ParamShape::AsIs => args,
            ParamShape::Wrap(key) => {
                MpValue::Map(vec![(MpValue::from(*key), args)])
            }
        };
        return call_worker_mp(&state.worker, method, params).await;
    }

    // ── 4. 兜底：按 worker 命名规律推断 ──
    let guessed = guess_worker_method(channel);
    crate::worker::log_line(&format!("未登记 channel `{channel}`，尝试转发为 `{guessed}`"));
    call_worker_mp(&state.worker, &guessed, args).await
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

        // ── 渲染层设置持久化（Zustand persist 的落盘端）──
        "settings:get" | "config:get" => Ok(read_settings_key(&state.data_dir, args)),
        "settings:set" | "config:set" => write_settings(&state.data_dir, args),

        // ── 服务商配置（拆分成 index.json + provider-*.json）──
        "ai-provider:get" => Ok(read_provider_store(&state.data_dir)),
        "ai-provider:set" => write_provider_store(&state.data_dir, args),

        // ── 登录 / 更新 / 通知这类「有界面消费，但壳侧暂时没有等价实现」的 ──
        // 返回结构性占位而不是报错：报错会在界面上弹一堆 toast，掩盖真正的问题。
        "agents:list" | "commands:list" | "prompts:list" => Ok(json!([])),
        "log:write" => Ok(json!(null)),
        "log:read" => Ok(json!("")),
        "notify:desktop" | "notification:show" => Ok(json!({ "success": true })),
        "update:status" => Ok(update_status_placeholder()),
        "diagnostics:memory" => Ok(json!({
            "rss": 0,
            "heapTotal": 0,
            "heapUsed": 0,
            "external": 0
        })),
        "browser:emulation-status" => Ok(json!({
            "success": true,
            "status": { "reuseEnabled": false, "userAgent": "" }
        })),

        // ── 窗口控制（无边框窗口的必要配套）──
        "window:minimize" => window().map(|w| {
            let _ = w.minimize();
            json!(null)
        }),
        "window:maximize" => window().and_then(|w| {
            let maximized = w.is_maximized().map_err(|e| e.to_string())?;
            let _ = if maximized { w.unminimize() } else { w.maximize() };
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

/// 允许离开应用的安全协议，与 `src/main/ipc/misc-handlers.ts:93` 同口径。
/// `file:` / `javascript:` 一律拦掉，避免一条构造出来的链接顺手拉起本地可执行文件。
const ALLOWED_EXTERNAL_PROTOCOLS: &[&str] = &["http:", "https:", "mailto:"];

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

    let lowered = url.to_ascii_lowercase();
    if !ALLOWED_EXTERNAL_PROTOCOLS
        .iter()
        .any(|protocol| lowered.starts_with(protocol))
    {
        return Err(format!("已拦截非安全协议的外部链接: {url}"));
    }

    spawn_detached("rundll32", &["url.dll,FileProtocolHandler", url.as_str()])?;
    Ok(json!(null))
}

/// 用系统默认关联程序打开本地路径。
///
/// 与 electron 侧同语义：成功返回空串，失败返回错误文案 —— 渲染层拿这个字符串
/// 决定要不要弹 toast，所以路径不存在不能 `Err`。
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

fn read_settings_map(data_dir: &Path) -> JsonMap<String, JsonValue> {
    let raw = match std::fs::read_to_string(settings_path(data_dir)) {
        Ok(raw) => raw,
        Err(_) => return JsonMap::new(),
    };
    match serde_json::from_str::<JsonValue>(&raw) {
        Ok(JsonValue::Object(map)) => {
            // legacy：整个文件就是单个 `{ state, version }`，按 Electron 侧的做法搬到默认键下
            if map.contains_key("state") && !map.keys().any(|k| k == "providers") {
                let mut wrapped = JsonMap::new();
                wrapped.insert("__legacy__".to_string(), JsonValue::Object(map));
                wrapped
            } else {
                map
            }
        }
        _ => JsonMap::new(),
    }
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
fn write_settings(data_dir: &Path, args: &MpValue) -> Result<JsonValue, String> {
    let key = map_str(args, "key").ok_or("settings:set 缺 key")?;
    let value = map_get(args, "value").cloned().unwrap_or(MpValue::Nil);
    let mut map = read_settings_map(data_dir);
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
fn read_provider_store(data_dir: &Path) -> JsonValue {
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
    // `{ key: null }` 表示清空全部
    if value.is_nil() {
        let dir = provider_dir(data_dir);
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| format!("清空服务商目录失败: {e}"))?;
        }
        return Ok(json!({ "success": true }));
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

    // 清掉不再是权威来源的孤儿文件
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.filter_map(|entry| entry.ok()) {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let is_provider_file =
                name.starts_with(PROVIDER_FILE_PREFIX) && name.ends_with(PROVIDER_FILE_SUFFIX);
            if is_provider_file && !expected.contains(&path) {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    Ok(json!({ "success": true }))
}

// ───────────────────────── worker 转发 ─────────────────────────

fn guess_worker_method(channel: &str) -> String {
    let base = channel.strip_suffix(":msgpack").unwrap_or(channel);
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

fn map_get<'a>(value: &'a MpValue, key: &str) -> Option<&'a MpValue> {
    let MpValue::Map(entries) = value else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

fn map_str(value: &MpValue, key: &str) -> Option<String> {
    map_get(value, key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn error_value(err: String) -> MpValue {
    MpValue::Map(vec![(MpValue::from("error"), MpValue::from(err))])
}

fn update_status_placeholder() -> JsonValue {
    json!({
        "success": true,
        "phase": "idle",
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "availableVersion": null,
        "downloadedVersion": null,
        "releaseNotes": "",
        "operationId": 0,
        "expectedVersion": null,
        "error": null,
        "percent": null,
        "transferred": null,
        "total": null,
        "bytesPerSecond": null,
        "elapsedMs": null,
        "declaredInstallerSize": null,
        "distribution": "installer",
        "supportsAutoInstall": false,
        "releaseUrl": ""
    })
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
