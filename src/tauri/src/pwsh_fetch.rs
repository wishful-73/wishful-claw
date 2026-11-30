//! PowerShell 7 官方发行包的取用细节（T-527 刀 3）。
//!
//! 分工与 `node_fetch.rs` 一致：这里只管「跟 GitHub release 打交道」——版本号、
//! 包名、官方校验单；下载 / 校验 / 解压的实作在 `dist_fetch.rs`，编排在
//! `runtime_pwsh.rs`。
//!
//! ## 为什么从 GitHub 直取 zip，而不是 MSI / winget
//!
//! 7.7 起官方**不再发 MSI**（只有 zip 与 msixbundle，见 T-527 §2.1），winget 又不在
//! PATH 且可能要 UAC。直接取 `win-x64.zip` 的额外好处是「解压即跑」，与我们
//! 「数据目录托管、不动系统环境」的口径一致。
//!
//! ## 国内网络
//!
//! 官方源拉不动时按「拿不到校验就不落地」处理，报可读错，不静默降级 —— 镜像回退
//! 另开单（T-527 §七）。

use std::path::{Path, PathBuf};

use serde_json::Value as JsonValue;

use crate::dist_fetch;

/// 「最新正式版」走 GitHub API。不带 token 时限速 60 次/小时/IP ——
/// 用户主动点装/点更新才发一次，够用；被限速时报可读错，不是静默失败。
const RELEASE_LATEST_URL: &str =
    "https://api.github.com/repos/PowerShell/PowerShell/releases/latest";
/// 单个文件的下载根：`<BASE>/<tag>/<file>`。
const RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/PowerShell/PowerShell/releases/download";
/// 校验单文件名。整包与各平台包都在同一份里。
const HASHES_FILE: &str = "hashes.sha256";

#[cfg(windows)]
pub(crate) const PWSH_EXE_NAME: &str = "pwsh.exe";
#[cfg(not(windows))]
pub(crate) const PWSH_EXE_NAME: &str = "pwsh";

/// `<数据目录>/runtime/pwsh`。
pub(crate) fn runtime_pwsh_root(data_dir: &Path) -> PathBuf {
    data_dir.join("runtime").join("pwsh")
}

/// 一个正式版：`tag` 形如 `v7.7.0`（URL 用），`version` 形如 `7.7.0`（目录名与包名用）。
pub(crate) struct Release {
    pub(crate) tag: String,
    pub(crate) version: String,
}

impl Release {
    /// 由版本号反推 tag。用户点「重新安装」传的是我们记下的 `version`，
    /// 拼 URL 需要 `v` 前缀那种写法。
    pub(crate) fn from_version(version: &str) -> Self {
        let trimmed = version.trim().trim_start_matches('v');
        Self {
            tag: format!("v{trimmed}"),
            version: trimmed.to_string(),
        }
    }
}

/// 取最新正式版。
pub(crate) async fn resolve_latest(client: &reqwest::Client) -> Result<Release, String> {
    let text = dist_fetch::get_text(client, RELEASE_LATEST_URL).await?;
    let parsed: JsonValue =
        serde_json::from_str(&text).map_err(|err| format!("版本信息解析失败：{err}"))?;
    let tag = parsed
        .get("tag_name")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "官方返回值里没有 tag_name".to_string())?;
    Ok(Release::from_version(tag))
}

/// 目标 zip 的资产名，如 `PowerShell-7.7.0-win-x64.zip`。
pub(crate) fn zip_name(version: &str) -> Result<String, String> {
    Ok(format!("PowerShell-{version}-{}.zip", platform_arch()?))
}

pub(crate) fn download_url(tag: &str, file: &str) -> String {
    format!("{RELEASE_DOWNLOAD_BASE}/{tag}/{file}")
}

pub(crate) fn hashes_url(tag: &str) -> String {
    download_url(tag, HASHES_FILE)
}

/// 取目标 zip 的官方 sha256。**拿不到就不许落地**（T-527 §4.3）。
pub(crate) async fn fetch_sha256(
    client: &reqwest::Client,
    tag: &str,
    file: &str,
) -> Result<String, String> {
    let url = hashes_url(tag);
    let text = dist_fetch::get_text(client, &url).await?;
    dist_fetch::parse_hash_list(&text, file).ok_or_else(|| {
        format!("官方校验单里没有 {file}（{url}），这个版本可能没有 Windows 预编译包")
    })
}

/// 官方有预编译包的平台标识。壳只发 x64 / arm64 两版。
pub(crate) fn platform_arch() -> Result<&'static str, String> {
    if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        return Ok("win-arm64");
    }
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        return Ok("win-x64");
    }
    Err("当前平台没有官方 PowerShell 预编译包".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_from_version_normalizes_leading_v() {
        assert_eq!(Release::from_version("v7.7.0").version, "7.7.0");
        assert_eq!(Release::from_version("7.7.0").tag, "v7.7.0");
        assert_eq!(Release::from_version(" v7.7.0 ").tag, "v7.7.0");
    }

    #[test]
    fn zip_name_matches_official_asset() {
        if cfg!(target_os = "windows") {
            assert_eq!(zip_name("7.7.0").unwrap(), "PowerShell-7.7.0-win-x64.zip");
        }
    }

    #[test]
    fn download_url_is_release_asset_shape() {
        assert_eq!(
            download_url("v7.7.0", "PowerShell-7.7.0-win-x64.zip"),
            "https://github.com/PowerShell/PowerShell/releases/download/v7.7.0/PowerShell-7.7.0-win-x64.zip"
        );
    }

    #[test]
    fn runtime_root_matches_host_contract() {
        let root = runtime_pwsh_root(Path::new("C:\\data"));
        assert!(root.ends_with("runtime\\pwsh") || root.ends_with("runtime/pwsh"));
    }
}
