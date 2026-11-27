//! 桌面通知（T-069，2026-11-05）。
//!
//! ## 为什么单独一个模块
//!
//! 通知有**两个入口**，此前两边都各自糊了一个 `{success:true}`：
//!
//! 1. 渲染端正向调用：`bridge.rs` 的 `local_channel` 里
//!    `"notify:desktop" | "notification:show" => Ok(json!({ "success": true }))`
//! 2. worker 反向请求：`reverse.rs` 里 `notify:desktop` 走的是「主进程 method 未实现」
//!    那条分支，直接回错误。
//!
//! 两处必须走同一份实现，否则会出现「渲染端弹窗正常、agent 跑完不弹」这种半瘸状态。
//! 旧实现也是同一个思路：`misc-handlers.ts:30` 与 `native-agent-runtime.ts:204` 各自
//! 处理一个入口，但都落到 Electron 的 `new Notification(...)`。
//!
//! ## 为什么不用 `{success:true}` 糊过去
//!
//! 通知是**唯一**在「窗口不在前台」时还能把用户拉回来的通道。假成功意味着：
//! agent 跑完一轮、用户在别的窗口干活、以为会弹通知，实际什么都不会发生 ——
//! 而界面上没有任何异常可查。这类静默失败比报错恶劣得多。
//!
//! ## 语义对齐（照 `misc-handlers.ts:32-43`）
//!
//! | Electron | 这里 |
//! | --- | --- |
//! | `Notification.isSupported()` 为假 ⇒ `{success:false}` | 建构建不出 ⇒ `success:false` + `error` |
//! | `urgency: type === 'error' ? 'critical' : 'normal'` | Windows 无 urgency 概念，用 `sound` 区分：error 带默认提示音，其余静音 |
//! | 返回 `{success:true}` | 成功显示后返回 `{success:true}` |
//!
//! `body` / `title` 缺省时**不能**直接弹空通知 —— Windows 会显示一个空白 toast，
//! 比不弹更让人困惑。空标题按产品名兜底，空正文直接拒绝。

use serde_json::{json, Value as JsonValue};

use crate::bridge::map_str;

/// 一条通知的内容。
pub struct Notice {
    pub title: String,
    pub body: String,
    /// `type == "error"` 时带提示音。Windows 的通知没有 urgency 分级，
    /// 用「响不响」表达轻重最接近 Electron 的语义。
    pub sound: bool,
}

impl Notice {
    /// 从 `{ title, body, type }` 解析。
    ///
    /// `title` 缺失或全空白 ⇒ `None`：没有标题的通知在 Windows 上会被系统丢弃，
    /// 与其弹个空的让人以为程序坏了，不如明确告诉调用方参数不对。
    pub fn from_args(args: &rmpv::Value) -> Option<Self> {
        let title = map_str(args, "title").unwrap_or_default();
        if title.trim().is_empty() {
            return None;
        }
        let kind = map_str(args, "type").unwrap_or_default();
        Some(Self {
            title,
            // 正文允许为空（有些通知只有标题）。空串就不写进 toast ——
            // Windows 对空 body 会留一条难看的空白行。
            body: map_str(args, "body")
                .filter(|body| !body.trim().is_empty())
                .unwrap_or_default(),
            sound: kind == "error",
        })
    }

    /// 从 JSON 对象解析（反向请求那一路拿到的是 `serde_json::Value`）。
    pub fn from_json(obj: &JsonValue) -> Option<Self> {
        let title = obj.get("title").and_then(|v| v.as_str()).unwrap_or_default();
        if title.trim().is_empty() {
            return None;
        }
        let kind = obj.get("type").and_then(|v| v.as_str()).unwrap_or_default();
        Some(Self {
            title: title.to_string(),
            body: obj
                .get("body")
                .and_then(|v| v.as_str())
                .filter(|b| !b.trim().is_empty())
                .unwrap_or_default()
                .to_string(),
            sound: kind == "error",
        })
    }
}

/// 把通知真正弹出去。
///
/// 返回的 JSON 形状照 Electron：成功 `{success:true}`，失败 `{success:false, error}`。
/// **不返回 `Err`** —— 通知弹不出来不该让整个 IPC 调用变成异常，界面会弹 toast
/// 盖住别的问题；给一个 `success:false` 让调用方自己决定怎么处理更合适。
pub fn show(app: &tauri::AppHandle, notice: &Notice) -> JsonValue {
    use tauri_plugin_notification::NotificationExt;

    let mut builder = app.notification().builder().title(&notice.title);
    if !notice.body.is_empty() {
        builder = builder.body(&notice.body);
    }
    if notice.sound {
        builder = builder.sound("default");
    }

    match builder.show() {
        Ok(()) => json!({ "success": true }),
        Err(e) => {
            // 日志留痕：release 构建没有控制台，这条是唯一的排错线索。
            crate::log::log_line(&format!("桌面通知发送失败(title={}): {e}", notice.title));
            json!({ "success": false, "error": e.to_string() })
        }
    }
}

/// 给 `bridge.rs` 用的入口：从 MessagePack 参数直接弹。
pub fn show_from_args(app: &tauri::AppHandle, args: &rmpv::Value) -> Result<JsonValue, String> {
    match Notice::from_args(args) {
        Some(notice) => Ok(show(app, &notice)),
        None => Ok(json!({
            "success": false,
            "error": "缺少 title 参数，系统会丢弃没有标题的通知"
        })),
    }
}

/// 给 `reverse.rs` 用的入口：从反向请求的 JSON 参数弹。
pub fn show_from_json(app: &tauri::AppHandle, obj: &JsonValue) -> JsonValue {
    match Notice::from_json(obj) {
        Some(notice) => show(app, &notice),
        None => json!({
            "success": false,
            "error": "缺少 title 参数，系统会丢弃没有标题的通知"
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mp(obj: &JsonValue) -> rmpv::Value {
        crate::bridge::json_to_mp(obj)
    }

    /// 缺标题必须拒绝 —— 这是唯一能防「弹个空白 toast」的判据。
    #[test]
    fn missing_title_is_rejected() {
        assert!(Notice::from_json(&json!({ "body": "只有正文" })).is_none());
        assert!(Notice::from_json(&json!({ "title": "", "body": "空标题" })).is_none());
        assert!(Notice::from_json(&json!({ "title": "   ", "body": "全空白" })).is_none());

        assert!(Notice::from_args(&mp(&json!({ "body": "只有正文" }))).is_none());
        assert!(Notice::from_args(&mp(&json!({ "title": "" }))).is_none());
    }

    /// 正文缺失是合法的（有些通知只有标题），不能因此拒绝。
    #[test]
    fn missing_body_is_allowed() {
        let n = Notice::from_json(&json!({ "title": "任务完成" })).expect("有标题就该放行");
        assert_eq!(n.title, "任务完成");
        assert_eq!(n.body, "");
        assert!(!n.sound);
    }

    /// `type == "error"` 要带提示音，其余静音 —— 对应 Electron 的 urgency 分级。
    #[test]
    fn error_type_enables_sound() {
        let err = Notice::from_json(&json!({ "title": "失败", "type": "error" })).unwrap();
        assert!(err.sound);

        let info = Notice::from_json(&json!({ "title": "完成", "type": "info" })).unwrap();
        assert!(!info.sound);

        let none = Notice::from_json(&json!({ "title": "完成" })).unwrap();
        assert!(!none.sound);
    }

    /// MessagePack 与 JSON 两条入口必须解析出一样的结果，
    /// 否则「渲染端能弹、worker 不能弹」这种半瘸状态又回来了。
    #[test]
    fn both_entries_parse_identically() {
        let obj = json!({ "title": "标题", "body": "正文", "type": "error" });

        let from_json = Notice::from_json(&obj).unwrap();
        let from_mp = Notice::from_args(&mp(&obj)).unwrap();

        assert_eq!(from_json.title, from_mp.title);
        assert_eq!(from_json.body, from_mp.body);
        assert_eq!(from_json.sound, from_mp.sound);
    }
}
