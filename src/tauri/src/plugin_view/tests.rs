//! `plugin_view` 的回归测试。
//!
//! 重点打两处最容易写错、真机上又最难撞到的判据：
//! ① `is_entry_inside_root` —— 一个前缀边界没对齐，就等于让插件加载任意本地文件；
//! ② `parse_view_definition` —— `enabled` / `views` 位置 / 尺寸字段名，三处都能抄错。

use std::path::PathBuf;

use serde_json::{json, Value as JsonValue};

use crate::plugin_view::definition::{DEFAULT_HEIGHT, DEFAULT_WIDTH};
use crate::plugin_view::paths::{is_entry_inside_root, is_valid_extension_id, resolve_entry};
use crate::plugin_view::parse_view_definition;
use std::fs;

fn tmp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wishful-plugin-view-{name}"));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("建临时目录");
    dir
}

// ───────────────────────── id 合法性 ─────────────────────────

#[test]
fn extension_id_accepts_manifest_conforming_ids() {
    assert!(is_valid_extension_id("demo-panel"));
    assert!(is_valid_extension_id("ab"));
    assert!(is_valid_extension_id("ext_1"));
    assert!(is_valid_extension_id("a1"));
}

/// 长度边界：1 位太短、65 位太长，都与 C# 的 `{1,63}` 一致。
#[test]
fn extension_id_enforces_length_bounds() {
    assert!(!is_valid_extension_id("a"), "1 位必须拒");
    assert!(!is_valid_extension_id(""), "空串必须拒");
    assert!(is_valid_extension_id(&"a".repeat(64)));
    assert!(!is_valid_extension_id(&"a".repeat(65)), "65 位必须拒");
}

/// 首字符不能是 `_` / `-` —— 拼进目录名前先挡住，避免 `plugin-_x` 这类怪路径。
#[test]
fn extension_id_rejects_leading_symbol() {
    assert!(!is_valid_extension_id("-ab"));
    assert!(!is_valid_extension_id("_ab"));
}

/// 大写、空格、点、斜杠、反斜杠一律非法。
///
/// 反向验证点：把 `is_ascii_lowercase()` 放宽成 `is_ascii_alphabetic()`，这条会红
/// —— 那就等于允许 `../../etc` 之前先允许了 `Demo`，与 C# 正则不再等价。
#[test]
fn extension_id_rejects_unsafe_characters() {
    for bad in ["Demo", "a b", "a.b", "a/b", "a\\b", "a:b", "../x", "a\0b"] {
        assert!(!is_valid_extension_id(bad), "必须拒: {bad}");
    }
}

// ───────────────────────── entry 越界判据 ─────────────────────────

/// 正常子路径要放行。
#[test]
fn entry_inside_root_is_allowed() {
    assert!(is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\data\\extensions\\demo-panel\\ui\\index.html"
    ));
}

/// 根目录自身不算「在里面」—— 它不是文件。
#[test]
fn root_itself_is_not_inside() {
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\data\\extensions\\demo-panel"
    ));
    // 末尾斜杠差异也要归一
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel\\",
        "C:\\data\\extensions\\demo-panel"
    ));
}

/// **前缀陷阱**：`foo-bar` 不能因为与 `foo` 共前缀就被当成子路径。
///
/// 反向验证点：比较时去掉 `format!("{root_key}/")` 里的 `/`，这条会红。
#[test]
fn sibling_with_shared_prefix_is_rejected() {
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\foo",
        "C:\\data\\extensions\\foo-bar\\ui\\index.html"
    ));
}

/// `..` 逃逸必须被拦下。
#[test]
fn parent_escape_is_rejected() {
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\data\\extensions\\demo-panel\\..\\other\\secret.html"
    ));
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\data\\extensions\\demo-panel\\ui\\..\\..\\..\\Windows\\win.ini"
    ));
}

/// `/` 与 `\` 混用要归一到同一形态再比。
#[test]
fn mixed_separators_are_normalized() {
    assert!(is_entry_inside_root(
        "C:/data/extensions/demo-panel",
        "C:\\data\\extensions\\demo-panel\\ui\\index.html"
    ));
}

/// 绝对路径指向插件外（比如系统目录）必须拒。
#[test]
fn absolute_path_outside_root_is_rejected() {
    assert!(!is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\Windows\\System32\\calc.exe"
    ));
}

/// 大小写：Windows 上不区分，`Demo-Panel` 与 `demo-panel` 视为同一个根。
#[test]
fn windows_path_compare_is_case_insensitive() {
    if !cfg!(windows) {
        return;
    }
    assert!(is_entry_inside_root(
        "C:\\data\\extensions\\demo-panel",
        "C:\\data\\extensions\\Demo-Panel\\ui\\index.html"
    ));
}

/// 空参数一律 false，不能因为「都没给」就当成匹配。
#[test]
fn empty_inputs_are_rejected() {
    assert!(!is_entry_inside_root("", "C:\\a\\b"));
    assert!(!is_entry_inside_root("C:\\a", ""));
}

// ───────────────────────── resolve_entry ─────────────────────────

/// 相对 entry 拼到根上，文件存在就返回绝对路径。
#[test]
fn resolve_entry_joins_relative_path() {
    let dir = tmp_dir("resolve-ok");
    let ui = dir.join("ui");
    fs::create_dir_all(&ui).unwrap();
    let file = ui.join("index.html");
    fs::write(&file, "<html></html>").unwrap();

    let root = dir.to_string_lossy().to_string();
    let resolved = resolve_entry(&root, "ui/index.html").expect("应能解析");
    assert!(resolved.is_file());
}

/// 文件不存在时报清楚，而不是返回一个白窗口的路径。
#[test]
fn resolve_entry_reports_missing_file() {
    let dir = tmp_dir("resolve-missing");
    let root = dir.to_string_lossy().to_string();

    let error = resolve_entry(&root, "ui/nope.html").unwrap_err();
    assert!(error.contains("not found"), "实际: {error}");
}

/// 逃逸路径必须先被越界判据拦下，**不能**先走到「文件不存在」——
/// 否则错误文案会误导人去查文件，而不是去查清单。
///
/// 反向验证点：把 `is_entry_inside_root` 判断删掉，这条会红（会变成 not found）。
#[test]
fn resolve_entry_rejects_escape_before_existence_check() {
    let dir = tmp_dir("resolve-escape");
    let root = dir.to_string_lossy().to_string();

    let error = resolve_entry(&root, "../outside.html").unwrap_err();
    assert!(error.contains("escapes"), "实际: {error}");
}

// ───────────────────────── 清单解析 ─────────────────────────

fn instances_json(enabled: bool, views: &str) -> JsonValue {
    let raw = format!(
        r#"[{{"id":"demo-panel","enabled":{enabled},"manifest":{{"id":"demo-panel","views":{views}}}}}]"#
    );
    serde_json::from_str(&raw).expect("测试 JSON 必须合法")
}

#[test]
fn parses_view_definition_with_custom_window_size() {
    let list = instances_json(
        true,
        r#"[{"id":"main","title":"演示面板","entry":"ui/index.html","window":{"width":900,"height":600}}]"#,
    );
    let view = parse_view_definition(&list, "demo-panel", "main").unwrap();
    assert_eq!(view.title, "演示面板");
    assert_eq!(view.entry, "ui/index.html");
    assert_eq!(view.width, 900.0);
    assert_eq!(view.height, 600.0);
    assert!(view.resizable, "没写 resizable 必须默认 true");
}

/// 清单没给 `window` ⇒ 用缺省 1100×760，与旧实现 `DEFAULT_WIDTH/HEIGHT` 一致。
#[test]
fn defaults_window_size_when_absent() {
    let list = instances_json(
        true,
        r#"[{"id":"main","title":"x","entry":"ui/index.html"}]"#,
    );
    let view = parse_view_definition(&list, "demo-panel", "main").unwrap();
    assert_eq!(view.width, DEFAULT_WIDTH);
    assert_eq!(view.height, DEFAULT_HEIGHT);
    assert_eq!(view.min_width, None);
    assert_eq!(view.min_height, None);
}

/// 0 或负数的尺寸不能直接用 —— 建窗会得到 0 宽窗口。
#[test]
fn non_positive_dimensions_fall_back_to_defaults() {
    let list = instances_json(
        true,
        r#"[{"id":"main","title":"x","entry":"ui/index.html","window":{"width":0,"height":-5}}]"#,
    );
    let view = parse_view_definition(&list, "demo-panel", "main").unwrap();
    assert_eq!(view.width, DEFAULT_WIDTH);
    assert_eq!(view.height, DEFAULT_HEIGHT);
}

/// `minWidth`/`minHeight` 是驼峰，写成 snake 就读不到。
///
/// 这条锁的是字段名 —— worker 侧 `ExtensionManifestNormalizer` 输出的就是驼峰。
#[test]
fn reads_camel_case_min_constraints() {
    let list = instances_json(
        true,
        r#"[{"id":"main","title":"x","entry":"ui/index.html","window":{"width":800,"height":600,"minWidth":400,"minHeight":300}}]"#,
    );
    let view = parse_view_definition(&list, "demo-panel", "main").unwrap();
    assert_eq!(view.min_width, Some(400.0));
    assert_eq!(view.min_height, Some(300.0));
}

/// 插件被停用 ⇒ 拒开。**不是「缺省允许」**。
///
/// 反向验证点：把 `!= Some(true)` 放宽成 `== Some(false)`，这条会红
/// —— 那时 `enabled` 字段缺失的实例也会被放行。
#[test]
fn disabled_extension_is_rejected() {
    let list = instances_json(true, r#"[{"id":"main","title":"x","entry":"a.html"}]"#);
    assert_eq!(
        parse_view_definition(&list, "demo-panel", "main")
            .unwrap()
            .entry,
        "a.html"
    );

    let disabled = instances_json(false, r#"[{"id":"main","title":"x","entry":"a.html"}]"#);
    assert_eq!(
        parse_view_definition(&disabled, "demo-panel", "main").unwrap_err(),
        "Extension is disabled"
    );
}

/// `enabled` 字段缺失按「未启用」处理，不是默认开。
#[test]
fn missing_enabled_field_is_treated_as_disabled() {
    let raw = r#"[{"id":"demo-panel","manifest":{"views":[{"id":"main","title":"x","entry":"a.html"}]}}]"#;
    let list: JsonValue = serde_json::from_str(raw).unwrap();
    assert_eq!(
        parse_view_definition(&list, "demo-panel", "main").unwrap_err(),
        "Extension is disabled"
    );
}

/// 插件不在清单里 ⇒ 明确报「未安装」，不是含糊的 "not found"。
#[test]
fn unknown_extension_is_rejected() {
    let list = instances_json(true, r#"[{"id":"main","title":"x","entry":"a.html"}]"#);
    assert_eq!(
        parse_view_definition(&list, "other-plugin", "main").unwrap_err(),
        "Extension not installed"
    );
}

/// 视图 id 对不上 ⇒ 报「未声明」，带上 id 方便定位。
#[test]
fn unknown_view_is_rejected() {
    let list = instances_json(true, r#"[{"id":"main","title":"x","entry":"a.html"}]"#);
    let error = parse_view_definition(&list, "demo-panel", "side").unwrap_err();
    assert!(error.contains("View not declared"), "实际: {error}");
    assert!(error.contains("side"), "错误文案要带上 view id，实际: {error}");
}

/// `views` 在 `manifest` 里面。把它当成实例顶层字段就永远读不到。
///
/// 反向验证点：把 `m.get("views")` 提到实例层，这条会红。
#[test]
fn views_are_read_from_manifest_not_instance_top_level() {
    let raw = r#"[{"id":"demo-panel","enabled":true,"views":[{"id":"main","title":"x","entry":"a.html"}],"manifest":{"id":"demo-panel"}}]"#;
    let list: JsonValue = serde_json::from_str(raw).unwrap();
    let error = parse_view_definition(&list, "demo-panel", "main").unwrap_err();
    assert!(error.contains("View not declared"), "实际: {error}");
}

/// 标题为空时回退到 view id，不要给一个空标题窗口。
#[test]
fn empty_title_falls_back_to_view_id() {
    let list = instances_json(true, r#"[{"id":"main","title":"  ","entry":"a.html"}]"#);
    let view = parse_view_definition(&list, "demo-panel", "main").unwrap();
    assert_eq!(view.title, "main");
}

/// entry 为空 ⇒ 拒，不能带着空路径去 join（会变成插件根目录本身）。
#[test]
fn empty_entry_is_rejected() {
    let list = instances_json(true, r#"[{"id":"main","title":"x","entry":"   "}]"#);
    let error = parse_view_definition(&list, "demo-panel", "main").unwrap_err();
    assert!(error.contains("entry is empty"), "实际: {error}");
}

/// 非数组返回 ⇒ 报错。这条防的是「worker 挂掉返回错误对象，被当成空清单静默放过」。
#[test]
fn non_array_listing_is_rejected() {
    let list = json!({ "error": "worker down" });
    assert!(parse_view_definition(&list, "demo-panel", "main").is_err());
}
