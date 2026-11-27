//! 发布清单（`latest.yml`）的解析、版本比较与下载地址组装。
//!
//! ## 为什么不用 YAML 库
//!
//! 这份清单是**我们自己产的**（`scripts/lib/latest-manifest.mjs`），形状固定到只剩
//! 五六个键。为这点东西引一个 YAML parser（`serde_yaml` 上游已停维护）不划算：
//! 多一个依赖、多一层错误信息翻译，换来的「通用性」本仓永远用不上。
//!
//! 所以这里按行解析，且**遇到不认识的形状直接报错**。发布链上「没见过就猜」
//! 是最贵的错 —— 猜出一条错的下载地址，用户会装到一个来路不明的包，
//! 而这个错误只会在装完之后才显形。
//!
//! ## 为什么不是 `latest.json`
//!
//! `latest.json` 是 Tauri 的 minisign 清单，只有 `tauri-plugin-updater` 认；
//! 而本仓的发布链要和官网下载目录、未来审计工具共用一份产物。选
//! `electron-builder` 的 `latest.yml` 形状，是因为它把「文件 + sha512 + 大小」
//! 三件套写在同一处，任何工具都能核对 —— 签名体系留给安装器本身。

use std::cmp::Ordering;

/// 清单里的一条安装包。
#[derive(Clone, Debug)]
pub(super) struct ReleaseFile {
    /// 下载地址。可能是相对清单所在目录的文件名，也可能是绝对 URL。
    pub url: String,
    /// `base64(SHA-512)`，与 `electron-builder` 的 `sha512` 同义。
    pub sha512: String,
    /// 字节数。清单里缺失时为 0，下载时以 `Content-Length` 为准。
    pub size: u64,
}

#[derive(Clone, Debug)]
pub(super) struct ReleaseManifest {
    pub version: String,
    pub file: ReleaseFile,
    /// 更新说明的**外置**文件名（相对清单目录），例如 `release-notes-2.0.7.md`。
    ///
    /// 外置而不是内联：带换行、带 `- 列表` 的说明塞进 YAML 得多层缩进或块标量，
    /// 而块标量正是「自写解析器」里最容易写错的地方。一份 Markdown 文件
    /// 丢在同一个目录里，人和工具都能直接读。
    pub release_notes_file: Option<String>,
}

/// 解一份 `latest.yml`。
///
/// 认两种形状：
///
/// ```yaml
/// version: 2.0.7
/// files:
///   - url: WishfulClaw-2.0.7-x64-setup.exe
///     sha512: <base64>
///     size: 1234
/// releaseDate: '2026-11-27T11:00:00.000Z'
/// ```
///
/// 以及 `electron-builder` 早期「不写 `files`、只写顶层 `path` / `sha512`」的旧形状。
pub(super) fn parse(text: &str) -> Result<ReleaseManifest, String> {
    // 顶层标量 + `files:` 列表项分开收集，最后统一校验 —— 边解析边校验会让
    // 错误信息散在各处，而这里只有六个键，攒着一起看反而清楚。
    let mut top: Vec<(String, String)> = Vec::new();
    let mut files: Vec<Vec<(String, String)>> = Vec::new();
    let mut in_files = false;

    for raw in text.lines() {
        let line = raw.trim_end_matches(['\r', '\n']);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();

        if !in_files {
            if trimmed == "files:" {
                in_files = true;
                continue;
            }
            if let Some(field) = split_field(trimmed) {
                top.push(field);
            }
            continue;
        }

        // `files:` 块内，缩进归零的键就是块结束 —— 顶层键（`path` / `releaseDate`）
        // 都写在 `files` 之后，不这么收会把它们当成列表项的字段。
        if indent == 0 {
            in_files = false;
            if let Some(field) = split_field(trimmed) {
                top.push(field);
            }
            continue;
        }

        if let Some(body) = trimmed.strip_prefix('-') {
            files.push(Vec::new());
            let body = body.trim_start();
            if !body.is_empty() {
                if let Some(field) = split_field(body) {
                    // 刚 push 过，取不到才是 bug —— 但也别 panic，报错更省事。
                    match files.last_mut() {
                        Some(item) => item.push(field),
                        None => return Err("`files:` 列表解析失败".to_string()),
                    }
                }
            }
            continue;
        }

        if let Some(field) = split_field(trimmed) {
            match files.last_mut() {
                Some(item) => item.push(field),
                None => return Err("`files:` 下面出现了不属于任何列表项的行".to_string()),
            }
        }
    }

    let version = pick(&top, "version")
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "发布清单缺少 `version`".to_string())?;
    // `releaseDate` 与 `stagingPercentage` 这类键我们认但**不用**：壳侧不展示发布时间，
    // 也不做灰度。它们的类型错不错不影响能不能装（清单是 diff 友好形文本，
    // 别为了一个没用上的字段把能用的发布拗下来）。
    let release_notes_file = pick(&top, "releaseNotesFile").filter(|v| !v.is_empty());

    // 只取第一条：本仓一个平台一个安装包。多平台条目是将来 macOS 的事，
    // 现在挑「随便一条」会静默装错平台，宁可不认。
    let (url, sha512, size) = match files.first() {
        Some(item) => (
            pick(item, "url").unwrap_or_default(),
            pick(item, "sha512").unwrap_or_default(),
            pick(item, "size").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0),
        ),
        None => (
            pick(&top, "path").unwrap_or_default(),
            pick(&top, "sha512").unwrap_or_default(),
            pick(&top, "size").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0),
        ),
    };

    if url.is_empty() {
        return Err("发布清单里没有安装包地址（`files[0].url` 或 `path`）".to_string());
    }
    if sha512.is_empty() {
        return Err(format!("发布清单里 `{url}` 缺少 `sha512`，下载完无法校验完整性"));
    }
    // base64 长度是硬指标：64 字节 → 86 字符（无 padding）或 88（带 `==`）。
    // 不校验这一位，一个被截断的摘要会在下载末尾才报「校验失败」，白等 100 MB。
    if !(86..=88).contains(&sha512.len())
        || !sha512
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '=')
    {
        return Err(format!(
            "发布清单里的 `sha512` 不像 base64(SHA-512)：{} 个字符",
            sha512.len()
        ));
    }

    Ok(ReleaseManifest {
        version,
        file: ReleaseFile { url, sha512, size },
        release_notes_file,
    })
}

fn split_field(line: &str) -> Option<(String, String)> {
    let (key, value) = line.split_once(':')?;
    let key = key.trim();
    if key.is_empty() || key.contains(' ') {
        return None;
    }
    Some((key.to_string(), unquote(value)))
}

/// 去引号。`electron-builder` 会给 `releaseDate` 加单引号，给文件名加双引号。
fn unquote(value: &str) -> String {
    let v = value.trim();
    let v = if let Some(inner) = v.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        inner
    } else if let Some(inner) = v.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        inner
    } else {
        v
    };
    v.trim().to_string()
}

fn pick(fields: &[(String, String)], key: &str) -> Option<String> {
    fields
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.clone())
}

/// 远端版本是否比本地新。
pub(super) fn is_newer(candidate: &str, current: &str) -> bool {
    compare(candidate, current) == Ordering::Greater
}

/// 语义化版本比较，只实现排序需要的部分。
///
/// 用自写的而不是 `semver` crate：本仓版本号永远长成 `2.0.7` 这样，
/// 需要处理的边界只有「位数不同」（`2.0.10 > 2.0.7`）和「预发布低于正式」。
fn compare(a: &str, b: &str) -> Ordering {
    let (a_core, a_pre) = split_prerelease(a);
    let (b_core, b_pre) = split_prerelease(b);

    let core = compare_dotted(a_core, b_core);
    if core != Ordering::Equal {
        return core;
    }
    match (a_pre, b_pre) {
        (None, None) => Ordering::Equal,
        // 有预发布标记的低于同号正式版：`2.0.7-beta` < `2.0.7`。
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(x), Some(y)) => compare_dotted(x, y),
    }
}

/// 去掉 build metadata（`+` 之后）并拆出预发布段。
fn split_prerelease(version: &str) -> (&str, Option<&str>) {
    let trimmed = version.trim().trim_start_matches('v');
    let without_build = match trimmed.split_once('+') {
        Some((head, _)) => head,
        None => trimmed,
    };
    match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    }
}

/// 逐段比较，缺的段按 0 算：`2.1` == `2.1.0`。
fn compare_dotted(a: &str, b: &str) -> Ordering {
    let mut ai = a.split('.');
    let mut bi = b.split('.');
    loop {
        let x = ai.next();
        let y = bi.next();
        if x.is_none() && y.is_none() {
            return Ordering::Equal;
        }
        let x = x.unwrap_or("0").trim();
        let y = y.unwrap_or("0").trim();
        let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            // 段里出现非数字（预发布标记 `beta.2`）时退回字典序 ——
            // 没有命名规则可依，字典序至少是确定的。
            _ => x.cmp(y),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
}

/// 把清单里的 `files[0].url` 组装成可下载的绝对地址。
///
/// 相对地址按**清单所在目录**解析：清单在 `.../downloads/latest.yml`，
/// 包就在 `.../downloads/<文件名>`。这样发版时只需要把两个文件丢进同一个目录，
/// 不用为每个版本改路径。
pub(super) fn resolve_url(endpoint: &str, file_url: &str) -> String {
    let lower = file_url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return file_url.to_string();
    }
    let scheme_end = endpoint.find("://").map(|i| i + 3).unwrap_or(0);
    match endpoint[scheme_end..].rfind('/') {
        Some(cut) => format!("{}/{}", &endpoint[..scheme_end + cut], file_url.trim_start_matches('/')),
        None => file_url.to_string(),
    }
}

/// 从清单地址反推「发布页」—— 更新面板上「打开发布页」按钮的目标。
///
/// 清单在某个目录下（`.../downloads/latest.yml`），发布页就是那个目录：
/// 人到了下载页自然能看到版本号和包。两种形状都认：
///
/// - `https://github.com/<owner>/<repo>/releases/latest/download/latest.yml`
///   ⇒ `https://github.com/<owner>/<repo>/releases/latest`
/// - `https://wishful-claw.work/downloads/latest.yml`
///   ⇒ `https://wishful-claw.work/downloads`
pub(super) fn release_page_url(endpoint: &str) -> String {
    if let Some(index) = endpoint.find("/releases/") {
        return format!("{}/releases/latest", &endpoint[..index]);
    }
    let scheme_end = endpoint.find("://").map(|i| i + 3).unwrap_or(0);
    match endpoint[scheme_end..].rfind('/') {
        // 只有域名没有路径时原样返回 —— 拼出一个 `https://example.com` 的
        // 「目录」没有意义，但砍成 `https:/` 就是坏地址了。
        Some(cut) => endpoint[..scheme_end + cut].to_string(),
        None => endpoint.to_string(),
    }
}
