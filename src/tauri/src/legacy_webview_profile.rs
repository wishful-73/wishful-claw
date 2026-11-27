//! 旧 WebView2 用户数据目录（UDF）里登录态的**一次性接管**（T-361）。
//!
//! ## 为什么需要它
//!
//! 2026-11-11 T-249 之前，`pane:create` 没设 `data_directory`，Tauri 在 Windows 上
//! 兜底到 `app_local_data_dir()` = `%LOCALAPPDATA%\<identifier>`，也就是
//! `%LOCALAPPDATA%\com.wishfulclaw.desktop\EBWebView`。**免费对话（`chat.deepseek.com`）
//! 的登录态就落在那里**。
//!
//! T-249 把 pane 改到跟主窗口共用一个 UDF（`<data_dir>/webview`，为了省 300MB 进程组），
//! 但没搬旧目录里的任何东西 ⇒ 用户升级后打开免费对话，看到的是「请登录」。
//!
//! ## 这里做什么、不做什么
//!
//! **做**：目标 UDF 还是全新的（自己的 profile 一个文件都没写出来）时，把旧目录的
//! 登录态相关文件整份抄过去，并落一个标记文件保证只做一次。
//!
//! **不做**：目标 UDF 已经有自己的 `Cookies` / `Local Storage` 时一律不碰。
//! 原因：Chromium 的 `Local Storage` 是 LevelDB，**文件级合并不了** —— 往已有的
//! `leveldb` 目录里塞另一份 `MANIFEST` / `.ldb`，轻则那批 key 读不出来，重则整个
//! store 打不开。宁可让用户重登一次，也不冒「把现有登录态一起弄坏」的险。
//! （实测依据：两个 UDF 的 `Local State` 里 `os_crypt.encrypted_key` **完全相同**，
//! 所以单独抄 `Cookies` 是能解开的；但 `chat.deepseek.com` 的 token 同时在
//! `Local Storage` 里，只抄 cookie 不足以恢复登录，故不单独抄。）
//!
//! ## 还要记住的一条
//!
//! **UDF 路径本身就是登录态。** 改 `pane/create.rs` 或 `boot_window.rs` 里那个
//! `data_dir.join("webview")`，等于换一个浏览器 profile ⇒ 用户所有站点的登录全丢。
//! 真要改，必须同时提供迁移，不许只改路径。

use std::path::{Path, PathBuf};

/// 目标 UDF 里「自己已经有 profile」的判据（相对 UDF 根 = `.../EBWebView`）。
const OCCUPIED_MARKERS: [&str; 2] = ["Default/Network/Cookies", "Default/Local Storage/leveldb"];

/// 从旧 UDF 抄过来的东西（相对 UDF 根）。
///
/// 只抄登录态载体：cookie 库 + 站点 localStorage + IndexedDB（有些站点的会话在里面）。
/// 不抄 `Cache` / `GPUCache` / `History` 这些 —— 那是几百 MB 的垃圾，抄了只会把
/// 新 profile 的启动时间拖长。
const IMPORT_ITEMS: [&str; 4] = [
    "Default/Network/Cookies",
    "Default/Network/Cookies-journal",
    "Default/Local Storage",
    "Default/IndexedDB",
];

/// 标记文件名，落在 `<data_dir>/webview/` 下。
const MARKER_FILE: &str = "legacy-import.txt";

/// 历史用过的 bundle identifier，越新越靠前。
const LEGACY_IDENTIFIERS: [&str; 2] = ["com.wishfulclaw.desktop", "com.wishfulclaw.desktop"];

/// 决定这一步要做什么（纯函数，不碰磁盘）。
#[derive(Debug, PartialEq, Eq)]
pub enum Plan {
    /// 已经做过，或已经落过标记。
    AlreadyDone,
    /// 本机没有旧目录，没什么可接管的。
    NoLegacy,
    /// 目标 UDF 已经写过自己的 profile —— 不碰。
    TargetOccupied,
    /// 旧目录里有东西，目标还是空的 ⇒ 抄。
    Import { source: PathBuf },
}

/// 在 `%LOCALAPPDATA%` 下按 [`LEGACY_IDENTIFIERS`] 找旧 UDF 根（`.../EBWebView`）。
pub fn find_legacy_udf(local_app_data: Option<&Path>) -> Option<PathBuf> {
    let base = local_app_data?;
    LEGACY_IDENTIFIERS
        .iter()
        .map(|id| base.join(id).join("EBWebView"))
        .find(|candidate| candidate.join("Default").is_dir())
}

/// 这个 UDF 根是不是已经有自己的 profile 了。
fn is_occupied(udf_root: &Path) -> bool {
    OCCUPIED_MARKERS.iter().any(|rel| {
        let path = udf_root.join(rel);
        std::fs::metadata(&path)
            .map(|m| m.is_dir() || m.len() > 0)
            .unwrap_or(false)
    })
}

/// 纯决策：`marker_exists` 由调用方查好传进来，便于断言。
pub fn plan(udf_root: &Path, legacy: Option<&Path>, marker_exists: bool) -> Plan {
    if marker_exists {
        return Plan::AlreadyDone;
    }
    let Some(legacy) = legacy else {
        return Plan::NoLegacy;
    };
    if is_occupied(udf_root) {
        return Plan::TargetOccupied;
    }
    Plan::Import {
        source: legacy.to_path_buf(),
    }
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::copy(from, to)?;
    Ok(())
}

/// 入口：在**建 WebView2 之前**调，返回一行日志。
///
/// `webview_dir` 是 `<data_dir>/webview`（UDF 根是它下面的 `EBWebView`）。
/// 任何失败都不该拦住启动 —— 最坏情况就是用户重登一次。
pub fn ensure(webview_dir: &Path) -> String {
    let legacy = find_legacy_udf(std::env::var_os("LOCALAPPDATA").map(PathBuf::from).as_deref());
    ensure_with(webview_dir, legacy.as_deref())
}

/// `ensure` 的可注入版本：测试用它替掉 `%LOCALAPPDATA%`。
pub fn ensure_with(webview_dir: &Path, legacy: Option<&Path>) -> String {
    let udf_root = webview_dir.join("EBWebView");
    let marker = webview_dir.join(MARKER_FILE);

    match plan(&udf_root, legacy, marker.exists()) {
        Plan::AlreadyDone => "旧 UDF 登录态：已处理过，跳过".to_string(),
        Plan::NoLegacy => "旧 UDF 登录态：本机没有旧目录，无需接管".to_string(),
        Plan::TargetOccupied => {
            // 落标记：以后每次启动别再重复判一遍，也不会在用户日后登录之后再想搬。
            let _ = std::fs::write(&marker, "skipped: target profile already exists\n");
            "旧 UDF 登录态：目标 profile 已有自己的数据，不覆盖（保全现有登录）".to_string()
        }
        Plan::Import { source } => {
            let mut copied = Vec::new();
            let mut failed = Vec::new();
            for rel in IMPORT_ITEMS {
                let from = source.join(rel);
                if !from.exists() {
                    continue;
                }
                match copy_recursive(&from, &udf_root.join(rel)) {
                    Ok(()) => copied.push(rel),
                    Err(err) => failed.push(format!("{rel}: {err}")),
                }
            }
            let _ = std::fs::write(
                &marker,
                format!(
                    "imported: {}\nfailed: {}\n",
                    copied.join(","),
                    failed.join(" | ")
                ),
            );
            if copied.is_empty() {
                format!("旧 UDF 登录态：没有可接管的内容（{}）", failed.join("; "))
            } else if failed.is_empty() {
                format!(
                    "旧 UDF 登录态：已从 {} 接管 {} 项",
                    source.display(),
                    copied.len()
                )
            } else {
                format!(
                    "旧 UDF 登录态：已从 {} 接管 {} 项，失败 {}",
                    source.display(),
                    copied.len(),
                    failed.join("; ")
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wc-legacy-udf-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_legacy(root: &Path) {
        std::fs::create_dir_all(root.join("Default/Network")).unwrap();
        std::fs::write(root.join("Default/Network/Cookies"), b"cookie-db").unwrap();
        std::fs::create_dir_all(root.join("Default/Local Storage/leveldb")).unwrap();
        std::fs::write(
            root.join("Default/Local Storage/leveldb/000003.ldb"),
            b"ls",
        )
        .unwrap();
        std::fs::create_dir_all(root.join("Default/Cache")).unwrap();
        std::fs::write(root.join("Default/Cache/blob"), b"junk").unwrap();
    }

    #[test]
    fn no_legacy_means_nothing_to_do() {
        let target = tmp("none-target");
        assert_eq!(plan(&target, None, false), Plan::NoLegacy);
    }

    #[test]
    fn empty_target_imports_legacy() {
        let legacy = tmp("import-legacy");
        seed_legacy(&legacy);
        let target = tmp("import-target");
        assert_eq!(
            plan(&target, Some(&legacy), false),
            Plan::Import {
                source: legacy.clone()
            }
        );
    }

    #[test]
    fn occupied_target_is_left_alone() {
        let legacy = tmp("occupied-legacy");
        seed_legacy(&legacy);
        let target = tmp("occupied-target");
        std::fs::create_dir_all(target.join("Default/Network")).unwrap();
        std::fs::write(target.join("Default/Network/Cookies"), b"own").unwrap();
        assert_eq!(plan(&target, Some(&legacy), false), Plan::TargetOccupied);
    }

    #[test]
    fn leveldb_alone_counts_as_occupied() {
        let legacy = tmp("ldb-legacy");
        seed_legacy(&legacy);
        let target = tmp("ldb-target");
        std::fs::create_dir_all(target.join("Default/Local Storage/leveldb")).unwrap();
        std::fs::write(target.join("Default/Local Storage/leveldb/CURRENT"), b"x").unwrap();
        assert_eq!(plan(&target, Some(&legacy), false), Plan::TargetOccupied);
    }

    #[test]
    fn marker_short_circuits() {
        let legacy = tmp("marker-legacy");
        seed_legacy(&legacy);
        let target = tmp("marker-target");
        assert_eq!(plan(&target, Some(&legacy), true), Plan::AlreadyDone);
    }

    #[test]
    fn import_copies_login_state_only_and_writes_marker() {
        let legacy = tmp("copy-legacy");
        seed_legacy(&legacy);
        let webview = tmp("copy-target");
        let line = ensure_with(&webview, Some(&legacy));
        assert!(line.contains("已从"), "unexpected log: {line}");

        let udf = webview.join("EBWebView");
        assert!(udf.join("Default/Network/Cookies").is_file());
        assert!(udf.join("Default/Local Storage/leveldb/000003.ldb").is_file());
        // 缓存类不该被抄过来
        assert!(!udf.join("Default/Cache").exists());
        assert!(webview.join(MARKER_FILE).is_file());

        // 第二次：标记挡住，不再重复
        let again = ensure_with(&webview, Some(&legacy));
        assert!(again.contains("已处理过"), "unexpected log: {again}");
    }

    #[test]
    fn occupied_target_still_writes_marker() {
        let legacy = tmp("keep-legacy");
        seed_legacy(&legacy);
        let webview = tmp("keep-target");
        std::fs::create_dir_all(webview.join("EBWebView/Default/Network")).unwrap();
        std::fs::write(webview.join("EBWebView/Default/Network/Cookies"), b"own").unwrap();
        let line = ensure_with(&webview, Some(&legacy));
        assert!(line.contains("不覆盖"), "unexpected log: {line}");
        // 现有 cookie 库一个字节都没动
        let bytes = std::fs::read(webview.join("EBWebView/Default/Network/Cookies")).unwrap();
        assert_eq!(bytes, b"own");
        assert!(webview.join(MARKER_FILE).is_file());
    }
}
