//! T-358 的断言。
//!
//! 只测纯函数与缓存往返 —— **真的枚举 `shell:AppsFolder` 不在这里跑**：
//! 那要拉起 PowerShell、依赖具体机器装了什么应用，结果不可判定。
//! 枚举那一段由真机判据兜（`docs/plans/t3-iter-7/requirements/T-358.md` §五）。

use super::*;

/// 测试用的临时数据目录。用完自己删。
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let stamp = now_ms();
        let path = std::env::temp_dir().join(format!("wc-uwp-{tag}-{stamp}"));
        let _ = std::fs::create_dir_all(&path);
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn t358_classify_aumid_gets_shell_prefix() {
    assert_eq!(
        classify("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App").as_deref(),
        Some("shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App")
    );
    // 已经带前缀的不要叠第二层
    assert_eq!(
        classify("shell:AppsFolder\\Microsoft.Foo!App").as_deref(),
        Some("shell:AppsFolder\\Microsoft.Foo!App")
    );
}

#[test]
fn t358_classify_keeps_exe_paths() {
    assert_eq!(
        classify("C:\\Windows\\System32\\notepad.exe").as_deref(),
        Some("C:\\Windows\\System32\\notepad.exe")
    );
    assert_eq!(
        classify("C:\\Tools\\APP.EXE").as_deref(),
        Some("C:\\Tools\\APP.EXE")
    );
}

#[test]
fn t358_classify_rejects_noise() {
    assert_eq!(classify(""), None);
    assert_eq!(classify("   "), None);
    // 网页快捷方式混进 AppsFolder 时不收（旧实现同口径）
    assert_eq!(classify("https://example.com"), None);
    // 既不是 AUMID 也不是 exe
    assert_eq!(classify("SomeFolder"), None);
}

#[test]
fn t358_parse_array_output() {
    let raw = br#"[
        {"name":"\u4fbf\u7b7e","appId":"Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App"},
        {"name":"\u8ba1\u7b97\u5668","appId":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}
    ]"#;
    let apps = parse_script_output(raw);
    assert_eq!(apps.len(), 2);
    assert_eq!(apps[0].name, "便签");
    assert!(apps[0].path.starts_with("shell:AppsFolder\\"));
}

/// `ConvertTo-Json` 对单元素数组会吐**一个对象**，第一次跑就可能只有一条。
#[test]
fn t358_parse_single_object_output() {
    let raw = br#"{"name":"\u4fbf\u7b7e","appId":"Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App"}"#;
    let apps = parse_script_output(raw);
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].name, "便签");
}

#[test]
fn t358_parse_skips_bad_rows_and_dedupes() {
    let raw = br#"[
        {"name":"","appId":"Microsoft.Empty!App"},
        {"name":"\u8ba1\u7b97\u5668","appId":"Microsoft.WindowsCalculator!App"},
        {"name":"\u8ba1\u7b97\u5668\uff08\u526f\u672c\uff09","appId":"Microsoft.WindowsCalculator!App"},
        {"appId":"Microsoft.NoName!App"},
        {"name":"\u65e0\u6548","appId":"SomeFolder"}
    ]"#;
    let apps = parse_script_output(raw);
    assert_eq!(apps.len(), 1, "同 path 的重复与坏行都要丢掉");
    assert_eq!(apps[0].name, "计算器");
}

#[test]
fn t358_broken_json_is_empty_not_panic() {
    assert!(parse_script_output(b"").is_empty());
    assert!(parse_script_output(b"{not json").is_empty());
}

/// AppsFolder 里的桌面应用：路径真的存在才收。
///
/// 真机上看到的反例：`{6D809377-...}\Tencent\Weixin\Uninstall.exe` —— 已知文件夹
/// GUID 相对路径，既不是能判存在的路径，也打不开。
#[test]
fn t358_desktop_entries_must_be_launchable() {
    let existing = r"C:\Windows\System32\notepad.exe";
    // 用 serde_json 造，手拼反斜杠很容易把 JSON 弄成非法的（`\W` 不是合法转义）。
    let raw = serde_json::to_vec(&serde_json::json!([
        { "name": "记事本", "appId": existing },
        { "name": "卸载微信", "appId": "{6D809377-6AF0-444B-8957-A3773F02200E}\\Tencent\\Weixin\\Uninstall.exe" },
        { "name": "不存在", "appId": "C:\\nope\\nope.exe" }
    ]))
    .unwrap();
    let apps = parse_script_output(&raw);
    assert_eq!(apps.len(), 1, "只有真存在的那一条留下：{apps:?}");
    assert_eq!(apps[0].name, "记事本");

    // AUMID 不按文件系统判；不存在的路径就是不能启动
    assert!(is_launchable("shell:AppsFolder\\Microsoft.X!App"));
    assert!(!is_launchable("C:\\nope\\nope.exe"));
}

#[test]
fn t358_bom_is_stripped() {
    let mut raw = vec![0xEF, 0xBB, 0xBF];
    raw.extend_from_slice(br#"[{"name":"X","appId":"Microsoft.X!App"}]"#);
    assert_eq!(parse_script_output(&raw).len(), 1);
}

#[test]
fn t358_cache_roundtrip() {
    let dir = TempDir::new("roundtrip");
    let apps = vec![UwpApp {
        name: "便签".into(),
        path: "shell:AppsFolder\\Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App".into(),
    }];
    assert!(store(&dir.0, &apps, 1_000));
    let loaded = load_cached(&dir.0, 2_000).expect("新鲜缓存要读得回来");
    assert_eq!(loaded, apps);
}

/// 旧实现那条坑：空结果写进缓存且 24h 不过期 ⇒ 用户得手删文件。
#[test]
fn t358_store_refuses_empty_list() {
    let dir = TempDir::new("empty");
    assert!(!store(&dir.0, &[], 1_000));
    assert!(!cache_path(&dir.0).exists(), "空列表不该落盘");
    assert!(load_cached(&dir.0, 1_500).is_none());
}

#[test]
fn t358_stale_and_future_cache_are_ignored() {
    let dir = TempDir::new("ttl");
    let apps = vec![UwpApp {
        name: "X".into(),
        path: "shell:AppsFolder\\Microsoft.X!App".into(),
    }];
    assert!(store(&dir.0, &apps, 1_000_000));
    // 刚好过期
    assert!(load_cached(&dir.0, 1_000_000 + TTL_MS + 1).is_none());
    // 时钟回拨到缓存之前：宁可重扫，也不信未来时间戳
    assert!(load_cached(&dir.0, 999_999).is_none());
    // 有效期内
    assert!(load_cached(&dir.0, 1_000_000 + TTL_MS - 1).is_some());
}

#[test]
fn t358_version_mismatch_drops_cache() {
    let dir = TempDir::new("version");
    let stale = serde_json::json!({
        "version": CACHE_VERSION + 1,
        "scannedAt": 1_000,
        "apps": [{ "name": "X", "path": "shell:AppsFolder\\Microsoft.X!App" }],
    });
    std::fs::write(cache_path(&dir.0), serde_json::to_vec(&stale).unwrap()).unwrap();
    assert!(load_cached(&dir.0, 1_100).is_none());
}

/// 半截文件（写到一半被杀）当作无缓存，不是 panic、也不是空列表固化。
#[test]
fn t358_truncated_cache_is_no_cache() {
    let dir = TempDir::new("truncated");
    std::fs::write(
        cache_path(&dir.0),
        br##"{"version":1,"scannedAt":1000,"apps":[{"name"##,
    )
    .unwrap();
    assert!(load_cached(&dir.0, 1_100).is_none());
}
