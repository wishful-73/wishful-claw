//! 日志行的等级判定（T-552 起用于 sidecar stderr，T-557 起壳自身日志同一套）。
//!
//! ## 为什么单独成文件
//!
//! 同一个问题被修过两次，两次都是「这一路日志不受设置约束」：
//!
//! - **T-552**：sidecar 是壳托管的子进程，诊断只能走 stderr，转发泵原来一律当
//!   `[INFO]` 落盘，「插件出口 4xx」成片刷屏；
//! - **T-557**：壳自身（`log_from`）是**直接** `append("INFO", …)`，连判都不判 ——
//!   设置页写着「仅错误」，日志里照样几十条启动 INFO。
//!
//! 两次都是「判据散在各处」。判据留一份，两边都用，才不会第三次漂移。
//!
//! ## 判据的保守方向
//!
//! **降级只对能明确认出的事情生效**，其余不降：认不出就当 `INFO`（受级别约束），
//! 但任何看起来像错误的行（`失败` / `错误` / `Error` / `panic` / `ERR_*` / JS 栈帧）
//! 都要判 `ERROR`。宁可多记，不可漏记 —— 升级只是多一行，降级会丢排查线索。

use super::Level;

/// 给一段日志文本判等级。
///
/// 壳自身消息（`[main] 托盘已创建`）与 sidecar stderr 行（`invoke … 失败: 未注册`）
/// 走同一套关键词。区别只在 `sidecar::stderr_level` 会先试 egress 状态码（那边有
/// 「插件出口 … → 404」这种可精确判定的形状），壳自身没有。
pub(crate) fn classify_message(message: &str) -> Level {
    if is_status_line(message) {
        return Level::Info;
    }
    if looks_like_error(message) {
        return Level::Error;
    }
    if looks_like_warn(message) {
        return Level::Warn;
    }
    Level::Info
}

/// 完成态 / 参数说明行：带错误词但是**正常**的（T-557 现场实测）。
///
/// 两条都是误升级：
///
/// - `崩溃取证已就绪：panic hook + SEH filter` —— 说的是取证机制装好了，
///   含 `崩溃` / `panic`；
/// - `调度器已安装：… 失败 30 分钟退避` —— `失败 30 分钟` 是重试策略参数，
///   说的是「失败后退避 30 分钟」，不是「失败了 30 分钟」。
///
/// 只看**第一个冒号之前**的短语：那是主句，冒号后面是详情/参数。主句已经说完
/// 「装好了 / 起好了」，后面再出现错误词也稀缺。混合句（`已启动，但 XX 失败`）
/// 会被当 INFO —— 这是关键词法无法回避的代价，换来的是一栏不含假阳性。
fn is_status_line(message: &str) -> bool {
    const DONE: [&str; 8] = [
        "已就绪",
        "已安装",
        "已创建",
        "已启动",
        "已连接",
        "已注册",
        "已启用",
        "已生效",
    ];
    let head = message
        .split(['：', ':'])
        .next()
        .unwrap_or(message);
    // 主句自己就带「失败 / 错误 / 异常」的，不进白名单（`日志已就绪，但 XX 启动失败`）。
    let head_is_clean = ["失败", "错误", "异常", "中止"]
        .iter()
        .all(|bad| !head.contains(bad));
    if head_is_clean && DONE.iter().any(|done| head.contains(done)) {
        return true;
    }
    // 「日志等级：Error（读自设置或默认值）」—— 等级名本身带 Error，
    // 但它只是一句配置回显，不是事故。
    message.starts_with("日志等级")
}

/// 像错误的文本：宁多不漏。
pub(crate) fn looks_like_error(line: &str) -> bool {
    const NEEDLES: [&str; 13] = [
        "错误",
        "失败",
        "异常",
        "崩溃",
        "中止",
        "无法",
        "Error",
        "ERROR",
        "error",
        "exception",
        "Exception",
        "panic",
        "ERR_",
    ];
    // `失败` 单独走 `mentions_failure`：`失败 0` 是统计尾巴，不是事故。
    if NEEDLES
        .iter()
        .filter(|n| **n != "失败")
        .any(|needle| line.contains(needle))
    {
        return true;
    }
    if mentions_failure(line) {
        return true;
    }
    // `TypeError:` / `RangeError:` 这类在 JS 栈里很常见，上面已被 `error` 覆盖；
    // 这一条兜住缩进过的栈帧。
    line.contains(" at ")
}

/// 文本里提到「失败」，且**不是** `失败 0` 这种统计尾巴。
///
/// 现场原句：`[extension] dshmarket 补丁行：1 条（启动 0 / 失败 0）` —— 这是一次
/// **正常**装配的结果，原来被 `contains("失败")` 一律升成 ERROR，于是「仅错误」下
/// 冒出一条看着像事故的 ERROR，比 404 还误导人。计数为 0 就说明没失败。
fn mentions_failure(line: &str) -> bool {
    let mut rest = line;
    while let Some(idx) = rest.find("失败") {
        let after = rest[idx + "失败".len()..].trim_start();
        let after = after
            .trim_start_matches(|c: char| c == ':' || c == '：' || c == '=')
            .trim_start();
        // `失败 0` / `失败: 0` / `失败=0`：统计尾巴，跳过这次命中接着找
        if after.starts_with('0') && !after[1..].starts_with(|c: char| c.is_ascii_digit()) {
            rest = after;
            continue;
        }
        return true;
    }
    false
}

/// 像警告的文本。
pub(crate) fn looks_like_warn(line: &str) -> bool {
    line.contains("警告") || line.contains("WARN") || line.contains("warn")
}

/// 落盘用的等级名（与设置页词汇一致）。与 `level.rs::Level` 的私有映射同义，
/// 但那个是 private，跨模块拿不到。
pub(crate) fn level_name(level: Level) -> &'static str {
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
    fn healthy_startup_lines_are_info() {
        // T-557 现场：设置是「仅错误」，这些却全部落盘。
        assert_eq!(classify_message("WishfulWork 2.0.11 启动"), Level::Info);
        assert_eq!(classify_message("托盘已创建"), Level::Info);
        assert_eq!(classify_message("worker pipe 已连接"), Level::Info);
        assert_eq!(classify_message("剪贴板捕获已启动"), Level::Info);
        assert_eq!(
            classify_message("调度器已安装: enabled=true schedule=Nightly"),
            Level::Info
        );
    }

    #[test]
    fn failure_lines_stay_error() {
        // 这些是启动日志里真实存在的失败分支，过滤后必须留下。
        assert_eq!(classify_message("托盘创建失败: 句柄无效"), Level::Error);
        assert_eq!(classify_message("worker 启动失败: 管道被占用"), Level::Error);
        assert_eq!(classify_message("配置写盘失败：拒绝访问"), Level::Error);
        assert_eq!(classify_message("启动中止: 单实例锁打不开"), Level::Error);
        assert_eq!(classify_message("panic: 空指针"), Level::Error);
        assert_eq!(classify_message("崩溃现场：crash/crash-live.txt"), Level::Error);
    }

    #[test]
    fn zero_failure_count_is_not_error() {
        // T-555 现场原句：一次正常装配，却被当成 ERROR 落盘。
        assert_eq!(
            classify_message("[extension] dshmarket 补丁行：1 条（启动 0 / 失败 0）"),
            Level::Info
        );
        assert_eq!(classify_message("补丁行：1 条（启动 0 / 失败: 0）"), Level::Info);
    }

    #[test]
    fn nonzero_failure_count_is_still_error() {
        assert_eq!(
            classify_message("[extension] 补丁行：2 条（启动 1 / 失败 1）"),
            Level::Error
        );
    }

    #[test]
    fn warn_keyword_is_warn() {
        assert_eq!(classify_message("WARN 未登记 channel: foo:bar"), Level::Warn);
        assert_eq!(classify_message("警告：快捷键冲突"), Level::Warn);
    }

    #[test]
    fn level_name_matches_settings_vocabulary() {
        assert_eq!(level_name(Level::Error), "error");
        assert_eq!(level_name(Level::Warn), "warn");
        assert_eq!(level_name(Level::Info), "info");
        assert_eq!(level_name(Level::Debug), "debug");
    }

    #[test]
    fn completion_lines_are_not_errors() {
        // 2026-12-02 L2 现场：这三条在「仅错误」下被误升级，ERROR 栏全是正常信息。
        assert_eq!(
            classify_message("崩溃取证已就绪：panic hook + SEH filter，现场写 crash/crash-live.txt"),
            Level::Info
        );
        assert_eq!(
            classify_message(
                "调度器已安装：北京 08:00 后错开触发，首跳立即判，失败 30 分钟退避（当日最多 8 次）"
            ),
            Level::Info
        );
        assert_eq!(
            classify_message("日志等级：Error（读自设置或默认值）"),
            Level::Info
        );
        // 完成态不能把真失败一起吞了。
        assert_eq!(classify_message("托盘创建失败: 句柄无效"), Level::Error);
        assert_eq!(classify_message("日志已就绪，但 sidecar 启动失败: 拒绝访问"), Level::Error);
    }
}
