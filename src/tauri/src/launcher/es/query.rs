//! 关键词 / 分类 / 排序 → es.exe 命令行（旧实现 `es-search/query.ts`）。
//!
//! 旧实现那套是**真机实测**出来的，每一条都对应一个踩过的坑（`es-search.ts` 头注 ①~⑪）。
//! 重写一遍只会把这些坑再踩一遍，所以这里逐条对齐，注释里标明出处，改动前先看那条的原文。
//!
//! 三条不能动的铁律里有两条在本文件：
//!
//! 1. **拼出的查询词全程不许有空格** —— 本机 Everything 把空格当「整文件名精确匹配」
//!    （`query.ts:62-67`），`we chat` 恒 0 条而 `<we><chat>` 20 条；
//! 2. `folder` 分类**只加 `<folder:>`、不加任何 `ext:`** —— 两者同用恒 0 条（`:68`）。

use std::path::Path;

use super::{ES_INTERNAL_TIMEOUT_MS, ES_MAX_PAGE_SIZE, ES_PAGE_SIZE};

/// `ext:` 白名单（`types.ts:151`）。
///
/// 口径：常见办公 / 设计 / 影音 / 压缩格式，外加中国区用户手里常见的国产格式
/// （`wps` / `et` / `dps` / `rmvb` / `wma`）。**不做穷举** —— 漏掉冷门后缀最坏结果是
/// 那个文件不出现在该类里，切「全部」照样搜得到。
///
/// `ts` **故意不收**（`types.ts:161`）：它既是 MPEG-TS 视频容器、也是 TypeScript 源文件，
/// 全收进来会让「视频」分类塞满代码文件。真 MPEG-TS 视频切「全部」照样搜得到。
fn category_extensions(category: &str) -> Option<&'static [&'static str]> {
    let list: &'static [&'static str] = match category {
        "document" => &[
            "doc", "docx", "wps", "xls", "xlsx", "et", "csv", "tsv", "ppt", "pptx", "dps", "pdf",
            "txt", "md", "rtf", "json", "xml", "yaml", "yml", "html", "htm", "log", "one", "epub",
            "mobi",
        ],
        "image" => &[
            "jpg", "jpeg", "png", "gif", "bmp", "webp", "svg", "ico", "tif", "tiff", "psd", "ai",
            "heic", "heif", "raw", "cr2", "nef", "arw", "dng",
        ],
        "video" => &[
            "mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "rm", "rmvb",
            "m2ts", "3gp",
        ],
        "audio" => &[
            "mp3", "wav", "flac", "aac", "ogg", "oga", "wma", "m4a", "ape", "opus", "mid", "midi",
            "amr",
        ],
        "archive" => &[
            "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "iso", "cab", "zst", "lz4", "jar",
        ],
        _ => return None,
    };
    Some(list)
}

// ─────────────────────────── 查询词拼装（query.ts） ───────────────────────────

/// 单个词怎么拼（`query.ts:51`）：一律 `<词>` 分组，只有**已经自带尖括号**的词
/// （用户手写的 `size:>10mb`）原样放行 —— 包起来会破坏函数语法。
fn group_term(term: &str) -> String {
    if term.contains('<') || term.contains('>') {
        term.to_string()
    } else {
        format!("<{term}>")
    }
}

/// 关键词 + 分类 → 完整查询词（`query.ts:73`）。
///
/// `category` 非法值回落 `all`（IPC 数据不可信，`query.ts:75`）。
pub fn build_query(query: &str, category: &str) -> String {
    let trimmed = query.trim();
    let mut terms: Vec<String> = if trimmed.is_empty() {
        Vec::new()
    } else {
        trimmed.split_whitespace().map(group_term).collect()
    };
    match category {
        // 铁律 2：`folder` 只加 `<folder:>`，不加任何 `ext:`。
        "folder" => terms.push("<folder:>".to_string()),
        "all" | "" => {}
        other => match category_extensions(other) {
            Some(list) => terms.push(format!("<ext:{}>", list.join(";"))),
            // 认不出的分类当 `all`（`isEsCategory` 失败回落，`query.ts:75`）。
            None => {}
        },
    }
    terms.concat()
}

/// `-sort` 的键（`types.ts:94`，实测通过的七个）。
const SORT_KEYS: [&str; 7] = [
    "name",
    "path",
    "size",
    "extension",
    "date-created",
    "date-modified",
    "date-accessed",
];

/// 排序对象 → `-sort` 取值（`query.ts:31`）。
///
/// 非法输入一律回落 `date-modified-descending` —— 排序取错方向用户能忍，
/// 拼出个 es.exe 不认的参数就整条查询直接失败，那不能忍。
pub fn build_sort_arg(sort_key: Option<&str>, sort_order: Option<&str>) -> String {
    let key = sort_key.filter(|k| SORT_KEYS.contains(k)).unwrap_or("date-modified");
    let order = match sort_order {
        Some("ascending") => "ascending",
        Some("descending") => "descending",
        _ => "descending",
    };
    format!("{key}-{order}")
}

/// 页大小夹紧（`query.ts:83`）。
fn clamp_page_size(value: Option<f64>) -> usize {
    match value {
        Some(size) if size.is_finite() && size > 0.0 => {
            let size = size.floor() as usize;
            size.clamp(1, ES_MAX_PAGE_SIZE)
        }
        _ => ES_PAGE_SIZE,
    }
}

/// 取数参数（`query.ts:102`）。空查询返回 `None`（铁律 3）。
///
/// 三个易错点（`query.ts:96-100`）：
/// - 完整查询词是**最后一个位置参数**，原样作为独立参数传入（含空格/引号/中文都安全）；
/// - `-no-digit-grouping` 不能省，否则数字带千分位逗号（`1,234`）会污染 JSON；
/// - **不用** `-no-result-error` —— 空结果靠「输出为空数组」判定就够（实测 exit 仍 0）。
pub fn build_query_args(
    query: &str,
    category: &str,
    sort_key: Option<&str>,
    sort_order: Option<&str>,
    offset: u64,
    page_size: Option<f64>,
    out_file: &Path,
) -> Option<Vec<String>> {
    let full = build_query(query, category);
    if full.is_empty() {
        return None;
    }
    Some(vec![
        "-export-json".to_string(),
        out_file.to_string_lossy().to_string(),
        "-utf8-bom".to_string(),
        "-no-digit-grouping".to_string(),
        "-size".to_string(),
        "-date-modified".to_string(),
        "-extension".to_string(),
        "-date-format".to_string(),
        "1".to_string(),
        "-timeout".to_string(),
        ES_INTERNAL_TIMEOUT_MS.to_string(),
        "-sort".to_string(),
        build_sort_arg(sort_key, sort_order),
        "-viewport-offset".to_string(),
        offset.to_string(),
        "-viewport-count".to_string(),
        clamp_page_size(page_size).to_string(),
        full,
    ])
}

/// 只要总数的参数（`query.ts:142`）。
///
/// 单独一次进程：`-get-result-count` 与导出互斥（同时给时它只报数、不落盘）。
pub fn build_count_args(query: &str, category: &str) -> Option<Vec<String>> {
    let full = build_query(query, category);
    if full.is_empty() {
        return None;
    }
    Some(vec![
        "-get-result-count".to_string(),
        "-no-digit-grouping".to_string(),
        full,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── 查询词拼装 ──

    #[test]
    fn query_never_contains_space() {
        // 铁律 1：拼出的查询词不许有空格。
        let built = build_query("we chat", "all");
        assert!(!built.contains(' '), "got {built}");
        assert_eq!(built, "<we><chat>");
    }

    #[test]
    fn query_groups_every_term() {
        assert_eq!(build_query("package", "all"), "<package>");
        assert_eq!(build_query("  数据库设计说明书  ", "all"), "<数据库设计说明书>");
    }

    #[test]
    fn query_keeps_user_written_angles() {
        // 自带尖括号的词必须原样放行 —— 包起来会破坏 `size:>10mb` 这种函数语法。
        assert_eq!(build_query("size:>10mb", "all"), "size:>10mb");
    }

    #[test]
    fn folder_category_adds_only_folder_filter() {
        // 铁律 2：只加 `<folder:>`，不加任何 ext:。
        assert_eq!(build_query("abc", "folder"), "<abc><folder:>");
        assert_eq!(build_query("", "folder"), "<folder:>");
    }

    #[test]
    fn category_adds_ext_whitelist() {
        let built = build_query("abc", "image");
        assert!(built.starts_with("<abc><ext:"), "got {built}");
        assert!(built.contains("jpg"));
        assert!(!built.contains("ts,"), "视频分类不许收 ts");
    }

    #[test]
    fn video_category_excludes_ts() {
        let built = build_query("", "video");
        assert!(!built.contains(";ts;") && !built.contains("<ext:ts>"));
    }

    #[test]
    fn unknown_category_falls_back_to_all() {
        assert_eq!(build_query("abc", "nonsense"), "<abc>");
    }

    #[test]
    fn empty_query_and_all_category_is_empty() {
        // 铁律 3 的前半：空关键词 + 全部 = 真的空，不许发给 es.exe。
        assert!(build_query("", "all").is_empty());
        assert!(build_query("   ", "").is_empty());
        assert!(build_count_args("", "all").is_none());
        assert!(build_query_args("", "all", None, None, 0, None, Path::new("x")).is_none());
    }

    #[test]
    fn empty_query_with_category_still_searches() {
        // 空关键词 + 图片分类 = `ext:jpg;...`，那是一条有意义的查询。
        assert!(build_count_args("", "image").is_some());
    }

    // ── 排序 ──

    #[test]
    fn sort_arg_accepts_known_keys() {
        assert_eq!(build_sort_arg(Some("name"), Some("ascending")), "name-ascending");
        assert_eq!(
            build_sort_arg(Some("date-modified"), Some("descending")),
            "date-modified-descending"
        );
    }

    #[test]
    fn sort_arg_rejects_unknown() {
        // 非法输入一律回落默认 —— 拼出 es.exe 不认的参数会让整条查询失败。
        assert_eq!(build_sort_arg(Some("bogus"), Some("ascending")), "date-modified-ascending");
        assert_eq!(build_sort_arg(None, None), "date-modified-descending");
        assert_eq!(build_sort_arg(Some("size"), Some("sideways")), "size-descending");
    }

    // ── 参数形状 ──

    #[test]
    fn query_args_shape_matches_recipe() {
        let args = build_query_args(
            "abc",
            "all",
            Some("name"),
            Some("ascending"),
            200,
            Some(50.0),
            Path::new("out.json"),
        )
        .expect("non-empty query");
        assert_eq!(args[0], "-export-json");
        assert_eq!(args[1], "out.json");
        assert!(args.contains(&"-utf8-bom".to_string()));
        assert!(args.contains(&"-no-digit-grouping".to_string()));
        // `-no-result-error` 明确不用（空结果靠空数组判定）。
        assert!(!args.iter().any(|a| a == "-no-result-error"));
        let offset_at = args.iter().position(|a| a == "-viewport-offset").unwrap();
        assert_eq!(args[offset_at + 1], "200");
        let count_at = args.iter().position(|a| a == "-viewport-count").unwrap();
        assert_eq!(args[count_at + 1], "50");
        // 完整查询词必须是最后一个位置参数。
        assert_eq!(args.last().unwrap(), "<abc>");
    }

    #[test]
    fn page_size_is_clamped() {
        let args = |size: Option<f64>| {
            let list = build_query_args("a", "all", None, None, 0, size, Path::new("o")).unwrap();
            let at = list.iter().position(|v| v == "-viewport-count").unwrap();
            list[at + 1].clone()
        };
        assert_eq!(args(None), ES_PAGE_SIZE.to_string());
        assert_eq!(args(Some(0.0)), ES_PAGE_SIZE.to_string());
        assert_eq!(args(Some(-5.0)), ES_PAGE_SIZE.to_string());
        assert_eq!(args(Some(9_999.0)), ES_MAX_PAGE_SIZE.to_string());
        assert_eq!(args(Some(37.0)), "37");
    }

    #[test]
    fn count_args_has_no_export() {
        let args = build_count_args("abc", "all").unwrap();
        assert_eq!(args[0], "-get-result-count");
        assert!(!args.iter().any(|a| a == "-export-json"));
        assert_eq!(args.last().unwrap(), "<abc>");
    }
}
