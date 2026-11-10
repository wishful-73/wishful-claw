//! 参数提取与错误文案 —— fs 系列 channel 的**共享约定**（T-239）。
//!
//! ## 为什么先抽这一层
//!
//! 四个能力（基础读写 / 二进制 / 检索 / 文档）原本各在一处，但都靠这几个函数把
//! MessagePack 的松散形状（`Map` / 裸 `String` / 缺字段）收敛成 `Option`。
//! 直接按能力拆文件的话，这套「取不到就当空」的约定会被复制四份，日后改一处忘三处。
//!
//! ## `arg_path` 为什么要兼容裸字符串
//!
//! Electron 侧 `fs:trashPath` 收的是**裸字符串**，其余收 `{path}`。统一在这里兜住，
//! 免得每个调用点各写一遍兼容分支。

use std::path::Path;

use rmpv::Value as MpValue;
use serde_json::json;
use serde_json::Value as JsonValue;

// ───────────────────────── 参数提取 ─────────────────────────

pub(crate) fn arg_str(args: &MpValue, key: &str) -> Option<String> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() == Some(key) {
                v.as_str().map(str::to_string)
            } else {
                None
            }
        }),
        _ => None,
    }
}

pub(super) fn arg_u64(args: &MpValue, key: &str) -> Option<u64> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() != Some(key) {
                return None;
            }
            match v {
                MpValue::Integer(i) => i.as_u64().or_else(|| i.as_i64().map(|n| n.max(0) as u64)),
                MpValue::F64(f) if *f >= 0.0 => Some(*f as u64),
                MpValue::F32(f) if *f >= 0.0 => Some(*f as u64),
                _ => None,
            }
        }),
        _ => None,
    }
}

pub(crate) fn arg_bool(args: &MpValue, key: &str) -> Option<bool> {
    match args {
        MpValue::Map(entries) => entries.iter().find_map(|(k, v)| {
            if k.as_str() == Some(key) {
                v.as_bool()
            } else {
                None
            }
        }),
        _ => None,
    }
}

/// 标量 payload 与 `{path}` 两种形态都能取到路径。
///
/// `fs:trashPath` 在 Electron 侧收的是**裸字符串**，其余收对象 —— 这里统一兜住，
/// 免得每个调用点各写一遍兼容。
pub(super) fn arg_path(args: &MpValue) -> Option<String> {
    match args {
        MpValue::String(s) => s.as_str().map(str::to_string),
        other => arg_str(other, "path"),
    }
}

pub(super) fn err_value(message: impl Into<String>) -> JsonValue {
    json!({ "error": message.into() })
}

/// 把 `std::io::Error` 转成渲染端能看懂的一句话。
pub(super) fn io_message(action: &str, path: &Path, err: &std::io::Error) -> String {
    format!("{action} `{}` 失败: {err}", path.display())
}
