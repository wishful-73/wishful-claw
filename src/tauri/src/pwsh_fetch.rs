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
//! 国内链路上 `github.com` / `api.github.com` 连不上是常态，T-527 当时的处置是
//! 「拿不到校验就不落地」，报可读错、不静默降级 —— **但用户就装不上了**。
//! T-542 起改为「直连优先、`v6.gh-proxy.org` 转发兜底」：官方地址不动，连不上就把
//! 整个原始地址拼到转发域名后面重试一次。校验口径完全不变（仍然只信官方
//! `hashes.sha256`），转发只负责把字节搬过来，不改变「拿不到校验就不落地」。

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
/// GitHub 直连不通时的备用转发（T-542）。
///
/// 用法是把**原始地址整体拼在域名后面**：
/// `<转发>/https://github.com/PowerShell/...`。2026-12-01 实测：release 资源 200、
/// `api.github.com` 返回原文 JSON、大包带 `Range` 回 `206`（`.part` 续传照样成立）、
/// 110 MiB 的 `win-x64.zip` 拉到约 1.9 MB/s。
///
/// 它只是搬运工：版本号仍以官方 API 为准，包仍按官方 `hashes.sha256` 校验，
/// 所以转发被投毒也不会落地半个字节。
const MIRROR_PREFIX: &str = "https://v6.gh-proxy.org/";

#[cfg(windows)]
pub(crate) const PWSH_EXE_NAME: &str = "pwsh.exe";
#[cfg(not(windows))]
pub(crate) const PWSH_EXE_NAME: &str = "pwsh";

/// `<数据目录>/runtime/pwsh`。
pub(crate) fn runtime_pwsh_root(data_dir: &Path) -> PathBuf {
    data_dir.join("runtime").join("pwsh")
}

/// 一轮安装里「官方源 / 备用转发」的取用口径（T-542）。
///
/// 判据只在**一轮内**有效：一次连不上就整轮先走转发，不再让每个请求各自等满
/// 30 秒超时 —— 装一次要发三个请求，三次超时等于把用户钉在设置页前一分半，
/// 而网络故障极少只发生在一次请求上。换个入口（重新点安装 / 菜单进来查看）就是新的一轮。
pub(crate) struct SourceGate {
    /// 直连是否还值得先试。
    direct: bool,
}

impl SourceGate {
    pub(crate) fn new() -> Self {
        Self { direct: true }
    }

    /// 本轮该试的地址顺序：直连优先，或（已确认直连不通时）转发优先。
    /// 另一个源始终留在末尾兜底 —— 转发站本身也会挂。
    pub(crate) fn order(&self, url: &str) -> Vec<String> {
        let mirror = format!("{MIRROR_PREFIX}{url}");
        if self.direct {
            vec![url.to_string(), mirror]
        } else {
            vec![mirror, url.to_string()]
        }
    }

    /// 记住「这一轮是哪个地址通的」。传实际用上的那个地址。
    pub(crate) fn note(&mut self, used_url: &str) {
        self.direct = !is_mirrored(used_url);
    }

    /// 取文本：按 `order` 依次试，成功即记住源；两个都不通时把**最后一次**失败
    /// 原样带出来（它已含地址与原因），并说明两路都试过了。
    pub(crate) async fn text(
        &mut self,
        client: &reqwest::Client,
        url: &str,
    ) -> Result<String, String> {
        let mut last = String::new();
        for candidate in self.order(url) {
            match dist_fetch::get_text(client, &candidate).await {
                Ok(text) => {
                    self.note(&candidate);
                    return Ok(text);
                }
                Err(err) => last = err,
            }
        }
        Err(format!("官方源与备用转发都没连上：{last}"))
    }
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
pub(crate) async fn resolve_latest(
    client: &reqwest::Client,
    gate: &mut SourceGate,
) -> Result<Release, String> {
    let text = gate.text(client, RELEASE_LATEST_URL).await?;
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

/// 这个地址是不是走了备用转发。装完写进 `current.json`：以后用户报「下不动 /
/// 装完跑不起来」时，第一句就能问出「是官方源下的还是转发下的」。
pub(crate) fn is_mirrored(url: &str) -> bool {
    url.starts_with(MIRROR_PREFIX)
}

/// 取目标 zip 的官方 sha256。**拿不到就不许落地**（T-527 §4.3）。
pub(crate) async fn fetch_sha256(
    client: &reqwest::Client,
    gate: &mut SourceGate,
    tag: &str,
    file: &str,
) -> Result<String, String> {
    let url = hashes_url(tag);
    let text = gate.text(client, &url).await?;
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
    fn gate_starts_direct_then_mirror() {
        let gate = SourceGate::new();
        let order = gate.order(RELEASE_LATEST_URL);
        assert_eq!(order[0], RELEASE_LATEST_URL, "第一轮必须直连优先");
        assert_eq!(
            order[1],
            format!("{MIRROR_PREFIX}{RELEASE_LATEST_URL}"),
            "转发是整条地址拼在域名后面，不是只换域名"
        );
    }

    #[test]
    fn gate_remembers_mirror_within_a_round() {
        // 一轮里 API 已确认直连不通 → 后面的校验单 / 下载不该再各等满 30 秒超时。
        let mut gate = SourceGate::new();
        gate.note(&format!("{MIRROR_PREFIX}{RELEASE_LATEST_URL}"));
        let order = gate.order(RELEASE_LATEST_URL);
        assert!(order[0].starts_with(MIRROR_PREFIX), "记住转发后应先走转发");
        assert_eq!(order[1], RELEASE_LATEST_URL, "直连留着兜底，转发站也会挂");
    }

    #[test]
    fn gate_flips_back_when_direct_works_again() {
        let mut gate = SourceGate::new();
        gate.note(&format!("{MIRROR_PREFIX}{RELEASE_LATEST_URL}"));
        gate.note(RELEASE_LATEST_URL);
        assert_eq!(gate.order(RELEASE_LATEST_URL)[0], RELEASE_LATEST_URL);
    }

    #[test]
    fn mirror_url_keeps_the_original_intact() {
        // 校验单与大包走的是同一条拼法；拼错了的表现是「转发回 404、用户以为没网」。
        let url = download_url("v7.7.0", "PowerShell-7.7.0-win-x64.zip");
        assert_eq!(
            format!("{MIRROR_PREFIX}{url}"),
            "https://v6.gh-proxy.org/https://github.com/PowerShell/PowerShell/releases/download/v7.7.0/PowerShell-7.7.0-win-x64.zip"
        );
    }

    #[test]
    fn runtime_root_matches_host_contract() {
        let root = runtime_pwsh_root(Path::new("C:\\data"));
        assert!(root.ends_with("runtime\\pwsh") || root.ends_with("runtime/pwsh"));
    }
}
