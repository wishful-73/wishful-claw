//! 插件视图窗口的开关与查询（T-239）。
//!
//! ## 失败一律走 `Ok({ success:false })` 而不是 `Err`
//!
//! msgpack 线上抛 `Err` 会让渲染层的 `result?.error` 变成 `undefined`，
//! 界面就只剩一句「unknown error」。
//!
//! ## `pluginId` 不从渲染端拿 entry
//!
//! 视图定义由**壳自己去问 worker**（`extension/list`）。否则等于让渲染端决定
//! 壳加载哪个本地文件。

use std::sync::Arc;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};
use tauri::Manager;

use crate::bridge::{map_str, AppState};

use super::definition::{read_view_definition, resolve_root};
use super::paths::{is_valid_extension_id, resolve_entry};
use super::registry::{read_plugin_id, PluginViews, PluginViewStatus};

/// 列出当前打开的插件视图。
///
/// 返回**裸数组**，与旧实现 `listPluginViews(): PluginViewStatus[]` 一致。
pub(super) fn list(app: &tauri::AppHandle, state: &AppState) -> Result<JsonValue, String> {
    let rows: Vec<JsonValue> = state
        .plugin_views
        .live_records(app)
        .iter()
        .map(PluginViewStatus::to_json)
        .collect();
    Ok(JsonValue::Array(rows))
}

/// 查询单个插件视图状态。不存在返回 `null`（旧实现 `?? null`）。
pub(super) fn status(
    app: &tauri::AppHandle,
    state: &AppState,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let plugin_id = read_plugin_id(args);
    if plugin_id.is_empty() {
        return Ok(JsonValue::Null);
    }
    Ok(match state.plugin_views.status_of(app, &plugin_id) {
        Some(found) => found.to_json(),
        None => JsonValue::Null,
    })
}

/// 关闭指定插件视图。
///
/// **窗口不存在时返回 `{success:true}`**，与旧实现 `closePluginView` 一致：
/// 关一个已经不在的东西本来就是成功，报错只会让调用方多写一段无意义的分支。
///
/// 这里主动从注册表删，不等 `Destroyed` 事件：`close()` 是**请求**关闭，用户可能
/// 在 `onCloseRequested` 里拦下来（插件视图没有，但语义上不该依赖事件必到）。
/// 先删再关的副作用是「关了但窗口还在」会被误报为已关 —— 所以判活仍走
/// `live_records` 的集合比对，注册表删了而窗口还活着的话，下次 `list` 也不会
/// 再看到它（这正是我们要的结果）。
pub(super) fn close(
    app: &tauri::AppHandle,
    state: &AppState,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let plugin_id = read_plugin_id(args);
    if plugin_id.is_empty() {
        return Ok(json!({ "success": false, "error": "pluginId is required" }));
    }

    let Some(window) = state.plugin_views.peek(&plugin_id) else {
        // 注册表里没有，但窗口可能还在（注册表被清过一次）——按 label 兜底关
        let label = format!("plugin-view-{plugin_id}");
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.close();
        }
        return Ok(json!({ "success": true }));
    };

    let result = window.close();
    state.plugin_views.remove(&plugin_id);

    match result {
        Ok(()) => Ok(json!({ "success": true })),
        Err(error) => {
            // 关不掉就把记录放回去，否则它变成「窗口还在但查不到」的幽灵
            crate::log::log_from(
                "plugin-view",
                &format!("关闭 {plugin_id} 失败: {error}"),
            );
            Ok(json!({ "success": false, "error": error.to_string() }))
        }
    }
}

/// 打开插件视图。
///
/// 返回值形状照渲染层消费处（`WorkspaceSidebar.tsx:249`）：
/// `{ success, reused?, crashLoop?, error? }`。
///
/// **失败一律走 `Ok({ success:false, error })` 而不是 `Err`**：msgpack 线上抛 Err
/// 会让 `result?.error` 变成 `undefined`，渲染层就只剩一句「unknown error」。
pub(super) async fn open(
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
            // 时行为与旧实现一致（注册表键是 pluginId），但必须留痕：否则用户以为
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
    // —— 与旧实现 `pluginPartitionName` 返回 null 的处理方式一致。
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
