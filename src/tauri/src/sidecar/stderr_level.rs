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

use crate::log::classify::{level_name as shared_level_name, looks_like_error, looks_like_warn};
use crate::log::Level;

/// 给一行 stderr 判等级。
pub(super) fn classify(line: &str) -> Level {
    // 显式标记优先：sidecar 自己已经判过级（T-557）。
    // 现状：插件出口的**首次**失败会把 `[ERROR]` 写进行首，而它同时含 `→ 404`，
    // 若不先看标记，下面 `egress_status` 会把它降回 `INFO` —— 默认「仅错误」下
    // 就变成「市场卡在加载、日志一片空白」。
    if line.contains("[ERROR]") {
        return Level::Error;
    }
    if line.contains("[WARN]") {
        return Level::Warn;
    }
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

/// 像错误的文本：宁多不漏。判据已抽到 `log/classify.rs`（T-557），与壳自身共用。
///
/// 行内提到「失败」时还要排除 `失败 0` 这类统计尾巴，那个细节也在共享模块里。
/// 见 [`crate::log::classify::looks_like_error`]。
///

/// 给一行等级取落盘用的名字。映射与 `log/classify.rs::level_name` 同一份。
pub(super) fn level_name(level: Level) -> &'static str {
    shared_level_name(level)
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
    fn zero_failure_count_is_not_error() {
        // T-555 现场原句：一次正常装配，却被当成 ERROR 落盘。
        assert_eq!(
            classify("[extension] dshmarket 补丁行：1 条（启动 0 / 失败 0）"),
            Level::Info
        );
        assert_eq!(classify("补丁行：1 条（启动 0 / 失败: 0）"), Level::Info);
    }

    #[test]
    fn nonzero_failure_count_is_still_error() {
        // 计数不为 0 就是真失败，不能跟着一起放过。
        assert_eq!(
            classify("[extension] 补丁行：2 条（启动 1 / 失败 1）"),
            Level::Error
        );
    }

    #[test]
    fn explicit_error_marker_wins_over_egress_status() {
        // T-557 现场：市场卡在「正在加载插件目录」，默认「仅错误」下日志完全空白。
        // sidecar 对失败路由的首次命中标了 [ERROR]，不能被 `→ 404` 降回去。
        assert_eq!(
            classify("[extension] [ERROR] 插件出口 GET /dsh-market/installed → 404"),
            Level::Error
        );
        assert_eq!(
            classify("[extension] 插件出口 GET /dsh-market/installed → 404"),
            Level::Info
        );
    }

    #[test]
    fn level_name_matches_settings_vocabulary() {
        assert_eq!(level_name(Level::Error), "error");
        assert_eq!(level_name(Level::Warn), "warn");
        assert_eq!(level_name(Level::Info), "info");
    }
}
