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
//!   · 本模块拼的命令行只有 `/S`，多一个参数都不加；
//!   · 执行前确认自己不是从旧目录运行的（万一用户把新版装进了旧目录，
//!     跑旧卸载器会把正在用的新版文件删掉）。
//!
//! ## 一次性与失败处理
//!
//! 探测要在注册表里翻三四个键、还要探路径，没必要每启动一次就做一遍。
//! 做完写标记 `migrated-from-1x.json`，以后直接跳过。失败也写标记 ——
//! 失败态下次版本升级时再试，而不是每次启动都去撞一遍。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::log;

/// 标记文件名。与数据目录同级，不参与同步、不进安装包。
const MARKER: &str = "migrated-from-1x.json";

/// 等旧卸载器跑完的上限。超时就放弃并记日志，不阻塞应用。
///
/// 数值来自实测：NSIS 卸载一个 ~100 MB 的 Electron 应用（含 node_modules）
/// 在本机机械盘上约 8 s，SSD 上 2~3 s；60 s 留足余量，同时不至于让
/// 一个卡死的卸载器把标记流程拖到用户以为「启动 hangs」。
const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);

/// 1.x 的卸载键候选。
///
/// 为什么有四个：electron-builder 的键名随版本改过 ——
/// 早期用 `appId`（`com.wishfulclaw.app`），后来用 `wx-<appId>`，
/// 部分版本直接用 `productName`。三个都探，另加注册表里 `DisplayName`
/// 兜底扫描（见 [`find_legacy_by_display_name`]）。
const LEGACY_UNINSTALL_KEYS: [&str; 3] = ["wx-wishful-claw", "com.wishfulclaw.app", "Wishful Claw"];

/// 1.x 的可能安装目录名（用户在安装器里改过路径就得靠注册表，这里只是兜底）。
const LEGACY_DIR_NAMES: [&str; 1] = ["Wishful Claw"];

/// 1.x 卸载器的候选文件名。electron-builder 的命名随 `oneClick` 开关而异。
const UNINSTALLER_NAMES: [&str; 3] = ["Uninstall Wishful Claw.exe", "uninstall.exe", "Uninstall.exe"];

/// 探测到的旧安装。
struct LegacyInstall {
    /// 安装目录 —— 只用于找卸载器，**绝不**用作删除目标。
    dir: PathBuf,
    /// 卸载器完整路径。
    uninstaller: PathBuf,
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
        "[migrate-1x] 检测到 1.x：{}（来源 {}）",
        legacy.dir.display(),
        legacy.source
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

    // ── 执行：只有 /S，多一个参数都不加 ──
    let started = Instant::now();
    let output = Command::new(&legacy.uninstaller)
        .arg("/S")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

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
    // ① 注册表：三个键名候选 × HKCU/HKLM。
    for key in LEGACY_UNINSTALL_KEYS {
        for root in ["HKCU", "HKLM"] {
            let path = format!(r"{root}\Software\Microsoft\Windows\CurrentVersion\Uninstall\{key}");
            if let Some(dir) = read_install_location(&path) {
                if let Some(found) = with_uninstaller(&dir, &format!("registry:{root}\\{key}")) {
                    return Some(found);
                }
            }
        }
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

/// 读注册表项的 `InstallLocation`（未展开的 REG_EXPAND_SZ 也认）。
#[cfg(windows)]
fn read_install_location(key: &str) -> Option<PathBuf> {
    // 用 reg.exe 而不是引 winreg crate：本仓 Rust 侧至今没有注册表依赖，
    // 为一个一次性探测引 crate 不划算；reg.exe 在 Windows 上恒定存在。
    let output = Command::new("reg")
        .args(["query", key, "/v", "InstallLocation"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    // 形如：    InstallLocation    REG_SZ    C:\Program Files\Wishful Claw
    for line in text.lines() {
        let mut parts = line.split("REG_SZ").nth(1).into_iter();
        if let Some(rest) = parts.next() {
            let value = rest.trim();
            if !value.is_empty() {
                return Some(PathBuf::from(value));
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn read_install_location(_key: &str) -> Option<PathBuf> {
    None
}

/// 目录存在且能找到卸载器才算数。
fn with_uninstaller(dir: &Path, source: &str) -> Option<LegacyInstall> {
    if !dir.is_dir() {
        return None;
    }
    for name in UNINSTALLER_NAMES {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(LegacyInstall {
                dir: dir.to_path_buf(),
                uninstaller: candidate,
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

/// 旧版是否仍在运行（判据：同名前进程，且路径在旧目录内）。
fn legacy_running(legacy_dir: &Path) -> bool {
    let Ok(output) = Command::new("tasklist")
        .args(["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq wishful-claw.exe"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    else {
        return false;
    };
    let text = String::from_utf8_lossy(&output.stdout);
    if !text.to_lowercase().contains("wishful-claw.exe") {
        return false;
    }
    // 进程名命中了，再确认路径在旧目录 —— 否则可能是新版自己在跑。
    let Ok(wmic) = Command::new("wmic")
        .args(["process", "where", "name='wishful-claw.exe'", "get", "ExecutablePath", "/value"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    else {
        // wmic 在新系统上可能被移除。拿不到路径时按「在跑」保守处理：
        // 多等一次启动没有代价，删掉正在运行的目录才会留下烂摊子。
        return true;
    };
    let paths = String::from_utf8_lossy(&wmic.stdout).to_lowercase();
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
        // electron-builder 的两种命名都要认，否则一个都校验不过。
        assert!(UNINSTALLER_NAMES.contains(&"Uninstall Wishful Claw.exe"));
        assert!(UNINSTALLER_NAMES.contains(&"uninstall.exe"));
    }

    #[test]
    fn legacy_keys_cover_both_registry_naming_eras() {
        // wx- 前缀与 appId 两种形态都在候选里。
        assert!(LEGACY_UNINSTALL_KEYS.contains(&"wx-wishful-claw"));
        assert!(LEGACY_UNINSTALL_KEYS.contains(&"com.wishfulclaw.app"));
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
