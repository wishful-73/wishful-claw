//! sidecar stderr 行的等级判定（T-552）。
//!
//! ## 为什么需要这一层
//!
//! sidecar 是壳托管的**子进程**，它的诊断只能走 stderr（stdout 是 MessagePack 帧流）。
//! `spawn.rs` 的转发泵原来把每一行都当 `[INFO]` 全量落盘 —— 而「插件出口 4xx」
//! 这类业务噪音会成片出现（T-545 实测每秒十条），于是设置页的「仅错误」形同虚设，
//! 真正的错误反倒被淹没。
//!
//! 这一层只做一件事：**给每行判一个等级**，让转发泵能按 `logLevel` 分流。
//!
//! ## 判据的保守方向
//!
//! **降级只对一种情况生效**：能明确认出是插件出口的 4xx（`插件出口 GET /x → 404`）。
//! 其余一律不降 —— 认不出就当 `INFO`（受级别约束），但任何看起来像错误的行
//! （`失败` / `Error` / `panic` / `ERR_*` …）都要判 `ERROR`。
//!
//! 宁可多记，不可漏记：升级只会多出一行，降级会直接丢掉排查线索。T-545 排查
//! 走了整整一天，就是因为真错误被 404 淹着看不见。

use crate::log::Level;

/// 给一行 stderr 判等级。
pub(super) fn classify(line: &str) -> Level {
    // 插件出口是唯一能**精确**判定的类别：状态码在行里。
    if let Some(status) = egress_status(line) {
        return if status >= 500 { Level::Error } else { Level::Info };
    }
    if looks_like_error(line) {
        return Level::Error;
    }
    if looks_like_warn(line) {
        return Level::Warn;
    }
    Level::Info
}

/// 从 `[extension] 插件出口 GET /dsh-startup/config → 404` 里取状态码。
///
/// 只认 `插件出口` 之后、`→` 后面的数字。取不到就返回 `None`（交回通用判据）。
fn egress_status(line: &str) -> Option<u16> {
    let idx = line.find("插件出口")?;
    let rest = &line[idx..];
    let arrow = rest.rfind('→')?;
    let tail = rest[arrow..].trim_start_matches('→').trim_start();
    let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// 像错误的行：宁多不漏。
fn looks_like_error(line: &str) -> bool {
    const NEEDLES: [&str; 9] = [
        "失败",
        "错误",
        "Error",
        "ERROR",
        "error",
        "exception",
        "Exception",
        "panic",
        "ERR_",
    ];
    if NEEDLES.iter().any(|needle| line.contains(needle)) {
        return true;
    }
    // `TypeError:` / `RangeError:` 这类在 JS 栈里很常见，上面已被 `error` 覆盖。
    line.contains(" at ")
}

/// 像警告的行。
fn looks_like_warn(line: &str) -> bool {
    line.contains("警告") || line.contains("WARN") || line.contains("warn")
}

/// 给一行等级取落盘用的名字（与 `log/level.rs::Level::as_config_str` 同义，
/// 那边是私有方法，这里只映射我们要用到的三种）。
pub(super) fn level_name(level: Level) -> &'static str {
    match level {
        Level::Error => "error",
        Level::Warn => "warn",
        Level::Info => "info",
        Level::Debug => "debug",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn egress_4xx_is_info() {
        // T-545 现场原句：这条每秒十条，是「仅错误」下最该被压掉的噪音。
        assert_eq!(
            classify("[extension] 插件出口 GET /dsh-startup/config → 404"),
            Level::Info
        );
    }

    #[test]
    fn egress_5xx_is_error() {
        // 5xx 是插件自己烧了，不能一起压掉。
        assert_eq!(
            classify("[extension] 插件出口 POST /dsh/install → 500"),
            Level::Error
        );
    }

    #[test]
    fn egress_without_space_after_arrow() {
        assert_eq!(classify("插件出口 GET /x →404"), Level::Info);
    }

    #[test]
    fn invoke_failure_is_error() {
        // bridge.mjs:165 —— 这条决定「插件服务端半装没装上」，必须留。
        assert_eq!(
            classify("invoke extension-js/list-tools 失败: 未注册"),
            Level::Error
        );
    }

    #[test]
    fn stack_frame_is_error() {
        assert_eq!(
            classify("    at file:///D:/x/dsh-loader.mjs:12:9"),
            Level::Error
        );
        assert_eq!(classify("TypeError: Cannot read properties of null"), Level::Error);
    }

    #[test]
    fn plain_output_is_info() {
        assert_eq!(classify("loaded 59 plugin routes"), Level::Info);
    }

    #[test]
    fn warn_keyword_is_warn() {
        assert_eq!(classify("WARN 未登记 channel: foo:bar"), Level::Warn);
    }

    #[test]
    fn level_name_matches_settings_vocabulary() {
        assert_eq!(level_name(Level::Error), "error");
        assert_eq!(level_name(Level::Warn), "warn");
        assert_eq!(level_name(Level::Info), "info");
    }
}
