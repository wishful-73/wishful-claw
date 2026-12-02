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

/// 把「用户选了 pwsh」翻译成**可执行的绝对路径**。
///
/// 顺序（T-544）：数据目录里我们托管的那份 → 系统安装的那份 → 原样返回。
/// 最后那个「原样返回」只留给「两边都没有」的情况：那时把名字交下去让执行期报真错，
/// 比这里造一个假路径可查。
fn translate_pwsh_shell(data_dir: &Path, shell: &str, system_candidates: &[PathBuf]) -> String {
    if !is_pwsh_command(shell) {
        return shell.to_string();
    }
    let root = pwsh_fetch::runtime_pwsh_root(data_dir);
    if let Some(record) = dist_fetch::read_record(&root) {
        let exe = root.join(&record.version).join(PWSH_EXE_NAME);
        if exe.is_file() {
            return exe.to_string_lossy().into_owned();
        }
    }
    if let Some(exe) = system_candidates.iter().find(|p| p.is_file()) {
        return exe.to_string_lossy().into_owned();
    }
    shell.to_string()
}

/// 从设置里读出该注入给 worker 的 `WISHFUL_SHELL`；没配就 `None`（不注入）。
///
/// 没配 / 没装运行时都**不注入**，交给 C# 候选链回落平台默认。
pub(crate) fn resolve_shell_from_settings(data_dir: &Path) -> Option<String> {
    resolve_shell_from_settings_with(data_dir, &system_pwsh_candidates())
}

/// `system_candidates` 只给单测注入（跑测机器可能真装着 pwsh 7，不许它干扰断言）。
fn resolve_shell_from_settings_with(
    data_dir: &Path,
    system_candidates: &[PathBuf],
) -> Option<String> {
    let map = crate::bridge::read_settings_map(data_dir);
    let shell = map
        .get(SETTINGS_KEY)
        .and_then(|v| v.get("state"))
        .and_then(|v| v.get("defaultShell"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(translate_pwsh_shell(data_dir, shell, system_candidates))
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

    #[test]
    fn no_setting_means_no_injection() {
        let dir = temp_dir("empty");
        assert_eq!(resolve_shell_from_settings_with(&dir, &[]), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pwsh_intent_maps_to_data_dir_runtime() {
        let dir = temp_dir("installed");
        let exe = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, &[]),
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
            resolve_shell_from_settings_with(&dir, &[]),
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
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe)),
            Some(system_exe.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 两份都在时，数据目录那份优先：那是我们管得住、能升能卸的那份。
    #[test]
    fn data_dir_runtime_wins_over_system_install() {
        let dir = temp_dir("both");
        let managed = install_runtime(&dir, "7.7.0");
        write_settings(&dir, "pwsh");
        let system_exe = dir.join("system").join("pwsh.exe");
        std::fs::create_dir_all(system_exe.parent().unwrap()).expect("假系统目录建不出来");
        std::fs::write(&system_exe, b"stub").expect("假系统 pwsh 写不进去");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, std::slice::from_ref(&system_exe)),
            Some(managed.to_string_lossy().into_owned())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn non_pwsh_shell_passes_through_untouched() {
        let dir = temp_dir("cmd");
        write_settings(&dir, "cmd.exe");
        assert_eq!(
            resolve_shell_from_settings_with(&dir, &[]),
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
