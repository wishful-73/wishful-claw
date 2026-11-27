//! 插件清单的视图定义解析（T-239）。
//!
//! ## 三处容易抄错的地方
//!
//! ① `enabled` 是**必须为 true**，不是「缺省为 true」；
//! ② `views[]` 在 `manifest` 里面，不是实例顶层；
//! ③ 窗口尺寸字段名是 `minWidth` / `minHeight`（驼峰），不是 snake。
//!
//! 抽成纯函数就是为了能拿真 JSON 打单测 —— 这三条都靠 `plugin_view/tests.rs` 钉住。
//!
//! ## 根目录为什么不自己拼
//!
//! 复用 `extension/resolve-path`（与 `extension:open-folder` 同一条）。拼法一旦
//! 与 worker 不一致，就会去错目录找 entry，症状是「插件明明装了却报 entry not found」。

use rmpv::Value as MpValue;
use serde_json::Value as JsonValue;

use crate::bridge::{call_worker_public, mp_to_json, AppState};

/// 缺省窗口尺寸，与旧实现 `plugin-window.ts:24` 一致（1100×760）。
pub(super) const DEFAULT_WIDTH: f64 = 1100.0;
pub(super) const DEFAULT_HEIGHT: f64 = 760.0;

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
        // 缺省 true：清单没写就按可缩放，与旧实现 `view.window?.resizable ?? true` 一致
        resizable: window
            .and_then(|w| w.get("resizable"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
    })
}

pub(super) async fn read_view_definition(
    state: &AppState,
    plugin_id: &str,
    view_id: &str,
) -> Result<ViewDefinition, String> {
    let listed = call_worker_public(&state.worker, "extension/list", MpValue::Map(vec![])).await?;
    parse_view_definition(&mp_to_json(&listed), plugin_id, view_id)
}

/// 插件根目录。复用 `extension/resolve-path`（与 `extension:open-folder` 同一条），
/// 不自己按 data_dir 拼路径 —— 拼法一旦与 worker 不一致，就会去错目录找 entry。
pub(super) async fn resolve_root(state: &AppState, plugin_id: &str) -> Result<String, String> {
    let resolved = call_worker_public(
        &state.worker,
        "extension/resolve-path",
        MpValue::Map(vec![(MpValue::from("id"), MpValue::from(plugin_id))]),
    )
    .await?;

    crate::skills::resolve_path_outcome(&mp_to_json(&resolved))
        .map_err(|error| format!("Extension path not found: {error}"))
}
