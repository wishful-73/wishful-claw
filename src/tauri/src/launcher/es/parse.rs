//! 输出解析 + 失败分类（旧实现 `es-search/parse.ts`）。
//!
//! ## 失败必须分类，不能笼统回空列表
//!
//! 旧实现 S-253 的原话（`file-search.ts:120`）：「压根没探到 es.exe，跟探到了但起不来
//! 分开报。两者用户该做的事不一样」。所以 [`EsFailure`] 是五个明确取值，
//! 渲染层据此给不同的下一步按钮（`file-search-shared.ts:124`）。

use serde_json::{json, Value as JsonValue};

// ─────────────────────────── 输出解析（parse.ts） ───────────────────────────

/// FILETIME（100ns since 1601）→ epoch 毫秒（`parse.ts:34`）。
const FILETIME_EPOCH_OFFSET_MS: i64 = 11_644_473_600_000;

/// 一条搜索命中（与渲染层 `file-search-shared.ts:44` 逐字段对齐）。
#[derive(Debug, Clone, PartialEq)]
pub struct FileHit {
    pub full_path: String,
    pub name: String,
    pub dir: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<i64>,
    pub ext: String,
}

impl FileHit {
    pub fn to_json(&self) -> JsonValue {
        json!({
            "fullPath": self.full_path,
            "name": self.name,
            "dir": self.dir,
            "isDir": self.is_dir,
            "size": self.size,
            "mtime": self.mtime,
            "ext": self.ext,
        })
    }
}

/// `filename` 切成 `name` / `dir` / `isDir`（`parse.ts:50`）。
///
/// 目录项的特征是**尾部带分隔符**（`parse.ts:7`：`filename` 自带尾部反斜杠、
/// `size` / `extension` 为 null）—— 判定只看分隔符，不看别的字段。
fn split_full_path(raw: &str) -> (String, String, bool) {
    let trimmed_raw = raw.trim();
    let is_dir = trimmed_raw.ends_with('\\') || trimmed_raw.ends_with('/');
    let trimmed = if is_dir {
        trimmed_raw.trim_end_matches(['\\', '/']).to_string()
    } else {
        trimmed_raw.to_string()
    };

    // 盘根 `C:\` 去掉尾分隔符后只剩 `C:`，单独还原，别渲染成一个叫 `C:` 的空目录。
    let is_drive_root = trimmed.len() == 2
        && trimmed.ends_with(':')
        && trimmed.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
    if is_drive_root {
        return (format!("{trimmed}\\"), String::new(), true);
    }

    let sep = trimmed.rfind(['\\', '/']);
    let (name, mut dir) = match sep {
        Some(index) => (
            trimmed[index + 1..].to_string(),
            trimmed[..index].to_string(),
        ),
        None => (trimmed.clone(), String::new()),
    };
    // `C:\foo` 的 dir 会切成 `C:`，补回分隔符。
    let dir_is_drive = dir.len() == 2
        && dir.ends_with(':')
        && dir.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
    if dir_is_drive {
        dir.push('\\');
    }
    (name, dir, is_dir)
}

/// `date_modified` → epoch 毫秒（`parse.ts:36`）。
///
/// `-date-format 1` 时是字符串，走 ISO 解析；否则是 FILETIME ticks（超出安全整数，
/// 秒级精度已够用）。两种都要认，因为用户那份 es.exe 未必同款。
fn parse_mtime(raw: Option<&JsonValue>) -> Option<i64> {
    match raw {
        Some(JsonValue::String(text)) => {
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            parse_iso8601_ms(text)
        }
        Some(JsonValue::Number(number)) => {
            let ticks = number.as_i64().or_else(|| number.as_f64().map(|v| v as i64))?;
            if ticks <= 0 {
                return None;
            }
            // 100ns ticks → 毫秒，再减 1601→1970 的偏移。
            Some(ticks / 10_000 - FILETIME_EPOCH_OFFSET_MS)
        }
        _ => None,
    }
}

/// 极简 ISO-8601 解析（`YYYY-MM-DD HH:mm:ss` / 带 `T` / 带毫秒 / 带时区）。
///
/// 不引 `chrono`：只需要一种格式，而且 es.exe 的输出形状是确定的。
/// 解析不出来返回 `None`（渲染层 `formatHitTime` 对 `null` 返回空串，不显示假时间）。
fn parse_iso8601_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |start: usize, len: usize| -> Option<i64> {
        text.get(start..start + len)?.parse::<i64>().ok()
    };
    let year = num(0, 4)?;
    let month = num(5, 2)?;
    let day = num(8, 2)?;
    let hour = num(11, 2)?;
    let minute = num(14, 2)?;
    let second = num(17, 2)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let ms = days_from_civil(year, month, day) * 86_400_000
        + hour * 3_600_000
        + minute * 60_000
        + second * 1_000;

    // 尾部时区：`Z` 不动，`+08:00` / `-05:00` 要换算。
    let rest = &text[19..];
    let offset_minutes = parse_tz_offset(rest).unwrap_or(0);
    Some(ms - offset_minutes * 60_000)
}

/// 从 `19` 位之后的部分读 `±HH:MM`（`parse_iso8601_ms` 的辅助）。
fn parse_tz_offset(rest: &str) -> Option<i64> {
    let start = rest.find(['+', '-'])?;
    let (sign, body) = match rest.as_bytes().get(start).copied()? as char {
        '+' => (1, &rest[start + 1..]),
        '-' => (-1, &rest[start + 1..]),
        _ => return None,
    };
    let hours = body.get(0..2)?.parse::<i64>().ok()?;
    let minutes = if body.len() >= 5 {
        body.get(3..5)?.parse::<i64>().ok()?
    } else {
        0
    };
    Some(sign * (hours * 60 + minutes))
}

/// 公历年月日 → 1970-01-01 起的天数（Howard Hinnant 的 `days_from_civil`）。
///
/// 纯整数算法，无查表、无库依赖；对 1601–9999 全域成立。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    // 括号必须留：不写的话 `/ 400` 只作用于 else 分支，`y >= 0` 的路径直接错。
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400; // [0, 399]
    let mp = (month + 9) % 12; // [0, 11]，3 月 = 0
    let doy = (153 * mp + 2) / 5 + day - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

/// 单条 JSON → [`FileHit`]；`filename` 缺失就丢掉（`parse.ts:64`）。
fn to_file_hit(entry: &JsonValue) -> Option<FileHit> {
    let full_path = entry.get("filename")?.as_str()?.trim().to_string();
    if full_path.is_empty() {
        return None;
    }
    let (name, dir, is_dir) = split_full_path(&full_path);
    // 只认非负整数；`size: 0` 是**合法值**（空文件），不能当 null —— 渲染层
    // `formatHitSize(0)` 会显示 `0 B`，而 null 是「不显示大小」。这两者不能混。
    let size = entry.get("size").and_then(|v| v.as_u64());
    let ext_from_json = entry
        .get("extension")
        .and_then(|v| v.as_str())
        .map(|v| v.trim().to_string())
        .unwrap_or_default();
    let ext = if is_dir {
        String::new()
    } else if !ext_from_json.is_empty() {
        ext_from_json
    } else {
        // 兜底从文件名推（`parse.ts:74`：`dot > 0` 才切，`.gitignore` 的 `ext` 是空）。
        match name.rfind('.') {
            Some(index) if index > 0 => name[index + 1..].to_string(),
            _ => String::new(),
        }
    };
    Some(FileHit {
        full_path,
        name,
        dir,
        is_dir,
        size,
        mtime: parse_mtime(entry.get("date_modified")),
        ext,
    })
}

/// 解析 `-export-json -utf8-bom` 落下的文件内容（`parse.ts:88`）。
///
/// **空结果是合法的**：实测这时文件只有 3 字节 BOM（连 `[]` 都没有）⇒ 剥 BOM 后
/// 为空串要返回 `[]`，不能让解析失败把「没搜到」误判成故障。这条在本机复现过：
/// `exit=8` 时 `SIZE=3`。
///
/// 真·非法输出（截断 / 非数组 / 根本不是 JSON）**返回 Err**，由调用方归类成 `bad-output`。
pub fn parse_es_json(raw: &str) -> Result<Vec<FileHit>, String> {
    let text = raw.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: JsonValue =
        serde_json::from_str(text).map_err(|e| format!("es.exe output is not JSON: {e}"))?;
    let array = parsed
        .as_array()
        .ok_or_else(|| "es.exe output is not a JSON array".to_string())?;
    Ok(array.iter().filter_map(to_file_hit).collect())
}

/// 解析 `-get-result-count` 的 stdout（`parse.ts:21`）。
///
/// 实测输出是裸数字，但这里仍逐行剥逗号与空白再匹配 —— 用户自己那份 es.exe
/// 未必同款，带上千分位就把「共 214 万条」变成「共 214 条」，这种错最恶心。
/// 读不出来返回 `None`（底栏就不显示总数，而不是显示一个假数）。
pub fn parse_result_count(stdout: &str) -> Option<u64> {
    let text = stdout.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return None;
    }
    for raw_line in text.lines() {
        let digits: String = raw_line
            .trim()
            .chars()
            .filter(|c| !c.is_whitespace() && *c != ',')
            .collect();
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if let Ok(value) = digits.parse::<u64>() {
            return Some(value);
        }
    }
    None
}

// ─────────────────────────── 失败分类（parse.ts） ───────────────────────────

/// 取数失败的分类（`types.ts:86`）。**不含「无结果」** —— 那是成功，只是列表为空。
///
/// | 值 | 含义 | 用户该做什么 |
/// |---|---|---|
/// | `not-installed` | 压根没探到 es.exe | 装 Everything / 配路径 |
/// | `not-running` | es.exe 在，但 Everything 本体没在跑（exit 8） | 等我们拉起或手动启动 |
/// | `spawn-failed` | 探到了却起不来（路径失效 / 权限） | 重新检测 |
/// | `bad-output` | 起来了但吐的不是合法 JSON | 换关键词 |
/// | `search-failed` | 其它非零退出 | 重试 |
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EsFailure {
    NotInstalled,
    NotRunning,
    SpawnFailed,
    BadOutput,
    SearchFailed,
}

impl EsFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            EsFailure::NotInstalled => "not-installed",
            EsFailure::NotRunning => "not-running",
            EsFailure::SpawnFailed => "spawn-failed",
            EsFailure::BadOutput => "bad-output",
            EsFailure::SearchFailed => "search-failed",
        }
    }
}

/// 退出码 + stderr → 失败分类（`parse.ts:110`）；成功返回 `None`。
///
/// `code == None` 表示进程压根没起来（spawn error），归 `spawn-failed`。
/// `exit 8` 是本机实测的「Everything IPC not found」，直接判 `not-running`；
/// stderr 里出现同样的字眼也算（不同版本文案可能不同，双保险）。
pub fn classify_failure(code: Option<i32>, stderr: &str) -> Option<EsFailure> {
    match code {
        Some(0) => return None,
        None => return Some(EsFailure::SpawnFailed),
        _ => {}
    }
    let text = stderr.to_lowercase();
    if code == Some(8)
        || text.contains("ipc not found")
        || text.contains("make sure everything is running")
    {
        return Some(EsFailure::NotRunning);
    }
    if text.contains("enoent") || text.contains("cannot find") || text.contains("not recognized") {
        return Some(EsFailure::SpawnFailed);
    }
    Some(EsFailure::SearchFailed)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── 输出解析 ──

    #[test]
    fn empty_output_is_empty_result_not_error() {
        // 本机实测：`exit=8` 时导出文件只有 3 字节 BOM。空 ⇒ `[]`，不许报错。
        assert_eq!(parse_es_json("").unwrap(), Vec::new());
        assert_eq!(parse_es_json("\u{feff}").unwrap(), Vec::new());
        assert_eq!(parse_es_json("\u{feff}  \r\n").unwrap(), Vec::new());
    }

    #[test]
    fn parses_real_es_shape() {
        let raw = r#"[{"filename":"D:\\proj\\package.json","size":1234,
            "date_modified":"2026-11-01T10:20:30","extension":"json"}]"#;
        let hits = parse_es_json(raw).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "package.json");
        assert_eq!(hits[0].dir, "D:\\proj");
        assert_eq!(hits[0].ext, "json");
        assert!(!hits[0].is_dir);
        assert_eq!(hits[0].size, Some(1234));
        assert!(hits[0].mtime.is_some());
    }

    #[test]
    fn directory_detected_by_trailing_separator() {
        // `parse.ts:7`：目录项 filename 自带尾部反斜杠、size/extension 为 null。
        let raw = r#"[{"filename":"D:\\proj\\src\\","size":null,"extension":null}]"#;
        let hits = parse_es_json(raw).unwrap();
        assert!(hits[0].is_dir);
        assert_eq!(hits[0].name, "src");
        assert_eq!(hits[0].dir, "D:\\proj");
        assert_eq!(hits[0].ext, "");
        assert_eq!(hits[0].size, None);
    }

    #[test]
    fn drive_root_is_not_an_empty_dir_name() {
        let raw = r#"[{"filename":"D:\\"}]"#;
        let hits = parse_es_json(raw).unwrap();
        assert_eq!(hits[0].name, "D:\\");
        assert_eq!(hits[0].dir, "");
        assert!(hits[0].is_dir);
    }

    #[test]
    fn entries_without_filename_are_dropped() {
        let raw = r#"[{"size":1},{"filename":"D:\\a\\b.txt"}]"#;
        assert_eq!(parse_es_json(raw).unwrap().len(), 1);
    }

    #[test]
    fn non_array_is_an_error() {
        assert!(parse_es_json(r#"{"filename":"x"}"#).is_err());
        assert!(parse_es_json("not json at all").is_err());
    }

    #[test]
    fn ext_falls_back_to_name_suffix() {
        let raw = r#"[{"filename":"D:\\a\\b.PDF"}]"#;
        assert_eq!(parse_es_json(raw).unwrap()[0].ext, "PDF");
        // 点开头的隐藏文件不产生扩展名。
        let raw = r#"[{"filename":"D:\\a\\.gitignore"}]"#;
        assert_eq!(parse_es_json(raw).unwrap()[0].ext, "");
    }

    #[test]
    fn filetime_number_is_converted() {
        // 2026-11-01T00:00:00Z 的 FILETIME ticks = 134067456000000000。
        let raw = r#"[{"filename":"D:\\a\\b.txt","date_modified":134067456000000000}]"#;
        let hits = parse_es_json(raw).unwrap();
        let mtime = hits[0].mtime.expect("mtime");
        // 1970 起算应为正数且在 2020–2030 之间。
        assert!(mtime > 1_600_000_000_000 && mtime < 1_900_000_000_000, "got {mtime}");
    }

    #[test]
    fn iso_with_timezone_offset_is_normalized() {
        // `+08:00` 要减去 8 小时；与同刻的 `Z` 形式应相等。
        let utc = parse_iso8601_ms("2026-11-01T02:00:00Z").unwrap();
        let plus8 = parse_iso8601_ms("2026-11-01T10:00:00+08:00").unwrap();
        assert_eq!(utc, plus8);
    }

    #[test]
    fn bad_timestamp_is_none_not_zero() {
        // 解析不出来宁愿 `None`（界面不显示时间），不能给个假时间。
        let raw = r#"[{"filename":"D:\\a\\b.txt","date_modified":"not a date"}]"#;
        assert!(parse_es_json(raw).unwrap()[0].mtime.is_none());
    }

    #[test]
    fn result_count_tolerates_thousands_separator() {
        assert_eq!(parse_result_count("2142298\n"), Some(2_142_298));
        assert_eq!(parse_result_count("2,142,298"), Some(2_142_298));
        assert_eq!(parse_result_count("\u{feff}42"), Some(42));
        assert_eq!(parse_result_count(""), None);
        assert_eq!(parse_result_count("no digits here"), None);
    }

    // ── 失败分类 ──

    #[test]
    fn exit_zero_is_success() {
        assert_eq!(classify_failure(Some(0), ""), None);
    }

    #[test]
    fn spawn_error_is_spawn_failed() {
        assert_eq!(classify_failure(None, ""), Some(EsFailure::SpawnFailed));
    }

    #[test]
    fn exit_eight_is_not_running() {
        // 本机实测的 Everything IPC not found。
        assert_eq!(
            classify_failure(Some(8), "Error 8: Everything IPC not found."),
            Some(EsFailure::NotRunning)
        );
        // 换文案但同义也算。
        assert_eq!(
            classify_failure(Some(1), "Please make sure Everything is running."),
            Some(EsFailure::NotRunning)
        );
    }

    #[test]
    fn missing_exe_is_spawn_failed() {
        assert_eq!(
            classify_failure(Some(1), "The system cannot find the file specified."),
            Some(EsFailure::SpawnFailed)
        );
    }

    #[test]
    fn other_nonzero_is_search_failed() {
        assert_eq!(classify_failure(Some(3), "boom"), Some(EsFailure::SearchFailed));
    }

    #[test]
    fn failure_names_match_renderer_union() {
        // 渲染层 `EsSearchResult.failure` 是这五个字面量，拼错会静默走 default 分支。
        assert_eq!(EsFailure::NotInstalled.as_str(), "not-installed");
        assert_eq!(EsFailure::NotRunning.as_str(), "not-running");
        assert_eq!(EsFailure::SpawnFailed.as_str(), "spawn-failed");
        assert_eq!(EsFailure::BadOutput.as_str(), "bad-output");
        assert_eq!(EsFailure::SearchFailed.as_str(), "search-failed");
    }
}
