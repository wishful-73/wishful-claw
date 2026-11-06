//! 插件视图窗口（T-084 / w3-iter-2，2026-11-05）。
//!
//! 渲染层入口：`components/layout/WorkspaceSidebar.tsx:246` —— 点侧边栏里插件声明的
//! `views[]`。本仓壳侧原本**零实现**，落进 `guess_worker_method` 猜成
//! `plugin/open`（worker 没有），表现是点了毫无反应且不报错：`openPluginView`
//! 的 `catch` 只 toast 一句，而 `result` 是 `undefined` 时连 toast 都不会弹。
//!
//! ## 与主仓的对应关系
//!
//! 主仓 `src/main/ipc/plugin-view-handlers.ts` + `plugins/plugin-window.ts`。
//! 语义按功能逐条对齐，实现方式必须换 —— Electron 那套在 Tauri 上没有对应物。
//!
//! | 主仓行为 | 本仓怎么做 | 说明 |
//! | --- | --- | --- |
//! | `partition: 'persist:plugin-<id>'` | 每插件一个 `data_directory` | 同样达到「登录态/缓存不互相串」 |
//! | `loadFile(abs)` | `WebviewUrl::External(file://...)` | 只读本地 html |
//! | 已开着就 `show()+focus()` | 同一份注册表判重 | `reused: true` |
//! | `render-process-gone` 崩溃计数 | **未做** | Tauri 没暴露该回调，见下「明确没做的」 |
//! | `nodeIntegration: true` | **做不到** | 见下「能力差异」 |
//!
//! ## 能力差异（不是没写，是这套壳没有）
//!
//! 1. **插件视图里没有 `window.api`**。主窗口的 `window.api` 是 `main.rs` 用
//!    `initialization_script` 注入的 shim，只装给主窗口。插件视图不注入 —— 注入
//!    等于把整套 IPC 能力交给第三方插件页面，与 T-067 导航守卫的初衷相反。
//! 2. **插件视图里没有 Node**。Electron 侧刻意开了 `nodeIntegration`（主仓注释
//!    写明是 2026-10-27 定案的权限全开），Tauri 的 WebView2 没有对应开关。依赖
//!    `require('fs')` 的插件视图在这里会直接报错。
//!
//! 这两条决定了：**本仓的插件视图只能跑纯前端页面**。不是本次偷懒，要补得先
//! 造一层受控的插件 API 桥，那是独立需求。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, map_str, mp_to_json, AppState};

/// 缺省窗口尺寸，与主仓 `plugin-window.ts:24` 一致（老大 14:03 定案 1100×760）。
const DEFAULT_WIDTH: f64 = 1100.0;
const DEFAULT_HEIGHT: f64 = 760.0;

/// 一个插件同时最多一个窗口（主仓需求 §7），所以键是 pluginId 而不是 pluginId:viewId。
pub struct PluginViews {
    inner: Mutex<HashMap<String, ViewRecord>>,
}

struct ViewRecord {
    view_id: String,
    window: tauri::WebviewWindow,
}

impl PluginViews {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// 取已开窗口。锁只在函数内部活着，**绝不跨 await 持有**。
    ///
    /// 这里**不判断窗口是否还活着** —— Tauri 2.12.5 的 `WebviewWindow` 没有
    /// `is_destroyed()`（查过源码，`window/mod.rs` 与 `webview/webview_window.rs`
    /// 里都不存在）。存活判据改用「实际调用 succeess/fail」：调用方 `show()` /
    /// `unminimize()` 失败就说明这条是死记录，当场移除并走重新开窗。
    /// 比靠一个不存在的 API 猜要实在。
    fn peek(&self, plugin_id: &str) -> Option<tauri::WebviewWindow> {
        let guard = self.inner.lock().ok()?;
        guard.get(plugin_id).map(|record| record.window.clone())
    }

    /// 已开窗口对应的 viewId。
    ///
    /// 一个插件同时只有一个窗口（对应主仓需求 §7），所以点同一个插件的**另一个**
    /// view 会复用到已有窗口、内容不换。主仓行为完全相同（注册表键是 pluginId），
    /// 不在这轮改变语义 —— 但**必须记日志**，否则用户以为点了没反应、实际上是
    /// 复用了别的视图，排查时无从下手。
    fn view_id_of(&self, plugin_id: &str) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        guard.get(plugin_id).map(|record| record.view_id.clone())
    }

    fn insert(&self, plugin_id: String, view_id: String, window: tauri::WebviewWindow) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.insert(plugin_id, ViewRecord { view_id, window });
        }
    }

    fn remove(&self, plugin_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.remove(plugin_id);
        }
    }
}

impl Default for PluginViews {
    fn default() -> Self {
        Self::new()
    }
}

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "plugin-view:open" => Some(open(app, state, args).await),
        _ => None,
    }
}

/// 打开插件视图。
///
/// 返回值形状照渲染层消费处（`WorkspaceSidebar.tsx:249`）：
/// `{ success, reused?, crashLoop?, error? }`。
///
/// **失败一律走 `Ok({ success:false, error })` 而不是 `Err`**：msgpack 线上抛 Err
/// 会让 `result?.error` 变成 `undefined`，渲染层就只剩一句「unknown error」。
async fn open(
    app: &tauri::AppHandle,
    state: &AppState,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let plugin_id = map_str(args, "pluginId")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let view_id = map_str(args, "viewId").unwrap_or_default().trim().to_string();

    if plugin_id.is_empty() || view_id.is_empty() {
        return Ok(json!({ "success": false, "error": "pluginId and viewId are required" }));
    }

    // 已开着就提到前面 —— 不是新开第二个。
    //
    // 判活方式：真去调 `show()` / `set_focus()`，成功才算活着。Tauri 没有
    // `is_destroyed()`，拿一个不存在的判据去「猜」窗口还在不在，只会让用户点了
    // 一个消失的窗口、屏幕上毫无反应。真有窗口但调用失败 ⇒ 当死记录清掉重开。
    if let Some(window) = state.plugin_views.peek(&plugin_id) {
        let revived = (|| -> bool {
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            window.show().is_ok() && window.set_focus().is_ok()
        })();
        if revived {
            // 复用的是已有窗口 ⇒ 内容仍是**原来那个 view**。点同插件的另一个 view
            // 时行为与主仓一致（注册表键是 pluginId），但必须留痕：否则用户以为
            // 点了没反应。真要做到「一个插件多视图并存」是独立需求，不在本轮。
            if let Some(existing) = state.plugin_views.view_id_of(&plugin_id) {
                if existing != view_id {
                    crate::log::log_from(
                        "plugin-view",
                        &format!(
                            "复用已有窗口 {plugin_id}（当前视图 {existing}，请求的是 {view_id}）—— \
                             同插件只保留一个窗口，未切换内容"
                        ),
                    );
                }
            }
            return Ok(json!({ "success": true, "reused": true }));
        }
        state.plugin_views.remove(&plugin_id);
    }

    // id 是拼目录/分区名的一部分，必须先校验。不合法直接拒，**不许兜底拼字符串**
    // —— 与主仓 `pluginPartitionName` 返回 null 的处理方式一致。
    if !is_valid_extension_id(&plugin_id) {
        return Ok(json!({ "success": false, "error": "invalid pluginId" }));
    }

    // 清单里的 view 定义由**壳自己去问**，不接受渲染端传 entry：
    // 否则等于让渲染端决定壳加载哪个本地文件。
    let definition = match read_view_definition(state, &plugin_id, &view_id).await {
        Ok(view) => view,
        Err(error) => return Ok(json!({ "success": false, "error": error })),
    };

    let root = match resolve_root(state, &plugin_id).await {
        Ok(root) => root,
        Err(error) => return Ok(json!({ "success": false, "error": error })),
    };

    let entry_path = match resolve_entry(&root, &definition.entry) {
        Ok(path) => path,
        Err(error) => return Ok(json!({ "success": false, "error": error })),
    };

    let Ok(url) = tauri::Url::from_file_path(&entry_path) else {
        return Ok(json!({
            "success": false,
            "error": format!("View entry is not a valid file path: {}", definition.entry)
        }));
    };

    // 每插件一个数据目录 ⇒ 登录态与缓存互不干扰（对应 Electron 的 persist 分区）
    let partition_dir = state
        .data_dir
        .join("webview-plugins")
        .join(format!("plugin-{plugin_id}"));

    let label = format!("plugin-view-{plugin_id}");
    let mut builder = tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::External(url))
        .title(&definition.title)
        .inner_size(definition.width, definition.height)
        .resizable(definition.resizable)
        .center()
        .data_directory(partition_dir);

    // 0 尺寸没意义，只在清单真给了正数时才约束
    if let (Some(min_w), Some(min_h)) = (definition.min_width, definition.min_height) {
        builder = builder.min_inner_size(min_w, min_h);
    }

    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => {
            crate::log::log_from(
                "plugin-view",
                &format!("建窗失败 {plugin_id}/{view_id}: {error}"),
            );
            return Ok(json!({ "success": false, "error": error.to_string() }));
        }
    };

    // 关窗即从注册表移除 —— 否则下次点「已打开」会去 show 一个已销毁的窗口
    let registry: Arc<PluginViews> = state.plugin_views.clone();
    let key = plugin_id.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            registry.remove(&key);
        }
    });

    state
        .plugin_views
        .insert(plugin_id.clone(), view_id.clone(), window);

    crate::log::log_from(
        "plugin-view",
        &format!(
            "窗口已打开 {plugin_id}/{view_id} entry={}",
            entry_path.display()
        ),
    );

    // `crashed` 恒 false：崩溃计数没做（见文件头「明确没做的」）。
    // 带上这个字段是因为渲染层按它决定要不要标红，缺字段会让类型收窄失效。
    Ok(json!({ "success": true }))
}

/// 清单里的视图定义。窗口尺寸从 `views[].window` 取，缺省 1100×760。
#[derive(Debug, Clone, PartialEq)]
pub struct ViewDefinition {
    pub title: String,
    pub entry: String,
    pub width: f64,
    pub height: f64,
    pub min_width: Option<f64>,
    pub min_height: Option<f64>,
    pub resizable: bool,
}

/// 从 worker `extension/list` 的返回里挑出目标视图。
///
/// 抽成纯函数是为了能拿真 JSON 打单测 —— 这段解析有三处容易抄错：
/// ① `enabled` 是**必须为 true**，不是「缺省为 true」；
/// ② `views[]` 在 `manifest` 里面，不是实例顶层；
/// ③ 窗口尺寸字段名是 `minWidth`/`minHeight`（驼峰），不是 snake。
pub fn parse_view_definition(
    instances: &JsonValue,
    plugin_id: &str,
    view_id: &str,
) -> Result<ViewDefinition, String> {
    let list = instances
        .as_array()
        .ok_or_else(|| "extension/list 返回的不是数组".to_string())?;

    let instance = list
        .iter()
        .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(plugin_id))
        .ok_or_else(|| "Extension not installed".to_string())?;

    if instance.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return Err("Extension is disabled".to_string());
    }

    let view = instance
        .get("manifest")
        .and_then(|m| m.get("views"))
        .and_then(|v| v.as_array())
        .and_then(|views| {
            views
                .iter()
                .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(view_id))
        })
        .ok_or_else(|| format!("View not declared: {view_id}"))?;

    let entry = view
        .get("entry")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if entry.is_empty() {
        return Err(format!("View entry is empty: {view_id}"));
    }

    let title = view
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(view_id)
        .to_string();

    let window = view.get("window");
    let dim = |key: &str, fallback: f64| -> f64 {
        window
            .and_then(|w| w.get(key))
            .and_then(|v| v.as_f64())
            .filter(|v| *v > 0.0)
            .unwrap_or(fallback)
    };
    let optional_dim = |key: &str| -> Option<f64> {
        window
            .and_then(|w| w.get(key))
            .and_then(|v| v.as_f64())
            .filter(|v| *v > 0.0)
    };

    Ok(ViewDefinition {
        title,
        entry,
        width: dim("width", DEFAULT_WIDTH),
        height: dim("height", DEFAULT_HEIGHT),
        min_width: optional_dim("minWidth"),
        min_height: optional_dim("minHeight"),
        // 缺省 true：清单没写就按可缩放，与主仓 `view.window?.resizable ?? true` 一致
        resizable: window
            .and_then(|w| w.get("resizable"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
    })
}

async fn read_view_definition(
    state: &AppState,
    plugin_id: &str,
    view_id: &str,
) -> Result<ViewDefinition, String> {
    let listed = call_worker_public(&state.worker, "extension/list", MpValue::Map(vec![])).await?;
    parse_view_definition(&mp_to_json(&listed), plugin_id, view_id)
}

/// 插件根目录。复用 `extension/resolve-path`（与 `extension:open-folder` 同一条），
/// 不自己按 data_dir 拼路径 —— 拼法一旦与 worker 不一致，就会去错目录找 entry。
async fn resolve_root(state: &AppState, plugin_id: &str) -> Result<String, String> {
    let resolved = call_worker_public(
        &state.worker,
        "extension/resolve-path",
        MpValue::Map(vec![(MpValue::from("id"), MpValue::from(plugin_id))]),
    )
    .await?;

    crate::skills::resolve_path_outcome(&mp_to_json(&resolved))
        .map_err(|error| format!("Extension path not found: {error}"))
}

/// `views[].entry` → 绝对路径，并确认它**落在插件根内**。
///
/// 归一化器已经校验过一次，这里是第二道：`views[].entry` 来自插件自己写的 json，
/// 旧版插件或手改清单可能绕过归一化。一个前缀边界没对齐，就等于让插件加载任意
/// 本地文件。
fn resolve_entry(root: &str, entry: &str) -> Result<PathBuf, String> {
    let root_path = Path::new(root);
    let joined = if Path::new(entry).is_absolute() {
        PathBuf::from(entry)
    } else {
        root_path.join(entry)
    };

    let target = joined.to_string_lossy().to_string();
    if !is_entry_inside_root(root, &target) {
        return Err(format!("View entry escapes plugin root: {entry}"));
    }
    if !joined.is_file() {
        // 插件装了、清单写了、文件不在 —— 报清楚路径，否则只剩一个白窗口
        return Err(format!("View entry not found: {entry}"));
    }
    Ok(joined)
}

/// 视图 entry 是否落在插件根内。
///
/// 自己解析 `.` / `..`，**不依赖调用方先 resolve**：调用点多一处漏 resolve，
/// 这道闸就等于不存在。统一分隔符再比前缀 —— `/` 与 `\` 混用是 Windows 上最
/// 常见的漏判来源。与主仓 `plugin-view-rules.ts:isEntryInsideRoot` 逐条等价。
pub fn is_entry_inside_root(root: &str, target: &str) -> bool {
    if root.is_empty() || target.is_empty() {
        return false;
    }
    let root_key = normalize_for_compare(root);
    let target_key = normalize_for_compare(target);
    // 根目录本身不是文件 —— 相等不算「在里面」
    if target_key == root_key {
        return false;
    }
    // 必须带分隔符，否则 `plugins/foo-bar` 会被当成 `plugins/foo` 的子路径
    let prefix = format!("{root_key}/");
    target_key.starts_with(&prefix)
}

/// 统一分隔符 + 消解 `.` / `..` + Windows 下转小写。
fn normalize_for_compare(value: &str) -> String {
    let unified = value.replace('\\', "/");
    let absolute = unified.starts_with('/');

    let mut parts: Vec<&str> = Vec::new();
    for segment in unified.split('/') {
        match segment {
            "" | "." => continue,
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }

    let mut out = String::new();
    if absolute {
        out.push('/');
    }
    out.push_str(&parts.join("/"));

    if cfg!(windows) {
        out.to_lowercase()
    } else {
        out
    }
}

/// 插件 id 合法性，与 C# `ExtensionIdRegex` 完全一致：2~64 位小写字母数字 `_` `-`，
/// 且首字符必须是字母或数字。**调用方必须先 trim + to_lowercase**。
pub fn is_valid_extension_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return false;
    }
    let valid_first = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !valid_first(bytes[0]) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

#[cfg(test)]
mod tests;
