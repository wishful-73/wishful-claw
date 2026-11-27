//! 主窗口快捷键配置（`main-window:get-config` / `main-window:update-config`，T-177）。
//!
//! 对应旧实现 `src/main/main-window-config.ts`。设置 → 快捷键 → **主窗口** tab 是
//! 这个面板的默认 tab，所以在 T-177 之前用户一进「快捷键」看到的就是空白
//! —— 两条通道壳侧都没实现，兜底猜成 `main-window/get-config` 发给 worker，
//! worker 没有这个方法，界面拿到 `undefined` 就渲染成空。
//!
//! ## 两个默认值是有意的
//!
//! **`accelerators: ["Alt+B"]` + `enabled: true`**（T-409 改）：用户 2026-11-19 点名要
//! 「快速唤起默认 `Alt+B`」。本来是空数组 + `enabled: false`，理由是「全局快捷键是独占的，
//! 默认值撞键会被算到我们头上」—— 那条仍然成立，但优先级被降到下面：自用场景下
//! 「装完就能按」比「一个键都不抢」重要。撞键（被别的程序占用）时 `register_toggle`
//! 只记一行日志，不会把界面弄成失效状态。
//!
//! **`hideWindowOnLaunch: false`**：登录启动什么都不显示，跟启动失败在用户看来
//! 没有区别，尤其对没要求过这个行为的用户。只有显式开启才让开机进托盘。
//!
//! ## 与剪贴板配置的一处**有意的不同**
//!
//! `clipboard_history::apply_config_patch` 在存下来的键位列表为空时会回落到默认
//! 键位；这里**不能**那样 —— 「一个都不绑」在这个面板里是用户的真实选择，
//! 回落到默认值等于悄悄把他刚清掉的快捷键又绑回去。见 `apply_config_patch`。
//! 所以 T-409 只改 `Default`、**不做空数组迁移**：没碰过这块（文件不存在）⇒ 拿到
//! `Alt+B`；文件里显式写 `[]` ⇒ 尊重空。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};

/// 配置文件名。旧实现 `main-window-config.ts:57` 用 `join(resolveDataDir(), ...)`，
/// 文件名本身是 `main-window-config.json`。
pub const CONFIG_FILE_NAME: &str = "main-window-config.json";

/// 主窗口 tab 的整份配置。
///
/// 字段顺序与旧实现 `MainWindowConfig` 一致，便于两边对照；`camelCase` 是因为
/// 渲染层是 TypeScript。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 显示/隐藏快捷键总开关。
    pub enabled: bool,
    /// 切换主窗口显示状态的全局快捷键。
    pub accelerators: Vec<String>,
    /// 由系统登录项启动时，直接进托盘不弹窗。
    pub hide_window_on_launch: bool,
}

impl Default for Config {
    /// T-409：用户要「快速唤起默认 `Alt+B`」。旧默认是 `enabled: false` + 空数组，
    /// 理由见模块头 —— 现在换成「能用优先」，但**不**把历史空数组迁移过来。
    fn default() -> Self {
        Self {
            enabled: true,
            accelerators: vec![DEFAULT_ACCELERATOR.to_string()],
            hide_window_on_launch: false,
        }
    }
}

/// 主窗口显示/隐藏（快速唤起）的默认键位（T-409）。
pub const DEFAULT_ACCELERATOR: &str = "Alt+B";

/// 读配置。文件缺失或损坏一律回默认值。
///
/// 逐字段合并而不是整体 `from_str::<Config>`：用户手改配置少写一个字段时，
/// 整体反序列化会整份作废，等于把他改过的其它字段一起丢掉。
pub fn load_config(dir: &Path) -> Config {
    let Ok(text) = std::fs::read_to_string(dir.join(CONFIG_FILE_NAME)) else {
        return Config::default();
    };
    let Ok(parsed) = serde_json::from_str::<JsonValue>(&text) else {
        return Config::default();
    };
    apply_config_patch(&Config::default(), &parsed)
}

/// 写配置。失败只留痕，不向上抛 —— 内存里的值仍然管本次会话。
pub fn save_config(dir: &Path, config: &Config) {
    let _ = std::fs::create_dir_all(dir);
    let Ok(text) = serde_json::to_string_pretty(config) else {
        return;
    };
    if let Err(error) = std::fs::write(dir.join(CONFIG_FILE_NAME), text) {
        crate::log::log_from("main-window", &format!("配置写盘失败：{error}"));
    }
}

/// 从渲染层传来的 `Partial<Config>` 合并。
///
/// 渲染端传的是 `Partial<MainWindowConfig>`（旧实现 `registerMainWindowHandlers`
/// 的泛型就是 `Partial<MainWindowConfig>`）—— **只带改动字段**，所以逐字段
/// 判存在，不能整体反序列化。
pub fn apply_config_patch(current: &Config, patch: &JsonValue) -> Config {
    let mut next = current.clone();
    if let Some(value) = patch.get("enabled").and_then(|v| v.as_bool()) {
        next.enabled = value;
    }
    if let Some(items) = patch.get("accelerators").and_then(|v| v.as_array()) {
        // **去重 + 去空白，但不回落默认值**（见模块头）。
        // 去重照旧实现 `indexOf(value) === index`：同一个键位注册两次，第二次必然
        // 失败并报「被占用」，用户会以为自己键位冲突。
        let mut seen: Vec<String> = Vec::new();
        for item in items.iter().filter_map(|item| item.as_str()) {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !seen.iter().any(|existing| existing == trimmed) {
                seen.push(trimmed.to_string());
            }
        }
        next.accelerators = seen;
    }
    if let Some(value) = patch.get("hideWindowOnLaunch").and_then(|v| v.as_bool()) {
        next.hide_window_on_launch = value;
    }
    next
}

/// 运行期状态：内存里的配置 + 落盘目录。
///
/// 与 `clipboard_history::Store` 的差别：那边还要管一个历史列表和 dirty 标记，
/// 这里只有一份小配置，改一次写一次盘就够了（用户改配置的频率是分钟级，不是
/// 250 ms 轮询级）。
pub struct Store {
    inner: std::sync::Mutex<Config>,
    dir: PathBuf,
}

impl Store {
    pub fn load(dir: &Path) -> Self {
        Self {
            inner: std::sync::Mutex::new(load_config(dir)),
            dir: dir.to_path_buf(),
        }
    }

    /// 锁中毒时照常取用：里面是纯配置数据，没有「被破坏后继续用会出错」的不变量。
    /// 宁可带着可能不一致的状态继续，也不要让用户改个设置就把壳搞崩。
    fn lock(&self) -> std::sync::MutexGuard<'_, Config> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn config(&self) -> Config {
        self.lock().clone()
    }

    /// 合并 patch、落盘、返回合并后的整份配置。
    pub fn update(&self, patch: &JsonValue) -> Config {
        let next = {
            let mut guard = self.lock();
            *guard = apply_config_patch(&guard, patch);
            guard.clone()
        };
        save_config(&self.dir, &next);
        next
    }
}

/// 配置的 JSON 形状（`main-window:get-config` 的返回值，也是 update 的返回基底）。
pub fn config_to_json(config: &Config) -> JsonValue {
    json!({
        "enabled": config.enabled,
        "accelerators": config.accelerators,
        "hideWindowOnLaunch": config.hide_window_on_launch,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `Partial` 语义：没传的字段原样保留。
    #[test]
    fn patch_only_touches_present_fields() {
        let current = Config {
            enabled: false,
            accelerators: vec!["Ctrl+Alt+W".into()],
            hide_window_on_launch: true,
        };
        let next = apply_config_patch(&current, &json!({ "enabled": true }));
        assert!(next.enabled);
        assert_eq!(next.accelerators, current.accelerators);
        assert!(next.hide_window_on_launch);
    }

    /// **空数组是真实选择**，不能回落默认值 —— 这是本模块与剪贴板配置的关键差别。
    #[test]
    fn empty_accelerators_stay_empty() {
        let next = apply_config_patch(&Config::default(), &json!({ "accelerators": [] }));
        assert!(next.accelerators.is_empty());
    }

    /// 去重：同一个键位注册两次，第二次必然报「被占用」，会误导用户。
    #[test]
    fn duplicate_accelerators_are_deduped() {
        let next = apply_config_patch(
            &Config::default(),
            &json!({ "accelerators": ["Ctrl+Alt+W", "Ctrl+Alt+W", "Ctrl+Alt+Q"] }),
        );
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+W", "Ctrl+Alt+Q"]);
    }

    /// 空白键位直接丢掉（渲染层的输入框允许留空再删）。
    #[test]
    fn blank_accelerators_are_dropped() {
        let next = apply_config_patch(
            &Config::default(),
            &json!({ "accelerators": ["  ", "", "Ctrl+Alt+W"] }),
        );
        assert_eq!(next.accelerators, vec!["Ctrl+Alt+W"]);
    }

    /// 默认值（T-409）：开箱就绑 `Alt+B`，但不隐藏启动。
    ///
    /// 「开箱就绑」是用户 2026-11-19 的明确要求；`hideWindowOnLaunch` 依旧默认关
    /// （登录启动什么都不显示，跟启动失败在用户看来没区别）。
    #[test]
    fn defaults_bind_alt_b_but_not_hidden_launch() {
        let config = Config::default();
        assert!(config.enabled);
        assert_eq!(config.accelerators, vec![DEFAULT_ACCELERATOR.to_string()]);
        assert_eq!(DEFAULT_ACCELERATOR, "Alt+B");
        assert!(!config.hide_window_on_launch);
    }

    /// 写出去的 JSON 必须是渲染层读的 `camelCase` 键名。
    #[test]
    fn json_uses_camel_case() {
        let value = config_to_json(&Config::default());
        assert!(value.get("hideWindowOnLaunch").is_some());
        assert!(value.get("hide_window_on_launch").is_none());
    }
}
