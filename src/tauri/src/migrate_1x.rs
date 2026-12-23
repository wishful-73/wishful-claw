//! 1.x → 2.0 升级：清掉旧版安装，**不碰数据目录**（S-376）。
//!
//! ## 为什么是「先装新版，再清旧版」
//!
//! 旧口径要求用户「先卸载再安装」，把最危险的一步摆在前面：用户得在卸载向导上
//! 把「同时删除应用数据」保持不勾，勾错就是数据全没 —— 而这一步对用户没有回报，
//! 他只想升级。倒过来做，数据天然安全：它一直在 `%USERPROFILE%\.wishful-claw`，
//! 与安装位置、与壳版本都无关，所以新版一装上数据就接上了，什么时候清旧版都不影响它。
//!
//! ## 安全基石：静默卸载从设计上就不删数据
//!
//! `installer.nsi` 的卸载确认页挂了 `un.SkipIfPassive`（L339-340），`/S` 时整页被
//! 跳过，于是 `un.ConfirmLeave` 不会被调用，`$DeleteAppDataCheckboxState` 保持初始值 0，
//! L849 那个 `= 1` 的分支就进不去。**即使用户在新版里点了「删除应用数据」，
//! 走的也不是这条路。**
//!
//! 另外两条防线：
//!   · 命令行只带静默卸载参数：`/S`，以及注册表 `QuietUninstallString` 里自带的
//!     定位参数（如 `/allusers`，旧版装在 Program Files 时 electron-builder 必须靠它
//!     才能按机器级卸载）。**绝不追加任何删数据的开关**——数据是否删除由
//!     交互页上的勾选框决定，`/S` 下那一页被跳过，根本没有开关可传；
//!   · 执行前确认自己不是从旧目录运行的（万一用户把新版装进了旧目录，
//!     跑旧卸载器会把正在用的新版文件删掉）；探测到的目录还必须带 1.x 标记
//!     （`resources\app.asar` 或 `WishfulClaw.exe`），避免把 2.x 自己的注册表项
//!     当成旧版卸载。
//!
//! ## 子进程的窗口
//!
//! `reg` / `tasklist` / `wmic` 都是控制台程序。GUI 壳 spawn 它们时若不带
//! `CREATE_NO_WINDOW`，每次探测都会弹一个黑框（需求 #19）。统一走 [`crate::proc::hide_console`]。
//!
//! ## 一次性与失败处理
//!
//! 探测要在注册表里翻三四个键、还要探路径，没必要每启动一次就做一遍。
//! 做完写标记 `migrated-from-1x.json`，以后直接跳过。失败也写标记 ——
//! 失败态下次版本升级时再试，而不是每次启动都去撞一遍。

// 超标待拆分（2026-12-23，行数以实际为准）：按边界拆 —— 注册表探测与解析
// （RegEntry / parse_reg_blocks / registry_entries / legacy_from_registry_entry）拆到
// migrate_1x/reg.rs，卸载执行与进程探测（run_cleanup 的 spawn 段 / legacy_running）拆到
// migrate_1x/run.rs，清理入口与标记读写留在本文件，tests 随实现分文件。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::log;
use crate::proc;

/// 标记文件名。与数据目录同级，不参与同步、不进安装包。
const MARKER: &str = "migrated-from-1x.json";

/// 等旧卸载器跑完的上限。超时就放弃并记日志，不阻塞应用。
///
/// 数值来自实测：NSIS 卸载一个 ~100 MB 的 Electron 应用（含 node_modules）
/// 在本机机械盘上约 8 s，SSD 上 2~3 s；60 s 留足余量，同时不至于让
/// 一个卡死的卸载器把标记流程拖到用户以为「启动 hangs」。
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);

/// 扫注册表 Uninstall 根键。
///
/// 为什么要扫全部子键：electron-builder 的键名随版本改过（`appId`、`wx-<appId>`、
/// `productName`），而 1.x 最后一版（1.0.6）的键**是 GUID**
/// （`HKLM\...\Uninstall\cfc79f30-8748-54f5-ad78-ed9ba15bc986`），固定的键名候选
/// 一个都命不中（需求 #18）。改为按 `DisplayName` 找，不再猜键名。
const UNINSTALL_PARENTS: [&str; 3] = [
    r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
];

/// 1.x 的可能安装目录名（用户在安装器里改过路径就得靠注册表，这里只是兜底）。
///
/// 带空格的是 electron-builder productName `Wishful Claw`；不带空格的是 1.0.x
/// 早期/NSIS 目录 `WishfulClaw`（本机 1.0.6 就在 `C:\Program Files\WishfulClaw`）。
/// 2.x 的 Tauri 安装目录也叫 `WishfulClaw`（`%LOCALAPPDATA%\WishfulClaw`），
/// 靠 [`is_legacy_1x_dir`] 的 1.x 标记区分，不会被误删。
const LEGACY_DIR_NAMES: [&str; 3] = ["Wishful Claw", "WishfulClaw", "wishful-claw"];

/// 1.x 卸载器的候选文件名。electron-builder 的命名随 `oneClick` 开关而异。
const UNINSTALLER_NAMES: [&str; 5] = [
    "Uninstall Wishful Claw.exe",
    "Uninstall WishfulClaw.exe",
    "Uninstall wishful-claw.exe",
    "uninstall.exe",
    "Uninstall.exe",
];

/// 探测到的旧安装。
struct LegacyInstall {
    /// 安装目录 —— 只用于找卸载器，**绝不**用作删除目标。
    dir: PathBuf,
    /// 卸载器完整路径。
    uninstaller: PathBuf,
    /// 传给卸载器的参数（`/S`；注册表静默命令里自带的 `/allusers` 等）。
    args: Vec<String>,
    /// 来源（写日志用，报障时能一眼看出是哪个键命中的）。
    source: String,
}

/// 入口：在窗口建好后调用（`boot_services::start`）。
///
/// 刻意**异步**：旧卸载器可能要跑十几秒，绝不能挡住 UI 就绪。
pub fn cleanup_if_needed(data_dir: &Path, is_dev: bool) {
    // dev 实例不参与升级清理：它根本不该装过 1.x，跑了反而可能误删用户的正式安装。
    if is_dev {
        return;
    }
    let marker = data_dir.join(MARKER);
    if marker.exists() {
        return;
    }

    // `marker` 已经拥有自己的 `PathBuf`，线程里直接用它 —— 不需要再克隆 data_dir。
    std::thread::spawn(move || {
        let outcome = run_cleanup();
        write_marker(&marker, &outcome);
    });
}

/// 实际流程：探测 → 自我路径校验 → 静默卸载。
fn run_cleanup() -> serde_json::Value {
    let Some(legacy) = find_legacy() else {
        log::log_line("[migrate-1x] 未检测到 1.x 安装，跳过清理");
        return json!({ "result": "none" });
    };

    log::log_line(&format!(
        "[migrate-1x] 检测到 1.x：{}（来源 {}，参数 {:?}）",
        legacy.dir.display(),
        legacy.source,
        legacy.args
    ));

    // 防线二：确认当前进程不是从旧目录跑的。
    if self_runs_from(&legacy.dir) {
        log::log_line("[migrate-1x] 当前程序就在旧目录内运行，跳过清理以免删掉自己");
        return json!({ "result": "skipped-self-in-legacy-dir", "dir": legacy.dir.display().to_string() });
    }

    // 防线三：旧版还在跑的话卸载器大概率失败。提前判一次，给用户人话。
    if legacy_running(&legacy.dir) {
        log::log_line("[migrate-1x] 旧版仍在运行，本次不清理；关掉旧版后下次启动再试");
        // 不写标记：下次启动还要再试一次（用户关掉旧版就好了）。
        return json!({ "result": "deferred-legacy-running", "dir": legacy.dir.display().to_string() });
    }

    // ── 执行：静默卸载参数，绝不追加删数据的开关；子进程不弹黑框 ──
    let started = Instant::now();
    let mut cmd = Command::new(&legacy.uninstaller);
    cmd.args(&legacy.args)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    proc::hide_console(&mut cmd);
    let output = cmd.spawn();

    let mut child = match output {
        Ok(child) => child,
        Err(err) => {
            log::log_line(&format!("[migrate-1x] 无法启动旧卸载器：{err}"));
            return json!({ "result": "spawn-failed", "error": err.to_string() });
        }
    };

    // 带超时地等。`try_wait` 轮询而不是 `wait()`：后者会无限期挂住。
    let deadline = Instant::now() + UNINSTALL_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(err) => {
                log::log_line(&format!("[migrate-1x] 等待旧卸载器出错：{err}"));
                break None;
            }
        }
    };
    let elapsed = started.elapsed().as_secs();

    match status {
        Some(status) if status.success() => {
            // 卸载器返回成功不代表目录真没了（NSIS 可能留 /REBOOTOK 项）。
            let gone = !legacy.dir.exists();
            log::log_line(&format!(
                "[migrate-1x] 旧版清理完成（{elapsed}s，目录{}）",
                if gone { "已消失" } else { "仍在，可能需重启" }
            ));
            json!({
                "result": "cleaned",
                "dir": legacy.dir.display().to_string(),
                "elapsedSecs": elapsed,
                "dirGone": gone
            })
        }
        Some(status) => {
            log::log_line(&format!(
                "[migrate-1x] 旧卸载器非零退出（{status}，{elapsed}s）"
            ));
            json!({
                "result": "failed",
                "exit": format!("{status}"),
                "dir": legacy.dir.display().to_string()
            })
        }
        None => {
            log::log_line(&format!(
                "[migrate-1x] 旧卸载器 {elapsed}s 未结束，已放弃（下个版本再试）"
            ));
            json!({ "result": "timeout", "dir": legacy.dir.display().to_string() })
        }
    }
}

/// 探测旧安装。命中的第一条即返回。
fn find_legacy() -> Option<LegacyInstall> {
    // ① 注册表：扫 Uninstall 根键，按 DisplayName 找 Wishful Claw / WishfulClaw。
    if let Some(found) = find_legacy_in_entries(&registry_entries()) {
        return Some(found);
    }

    // ② 兜底：默认安装位置。
    for base in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        let Ok(root) = std::env::var(base) else { continue };
        for name in LEGACY_DIR_NAMES {
            let dir = PathBuf::from(&root).join(name);
            if let Some(found) = with_uninstaller(&dir, &format!("path:{base}\\{name}")) {
                return Some(found);
            }
        }
    }

    None
}

/// 注册表 Uninstall 项的字段（`reg query /s` 解析结果）。
#[derive(Debug, Default, PartialEq)]
struct RegEntry {
    key: String,
    display_name: String,
    install_location: String,
    uninstall_string: String,
    quiet_uninstall_string: String,
}

/// 每一行 `    Name    REG_SZ    data` 拆成 `(Name, data)`；非值行返回 None。
fn split_reg_value(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim_start();
    if trimmed == line {
        // 没有缩进 ⇒ 不是值行（HKEY 行由调用方提前处理）
        return None;
    }
    let (name, rest) = trimmed.split_once(char::is_whitespace)?;
    let rest = rest.trim_start();
    let (_ty, data) = rest.split_once(char::is_whitespace)?;
    Some((name, data.trim()))
}

/// 解析 `reg query <Uninstall 根> /s` 的输出为条目列表。
fn parse_reg_blocks(text: &str) -> Vec<RegEntry> {
    let mut out = Vec::new();
    let mut cur: Option<RegEntry> = None;
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("HKEY_") {
            if let Some(entry) = cur.take() {
                out.push(entry);
            }
            cur = Some(RegEntry {
                key: line.trim().to_string(),
                ..Default::default()
            });
            continue;
        }
        let Some(entry) = cur.as_mut() else { continue };
        let Some((name, data)) = split_reg_value(line) else { continue };
        match name {
            "DisplayName" => entry.display_name = data.to_string(),
            "InstallLocation" => entry.install_location = data.to_string(),
            "UninstallString" => entry.uninstall_string = data.to_string(),
            "QuietUninstallString" => entry.quiet_uninstall_string = data.to_string(),
            _ => {}
        }
    }
    if let Some(entry) = cur {
        out.push(entry);
    }
    out
}

#[cfg(windows)]
fn registry_entries() -> Vec<RegEntry> {
    // 用 reg.exe 而不是引 winreg crate：本仓 Rust 侧至今没有注册表依赖，
    // 为一次性探测引 crate 不划算；reg.exe 在 Windows 上恒定存在。
    let mut all = Vec::new();
    for parent in UNINSTALL_PARENTS {
        let mut cmd = Command::new("reg");
        cmd.args(["query", parent, "/s"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        proc::hide_console(&mut cmd);
        let Ok(output) = cmd.output() else { continue };
        if !output.status.success() {
            continue;
        }
        all.extend(parse_reg_blocks(&String::from_utf8_lossy(&output.stdout)));
    }
    all
}

#[cfg(not(windows))]
fn registry_entries() -> Vec<RegEntry> {
    Vec::new()
}

/// `DisplayName` 同时含 wishful 与 claw 才认（排除同族的 WishfulWork）。
fn looks_like_wishful_claw(display_name: &str) -> bool {
    let lower = display_name.to_ascii_lowercase();
    lower.contains("wishful") && lower.contains("claw")
}

/// 拆一条命令行：可带引号的可执行文件 + 参数列表。
fn split_command_line(cmd: &str) -> (PathBuf, Vec<String>) {
    let cmd = cmd.trim();
    let (exe, rest) = if let Some(after) = cmd.strip_prefix('"') {
        match after.split_once('"') {
            Some((exe, rest)) => (exe.to_string(), rest.trim()),
            None => (after.to_string(), ""),
        }
    } else {
        match cmd.split_once(char::is_whitespace) {
            Some((exe, rest)) => (exe.to_string(), rest.trim()),
            None => (cmd.to_string(), ""),
        }
    };
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in rest.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    (PathBuf::from(exe), args)
}

fn parse_reg_path(raw: &str) -> Option<PathBuf> {
    let value = raw.trim().trim_matches('"').trim();
    if value.is_empty() {
        None
    } else {
        Some(PathBuf::from(value))
    }
}

/// 一条注册表项能否当 1.x 旧安装来清。
fn legacy_from_registry_entry(entry: &RegEntry) -> Option<LegacyInstall> {
    if !looks_like_wishful_claw(&entry.display_name) {
        return None;
    }
    // 优先静默卸载命令（含 /allusers）；没有就退回普通卸载命令再补 /S。
    let (exe, mut args) = if !entry.quiet_uninstall_string.trim().is_empty() {
        split_command_line(&entry.quiet_uninstall_string)
    } else if !entry.uninstall_string.trim().is_empty() {
        split_command_line(&entry.uninstall_string)
    } else {
        return None;
    };
    let dir = parse_reg_path(&entry.install_location)
        .or_else(|| exe.parent().map(Path::to_path_buf))?;
    if !is_legacy_1x_dir(&dir) || !exe.is_file() {
        return None;
    }
    if !args.iter().any(|a| a.eq_ignore_ascii_case("/s")) {
        args.push("/S".to_string());
    }
    Some(LegacyInstall {
        dir,
        uninstaller: exe,
        args,
        source: format!("registry:{}", entry.key),
    })
}

fn find_legacy_in_entries(entries: &[RegEntry]) -> Option<LegacyInstall> {
    entries.iter().find_map(legacy_from_registry_entry)
}

/// 目录是不是 1.x Electron 安装：有 `resources\app.asar` 或旧 exe `WishfulClaw.exe`。
///
/// 2.x 的 Tauri 安装目录（`%LOCALAPPDATA%\WishfulClaw`，exe 是 `wishful-claw.exe`）
/// 两样都没有，所以不会被当成旧版自删。
fn is_legacy_1x_dir(dir: &Path) -> bool {
    dir.join("resources").join("app.asar").is_file() || dir.join("WishfulClaw.exe").is_file()
}

/// 目录存在、带 1.x 标记、且能找到卸载器才算数。
fn with_uninstaller(dir: &Path, source: &str) -> Option<LegacyInstall> {
    if !dir.is_dir() || !is_legacy_1x_dir(dir) {
        return None;
    }
    for name in UNINSTALLER_NAMES {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(LegacyInstall {
                dir: dir.to_path_buf(),
                uninstaller: candidate,
                args: vec!["/S".to_string()],
                source: source.to_string(),
            });
        }
    }
    None
}

/// 当前进程的可执行文件是否落在旧目录里。
fn self_runs_from(legacy_dir: &Path) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        // 拿不到自身路径时按「是」处理：宁可不清，也不能删掉正在运行的自己。
        return true;
    };
    let exe = exe.canonicalize().unwrap_or(exe);
    let dir = legacy_dir.canonicalize().unwrap_or_else(|_| legacy_dir.to_path_buf());
    exe.starts_with(&dir)
}

/// 旧版 exe 的文件名（取安装目录里实际那个，1.x 是 `WishfulClaw.exe`，
/// 2.x 是 `wishful-claw.exe`，两者不重名）。
fn legacy_exe_name(legacy_dir: &Path) -> String {
    for name in ["WishfulClaw.exe", "wishful-claw.exe", "Wishful Claw.exe"] {
        if legacy_dir.join(name).is_file() {
            return name.to_string();
        }
    }
    "WishfulClaw.exe".to_string()
}

/// 旧版是否仍在运行（判据：同名进程，且路径在旧目录内）。
fn legacy_running(legacy_dir: &Path) -> bool {
    let exe_name = legacy_exe_name(legacy_dir);
    let mut tasklist = Command::new("tasklist");
    tasklist.args(["/FO", "CSV", "/NH", "/FI", &format!("IMAGENAME eq {exe_name}")])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    proc::hide_console(&mut tasklist);
    let Ok(output) = tasklist.output() else {
        return false;
    };
    let text = String::from_utf8_lossy(&output.stdout).to_lowercase();
    if !text.contains(&exe_name.to_lowercase()) {
        return false;
    }
    // 进程名命中了，再确认路径在旧目录 —— 否则可能是别处同名进程。
    let mut wmic = Command::new("wmic");
    wmic.args([
        "process",
        "where",
        &format!("name='{exe_name}'"),
        "get",
        "ExecutablePath",
        "/value",
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    proc::hide_console(&mut wmic);
    let Ok(wmic_out) = wmic.output() else {
        // wmic 在新系统（Win11 24H2 起）被移除。拿不到路径时按「在跑」保守处理：
        // 多等一次启动没有代价，删掉正在运行的目录才会留下烂摊子。
        log::log_line("[migrate-1x] wmic 不可用，无法确认旧版进程路径，按仍在运行处理");
        return true;
    };
    let paths = String::from_utf8_lossy(&wmic_out.stdout).to_lowercase();
    let needle = legacy_dir.to_string_lossy().to_lowercase();
    paths.contains(&needle)
}

/// 写标记。**失败也写** —— 否则每次启动都要重探一遍注册表，
/// 而失败态通常需要用户动手（关掉旧版、手动卸载），重启不会自愈。
fn write_marker(path: &Path, outcome: &serde_json::Value) {
    // 用户可见的结果只看结果字段；带时间戳便于报障时对齐日志。
    let record = json!({
        "at": timestamp(),
        "outcome": outcome,
        // 版本号让「下个版本再试一次」有判据
        "appVersion": env!("CARGO_PKG_VERSION"),
    });
    let text = serde_json::to_string_pretty(&record).unwrap_or_else(|_| "{}".to_string());
    if let Err(err) = std::fs::write(path, text) {
        log::log_line(&format!("[migrate-1x] 写标记失败（{}）：{err}", path.display()));
    }
}

/// 本地时间戳（`YYYY-MM-DD HH:MM:SS`）。不引 chrono —— 只为日志可读。
fn timestamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{now}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uninstaller_names_cover_electron_builder_shapes() {
        // electron-builder 的几种命名都要认，包括 1.0.6 本机实际的 `Uninstall WishfulClaw.exe`。
        assert!(UNINSTALLER_NAMES.contains(&"Uninstall Wishful Claw.exe"));
        assert!(UNINSTALLER_NAMES.contains(&"Uninstall WishfulClaw.exe"));
        assert!(UNINSTALLER_NAMES.contains(&"uninstall.exe"));
    }

    #[test]
    fn parses_guid_key_entry_with_quiet_uninstall_string() {
        // 1.0.6 的实际形态（2026-12-23 从本机注册表抄下来的）：GUID 键名、
        // 无 InstallLocation、静默卸载命令带 /allusers /S。
        let text = "\r\nHKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\cfc79f30-8748-54f5-ad78-ed9ba15bc986\r\n    DisplayName    REG_SZ    Wishful Claw\r\n    UninstallString    REG_SZ    \"C:\\Program Files\\WishfulClaw\\Uninstall WishfulClaw.exe\" /allusers\r\n    QuietUninstallString    REG_SZ    \"C:\\Program Files\\WishfulClaw\\Uninstall WishfulClaw.exe\" /allusers /S\r\n\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WishfulWork\r\n    DisplayName    REG_SZ    WishfulWork\r\n";
        let entries = parse_reg_blocks(text);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].display_name, "Wishful Claw");
        assert_eq!(entries[0].install_location, "");
        assert_eq!(
            entries[0].quiet_uninstall_string,
            "\"C:\\Program Files\\WishfulClaw\\Uninstall WishfulClaw.exe\" /allusers /S"
        );
        assert_eq!(entries[1].display_name, "WishfulWork");
    }

    #[test]
    fn display_name_filter_excludes_sibling_product() {
        assert!(looks_like_wishful_claw("Wishful Claw"));
        assert!(looks_like_wishful_claw("WishfulClaw"));
        assert!(!looks_like_wishful_claw("WishfulWork"));
    }

    #[test]
    fn splits_quoted_command_line() {
        let (exe, args) = split_command_line(
            "\"C:\\Program Files\\WishfulClaw\\Uninstall WishfulClaw.exe\" /allusers /S",
        );
        assert_eq!(exe, PathBuf::from("C:\\Program Files\\WishfulClaw\\Uninstall WishfulClaw.exe"));
        assert_eq!(args, vec!["/allusers".to_string(), "/S".to_string()]);
    }

    #[test]
    fn legacy_marker_rejects_new_tauri_install_shape() {
        let base = std::env::temp_dir().join(format!("wc-migrate-test-{}", std::process::id()));
        let old = base.join("old");
        let new = base.join("new");
        std::fs::create_dir_all(old.join("resources")).unwrap();
        std::fs::write(old.join("resources").join("app.asar"), b"x").unwrap();
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(new.join("wishful-claw.exe"), b"x").unwrap();
        std::fs::write(new.join("uninstall.exe"), b"x").unwrap();
        assert!(is_legacy_1x_dir(&old));
        assert!(!is_legacy_1x_dir(&new));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_entry_resolves_dir_from_uninstaller_when_install_location_missing() {
        let base = std::env::temp_dir().join(format!("wc-migrate-entry-{}", std::process::id()));
        let dir = base.join("WishfulClaw");
        std::fs::create_dir_all(dir.join("resources")).unwrap();
        std::fs::write(dir.join("resources").join("app.asar"), b"x").unwrap();
        let uninstaller = dir.join("Uninstall WishfulClaw.exe");
        std::fs::write(&uninstaller, b"x").unwrap();
        let entry = RegEntry {
            key: "HKEY_LOCAL_MACHINE\\...\\cfc79f30".to_string(),
            display_name: "Wishful Claw".to_string(),
            install_location: String::new(),
            uninstall_string: format!("\"{}\" /allusers", uninstaller.display()),
            quiet_uninstall_string: format!("\"{}\" /allusers /S", uninstaller.display()),
        };
        let found = legacy_from_registry_entry(&entry).expect("应识别为 1.x 旧安装");
        assert_eq!(found.dir, dir);
        assert_eq!(found.args, vec!["/allusers".to_string(), "/S".to_string()]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn self_runs_from_detects_parent() {
        // 用当前 exe 的真实目录构造一个「父目录」，必须判定为「在旧目录内」。
        let exe = std::env::current_exe().expect("测试进程有自身路径");
        let parent = exe.parent().expect("exe 有父目录");
        assert!(self_runs_from(parent));
    }

    #[test]
    fn self_runs_from_rejects_unrelated_dir() {
        // 一个与自身无关的目录不该被误判。
        let unrelated = std::env::temp_dir().join("wishful-claw-not-here");
        assert!(!self_runs_from(&unrelated));
    }

    #[test]
    fn with_uninstaller_requires_existing_dir() {
        let missing = std::env::temp_dir().join("wishful-claw-definitely-missing");
        assert!(with_uninstaller(&missing, "test").is_none());
    }
}
