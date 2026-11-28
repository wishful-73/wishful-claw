//! Node 官方发行包的取用细节：版本表、校验单、下载、解压（T-526 刀 3 拆出）。
//!
//! 从 `runtime_node.rs` 拆出来的原因是那道 500 行门禁（AGENTS.md §大文件拆分）——
//! 那边的职责是「任务编排 + 通道 + 落盘记录」，这边是「跟 nodejs.org 打交道」。
//! 两者混在一份文件里，谁改谁都得先读完整篇。
//!
//! 与编排层只通过两个回调相接：
//!   - `progress(received, total)`：进度；
//!   - `cancelled() -> bool`：取消。
//! 这样这里不持有 `JOB` / `CANCEL` 那两个 static，单测喂假数据也不用先摆状态。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};

/// 取消的哨兵值。编排层拿它跟「真错误」分开：取消不该被当成失败上报。
pub(crate) const CANCELLED: &str = "__runtime_node_cancelled__";

/// LTS 版本表。取其中第一个 `lts != false` 的条目 —— nodejs.org 按版本倒序排，
/// 所以「第一个 LTS」就是当前最新 LTS。
const NODE_INDEX_URL: &str = "https://nodejs.org/dist/index.json";
/// 发行包根：`<DIST>/<version>/<file>`。
const NODE_DIST_BASE: &str = "https://nodejs.org/dist";

/// 元数据请求超时。index.json ≈ 100 KB、SHASUMS256.txt ≈ 10 KB。
const META_TIMEOUT: Duration = Duration::from_secs(30);
/// 整包下载的超时。87 MiB 的包在慢网上要几分钟，给足；这是「卡死兜底」，不是预期耗时。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(1800);

// ──────────────────────── 磁盘契约 ────────────────────────
//
// 与 `src/host/lib/node-runtime.ts` 是同一份契约，改动必须两边同时改。

/// `<数据目录>/runtime/node`。
pub(crate) fn runtime_node_root(data_dir: &Path) -> PathBuf {
    data_dir.join("runtime").join("node")
}

pub(crate) fn record_path(root: &Path) -> PathBuf {
    root.join("current.json")
}

/// `current.json` 里我们认的字段。多写的忽略，缺 `version` 视为没有记录。
pub(crate) struct Record {
    pub(crate) version: String,
}

pub(crate) fn read_record(root: &Path) -> Option<Record> {
    let raw = fs::read_to_string(record_path(root)).ok()?;
    let parsed: JsonValue = serde_json::from_str(&raw).ok()?;
    let version = parsed.get("version")?.as_str()?.trim().to_string();
    if version.is_empty() {
        return None;
    }
    Some(Record { version })
}

/// 取最新 LTS 的版本号。
pub(crate) async fn resolve_lts(client: &reqwest::Client) -> Result<String, String> {
    let text = get_text(client, NODE_INDEX_URL).await?;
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

/// 从 `SHASUMS256.txt` 里取目标文件的 sha256（小写十六进制）。
fn parse_shasums(text: &str, file: &str) -> Option<String> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next().unwrap_or("");
        // 官方清单里部分文件带 `*` 前缀（二进制模式标记），这里一并容忍。
        let name = name.trim_start_matches('*');
        if name == file && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// 取目标 zip 的官方 sha256。
pub(crate) async fn fetch_sha256(
    client: &reqwest::Client,
    version: &str,
    file: &str,
) -> Result<String, String> {
    let url = format!("{NODE_DIST_BASE}/{version}/SHASUMS256.txt");
    let text = get_text(client, &url).await?;
    parse_shasums(&text, file)
        .ok_or_else(|| format!("官方清单里没有 {file}（{url}），这个版本可能没有 Windows 包"))
}

async fn get_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let response = client
        .get(url)
        .timeout(META_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("请求 {url} 失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("请求 {url} 返回 HTTP {}", response.status()));
    }
    response
        .text()
        .await
        .map_err(|err| format!("读取 {url} 响应失败：{err}"))
}

/// 下载到 `.part`，返回实际算出来的 sha256。取消时删文件并返回 `CANCELLED`。
pub(crate) async fn download(
    client: &reqwest::Client,
    version: &str,
    file: &str,
    part: &Path,
    mut progress: impl FnMut(u64, u64),
    cancelled: impl Fn() -> bool,
) -> Result<String, String> {
    let url = format!("{NODE_DIST_BASE}/{version}/{file}");
    let mut response = client
        .get(&url)
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("下载 {url} 失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("下载 {url} 返回 HTTP {}", response.status()));
    }

    let total = response.content_length().unwrap_or(0);
    let mut file_handle =
        fs::File::create(part).map_err(|err| format!("创建 {} 失败：{err}", part.display()))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    progress(0, total);

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("下载中断：{err}"))?
    {
        if cancelled() {
            drop(file_handle);
            let _ = fs::remove_file(part);
            return Err(CANCELLED.to_string());
        }
        hasher.update(&chunk);
        file_handle
            .write_all(&chunk)
            .map_err(|err| format!("写 {} 失败：{err}", part.display()))?;
        received += chunk.len() as u64;
        progress(received, total);
    }

    file_handle
        .flush()
        .map_err(|err| format!("写 {} 失败：{err}", part.display()))?;
    drop(file_handle);

    Ok(hex_lower(&hasher.finalize()))
}

/// 纯函数解压：把 zip 里的内容剥掉第一层目录后落到 `dest`。
///
/// node 官方 zip 的结构固定是 `node-vX.Y.Z-win-x64/...`，所以「剥第一层」等价于
/// 「把那个根目录当成安装目录」。`enclosed_name()` 负责挡 `..\` 穿越。
pub(crate) fn extract(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file =
        fs::File::open(zip_path).map_err(|err| format!("打开 {} 失败：{err}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| format!("zip 解析失败：{err}"))?;
    fs::create_dir_all(dest).map_err(|err| format!("创建 {} 失败：{err}", dest.display()))?;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("读 zip 第 {index} 项失败：{err}"))?;
        let Some(path) = entry.enclosed_name() else {
            // 绝对路径或带 `..` 的条目：静默跳过，不报错 —— 报错会让一次
            // 「有个奇怪条目」的包整个装不上，而跳过它是安全的。
            continue;
        };
        let relative: std::path::PathBuf = path.components().skip(1).collect();
        if relative.as_os_str().is_empty() {
            continue;
        }
        let out_path = dest.join(&relative);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|err| format!("创建 {} 失败：{err}", out_path.display()))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("创建 {} 失败：{err}", parent.display()))?;
        }
        let mut out = fs::File::create(&out_path)
            .map_err(|err| format!("创建 {} 失败：{err}", out_path.display()))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|err| format!("写 {} 失败：{err}", out_path.display()))?;
        out.flush()
            .map_err(|err| format!("写 {} 失败：{err}", out_path.display()))?;
    }
    Ok(())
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

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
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
    fn parse_shasums_finds_exact_file_only() {
        // 官方清单是真 64 位哈希，测试数据也得是 —— 用短哈希写测试等于在
        // 验证「长度校验被绕过」，而长度校验本身就是防误匹配的那道门。
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let text = format!(
            "{a}  node-v24.15.0-win-arm64.zip\n\
             {b}  node-v24.15.0-win-x64.zip\n\
             {a}  *node-v24.15.0-win-x64.zip.asc\n"
        );
        assert_eq!(
            parse_shasums(&text, "node-v24.15.0-win-x64.zip").as_deref(),
            Some(b.as_str())
        );
        // 精确匹配：同名但带后缀的条目（`.zip.asc`）拿的是它**自己**的哈希，
        // 不会被认成 `.zip` 的，反之亦然。
        assert_eq!(
            parse_shasums(&text, "node-v24.15.0-win-x64.zip.asc").as_deref(),
            Some(a.as_str())
        );
    }

    #[test]
    fn parse_shasums_rejects_non_hex() {
        let text = "zzzz  node-v24.15.0-win-x64.zip\n";
        assert_eq!(parse_shasums(text, "node-v24.15.0-win-x64.zip"), None);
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
