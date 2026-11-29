//! 官方发行包的取用细节：校验单解析 / 下载 / 解压 / 版本记录（T-527 刀 3 抽出）。
//!
//! 抽出来的理由：Node 运行时（T-526）与 PowerShell 7 运行时（T-527）跟官方源打交道
//! 的方式是同一套 —— 取版本、取官方哈希清单、下 zip 并**边下边算**、剥包装目录解压、
//! 最后写一张 `current.json`。各写一份的话，以后改取消口径 / 超时 / 解压策略要改两处，
//! 必留一处忘掉，然后「node 能装、pwsh 装不上」这种账查起来很贵。
//!
//! 与编排层只通过两个回调相接：
//!   - `progress(received, total)`：进度；
//!   - `cancelled() -> bool`：取消。
//! 这样这里不持有任务槽（`runtime_job`）的 static，单测喂假数据也不用先摆状态。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};

/// 取消的哨兵值。编排层拿它跟「真错误」分开：取消不该被当成失败上报。
pub(crate) const CANCELLED: &str = "__runtime_cancelled__";

/// 元数据请求超时。版本表 / 哈希清单都是几十 KB。
const META_TIMEOUT: Duration = Duration::from_secs(30);
/// 打官方源时必带的 User-Agent（T-527 刀 5 实测补）。
///
/// GitHub REST API 对**不带 UA** 的请求一律回 403 Forbidden，报错看着像限速或
/// 网络不通，实际是我们自己没报名号 —— `reqwest` 不像 `curl` 会替你带一个。
/// 这里显式带上：一是过 API 的 UA 门槛，二是让官方那边认得出流量来自谁。
const USER_AGENT: &str = concat!("WishfulWork/", env!("CARGO_PKG_VERSION"));
/// 整包下载的超时。Node 87 MiB、pwsh 110 MiB 在慢网上要几分钟，给足；
/// 这是「卡死兜底」，不是预期耗时。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(1800);

// ──────────────────────── 磁盘契约 ────────────────────────
//
// 每个运行时一棵树，形状一致：
//
// ```text
// <数据目录>/runtime/<名字>/
//   current.json                 { version, source, installedAt, sha256 }
//   <version>/<解释器>
// ```
//
// 版本号形如 `v24.15.0` / `v7.7.0`，**目录名即版本**；没有记录时调用方一律
// 当作「没装」（不猜版本），所以写记录必须是「解压成功且解释器在位」之后的最后一步。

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

pub(crate) fn write_record(root: &Path, record: &JsonValue) -> Result<(), String> {
    let text = serde_json::to_string_pretty(record).unwrap_or_else(|_| record.to_string());
    fs::write(record_path(root), text).map_err(|err| format!("写版本记录失败：{err}"))
}

// ──────────────────────── 网络 ────────────────────────

pub(crate) async fn get_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(META_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("请求 {url} 失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("请求 {url} 返回 HTTP {}", response.status()));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("读取 {url} 响应失败：{err}"))?;
    Ok(decode_text(&bytes))
}

/// 按 BOM 解码官方清单。**不能直接用 `response.text()`。**
///
/// `reqwest` 的 `text()` 一律按 UTF-8 解，而 PowerShell 的 `hashes.sha256` 是
/// 带 BOM 的 **UTF-16LE**（4708 字节里几乎每隔一个就是 NUL）。按 UTF-8 硬解出来的
/// 是「行还在、但一整行都是乱码」，于是报「官方校验单里没有这个文件」—— 错得很有
/// 迷惑性，看着像官方包不全（T-527 刀 5 实测踩到）。Node 的 `SHASUMS256.txt`
/// 是纯 ASCII，同一条路能过。
fn decode_text(bytes: &[u8]) -> String {
    if let Some(body) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(body, true);
    }
    if let Some(body) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(body, false);
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(body).into_owned()
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            let raw = [pair[0], pair[1]];
            if little_endian {
                u16::from_le_bytes(raw)
            } else {
                u16::from_be_bytes(raw)
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/// 下载到 `.part`，返回实际算出来的 sha256。取消时删文件并返回 `CANCELLED`。
///
/// 边下边算是刻意的：先落盘再读一遍算哈希，等于把 110 MiB 多读一次，
/// 而且中间那一小段窗口里文件是「未校验」的。
pub(crate) async fn download(
    client: &reqwest::Client,
    url: &str,
    part: &Path,
    mut progress: impl FnMut(u64, u64),
    cancelled: impl Fn() -> bool,
) -> Result<String, String> {
    let mut response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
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

// ──────────────────────── 校验单 ────────────────────────

/// 从官方哈希清单里取目标文件的 sha256（小写十六进制）。
///
/// 两个官方源的清单格式**不完全一样**，所以这里不按「第 1 列是哈希」硬解：
///   - nodejs.org `SHASUMS256.txt`：`<hash>  <name>`，部分条目名字带 `*` 前缀；
///   - PowerShell `hashes.sha256`：同样是 `<hash>  <name>`，但库里曾出现过
///     列序相反的形态（名字在前）。
/// 这里只认「同一行里既有 64 位十六进制、又有目标文件名」，列序不管。
pub(crate) fn parse_hash_list(text: &str, file: &str) -> Option<String> {
    for line in text.lines() {
        let mut hash: Option<String> = None;
        let mut matched = false;
        for token in line.split_whitespace() {
            // 官方清单里部分文件带 `*` 前缀（二进制模式标记），这里一并容忍。
            let token = token.trim_start_matches('*');
            if token == file {
                matched = true;
                continue;
            }
            if hash.is_none() && token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit())
            {
                hash = Some(token.to_ascii_lowercase());
            }
        }
        if matched {
            return hash;
        }
    }
    None
}

// ──────────────────────── 解压 ────────────────────────

/// 纯函数解压：把 zip 里的内容落到 `dest`，并**剥掉唯一的那层包装目录**。
///
/// 官方包有两种形态，所以不能无条件 `skip(1)`：
///   - Node 的 zip 固定是 `node-vX.Y.Z-win-x64/...`（一层包装目录）；
///   - PowerShell 的 zip 是**平铺**的（`pwsh.exe` 就在根）。
/// 对平铺包无条件剥第一层，会把 `pwsh.exe` 削成空路径、整包静默变空目录。
///
/// 判据：所有条目共享同一个顶层名、且没有任何**文件**直接躺在顶层 → 那是包装目录。
/// 反之（顶层出现文件 / 顶层不止一个名字）一律原样落盘。`enclosed_name()`
/// 负责挡 `..\` 穿越。
pub(crate) fn extract(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path)
        .map_err(|err| format!("打开 {} 失败：{err}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| format!("zip 解析失败：{err}"))?;
    let wrapper = detect_wrapper(&mut archive);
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
        let relative: PathBuf = if wrapper.is_some() {
            path.components().skip(1).collect()
        } else {
            path
        };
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

/// 包装目录检测。返回 `Some(名字)` 表示「所有条目都在这个目录下」。
fn detect_wrapper(archive: &mut zip::ZipArchive<fs::File>) -> Option<String> {
    let mut wrapper: Option<String> = None;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).ok()?;
        let Some(path) = entry.enclosed_name() else {
            continue;
        };
        let is_dir = entry.is_dir();
        let mut components = path.components();
        let Some(first) = components.next() else {
            continue;
        };
        let rest_empty = components.next().is_none();
        // 顶层就躺着文件 → 平铺包，剥了就把这个文件丢了。
        if rest_empty && !is_dir {
            return None;
        }
        let name = first.as_os_str().to_string_lossy().into_owned();
        match &wrapper {
            None => wrapper = Some(name),
            Some(current) if *current == name => {}
            // 顶层不止一个目录名 → 剥了就丢东西。
            Some(_) => return None,
        }
    }
    wrapper
}

/// 解压后把解释器提到 `dest` 根上。
///
/// `extract` 的包装目录检测已经覆盖了官方现有的两种形态；这一层是给
/// 「以后官方又换了包结构、包装目录没被剥掉」留的活路 —— 唯一子目录里有目标文件
/// 就把它的内容提上来，而不是让用户看到一句「包结构与预期不符」。
pub(crate) fn hoist_marker(dest: &Path, marker: &str) -> Result<(), String> {
    if dest.join(marker).is_file() {
        return Ok(());
    }
    let mut subdirs = Vec::new();
    let entries = match fs::read_dir(dest) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    for entry in entries.flatten() {
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            subdirs.push(entry.path());
        }
    }
    let Some(only) = subdirs.first() else {
        return Ok(());
    };
    if subdirs.len() > 1 || !only.join(marker).is_file() {
        return Ok(());
    }
    let children = fs::read_dir(only)
        .map_err(|err| format!("读 {} 失败：{err}", only.display()))?;
    for child in children {
        let child = child.map_err(|err| format!("读 {} 失败：{err}", only.display()))?;
        let target = dest.join(child.file_name());
        fs::rename(child.path(), &target).map_err(|err| {
            format!(
                "把 {} 提到 {} 失败：{err}",
                child.path().display(),
                target.display()
            )
        })?;
    }
    let _ = fs::remove_dir(only);
    Ok(())
}

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hash_list_reads_hash_first() {
        let a = "a".repeat(64);
        let text = format!("{a}  PowerShell-7.7.0-win-x64.zip\n");
        assert_eq!(
            parse_hash_list(&text, "PowerShell-7.7.0-win-x64.zip").as_deref(),
            Some(a.as_str())
        );
    }

    #[test]
    fn parse_hash_list_tolerates_name_first() {
        // 官方库出现过列序相反的形态；按列位硬解的话这种清单会整份读不出来。
        let b = "b".repeat(64);
        let text = format!("PowerShell-7.7.0-win-x64.zip  {b}\n");
        assert_eq!(
            parse_hash_list(&text, "PowerShell-7.7.0-win-x64.zip").as_deref(),
            Some(b.as_str())
        );
    }

    #[test]
    fn parse_hash_list_finds_exact_file_only() {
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
            parse_hash_list(&text, "node-v24.15.0-win-x64.zip").as_deref(),
            Some(b.as_str())
        );
        // 精确匹配：同名但带后缀的条目（`.zip.asc`）拿的是它**自己**的哈希，
        // 不会被认成 `.zip` 的，反之亦然。
        assert_eq!(
            parse_hash_list(&text, "node-v24.15.0-win-x64.zip.asc").as_deref(),
            Some(a.as_str())
        );
    }

    #[test]
    fn parse_hash_list_rejects_non_hex() {
        let text = "zzzz  node-v24.15.0-win-x64.zip\n";
        assert_eq!(parse_hash_list(text, "node-v24.15.0-win-x64.zip"), None);
    }

    #[test]
    fn decode_text_reads_utf16le_bom_list() {
        // PowerShell 的 `hashes.sha256` 是带 BOM 的 UTF-16LE。按 UTF-8 硬解出来
        // 会变成一串夹 NUL 的乱码，`parse_hash_list` 一行都匹配不上，报出来的错却是
        // 「官方校验单里没有这个文件」—— 这就是 T-527 刀 5 实测踩到的假象。
        let raw = "7c74e03b20a75b59715847439d046a6214b1863ee79b187872980f139bb4a05f *PowerShell-7.7.0-win-x64.zip\r\n";
        let mut bytes = vec![0xFF, 0xFE];
        for unit in raw.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let text = decode_text(&bytes);
        assert_eq!(
            parse_hash_list(&text, "PowerShell-7.7.0-win-x64.zip").as_deref(),
            Some("7c74e03b20a75b59715847439d046a6214b1863ee79b187872980f139bb4a05f")
        );
    }

    #[test]
    fn decode_text_keeps_plain_utf8_lists() {
        let text = decode_text(b"a  node-v24.15.0-win-x64.zip\n");
        assert_eq!(text, "a  node-v24.15.0-win-x64.zip\n");
        // 带 UTF-8 BOM 的清单也不该把 BOM 带进第一列。
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice(b"a  node-v24.15.0-win-x64.zip\n");
        assert_eq!(decode_text(&with_bom), "a  node-v24.15.0-win-x64.zip\n");
    }

    #[test]
    fn record_root_is_per_version_contract() {
        assert!(record_path(Path::new("C:\\data")).ends_with("current.json"));
    }
}
