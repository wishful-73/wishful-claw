//! `bridge` 设置读写的回归测试（T-083）。
//!
//! 单独成文件是因为 `bridge.rs` 本身已 950 行（存量超线），测试不该再往里堆。
//!
//! ## 这些用例挡的是什么
//!
//! 2026-11-05 实测发生过一次**整份设置被清空**：
//!
//! ```text
//! settings/general.json  7164 字节 / 5 个键
//!   ↓ 用 PowerShell 改了其中一个字段（Set-Content -Encoding UTF8 加了 BOM）
//! settings/general.json  1078 字节 / 2 个键   ← wishfulclaw-settings、wishfulclaw-agent、水位线全没了
//! ```
//!
//! 链条：BOM → `serde_json` 解析失败 → `read_settings_map` 塌成空表 →
//! 下一次 `config:set` 拿空表合并写回 → 只剩那一个键。
//!
//! 所以这里有两条独立防线，各自都有用例：
//! 1. **剥 BOM**：正常的“带 BOM 但内容合法”文件必须能读出来；
//! 2. **损坏时拒绝覆盖**：真解析不了的文件，写路径必须报错而不是清零。

use super::*;

use std::path::PathBuf;

/// 一次性临时目录。测试结束不清理 —— 都在 `%TEMP%` 下，系统会回收。
fn temp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("wishful-t083-{tag}-{nanos}"));
    std::fs::create_dir_all(dir.join("settings")).expect("建临时目录失败");
    dir
}

fn write_raw(dir: &Path, text: &str) {
    let path = dir.join("settings").join("general.json");
    std::fs::write(path, text).expect("写临时设置文件失败");
}

const SAMPLE: &str = r#"{
  "wishfulclaw-settings": { "state": { "memoryOrganizationNightlyTime": "18:10" }, "version": 41 },
  "wishfulclaw-agent": { "state": { "mode": "auto" }, "version": 3 },
  "memoryOrganizationLastRunAt": 1793289600538
}"#;

// ── 防线一：剥 BOM ──

/// **T-083 的正面回归**：带 BOM 的合法文件必须完整读出来。
///
/// 反向验证：把 `strip_bom(&raw)` 改回 `&raw`，这条立刻变红
/// （`read_settings_map` 返回空表，`len()` 是 0 不是 3）。
#[test]
fn bom_prefixed_file_is_parsed_completely() {
    let dir = temp_dir("bom");
    // 真实字节：EF BB BF + 合法 JSON。这是 PowerShell 5.1
    // `Set-Content -Encoding UTF8` 写出来的形状。
    write_raw(&dir, &format!("\u{feff}{SAMPLE}"));

    let map = read_settings_map(&dir);
    assert_eq!(map.len(), 3, "BOM 导致解析失败，整份设置读成空表了");
    assert!(
        map.contains_key("wishfulclaw-settings"),
        "渲染层设置整块丢了 —— 这正是 T-083 的现象"
    );
    assert!(map.contains_key("wishfulclaw-agent"));
    assert_eq!(
        map.get("memoryOrganizationLastRunAt")
            .and_then(|v| v.as_i64()),
        Some(1793289600538)
    );
}

/// 没有 BOM 的正常文件当然也要能读（别把剥 BOM 写成无条件砍首字节）。
#[test]
fn plain_file_still_parses() {
    let dir = temp_dir("plain");
    write_raw(&dir, SAMPLE);
    assert_eq!(read_settings_map(&dir).len(), 3);
}

/// 剥 BOM 只剥一个，且不影响正文首字符。
///
/// 反向验证：把 `strip_prefix('\u{feff}')` 改成 `&raw[3..]`，
/// 无 BOM 的文件会被砍掉前 3 个字符（`{"w` → `wish...`），这条变红。
#[test]
fn strip_bom_is_exact() {
    assert_eq!(strip_bom("\u{feff}{}"), "{}");
    assert_eq!(strip_bom("{}"), "{}");
    // 正文里出现 BOM 字符不该被当开头处理
    assert_eq!(strip_bom("a\u{feff}b"), "a\u{feff}b");
    // 只有 BOM 也不 panic
    assert_eq!(strip_bom("\u{feff}"), "");
}

// ── 防线二：损坏时拒绝覆盖 ──

/// 文件不存在 → `Missing`，写路径正常（首次启动要能建文件）。
///
/// 反向验证：把 `SettingsRead::Missing => Ok(...)` 改成 `Err(...)`，
/// 首次启动就写不了任何设置。
#[test]
fn missing_file_is_not_corrupt() {
    let dir = temp_dir("missing");
    assert!(matches!(read_settings(dir.as_path()), SettingsRead::Missing));
    assert!(read_settings(dir.as_path()).into_map_for_write().is_ok());
}

/// 真解析不了的文件 → `Corrupt`，**写路径必须拒绝**。
///
/// 反向验证：把 `into_map_for_write` 的 `Corrupt` 分支改成 `Ok(JsonMap::new())`，
/// 这条变红 —— 而那就是 T-083 丢数据的机制本身。
#[test]
fn corrupt_file_refuses_overwrite() {
    let dir = temp_dir("corrupt");
    write_raw(&dir, "{ this is not json");
    assert!(matches!(
        read_settings(dir.as_path()),
        SettingsRead::Corrupt(_)
    ));
    let result = read_settings(dir.as_path()).into_map_for_write();
    assert!(
        result.is_err(),
        "损坏文件被当成空表放行了，下一次 config:set 会清空全部设置"
    );
    assert!(result.unwrap_err().contains("拒绝覆盖"));
}

/// 顶层不是对象（比如是数组）也算损坏，不能当空表。
#[test]
fn non_object_root_is_corrupt() {
    let dir = temp_dir("array");
    write_raw(&dir, "[1,2,3]");
    assert!(matches!(
        read_settings(dir.as_path()),
        SettingsRead::Corrupt(_)
    ));
}

/// 只读路径仍然宽容：损坏时给空表，让界面按默认值渲染而不是白屏。
#[test]
fn read_only_path_stays_lenient() {
    let dir = temp_dir("lenient");
    write_raw(&dir, "{ broken");
    assert!(read_settings_map(&dir).is_empty());
}

// ── legacy 形状 ──

/// 老版本的单 `{ state, version }` 文件要包进 `__legacy__`，不能当普通表。
///
/// 反向验证：删掉 `wrapped.insert(...)` 那段，`len()` 会变成 2（`state`/`version`）。
#[test]
fn legacy_single_store_is_wrapped() {
    let dir = temp_dir("legacy");
    write_raw(&dir, r#"{ "state": { "a": 1 }, "version": 2 }"#);
    let map = read_settings_map(&dir);
    assert_eq!(map.len(), 1);
    assert!(map.contains_key("__legacy__"));
}

/// 带 BOM 的 legacy 文件同样要能识别 —— 两个修复点不能只在“新格式”上生效。
#[test]
fn legacy_with_bom_is_wrapped() {
    let dir = temp_dir("legacy-bom");
    write_raw(&dir, "\u{feff}{ \"state\": { \"a\": 1 }, \"version\": 2 }");
    let map = read_settings_map(&dir);
    assert!(map.contains_key("__legacy__"));
}

// ── 端到端：复刻真实的丢数据过程 ──

/// 把 T-083 的现场重放一遍：带 BOM 的文件 + 一次 `config:set`，键必须一个不少。
///
/// 这是最有价值的一条 —— 它测的不是某个函数，而是「用户会不会丢数据」。
#[test]
fn config_set_on_bom_file_keeps_every_key() {
    let dir = temp_dir("e2e");
    write_raw(&dir, &format!("\u{feff}{SAMPLE}"));

    // 模拟渲染层写水位线（`memory-organization/state.ts:46` 的 config:set）
    let args = MpValue::Map(vec![
        (
            MpValue::String("key".into()),
            MpValue::String(WATERMARK_CONFIG_KEY_FOR_TEST.into()),
        ),
        (
            MpValue::String("value".into()),
            MpValue::Integer(1_800_000_000_000_i64.into()),
        ),
    ]);

    let result = write_settings(&dir, &args);
    assert!(result.is_ok(), "带 BOM 的文件不该让 config:set 失败");

    let map = read_settings_map(&dir);
    assert_eq!(map.len(), 3, "键数变了 —— 有配置被覆盖掉");
    assert!(map.contains_key("wishfulclaw-settings"), "渲染层设置被清空");
    assert!(map.contains_key("wishfulclaw-agent"), "agent 设置被清空");
    assert_eq!(
        map.get(WATERMARK_CONFIG_KEY_FOR_TEST)
            .and_then(|v| v.as_i64()),
        Some(1_800_000_000_000)
    );
}

/// 与真实水位线键名一致，避免测试自己造一个不存在的键导致「测了个假东西」。
const WATERMARK_CONFIG_KEY_FOR_TEST: &str = "memoryOrganizationLastRunAt";

/// 损坏文件下的 `config:set` 必须失败，且**原文件一个字节都不能变**。
#[test]
fn config_set_refuses_to_touch_corrupt_file() {
    let dir = temp_dir("e2e-corrupt");
    let original = "{ \"wishfulclaw-settings\": OOPS";
    write_raw(&dir, original);

    let args = MpValue::Map(vec![(
        MpValue::String("key".into()),
        MpValue::String("anything".into()),
    )]);
    assert!(write_settings(&dir, &args).is_err());

    let after = std::fs::read_to_string(dir.join("settings").join("general.json")).unwrap();
    assert_eq!(after, original, "损坏文件被改写了，用户数据没保住");
}
