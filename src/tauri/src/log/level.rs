//! 日志等级（T-381）。
//!
//! 换壳时只搬了「写文件」和「读文件」，把「谁按什么等级写」丢在了路上：
//! `log:write` 在 `bridge/local_channel.rs` 里是 `Ok(json!(null))`、
//! `WISHFUL_CLAW_LOG_LEVEL` 设了没人读 —— 于是设置→系统→日志 那个下拉只存不生效，
//! 渲染层的 `console.warn` 一条都进不了文件。
//!
//! 2026-11-18 实测：当天日志 577 行全是 `[INFO]`，来源里压根没有 `renderer`。
//!
//! 单独成文件是因为 `log.rs` 本来就在 450 行上下，加完这套分级直接顶穿 500 行门禁
//! （T-330 那条「超标就当场拆」的规矩）。边界很干净：**判等级 + 读设置** 在这里，
//! **怎么落盘、落到哪个文件** 仍在 `log.rs`。

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use super::append;

/// 与 `src/shared/logging.ts` 的 `LogLevel` 同序：数字越大越吵。
/// 判据是 `(level as u8) <= (min_level as u8)` 才写盘。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Level {
    Error = 0,
    Warn = 1,
    Info = 2,
    Debug = 3,
}

impl Level {
    fn parse(name: &str) -> Option<Level> {
        match name.trim().to_ascii_lowercase().as_str() {
            "error" => Some(Level::Error),
            "warn" | "warning" => Some(Level::Warn),
            "info" => Some(Level::Info),
            "debug" => Some(Level::Debug),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Level::Error => "ERROR",
            Level::Warn => "WARN",
            Level::Info => "INFO",
            Level::Debug => "DEBUG",
        }
    }

    /// 设置里存的那种小写名（与 `src/shared/logging.ts` 的 `LogLevel` 一致）。
    fn as_config_str(self) -> &'static str {
        match self {
            Level::Error => "error",
            Level::Warn => "warn",
            Level::Info => "info",
            Level::Debug => "debug",
        }
    }
}

/// 进程级最低等级。
///
/// ## 默认值必须是 `Error`（T-552）
///
/// `src/shared/logging.ts:10` 的 `DEFAULT_LOG_LEVEL` 是 `'error'` ——
/// 那是设置页显示、也是持久化契约。本模块原先把初始值写成 `Info`，并且
/// `apply_level_from_settings` 读不到设置时回落 `min_level()`（即 `Info`），
/// 于是新机器上「设置页写着仅错误」而壳侧实际按 `Info` 落盘：**显示与实际不一致**。
/// 2026-12-02 新电脑实测正是如此（设置仅错误，日志里仍是成片 `[INFO]`）。
///
/// 原先 `Info` 的理由是「降到 error 会让启动日志消失」—— 那个担心不成立：
/// 壳自身日志走 `log_from` / `append`，本来不受这里管。
/// T-557 之后壳自身也经这里过滤了，这个默认值才真正管住整个日志文件。
pub(super) static MIN_LEVEL: AtomicU8 = AtomicU8::new(Level::Error as u8);

/// 环境变量钉住的等级。钉住之后设置页的改动不生效（与 Electron
/// `hasEnvLogLevelOverride` 同语义：手动设了环境变量的人，就是要那段原始噪音）。
pub(super) static LEVEL_PINNED: AtomicBool = AtomicBool::new(false);

/// 读 `WISHFUL_CLAW_LOG_LEVEL`。有效则钉住并返回，否则返回 `None`。
pub fn init_level_from_env() -> Option<Level> {
    let raw = std::env::var("WISHFUL_CLAW_LOG_LEVEL").ok()?;
    let level = Level::parse(&raw)?;
    MIN_LEVEL.store(level as u8, Ordering::Relaxed);
    LEVEL_PINNED.store(true, Ordering::Relaxed);
    Some(level)
}

/// 构建默认等级。已被环境变量钉住时不覆盖。
pub fn set_build_default_level(level: Level) {
    if LEVEL_PINNED.load(Ordering::Relaxed) {
        return;
    }
    MIN_LEVEL.store(level as u8, Ordering::Relaxed);
}

pub fn min_level() -> Level {
    match MIN_LEVEL.load(Ordering::Relaxed) {
        0 => Level::Error,
        1 => Level::Warn,
        2 => Level::Info,
        _ => Level::Debug,
    }
}

/// 设置页保存后调用：返回**实际生效**的等级（被钉住时就是钉住那个值）。
pub fn set_min_level(name: &str) -> Level {
    let wanted = Level::parse(name).unwrap_or(Level::Info);
    if LEVEL_PINNED.load(Ordering::Relaxed) {
        return min_level();
    }
    MIN_LEVEL.store(wanted as u8, Ordering::Relaxed);
    wanted
}

/// 从 `settings/general.json` 的 `wishfulclaw-settings.state.logLevel` 取等级。
///
/// 不借 `bridge::settings_store`：那个模块是私有子模块，且它的「损坏塌成空表」
/// 语义在这里不需要 —— 读不出来就用默认值，不回写任何东西。
pub(super) fn level_from_settings(data_dir: &Path) -> Option<&'static str> {
    let text = fs::read_to_string(data_dir.join("settings").join("general.json")).ok()?;
    let root: serde_json::Value = serde_json::from_str(&text).ok()?;
    let raw = root
        .get("wishfulclaw-settings")?
        .get("state")?
        .get("logLevel")?
        .as_str()?;
    Level::parse(raw).map(Level::as_config_str)
}

/// 启动时 seed + 设置页保存后重读。被环境变量钉住时不动。
///
/// 读不到设置（新机器、文件还没写出来）时**必须回落 `error`**，与
/// `DEFAULT_LOG_LEVEL` 对齐；回落 `min_level()` 会让「出厂默认」这件事
/// 随进程初始值漂移，正是 T-552 那条不一致的来源。
pub fn apply_level_from_settings(data_dir: &Path) -> Level {
    match level_from_settings(data_dir) {
        Some(name) => set_min_level(name),
        None => set_min_level("error"),
    }
}

/// 按构建形态决定等级：**dev 构建全开，打包版听设置**。
///
/// 用户口径（2026-11-18 10:50）：「不是应该 dev 模式就是调试么」。
/// 确实 —— 开发环境不该先把人推到设置页调一趟再去复现问题，
/// 尤其是取证类问题（[T-376](../.../T-376.md) 的抖动）本来就难撞上。
///
/// 代价说清楚：dev 下设置页的等级不生效（下拉仍是可改的，只是壳侧不采纳）；
/// 想降噪就 `WISHFUL_CLAW_LOG_LEVEL=warn` 启动，那条路径优先级最高。
pub fn apply_level_for_build(data_dir: &Path, dev_all: bool) -> Level {
    if dev_all {
        if LEVEL_PINNED.load(Ordering::Relaxed) {
            return min_level();
        }
        return set_min_level("debug");
    }
    apply_level_from_settings(data_dir)
}

/// 带等级的写入：低于 `min_level` 的直接丢。返回是否真的写盘（给测试用）。
///
/// ## T-557：壳自身也走这里
///
/// 原本只给渲染层用，壳自身来源（`main` / `worker` / `bridge` / `crash` …）走
/// `log::log_from` 无条件落盘 —— 「诊断骨架不能静音」。结果是设置页的「仅错误」
/// 只对渲染层和 sidecar 转发生效，启动那几十条 `INFO` 照旧全写（2026-12-02 实测）。
///
/// 现在 `log_from` 先按 `classify` 判等级再进来：健康启动流是 `INFO`（被过滤），
/// 失败分支升 `ERROR`（永远保留）。静音风险由「判据宁多不漏」承担。
pub fn log_at(level_name: &str, source: &str, message: &str) -> bool {
    let level = Level::parse(level_name).unwrap_or(Level::Info);
    if (level as u8) > (min_level() as u8) {
        return false;
    }
    append(level.as_str(), source, message);
    true
}
