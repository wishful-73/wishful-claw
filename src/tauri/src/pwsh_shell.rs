//! 该注入给 worker 的 `WISHFUL_SHELL`（T-529）。
//!
//! ## 为什么单独成文件
//!
//! 它与 `runtime_pwsh.rs` 的「下载 / 校验 / 解压 / 卸载」是**正交的两件事**：
//! 那边管「运行时怎么装进来」，这边管「装好之后谁去用它」。
//! `runtime_pwsh.rs` 撞 500 行门禁时按这条边界拆开，而不是申请豁免。
//!
//! ## 为什么必须在 Rust 侧做
//!
//! 真壳的 worker 由 `worker.rs::spawn_conn` 拉起，而 `WISHFUL_SHELL` 的注入原来只写在
//! `src/host/lib/native-worker.ts:211` —— 那个文件在打包时被
//! `scripts/build-sidecar.mjs` 的 `nativeWorkerAlias` 整段替换成
//! `src/sidecar/native-worker-shim.mjs`，**从来不执行**。
//!
//! 表现为：设置里选了 pwsh，内置终端跟着变（那条链走渲染层），Agent 的 Bash 工具
//! 却永远是系统 5.1 —— 老大 11-29 说的「好像只在终端生效」就是它。
//!
//! **注入点在哪，翻译就得在哪。**

use std::path::{Path, PathBuf};

use crate::dist_fetch;
use crate::pwsh_fetch::{self, PWSH_EXE_NAME};

/// 设置里那一串「用户想要的 shell」在 `wishfulclaw-settings.state.defaultShell`。
///
/// 键名与 `src/host/lib/settings-store.ts:8` 的 `SETTINGS_STORAGE_KEY` 同一口径
/// （磁盘上是无连字符的 `wishfulclaw-settings`）。
const SETTINGS_KEY: &str = "wishfulclaw-settings";

/// 这个 shell 名字是不是「要 pwsh」。
///
/// 判定必须与 `src/host/lib/pwsh-runtime.ts:isPwshCommand` 逐字同口径：
/// 只认裸名（`pwsh` / `pwsh.exe`）和以它结尾的路径，`mypwsh.exe` 不算。
/// 两处各写一套的代价是「一边认一边不认」，正是 T-527 §8.4 定的那条线。
fn is_pwsh_command(shell: &str) -> bool {
    let base = shell.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    base == "pwsh" || base == "pwsh.exe"
}

/// PowerShell 7 的**系统安装**位置（按优先级，越前越优先）。
///
/// 与 `src/host/lib/pwsh-runtime.ts:systemPwshCandidates` 逐条同口径：
/// 官方从 7.7 起不再发 MSI，装完也**不会**自动进 PATH（本机实测 `where pwsh` 失败），
/// 所以「用户自己装的 7」必须靠固定位置认出来，不能靠 PATH —— 那正是 T-544 的病根。
fn system_pwsh_candidates() -> Vec<PathBuf> {
    let program_files = std::env::var_os("ProgramFiles")
        .or_else(|| std::env::var_os("PROGRAMFILES"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    let mut out = vec![
        program_files.join("PowerShell").join("7").join(PWSH_EXE_NAME),
        program_files
            .join("PowerShell")
            .join("7-preview")
            .join(PWSH_EXE_NAME),
    ];
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        out.push(
            PathBuf::from(local)
                .join("Microsoft")
                .join("WindowsApps")
                .join(PWSH_EXE_NAME),
        );
    }
    out
}

/// 建议的最低版本（T-580，老大 2026-12-07 08:34）：
/// 「最低版本 7.4 如果用户的低于这个版本 给提示，不强求」。
///
/// 注意这是**提示线**，不是拦截线 —— 7.0～7.3 仍然是 PowerShell 7，照样能用，
/// 只在日志里说一句「低于建议 7.4」；拦下来逼用户升级才是「强求」。
const PWSH_RECOMMENDED: (u64, u64) = (7, 4);

/// 试跑上限：冷启动带 JIT 通常一两秒，超过 3s 当它跑不起来。
const PWSH_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// `7.4.6` / `7.4.0-preview.3` → `(7, 4)`。认不出返回 `None`。
fn parse_version(text: &str) -> Option<(u64, u64)> {
    let mut parts = text.trim().split('.').map(|part| {
        part.chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse::<u64>()
            .ok()
    });
    let major = parts.next().flatten()?;
    let minor = parts.next().flatten()?;
    Some((major, minor))
}

/// 试跑一份 pwsh 取版本号；能起来、退出码 0、输出能解析才算数。
///
/// 为什么不只是 `is_file()`：路径可能是卸载残留，或被安全软件挂起 ——
/// 「文件在」不等于「能用」（与 `sidecar/entry.rs::probe_node` 同一判据）。
///
/// T-606（2026-12-08）：判据同一套，**漏也是同一处** —— pwsh 也是 console 子系统程序，
/// `system_pwsh_candidates()` 给好几个候选，每个都真跑一次取版本号，
/// 冷启动时就是一连串黑窗。接上 `proc::hide_console`。
fn probe_pwsh_version(path: &Path) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(path);
    // T-606：隐藏控制台。stdout 仍是 piped，读版本号不受影响。
    crate::proc::hide_console(&mut cmd);

    let mut child = cmd
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$PSVersionTable.PSVersion.ToString()",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = std::time::Instant::now() + PWSH_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut output = String::new();
                child.stdout.take()?.read_to_string(&mut output).ok()?;
                let version = output.trim().to_string();
                return if parse_version(&version).is_some() {
                    Some(version)
                } else {
                    None
                };
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

/// 把「用户选了 pwsh」翻译成**可执行的绝对路径**。
///
/// 顺序（T-580，老大 2026-12-07 08:31 / 08:34）：
/// **① 本机已装（试跑通过）→ ② 数据目录里我们托管的那份 → ③ 原样返回**。
///
/// 为什么本机排在前面：老大原话「常规情况下 本机已安装优先」；
/// 「如果要在我们下进行更新，那可以下载最新的，地址也用我们的」——
/// 我们那份只在**本机没有可用版本**时才轮到它，不为「曾经下过」永远占着位置。
///
/// ③ 原样返回只留给「两边都没有」：那时把名字交下去让执行期报真错，
/// 比在这里造一个假路径可查。
///
/// `probe` 只为单测注入（跑测机器可能真装着 pwsh，不许它干扰断言）。
fn translate_pwsh_shell_with(
    data_dir: &Path,
    shell: &str,
    system_candidates: &[PathBuf],
    probe: &dyn Fn(&Path) -> Option<String>,
) -> String {
    if !is_pwsh_command(shell) {
        return shell.to_string();
    }

    // ① 本机已装优先：文件在 + 真跑得起来才算数。
    for candidate in system_candidates {
        if !candidate.is_file() {
            continue;
        }
        match probe(candidate) {
            Some(version) => {
                if parse_version(&version).map_or(false, |v| v < PWSH_RECOMMENDED) {
                    crate::log::log_line(&format!(
                        "本机 pwsh {version} 低于建议 7.4（给提示、不强求），仍按本机优先使用：{}",
                        candidate.display()
                    ));
                } else {
                    crate::log::log_line(&format!(
                        "pwsh 使用本机已装：{}（{version}）",
                        candidate.display()
                    ));
                }
                return candidate.to_string_lossy().into_owned();
            }
            None => crate::log::log_line(&format!(
                "本机 pwsh 跑不起来（超过 3s / 退出码非 0 / 版本认不出），看下一个候选：{}",
                candidate.display()
            )),
        }
    }

    // ② 我们下载的那份（本机没有可用版本时才轮到它）。
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    if let Some(record) = dist_fetch::read_record(&root) {
        let exe = root.join(&record.version).join(PWSH_EXE_NAME);
        if exe.is_file() {
            crate::log::log_line(&format!("pwsh 使用我们托管的运行时：{}", exe.display()));
            return exe.to_string_lossy().into_owned();
        }
    }

    // ③ 两边都没有：原样返回，别造一个不存在的路径。
    shell.to_string()
}

/// 系统里那份 PowerShell 7 —— 用户自己装的、没进 PATH 的那种（T-625）。
///
/// 与 `probe_pwsh_version` 同一判据：真跑一次、版本认得出来、主版本 7 以上才算。
/// 进程内只探一遍：一次冷启动就把候选逐个试跑完了，状态页别再重复拉一串子进程。
pub(crate) fn detect_system_pwsh() -> Option<(String, String)> {
    static CACHE: std::sync::OnceLock<Option<(String, String)>> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| {
            for candidate in system_pwsh_candidates() {
                if let Some(version) = probe_pwsh_version(&candidate) {
                    if parse_version(&version).map_or(false, |(major, _)| major >= 7) {
                        return Some((candidate.to_string_lossy().to_string(), version));
                    }
                }
            }
            None
        })
        .clone()
}

/// 设置里指定的那份 pwsh（可能落在自定义目录，既不在数据目录也不在系统固定位置）。
///
/// 走的就是「worker 会拿到的那条路」（`resolve_shell_from_settings`）：
/// 判据与使用层同一份，这正是 T-544 / T-625 的那条规矩。
pub(crate) fn detect_configured_pwsh(data_dir: &Path) -> Option<(String, String)> {
    let shell = resolve_shell_from_settings(data_dir)?;
    let version = probe_pwsh_version(Path::new(&shell))?;
    parse_version(&version).filter(|(major, _)| *major >= 7)?;
    Some((shell, version))
}

/// 从设置里读出该注入给 worker 的 `WISHFUL_SHELL`；没配就 `None`（不注入）。
///
/// 没配 / 没装运行时都**不注入**，交给 C# 候选链回落平台默认。
pub(crate) fn resolve_shell_from_settings(data_dir: &Path) -> Option<String> {
    resolve_shell_from_settings_with(data_dir, &system_pwsh_candidates(), &probe_pwsh_version)
}

/// `system_candidates` 只给单测注入（跑测机器可能真装着 pwsh 7，不许它干扰断言）。
fn resolve_shell_from_settings_with(
    data_dir: &Path,
    system_candidates: &[PathBuf],
    probe: &dyn Fn(&Path) -> Option<String>,
) -> Option<String> {
    let map = crate::bridge::read_settings_map(data_dir);
    let shell = map
        .get(SETTINGS_KEY)
        .and_then(|v| v.get("state"))
        .and_then(|v| v.get("defaultShell"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(translate_pwsh_shell_with(
        data_dir,
        shell,
        system_candidates,
        probe,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 独立临时目录，避免并发测试互相踩（与 `clipboard_image.rs` 同一写法）。
    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "wishful-pwsh-shell-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("临时目录建不出来");
        dir
    }

    fn write_settings(dir: &Path, default_shell: &str) {
        let settings_dir = dir.join("settings");
        std::fs::create_dir_all(&settings_dir).expect("设置目录建不出来");
        let body = serde_json::json!({
            "wishfulclaw-settings": { "state": { "defaultShell": default_shell }, "version": 41 }
        });
        std::fs::write(
            settings_dir.join("general.json"),
            serde_json::to_string_pretty(&body).unwrap(),
        )
        .expect("设置写不进去");
    }

    /// 造一个「装了运行时」的目录：current.json + <版本>/pwsh.exe。
    fn install_runtime(dir: &Path, version: &str) -> PathBuf {
        let root = pwsh_fetch::runtime_pwsh_root(dir);
        let exe = root.join(version).join(PWSH_EXE_NAME);
        std::fs::create_dir_all(exe.parent().unwrap()).expect("运行时目录建不出来");
        std::fs::write(&exe, b"stub").expect("假 exe 写不进去");
        dist_fetch::write_record(
            &root,
            &serde_json::json!({ "version": version, "source": "test" }),
        )
        .expect("记录写不进去");
        exe
    }

    /// 单测里的「试跑」全部用假实现：跑测机器可能真装着 pwsh，不能让它影响断言。
    fn probe_ok(_: &Path) -> Option<String> {
        Some("7.7.0".to_string())
    }
    fn probe_old(_: &Path) -> Option<String> {
        Some("7.2.0".to_string())
    }
    fn probe_broken(_: &Path) -> Option<String> {
        None
    }

    #[test]
    fn parse_version_reads_major_minor() {
        assert_eq!(parse_version("7.4.6"), Some((7, 4)));
        assert_eq!(parse_version("7.4.0-preview.3"), Some((7, 4)));
        assert_eq!(parse_version(" 7.7.0\r\n"), Some((7, 7)));
        assert_eq!(parse_version("not a version"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn no_setting_means_no_injection() {
        let dir = temp_dir("empty");
        assert_eq!(resolve_shell_from_settings_with(&dir, &[], &probe_ok), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pwsh_intent_maps_to_data_dir_runtime() {
        let dir = temp_dir("installed");
        let exe = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, &[], &probe_ok),
            Some(exe.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pwsh_intent_without_runtime_keeps_the_name() {
        // 运行时装了、系统装的也没有 —— 才原样返回，由 C# 候选链报真错。
        // 不许静默换成 powershell.exe：那会把「我选了 pwsh」变成查不出来的假象。
        let dir = temp_dir("missing");
        write_settings(&dir, "pwsh.exe");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, &[], &probe_ok),
            Some("pwsh.exe".to_string())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// T-544：用户自己装的 7（不在我们数据目录、也不在 PATH）必须靠**固定位置**认出来。
    /// 以前只认数据目录，这种机器上 Agent 拿到的还是裸名，只能请 PATH 帮忙 —— 而它帮不上。
    #[test]
    fn pwsh_intent_falls_back_to_system_install() {
        let dir = temp_dir("system");
        write_settings(&dir, "pwsh");
        let system_exe = dir.join("system").join("PowerShell").join("7").join(PWSH_EXE_NAME);
        std::fs::create_dir_all(system_exe.parent().unwrap()).expect("假系统目录建不出来");
        std::fs::write(&system_exe, b"stub").expect("假系统 pwsh 写不进去");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe), &probe_ok),
            Some(system_exe.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// T-580（老大 2026-12-07 08:31）：两份都在时，**本机那份优先**。
    /// 旧口径是「数据目录优先」，那会让「本机明明装了 7.7」的机器永远用我们那份。
    #[test]
    fn system_install_wins_over_data_dir_runtime() {
        let dir = temp_dir("both");
        let _managed = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        let system_exe = dir.join("system").join("pwsh.exe");
        std::fs::create_dir_all(system_exe.parent().unwrap()).expect("假系统目录建不出来");
        std::fs::write(&system_exe, b"stub").expect("假系统 pwsh 写不进去");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe), &probe_ok),
            Some(system_exe.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 老大 2026-12-07 08:34：「最低版本 7.4 如果用户的低于这个版本 给提示，不强求」。
    /// 7.2 低于建议线，但仍然是 7 —— 照用，只打提示，**不许因此回落到我们那份**。
    #[test]
    fn system_pwsh_below_7_4_is_still_used() {
        let dir = temp_dir("old");
        let _managed = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        let system_exe = dir.join("system").join("pwsh.exe");
        std::fs::create_dir_all(system_exe.parent().unwrap()).expect("假系统目录建不出来");
        std::fs::write(&system_exe, b"stub").expect("假系统 pwsh 写不进去");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe), &probe_old),
            Some(system_exe.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 本机那份**跑不起来**（卸载残留 / 被挂起）时不能死撑，要落到我们那份。
    #[test]
    fn unrunnable_system_pwsh_falls_through_to_runtime() {
        let dir = temp_dir("broken");
        let managed = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        let system_exe = dir.join("system").join("pwsh.exe");
        std::fs::create_dir_all(system_exe.parent().unwrap()).expect("假系统目录建不出来");
        std::fs::write(&system_exe, b"stub").expect("假系统 pwsh 写不进去");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe), &probe_broken),
            Some(managed.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn non_pwsh_shell_passes_through_untouched() {
        let dir = temp_dir("cmd");
        write_settings(&dir, "cmd.exe");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, &[], &probe_ok),
            Some("cmd.exe".to_string())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn is_pwsh_matches_host_rule() {
        assert!(is_pwsh_command("pwsh"));
        assert!(is_pwsh_command("pwsh.exe"));
        assert!(is_pwsh_command("C:\\Program Files\\PowerShell\\7\\pwsh.exe"));
        assert!(!is_pwsh_command("mypwsh.exe"));
        assert!(!is_pwsh_command("powershell.exe"));
        assert!(!is_pwsh_command("  "));
    }
}
