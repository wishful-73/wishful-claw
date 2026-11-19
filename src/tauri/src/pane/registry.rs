//! 子 WebView 注册表（T-239）。
//!
//! ## 为什么放 `AppState` 而不是 static
//!
//! static 在测试里没法隔离，而且它读不到具体是哪个 App 的窗口。
//! 注册表跟窗口同生命周期。
//!
//! ## pane id 为什么要收口
//!
//! id 会被拼进 WebView 的 label（`pane-<id>`），label 出现在 Windows 的窗口类名
//! 与调试端口里。允许任何字符就等于让渲染层往壳的内部标识里注入分隔符。

use std::collections::HashMap;
use std::sync::Mutex;

/// 子 WebView 注册表。跟窗口同生命周期，放 `AppState` 而不是 static ——
/// static 在测试里没法隔离，而且它读不到具体是哪个 App 的窗口。
pub struct Panes {
    map: Mutex<HashMap<String, tauri::Webview>>,
}

impl Panes {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    pub(super) fn get(&self, id: &str) -> Option<tauri::Webview> {
        self.map.lock().ok()?.get(id).cloned()
    }

    pub(super) fn insert(&self, id: String, webview: tauri::Webview) {
        if let Ok(mut map) = self.map.lock() {
            map.insert(id, webview);
        }
    }

    pub(super) fn remove(&self, id: &str) -> bool {
        match self.map.lock() {
            Ok(mut map) => map.remove(id).is_some(),
            Err(_) => false,
        }
    }

    /// 按 id 前缀清空，返回摘掉的条数（T-402）。
    ///
    /// 场景：免费对话独立窗口关闭 —— 挂在它上面的子 WebView 随窗口一起销毁，
    /// 但注册表里的 `tauri::Webview` 句柄还是旧的。不摘的话下次开窗同 id
    /// 会走「同 id = 复用」分支，对一个个死句柄 `set_position` 并一路报错。
    ///
    /// 不用 `webview.window()` 判断归属：那要逐条取窗口句柄，而 id 前缀本来
    /// 就是按窗口分的（shim 侧 `__WISHFUL_PANE_HOST_LABEL__` 拼进去）。
    pub fn remove_by_prefix(&self, prefix: &str) -> usize {
        let Ok(mut map) = self.map.lock() else {
            return 0;
        };
        let before = map.len();
        map.retain(|id, _| !id.starts_with(prefix));
        before - map.len()
    }

    /// 当前存活的面板数（`diagnostics:memory` 的 `paneCount` 读它）。
    pub fn len(&self) -> usize {
        self.map.lock().map(|m| m.len()).unwrap_or(0)
    }
}

impl Default for Panes {
    fn default() -> Self {
        Self::new()
    }
}

/// 面板 id 的准入判据。
///
/// id 会被拼进 WebView 的 label（`pane-<id>`），label 出现在 Windows 的
/// 窗口类名与调试端口里。允许任何字符就等于让渲染层往壳的内部标识里注入分隔符，
/// 所以按「字母数字 + `-` + `_`」收口，长度上限 64。
pub fn is_valid_pane_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}
