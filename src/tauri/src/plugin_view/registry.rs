//! 插件视图注册表（T-239）。
//!
//! ## 判活只能靠集合比对
//!
//! Tauri 2.12.5 的 `WebviewWindow` **没有** `is_destroyed()`（查过源码，
//! `window/mod.rs` 与 `webview/webview_window.rs` 里都不存在）。拿一个不存在的
//! API 去「猜」窗口还在不在，只会让用户点了一个消失的窗口、屏幕上毫无反应。
//! 所以用两种实在的判据：
//!
//! - `live_records`：比对 `webview_windows()` 集合，顺带清死记录
//! - `peek` 的调用方（`open`）：真去调 `show()` / `set_focus()`，失败当死记录
//!
//! ## 一个插件只有一个窗口
//!
//! 注册表键是 `pluginId` 而不是 `pluginId:viewId`（旧实现需求 §7）。点同插件的另一个
//! view 会复用到已有窗口、内容不换 —— 与旧实现行为相同，但**必须记日志**，
//! 否则用户以为点了没反应。

use std::collections::HashMap;
use std::sync::Mutex;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::Manager;

use crate::bridge::map_str;

/// 一个插件同时最多一个窗口（旧实现需求 §7），所以键是 pluginId 而不是 pluginId:viewId。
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
    pub(super) fn peek(&self, plugin_id: &str) -> Option<tauri::WebviewWindow> {
        let guard = self.inner.lock().ok()?;
        guard.get(plugin_id).map(|record| record.window.clone())
    }

    /// 已开窗口对应的 viewId。
    ///
    /// 一个插件同时只有一个窗口（对应旧实现需求 §7），所以点同一个插件的**另一个**
    /// view 会复用到已有窗口、内容不换。旧实现行为完全相同（注册表键是 pluginId），
    /// 不在这轮改变语义 —— 但**必须记日志**，否则用户以为点了没反应、实际上是
    /// 复用了别的视图，排查时无从下手。
    pub(super) fn view_id_of(&self, plugin_id: &str) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        guard.get(plugin_id).map(|record| record.view_id.clone())
    }

    pub(super) fn insert(&self, plugin_id: String, view_id: String, window: tauri::WebviewWindow) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.insert(plugin_id, ViewRecord { view_id, window });
        }
    }

    pub(super) fn remove(&self, plugin_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.remove(plugin_id);
        }
    }

    /// T-179：列出还活着的窗口，顺带把死记录清掉。
    ///
    /// **判活只能靠 `webview_windows()` 集合比对**：Tauri 2.12.5 的 `WebviewWindow`
    /// 没有 `is_destroyed()`（`peek` 的注释已写），拿一个不存在的方法去问得不到答案。
    /// 旧实现 `listPluginViews` 也是同一套语义 —— 它靠 `isDestroyed()` 跳过，这里靠
    /// 集合里还在不在。
    ///
    /// 顺手清理的意义：`on_window_event` 的 `Destroyed` 回调在进程崩、窗口被外部
    /// 销毁等情况下不一定跑到，留着死记录会让下次 `open` 去 `show()` 一个空壳。
    pub(super) fn live_records(&self, app: &tauri::AppHandle) -> Vec<PluginViewStatus> {
        let alive: std::collections::HashSet<String> = app
            .webview_windows()
            .into_keys()
            .collect();

        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };

        let mut stale: Vec<String> = Vec::new();
        let mut out: Vec<PluginViewStatus> = Vec::new();
        for (plugin_id, record) in guard.iter() {
            if !alive.contains(&record.window.label().to_string()) {
                stale.push(plugin_id.clone());
                continue;
            }
            out.push(PluginViewStatus {
                plugin_id: plugin_id.clone(),
                view_id: record.view_id.clone(),
                title: record.window.title().unwrap_or_default(),
                // 最小化 / 隐藏都算「用户当前看不到」
                visible: record.window.is_visible().unwrap_or(false),
                focused: record.window.is_focused().unwrap_or(false),
            });
        }
        for key in stale {
            guard.remove(&key);
        }
        out.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        out
    }

    /// 按 pluginId 取状态。不存在（或已销毁）返回 `None`。
    pub(super) fn status_of(&self, app: &tauri::AppHandle, plugin_id: &str) -> Option<PluginViewStatus> {
        self.live_records(app)
            .into_iter()
            .find(|item| item.plugin_id == plugin_id)
    }
}

/// 一条插件视图的对外状态。
///
/// 字段与旧实现 `PluginViewStatus` 对齐，但**去掉 `pid` 与 `crashed`**：
///
/// - `pid`：Tauri 的 `WebviewWindow` 不暴露渲染进程 PID（WebView2 的进程归属是
///   浏览器进程统一管理的），没有可信来源的值不如不给 —— 给个恒 0 会被当真。
/// - `crashed`：崩溃计数本模块从来没做（见文件头「明确没做的」），恒 false。
///
/// `pid` 用 `Option<u32>` 而不是删掉：渲染层若有消费方按字段存在与否分支，
/// 缺字段会类型收窄失败。留 `None` 表示「这套壳不知道」。
#[derive(Debug, Clone, PartialEq)]
pub struct PluginViewStatus {
    pub plugin_id: String,
    pub view_id: String,
    pub title: String,
    pub visible: bool,
    pub focused: bool,
}

impl PluginViewStatus {
    pub(super) fn to_json(&self) -> JsonValue {
        json!({
            "pluginId": self.plugin_id,
            "viewId": self.view_id,
            "title": self.title,
            "pid": JsonValue::Null,
            "visible": self.visible,
            "focused": self.focused,
            "crashed": false,
        })
    }
}

impl Default for PluginViews {
    fn default() -> Self {
        Self::new()
    }
}

/// 从入参取 pluginId。
///
/// 两种形态都收（裸字符串 / `{pluginId}` 或 `{id}`），与旧实现 `readPluginId` 等价：
/// `binary-ipc` 对不同调用形态的编码不完全一致，只认一种会漏。
///
/// **不在这里 to_lowercase**：`close` / `status` 要拿它去比对注册表的键，
/// 而注册表的键是 `open` 时已经 lowercase 过的。这里只 trim，与 `open` 的
/// 处理保持一致 —— 两处都 lowercase 才是对的。
pub(super) fn read_plugin_id(args: &MpValue) -> String {
    match args {
        MpValue::String(s) => s.as_str().unwrap_or_default().trim().to_lowercase(),
        MpValue::Map(_) => map_str(args, "pluginId")
            .or_else(|| map_str(args, "id"))
            .unwrap_or_default()
            .trim()
            .to_lowercase(),
        _ => String::new(),
    }
}
