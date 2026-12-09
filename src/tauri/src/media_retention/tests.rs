//! 媒体清理的单测：截止时间口径 + 真的按 mtime 删、只删四个根。
//!
//! 测试直接打生产实现（`cleanup` / `sweep`），不复制一份逻辑 —— 同 `image.rs` 的理由。

use super::*;

/// 造一个独立临时目录，避免并发测试互相踩。
fn temp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "wishful-media-{tag}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("临时目录建不出来");
    dir
}

/// 把一个文件的 mtime 设成 `days` 天前。
fn age_file(path: &Path, days: i64) {
    let when = std::time::SystemTime::now()
        - std::time::Duration::from_secs((days * 24 * 60 * 60) as u64);
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .expect("文件要存在");
    file.set_modified(when).expect("mtime 设不进去");
}

fn write_file(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn cutoff_uses_whole_days_and_clamps() {
    let now = 1_800_000_000_000i64;
    assert_eq!(cutoff_millis(now, 30), now - 30 * 86_400_000);
    // 0 / 负数按 1 天 —— 手滑不该等于「全删」
    assert_eq!(cutoff_millis(now, 0), now - 86_400_000);
    assert_eq!(cutoff_millis(now, -5), now - 86_400_000);
    // 上限夹住
    assert_eq!(clamp_keep_days(99_999), MAX_KEEP_DAYS);
}

#[test]
fn cleanup_deletes_old_keeps_new_across_flat_and_month_dirs() {
    let dir = temp_dir("sweep");

    // 老的（100 天）：平铺的剪贴板图 + 按月目录的聊天图
    write_file(&dir.join("clipboard-images").join("old-flat.png"), b"old");
    write_file(&dir.join("images").join("2026-08").join("old.png"), b"old!");
    // 新的（1 天）
    write_file(&dir.join("images").join("2026-12").join("new.png"), b"new");
    write_file(&dir.join("screenshots").join("2026-12").join("shot.png"), b"shot");
    write_file(&dir.join("media").join("audio").join("2026-12-09").join("a.mp3"), b"audio");

    age_file(&dir.join("clipboard-images").join("old-flat.png"), 100);
    age_file(&dir.join("images").join("2026-08").join("old.png"), 100);

    let result = cleanup(&dir, 30);
    assert_eq!(result["deletedCount"], 2, "只该删两年前的，实际 {result}");
    assert!(!dir.join("clipboard-images").join("old-flat.png").exists());
    assert!(!dir.join("images").join("2026-08").join("old.png").exists());
    assert!(dir.join("images").join("2026-12").join("new.png").exists());
    assert!(dir.join("screenshots").join("2026-12").join("shot.png").exists());
    assert!(dir.join("media").join("audio").join("2026-12-09").join("a.mp3").exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cleanup_never_touches_sentinels_outside_the_four_roots() {
    let dir = temp_dir("sentinel");
    // 哨兵：数据库、记忆、项目目录、personas —— 全部 100 天前
    let sentinels = [
        dir.join("index.db"),
        dir.join("MEMORY.md"),
        dir.join("projects").join("proj").join("chat.png"),
        dir.join("personas").join("p.png"),
    ];
    for path in &sentinels {
        write_file(path, b"keep me");
        age_file(path, 100);
    }
    // 四个根里各放一个老文件，确保清理确实跑过（否则「没删」可能只是没执行）
    write_file(&dir.join("images").join("2026-08").join("gone.png"), b"x");
    age_file(&dir.join("images").join("2026-08").join("gone.png"), 100);

    let result = cleanup(&dir, 30);
    assert_eq!(result["deletedCount"], 1, "只该删 images 里那个，实际 {result}");
    for path in &sentinels {
        assert!(path.exists(), "哨兵被删了: {}", path.display());
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cleanup_reports_zero_when_roots_missing() {
    let dir = temp_dir("empty");
    let result = cleanup(&dir, 30);
    assert_eq!(result["deletedCount"], 0);
    assert_eq!(result["failedCount"], 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn keep_days_from_settings_reads_zustand_and_falls_back() {
    let dir = temp_dir("settings");
    // 没设置文件 ⇒ 默认 30
    assert_eq!(keep_days_from_settings(&dir), DEFAULT_KEEP_DAYS);

    write_file(
        &dir.join("settings").join("general.json"),
        br#"{"wishfulclaw-settings":{"state":{"mediaRetentionDays":7}}}"#,
    );
    assert_eq!(keep_days_from_settings(&dir), 7);

    // 非法（字符串 / 0）⇒ 不把用户带进「全删」，回默认
    write_file(
        &dir.join("settings").join("general.json"),
        br#"{"wishfulclaw-settings":{"state":{"mediaRetentionDays":"lots"}}}"#,
    );
    assert_eq!(keep_days_from_settings(&dir), DEFAULT_KEEP_DAYS);

    write_file(
        &dir.join("settings").join("general.json"),
        br#"{"wishfulclaw-settings":{"state":{"mediaRetentionDays":0}}}"#,
    );
    assert_eq!(keep_days_from_settings(&dir), 1, "0 夹成 1 天，不是默认值也不是全删");

    let _ = std::fs::remove_dir_all(&dir);
}
