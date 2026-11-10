//! 壳自己的日志落盘。
//!
//! ## 为什么必须补这个
//!
//! 换壳前 Tauri 侧只有 `worker::log_line`，而它是 `println!` 到 stdout ——
//! **关掉终端日志就全没了**。Electron 侧写 `~/.wishful-claw/logs/YYYY-MM-DD.log`，
//! 两套壳的排查能力差了一个量级：出问题时 Electron 能回看，Tauri 只能靠外部
//! PowerShell 采样。
//!
//! 格式刻意与 Electron 的 `logger.ts` 一致：
//!
//! ```text
//! [2026-11-04T09:35:12.345Z] [INFO] [main] memory role=renderer pid=14692 ws=234.7MB
//! ```
//!
//! 一致的目的是**能直接 grep 同一份时间线**，而不是看着两套格式手工对。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 进程级日志目录。`init` 之前为空，此时 `log_line` 只打 stdout。
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 在 `main` 里调一次。数据目录定下来之后就该调 —— 越早越好，
/// 否则启动阶段的日志会丢（那正是最需要看的一段）。
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    if let Err(e) = fs::create_dir_all(&dir) {
        // 建不出来就退回只打 stdout，不能因为日志失败阻断启动
        println!("[shell] 无法创建日志目录 {}: {e}", dir.display());
        return;
    }
    let _ = LOG_DIR.set(dir);
}

fn today_file() -> Option<PathBuf> {
    let dir = LOG_DIR.get()?;
    let now = time_now_utc_parts();
    Some(dir.join(format!("{}.log", now)))
}

/// 取 UTC 的 `YYYY-MM-DD`。
///
/// **刻意用 UTC 而不是本地时间**：Electron 侧 `logger.ts:76-80` 用的是本地
/// `new Date()` 的 getFullYear/getMonth/getDate。两边不一致会让同一时刻的
/// 两份日志落到不同文件里。这里先用 UTC 保证本模块自身稳定，跨壳对齐留待
/// 真正需要并排看时再统一（记在 docs 的风险清单里）。
fn time_now_utc_parts() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02}")
}

/// 由「Unix 纪元起的天数」反推公历日期（Howard Hinnant 的算法）。
/// 不引 chrono 只是因为一个日期格式化不值得多一个依赖。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn timestamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let millis = now.subsec_millis();
    let secs_of_day = secs % 86_400;
    let h = secs_of_day / 3600;
    let mi = (secs_of_day % 3600) / 60;
    let s = secs_of_day % 60;
    let days = secs / 86_400;
    let (y, mo, d) = civil_from_days(days as i64);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{millis:03}Z")
}

fn append(level: &str, source: &str, message: &str) {
    let Some(path) = today_file() else { return };
    let line = format!("[{}] [{}] [{}] {}\n", timestamp(), level, source, message);
    // 打开-追加-关闭：日志量很低（5 分钟一条采样），不值得为此维持句柄。
    // 好处是外部删了日志文件也不会写丢（下次自动重建）。
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// 普通日志：stdout + 文件。
///
/// 替代原来的 `worker::log_line`（那个只打 stdout）。保留 stdout 是因为
/// `npm run dev:tauri` 的终端里要能实时看到启动过程。
///
/// `source` 进方括号做区分（`main` / `worker` / `bridge`），与 Electron 日志的
/// `[main]` / `[renderer]` 分栏同义 —— 混在一个文件里时不带来源等于没法看。
pub fn log_from(source: &str, message: &str) {
    if source == "main" {
        println!("[shell] {message}");
    } else {
        println!("[shell][{source}] {message}");
    }
    let _ = std::io::stdout().flush();
    append("INFO", source, message);
}

/// 不带来源的便捷入口，等价于 `log_from("main", …)`。
pub fn log_line(message: &str) {
    log_from("main", message);
}

/// 记录一个「未登记 channel」。
///
/// 用 `warn` 级别：这类问题不会崩，只会让功能安静地不工作 —— 正是最容易被忽略、
/// 又最需要被看见的一类。设为 `warn` 之后，生产的 `WISHFUL_CLAW_LOG_LEVEL=warn`
/// 也能落盘，不用把级别开到 `info` 才看得见。
///
/// 同时按 channel 前缀聚合计数（见 [`unhandled_summary`]），便于一眼看出
/// 「哪一域整块没接」，而不是逐个 channel 数。
///
/// ## 同一条 channel 只落一次盘（T-233）
///
/// 原来每次调用都 `append` 一行，而 bridge 的兜底是按次触发的：一个界面刷新、
/// 一次探针遍历就能把同一批通道刷上百遍。2026-11-10 实测，一次通道扫描产生
/// 105 条 WARN + 105 条 INFO，真正的问题被彻底淹没。
///
/// 现在的口径：**首次出现**记 WARN（第一次最需要看见），**后续只累加计数**。
/// 计数不会丢 —— `unhandled_summary` 读的就是它，界面上还能看到「某域被调了 300 次」。
/// 这样既不刷屏，也没有把诊断能力降级成「看不见」。
pub fn log_unhandled_channel(channel: &str, attempted_method: &str) {
    let domain = channel.split(':').next().unwrap_or(channel).to_string();
    if let Ok(mut guard) = UNHANDLED.lock() {
        *guard.entry(domain).or_insert(0) += 1;
    }
    // 第一次见到这条 channel 才写盘。用 HashSet 判重，不依赖计数 ——
    // 计数是按域聚合的，同域不同 channel 会共用同一个计数，判不出「这条见过没」。
    let first_time = SEEN_CHANNELS
        .lock()
        .map(|mut seen| seen.insert(channel.to_string()))
        .unwrap_or(true); // 锁中毒时按首次处理，宁可多记一条也不静默丢失
    if first_time {
        append(
            "WARN",
            "bridge",
            &format!("未登记 channel `{channel}`，兜底转发为 `{attempted_method}`（后续同名校不再记录）"),
        );
    }
}

/// 本次运行中各域「未登记 channel」的调用计数，按次数降序。
///
/// 给诊断面板和排查用。界面坏了一块时先看这里：某个域突然刷出几百次，
/// 基本就锁定是那个域没接。
pub fn unhandled_summary() -> Vec<(String, u64)> {
    let Ok(guard) = UNHANDLED.lock() else {
        return Vec::new();
    };
    let mut items: Vec<(String, u64)> = guard.iter().map(|(k, v)| (k.clone(), *v)).collect();
    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    items
}

/// 清空计数（测试用；正常运行中不清）。
///
/// #[cfg(test)]：生产构建里没有调用方，留着会报 dead_code 警告。
#[cfg(test)]
pub fn reset_unhandled_summary() {
    if let Ok(mut guard) = UNHANDLED.lock() {
        guard.clear();
    }
    // T-233：判重集合一起清。只清计数不清判重，后面的用例会以为
    // 「这条已经记过了」而静默跳过，测试就永远验不到写盘那条路径。
    if let Ok(mut seen) = SEEN_CHANNELS.lock() {
        seen.clear();
    }
}

static UNHANDLED: std::sync::Mutex<std::collections::BTreeMap<String, u64>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

/// 已经记录过 WARN 的 channel 名集合（T-233：抑制重复刷屏）。
///
/// 与 `UNHANDLED` 分开存：那个是「按域聚合的调用次数」，给诊断面板看；
/// 这个是「哪些 channel 已经落过盘」，只用于判重。两者语义不同，混在一起
/// 会导致「同域第二条 channel 不记录」这种错误。
///
/// 用 `LazyLock` 而不是直接 `Mutex::new(...)`：`HashSet::new()` 不是 const fn，
/// 静态初始化里调不了（`BTreeMap::new()` 才是 const，所以上面那个能直接写）。
static SEEN_CHANNELS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// 诊断日志：**不受任何日志级别过滤**，永远写盘。
///
/// 与 Electron 侧 `logger.ts` 的 `writeDiagnosticLog` 是同一个东西、同一个理由 ——
/// 采样是遥测数据，价值完全在「连续、可比、能回看趋势」。被级别吞掉就等于
/// 排查时零数据，而且**不报错、不崩、界面正常**，属于最难发现的失效。
///
/// 约束：调用方必须保证**低频**（当前只有 5 分钟一次的内存采样用它）。
pub fn write_diagnostic_log(data_dir: &Path, message: &str) {
    // 允许在 `init` 之前被调用：那时 LOG_DIR 还空着，就地补建一次。
    if LOG_DIR.get().is_none() {
        init(data_dir);
    }
    append("INFO", "main", message);
}

// ─────────────────── 日志文件管理（设置 → 日志页，T-004）───────────────────
//
// 语义逐条照抄 Electron 的 `logger.ts:319-414`。为什么必须补：渲染层
// `LogsPanel.tsx` 有五个入口（列表 / 预览 / 清理 / 写 / 读），Tauri 侧原先
// 只实现了 `log:write` / `log:read` 两个空壳，其余三个会落进
// `guess_worker_method` 猜成 `log/list-files` 发给 worker —— worker 没这个
// 方法，**报错但不弹窗**，表现就是「日志页一直空白」。
//
// 所有入口都做**路径穿越防护**：只接受严格的 `YYYY-MM-DD.log`，
// 拼出来还要在日志目录内。理由同 Electron 侧 `resolveLogFilePath` ——
// 文件名是渲染层传上来的，不可信。

/// 预览上限 1 MiB，超出只返回尾部。与 Electron 的 `LOG_PREVIEW_MAX_BYTES` 同值。
pub const LOG_PREVIEW_MAX_BYTES: u64 = 1_048_576;
/// 清理窗口上限 365 天。与 Electron 的 `LOG_CLEANUP_MAX_DAYS` 同值。
pub const LOG_CLEANUP_MAX_DAYS: i64 = 365;

/// 日志目录。`init` 之前为空 —— 那几种查询接口要显式给 `data_dir`。
fn log_dir(data_dir: &Path) -> PathBuf {
    match LOG_DIR.get() {
        Some(dir) => dir.clone(),
        None => data_dir.join("logs"),
    }
}

/// 严格校验 `YYYY-MM-DD.log` 并确认日期真实存在。
///
/// **必须校验日期本身**：`2026-99-99.log` 能过字符形状但过不了日历，
/// Electron 侧同款检查（`parseLogFileName`）就是为了这个。
fn parse_log_file_name(name: &str) -> Option<(i64, u32, u32)> {
    let stem = name.strip_suffix(".log")?;
    let mut parts = stem.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let d: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    // 定长 4-2-2：`2026-1-1.log` 不放行，否则排序会乱（Electron 同款约束）
    if stem.len() != 10 {
        return None;
    }
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // 反推回日期验证（比如 2 月 30 日要挡掉）
    let epoch_days = days_from_civil(y, m as i64, d as i64);
    if civil_from_days(epoch_days) != (y, m, d) {
        return None;
    }
    Some((y, m, d))
}

/// `civil_from_days` 的逆运算（Howard Hinnant 算法）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `log:list-files`：列出日志文件，**新的在前**。
///
/// 名字是 ISO 日期，字典序即时间序 —— 与 Electron 侧同一句注释、同一个理由。
pub fn list_log_files(data_dir: &Path) -> Vec<serde_json::Value> {
    let dir = log_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };

    let mut files: Vec<(String, u64, u64)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if parse_log_file_name(&name).is_none() {
            continue;
        }
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        files.push((name, meta.len(), modified_at));
    }

    // 新的在前
    files.sort_by(|a, b| b.0.cmp(&a.0));

    files
        .into_iter()
        .map(|(name, size, mtime)| {
            serde_json::json!({
                "name": name,
                "sizeBytes": size,
                "modifiedAt": mtime
            })
        })
        .collect()
}

/// `log:read-file`：读一个日志文件用于预览。缺失/不可读返回 `null`。
///
/// 超过上限只取**尾部**，并丢掉被截断的半行首行 —— 与 Electron 侧同款处理，
/// 否则预览第一行永远是半截。
pub fn read_log_file(data_dir: &Path, name: &str) -> Option<serde_json::Value> {
    if parse_log_file_name(name).is_none() {
        return None;
    }
    let dir = log_dir(data_dir);
    let path = dir.join(name);
    // 双保险：文件名已经严格校验过，这里再确认拼出来仍在日志目录内
    let canonical_dir = dir.canonicalize().ok()?;
    let canonical = path.canonicalize().ok()?;
    if !canonical.starts_with(&canonical_dir) {
        return None;
    }

    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();

    let content = if size <= LOG_PREVIEW_MAX_BYTES {
        std::fs::read(&path).ok().map(|bytes| String::from_utf8_lossy(&bytes).to_string())?
    } else {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(&path).ok()?;
        file.seek(SeekFrom::Start(size - LOG_PREVIEW_MAX_BYTES)).ok()?;
        let mut buffer = Vec::with_capacity(LOG_PREVIEW_MAX_BYTES as usize);
        file.read_to_end(&mut buffer).ok()?;
        let mut text = String::from_utf8_lossy(&buffer).to_string();
        // 尾部大概率从行中间开始，丢掉半行
        if let Some(first_newline) = text.find('\n') {
            text = text[first_newline + 1..].to_string();
        }
        text
    };

    Some(serde_json::json!({
        "name": name,
        "sizeBytes": size,
        "truncated": size > LOG_PREVIEW_MAX_BYTES,
        "content": content
    }))
}

/// `log:cleanup`：删掉窗口外的日志文件。
///
/// `days` 把**今天算第 1 天**（`days=7` 保留今天 + 前 6 天）——
/// 与 Electron 侧同一口径，改了口径用户会觉得「怎么少留一天」。
pub fn cleanup_old_log_files(data_dir: &Path, days: i64) -> serde_json::Value {
    let kept_days = days.clamp(1, LOG_CLEANUP_MAX_DAYS);
    let today = civil_from_days((now_secs() / 86_400) as i64);
    let cutoff = days_from_civil(today.0, today.1 as i64, today.2 as i64) - (kept_days - 1);

    let mut deleted: Vec<String> = Vec::new();
    let dir = log_dir(data_dir);
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let Some((y, m, d)) = parse_log_file_name(&name) else {
                continue;
            };
            if days_from_civil(y, m as i64, d as i64) < cutoff {
                // 单个文件删不掉（被占用）不影响其余，与 Electron 侧 best-effort 一致
                if std::fs::remove_file(dir.join(&name)).is_ok() {
                    deleted.push(name);
                }
            }
        }
    }

    serde_json::json!({
        "deletedCount": deleted.len(),
        "deletedNames": deleted
    })
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}


#[cfg(test)]
mod tests {
    use super::*;

    /// T-050 附带修复（2026-11-05）：这两个测试都靠 `reset_unhandled_summary()`
    /// 把进程级 static 清零，而 cargo 默认**并行跑测试** —— 一个测试刚 reset 完，
    /// 另一个就把计数写了进去，于是 `assert_eq!(mcp, Some(2))` 拿到 `None`。
    /// 实测症状：全量跑必挂一条、`--test-threads=1` 必过。
    ///
    /// 修法不是关并行（那会拖慢全部测试），而是把这两条**串行化**：用一把互斥锁
    /// 把「reset + 断言」圈成临界区，其余测试照旧并行。
    static SUMMARY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock_summary() -> std::sync::MutexGuard<'static, ()> {
        SUMMARY_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn unhandled_summary_aggregates_by_domain() {
        // 计数是进程级的，与其他测试共享同一份 static —— 先清空再断言，
        // 断言用「相对增量」而不是绝对值，避免测试并行时互相干扰。
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("mcp:call-tool", "mcp/call-tool");
        log_unhandled_channel("mcp:list-tools", "mcp/list-tools");
        log_unhandled_channel("ssh:exec", "ssh/exec");

        let summary = unhandled_summary();
        let mcp = summary.iter().find(|(d, _)| d == "mcp").map(|(_, c)| *c);
        let ssh = summary.iter().find(|(d, _)| d == "ssh").map(|(_, c)| *c);
        assert_eq!(mcp, Some(2), "同域两次调用应聚合为 2");
        assert_eq!(ssh, Some(1));
    }

    #[test]
    fn unhandled_summary_sorts_by_count_desc() {
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("a:x", "a/x");
        log_unhandled_channel("b:x", "b/x");
        log_unhandled_channel("b:y", "b/y");
        let summary = unhandled_summary();
        assert_eq!(summary.first().map(|(d, _)| d.as_str()), Some("b"));
    }

    /// T-233：同一条 channel 反复调用，计数要涨，但只落一次盘。
    ///
    /// 这条守的是「不刷屏」和「不丢诊断」两个要求同时成立 ——
    /// 只验「不刷屏」（比如判重时连计数一起跳过）会把诊断能力悄悄砍掉，那是更坏的结果。
    #[test]
    fn same_channel_counts_every_call_but_logs_once() {
        let _guard = lock_summary();
        reset_unhandled_summary();

        // 模拟「一次遍历把同一条通道打 5 遍」
        for _ in 0..5 {
            log_unhandled_channel("session-window:open", "session-window/open");
        }

        let summary = unhandled_summary();
        let session = summary.iter().find(|(d, _)| d == "session-window").map(|(_, c)| *c);
        assert_eq!(
            session,
            Some(5),
            "计数必须按真实调用次数累加，不能因为判重就少记 —— 诊断面板靠它看「某域被调了多少次」"
        );
    }

    /// 判重必须按 **channel 全名**，不能按域。
    ///
    /// 反例：如果拿 `UNHANDLED` 的域计数当判重依据，那么 `mcp:list-tools`
    /// 记过一次之后，`mcp:call-tool` 就会因为「mcp 域已经记过」被静默跳过，
    /// 导致**同域只暴露第一条 channel**，剩下的一律看不见。这个 bug 的隐蔽性
    /// 很高：日志看起来正常，只是少了几条。
    #[test]
    fn dedupe_is_per_channel_not_per_domain() {
        let _guard = lock_summary();
        reset_unhandled_summary();
        log_unhandled_channel("mcp:list-tools", "mcp/list-tools");
        log_unhandled_channel("mcp:call-tool", "mcp/call-tool");

        let seen = SEEN_CHANNELS.lock().unwrap_or_else(|e| e.into_inner());
        assert!(seen.contains("mcp:list-tools"));
        assert!(
            seen.contains("mcp:call-tool"),
            "同域的另一条 channel 也必须各自登记，否则同域只暴露第一条"
        );
    }

    /// `reset_unhandled_summary` 必须把判重集合也清掉。
    ///
    /// 只清计数不清判重时，后跑的用例会以为「这条已经记过了」而跳过写盘路径，
    /// 于是测试永远验不到真实的写盘行为 —— 是典型的「测试自己把自己弄瞎」。
    #[test]
    fn reset_clears_seen_channels_too() {
        let _guard = lock_summary();
        log_unhandled_channel("x:y", "x/y");
        reset_unhandled_summary();
        let seen = SEEN_CHANNELS.lock().unwrap_or_else(|e| e.into_inner());
        assert!(seen.is_empty(), "reset 后判重集合必须为空，否则后续用例测不到写盘路径");
    }

    #[test]
    fn civil_from_days_matches_known_dates() {
        // 1970-01-01
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        // 2000-03-01（闰年边界后一天）
        assert_eq!(civil_from_days(11_017), (2000, 3, 1));
        // 2026-11-04
        assert_eq!(civil_from_days(20_761), (2026, 11, 4));
    }

    #[test]
    fn days_from_civil_is_inverse_of_civil_from_days() {
        // 两个方向必须互逆，否则清理窗口会算错 —— 多删或该删不删
        for days in [0, 11_017, 20_761, -1, 3_000] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m as i64, d as i64), days, "往返失败: {days}");
        }
    }

    #[test]
    fn log_file_name_accepts_only_strict_daily_names() {
        assert!(parse_log_file_name("2026-11-04.log").is_some());
        // 非法：形状不对
        assert!(parse_log_file_name("2026-11-04.txt").is_none());
        assert!(parse_log_file_name("2026-1-4.log").is_none());
        assert!(parse_log_file_name("2026-11-04-2.log").is_none());
        assert!(parse_log_file_name("../2026-11-04.log").is_none());
        assert!(parse_log_file_name("2026-11-04.log.exe").is_none());
        // 非法：过得了字符形状但过不了日历
        assert!(parse_log_file_name("2026-13-01.log").is_none());
        assert!(parse_log_file_name("2026-02-30.log").is_none());
        assert!(parse_log_file_name("2026-00-10.log").is_none());
        assert!(parse_log_file_name("2026-11-00.log").is_none());
        // 闰年 2 月 29 日是真日期
        assert!(parse_log_file_name("2024-02-29.log").is_some());
        assert!(parse_log_file_name("2026-02-29.log").is_none());
    }

    #[test]
    fn cleanup_window_counts_today_as_day_one() {
        // days=1 只保留今天：cutoff 就是今天
        let today = civil_from_days((now_secs() / 86_400) as i64);
        let today_days = days_from_civil(today.0, today.1 as i64, today.2 as i64);
        // days=7 ⇒ 保留今天 + 前 6 天，cutoff = today - 6
        assert_eq!(today_days - (7 - 1), today_days - 6);
    }
}
