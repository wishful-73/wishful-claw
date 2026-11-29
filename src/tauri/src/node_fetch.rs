//! Node 官方发行包的取用细节：版本表、官方哈希单、下载 URL、平台标识（T-526 刀 3 拆出）。
//!
//! 「下载 / 校验 / 解压 / 版本记录」的实作在 `dist_fetch.rs`（T-527 刀 3 抽出，
//! 与 PowerShell 7 运行时共用）。这里只留 nodejs.org 特有的东西：版本表怎么读、
//! 包里叫什么名字、哪个平台有预编译包。

use std::path::{Path, PathBuf};

use serde_json::Value as JsonValue;

use crate::dist_fetch;

/// LTS 版本表。取其中第一个 `lts != false` 的条目 —— nodejs.org 按版本倒序排，
/// 所以「第一个 LTS」就是当前最新 LTS。
const NODE_INDEX_URL: &str = "https://nodejs.org/dist/index.json";
/// 发行包根：`<DIST>/<version>/<file>`。
const NODE_DIST_BASE: &str = "https://nodejs.org/dist";

// 布局与取用细节的实作都搬去 `dist_fetch` 了，这里原样转出，
// 免得 `runtime_node.rs` 为一次纯搬迁改一遍 import。
pub(crate) use crate::dist_fetch::{extract, read_record, write_record, CANCELLED};

/// `<数据目录>/runtime/node`。
pub(crate) fn runtime_node_root(data_dir: &Path) -> PathBuf {
    data_dir.join("runtime").join("node")
}

/// 取最新 LTS 的版本号。
pub(crate) async fn resolve_lts(client: &reqwest::Client) -> Result<String, String> {
    let text = dist_fetch::get_text(client, NODE_INDEX_URL).await?;
    let list: Vec<JsonValue> =
        serde_json::from_str(&text).map_err(|err| format!("版本列表解析失败：{err}"))?;
    pick_lts(&list).ok_or_else(|| "官方版本列表里没有找到 LTS 条目".to_string())
}

/// 从 `index.json` 里挑最新 LTS。抽成纯函数是为了单测能喂假数据。
fn pick_lts(list: &[JsonValue]) -> Option<String> {
    list.iter().find_map(|entry| {
        // `lts` 是代号字符串（`"Krypton"`）或 `false`。非字符串一律不算 LTS。
        entry.get("lts")?.as_str()?;
        let version = entry.get("version")?.as_str()?.trim();
        if version.is_empty() {
            None
        } else {
            Some(version.to_string())
        }
    })
}

/// 取目标 zip 的官方 sha256。
pub(crate) async fn fetch_sha256(
    client: &reqwest::Client,
    version: &str,
    file: &str,
) -> Result<String, String> {
    let url = format!("{NODE_DIST_BASE}/{version}/SHASUMS256.txt");
    let text = dist_fetch::get_text(client, &url).await?;
    dist_fetch::parse_hash_list(&text, file)
        .ok_or_else(|| format!("官方清单里没有 {file}（{url}），这个版本可能没有 Windows 包"))
}

/// 下载到 `.part`，返回实际算出来的 sha256。取消时删文件并返回 `CANCELLED`。
pub(crate) async fn download(
    client: &reqwest::Client,
    version: &str,
    file: &str,
    part: &Path,
    progress: impl FnMut(u64, u64),
    cancelled: impl Fn() -> bool,
) -> Result<String, String> {
    let url = format!("{NODE_DIST_BASE}/{version}/{file}");
    // Node 这条路的调用方暂时不需要「正在续传」的通话，传空实现即可；
    // 续传本身是下载层的能力，与谁调无关（T-528）。
    dist_fetch::download(client, &url, part, progress, |_, _| {}, cancelled).await
}

/// 官方有预编译包的平台标识。别的平台壳本来就不发布。
pub(crate) fn platform_arch() -> Result<&'static str, String> {
    if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        return Ok("win-arm64");
    }
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        return Ok("win-x64");
    }
    Err("当前平台没有官方 Node 预编译包".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pick_lts_skips_current_and_takes_first_lts() {
        let list = vec![
            json!({ "version": "v26.0.0", "lts": false }),
            json!({ "version": "v25.9.0", "lts": false }),
            json!({ "version": "v24.15.0", "lts": "Krypton" }),
            json!({ "version": "v22.21.0", "lts": "Jod" }),
        ];
        assert_eq!(pick_lts(&list).as_deref(), Some("v24.15.0"));
    }

    #[test]
    fn pick_lts_returns_none_when_no_lts() {
        let list = vec![json!({ "version": "v26.0.0", "lts": false })];
        assert_eq!(pick_lts(&list), None);
    }

    #[test]
    fn platform_arch_is_supported_on_windows() {
        // 壳只发 Windows 包；这条守住「以后有人改了 cfg 判断，CI 上立刻红」。
        if cfg!(target_os = "windows") {
            assert!(platform_arch().is_ok());
        }
    }

    #[test]
    fn runtime_root_matches_host_contract() {
        let root = runtime_node_root(Path::new("C:\\data"));
        assert!(root.ends_with("runtime\\node") || root.ends_with("runtime/node"));
    }
}
