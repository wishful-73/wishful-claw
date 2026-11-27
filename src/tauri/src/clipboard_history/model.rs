//! 剪贴板历史的数据形状 + 文件名常量。
//!
//! 拆自 `clipboard_history.rs`（T-239，超 500 行）。字段名照抄渲染层
//! `src/renderer/src/clipboard/main.tsx` 的 `ClipboardEntry`，**顺序也保持一致**，
//! 便于两边对照。

use serde::{Deserialize, Serialize};

/// 图片条目落盘目录名，与 `clipboard.rs` 的 `IMAGES_DIR_NAME` 同一份。
pub const IMAGES_DIR_NAME: &str = "clipboard-images";

/// 历史文件名。旧实现 `clipboard-enhancer.ts:53` 是 `clipboard-history.json`。
pub const HISTORY_FILE_NAME: &str = "clipboard-history.json";

/// 配置文件。旧实现 `:54` 是 `clipboard-config.json`。
pub const CONFIG_FILE_NAME: &str = "clipboard-config.json";

/// 一条剪贴板历史。
///
/// 字段与 `main.tsx` 的 `ClipboardEntry` 逐字对应；**顺序也保持一致**，
/// 便于两边对照。`serde` 用 `camelCase` —— 渲染层是 TypeScript。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// 文本内容。图片条目是空串（渲染层只拿 `imageFile` 去请求缩略图）。
    #[serde(default)]
    pub text: String,
    /// `"text"` / `"image"`。**缺省视为 text** —— 图片支持之前写下的条目没有这个字段。
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    pub timestamp: i64,
    /// 列表里显示的摘要。
    #[serde(default)]
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

impl Entry {
    pub fn is_image(&self) -> bool {
        self.kind.as_deref() == Some("image")
    }

    pub fn is_pinned(&self) -> bool {
        // 缺省视为未固定 —— 老条目没有这个字段。
        self.pinned.unwrap_or(false)
    }
}

/// 面板配置。默认值照旧实现 `clipboard-enhancer.ts:63-69`，**唤起键位除外**（T-409）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub max_days: u32,
    pub max_items: usize,
    pub accelerators: Vec<String>,
    pub hide_on_blur: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            max_days: 7,
            max_items: 100,
            // T-409：用户点名要 `Alt+V`（原先照旧实现写 `Ctrl+Shift+V`）。
            // 历史上的那个默认值由 `disk::load_config` 里的迁移拉过来。
            accelerators: vec![DEFAULT_ACCELERATOR.to_string()],
            hide_on_blur: true,
        }
    }
}

/// 剪贴板面板的默认唤起键位（T-409）。
pub const DEFAULT_ACCELERATOR: &str = "Alt+V";

/// 历史默认键位（旧实现 `clipboard-enhancer.ts:63-69` 同值）。**只作迁移判据**。
pub const LEGACY_DEFAULT_ACCELERATOR: &str = "Ctrl+Shift+V";
