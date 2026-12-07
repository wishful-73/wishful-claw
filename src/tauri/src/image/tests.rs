//! `image` 模块单测。
//!
//! 原先是 `image.rs` 尾部的内联 `mod tests`，2026-12-07 因 500 行门禁外移
//! （生产代码 375 行 + 测试 229 行 = 604 行）。拆法照 `bridge.rs` + `bridge/tests.rs`。

use super::*;


fn data_root() -> PathBuf {
    PathBuf::from("C:/data")
}

// ───────────────────────── 扩展名 ─────────────────────────

#[test]
fn media_type_maps_to_extension() {
    assert_eq!(extension_for("image/jpeg"), ".jpg");
    assert_eq!(extension_for("IMAGE/JPEG"), ".jpg");
    assert_eq!(extension_for("image/webp"), ".webp");
    assert_eq!(extension_for("image/gif"), ".gif");
    assert_eq!(extension_for("image/bmp"), ".bmp");
    // 未知一律 png —— 旧实现 default 分支也是这个
    assert_eq!(extension_for("image/png"), ".png");
    assert_eq!(extension_for("application/octet-stream"), ".png");
    assert_eq!(extension_for(""), ".png");
}

/// 目标路径已经有图片扩展名就**不能**再追加，否则变成 `a.png.png`。
#[test]
fn known_extension_is_not_duplicated() {
    assert!(has_known_image_extension("a.png"));
    assert!(has_known_image_extension("a.PNG"));
    assert!(has_known_image_extension("dir/a.jpeg"));
    assert!(!has_known_image_extension("a"));
    assert!(!has_known_image_extension("docs/images/panel"));
    assert!(!has_known_image_extension("a.txt"));
}

// ───────────────────────── 落点规划 ─────────────────────────

/// 没给 targetPath ⇒ 落到默认目录，文件名用生成的那个。
#[test]
fn missing_target_falls_into_default_dir() {
    let plan = plan_path("", "", &data_root().join("image"), "image/png", "x.png").unwrap();
    assert_eq!(plan, PathBuf::from("C:/data/image/x.png"));
}

/// 给相对路径 ⇒ 按 baseDir 解析；没给扩展名就补一个。
#[test]
fn relative_target_uses_base_dir_and_gains_extension() {
    let plan = plan_path(
        "out/panel",
        "C:/work",
        &data_root().join("image"),
        "image/png",
        "x.png",
    )
    .unwrap();
    assert_eq!(plan, PathBuf::from("C:/work/out/panel.png"));
}

/// 已经带扩展名就不再追加。
#[test]
fn relative_target_keeps_existing_extension() {
    let plan = plan_path(
        "out/panel.webp",
        "C:/work",
        &data_root().join("image"),
        "image/png",
        "x.png",
    )
    .unwrap();
    assert_eq!(plan, PathBuf::from("C:/work/out/panel.webp"));
}

/// 绝对路径不受 baseDir 影响。
///
/// 这条防的是「给了 D:/shot.png 却落到工作目录下」—— 旧实现 `isAbsolute` 分支
/// 直接 `normalize`，不拼 base。
#[test]
fn absolute_target_ignores_base_dir() {
    let plan = plan_path(
        "D:/shots/a",
        "C:/work",
        &data_root().join("image"),
        "image/png",
        "x.png",
    )
    .unwrap();
    assert_eq!(plan, PathBuf::from("D:/shots/a.png"));
}

/// `/tmp/a.png` 这种「有前导分隔符但没盘符」的写法，Node 认绝对、Rust 默认不认。
/// 这里必须认绝对，否则会拼到 baseDir 下面。
#[test]
fn leading_separator_counts_as_absolute() {
    let plan = plan_path(
        "/tmp/a.png",
        "C:/work",
        &data_root().join("image"),
        "image/png",
        "x.png",
    )
    .unwrap();
    assert_eq!(plan, PathBuf::from("/tmp/a.png"));
}

// ───────────────────────── 默认目录三分 ─────────────────────────

/// 本地项目 ⇒ `{workingFolder}/{项目目录名}/image`。
///
/// 这是「sandbox 内」那条线最要紧的一支：落错地方 agent 读不回自己截的图。
#[test]
fn local_project_lands_in_working_folder() {
    let args = MpValue::Map(vec![
        (MpValue::from("scope"), MpValue::from("project")),
        (MpValue::from("workingFolder"), MpValue::from("D:/proj")),
    ]);
    let dir = resolve_generated_dir(&args, &data_root(), ".wishful-claw");
    assert_eq!(dir, PathBuf::from("D:/proj/.wishful-claw/image"));
}

/// SSH 项目 ⇒ `{dataRoot}/projects/{projectId}/image`，**忽略** workingFolder。
///
/// 反向验证点：把 `if !ssh.trim().is_empty()` 那个分支删掉，这条会变成
/// workingFolder 路径而失败。
#[test]
fn ssh_project_uses_data_root_slot() {
    let args = MpValue::Map(vec![
        (MpValue::from("scope"), MpValue::from("project")),
        (MpValue::from("sshConnectionId"), MpValue::from("ssh-1")),
        (MpValue::from("projectId"), MpValue::from("proj-9")),
        (MpValue::from("workingFolder"), MpValue::from("/remote/path")),
    ]);
    let dir = resolve_generated_dir(&args, &data_root(), ".wishful-claw");
    assert_eq!(dir, PathBuf::from("C:/data/projects/proj-9/image"));
}

/// 作用域字段缺失 / 只有 global ⇒ 数据根，绝不猜。
#[test]
fn incomplete_scope_falls_back_to_data_root() {
    let cases = [
        MpValue::Map(vec![]),
        MpValue::Map(vec![(MpValue::from("scope"), MpValue::from("global"))]),
        // project 但缺 workingFolder（本地）
        MpValue::Map(vec![(MpValue::from("scope"), MpValue::from("project"))]),
        // SSH 但缺 projectId —— 不能退化成 workingFolder
        MpValue::Map(vec![
            (MpValue::from("scope"), MpValue::from("project")),
            (MpValue::from("sshConnectionId"), MpValue::from("ssh-1")),
            (MpValue::from("workingFolder"), MpValue::from("D:/proj")),
        ]),
    ];
    for args in cases {
        assert_eq!(
            resolve_generated_dir(&args, &data_root(), ".wishful-claw"),
            PathBuf::from("C:/data/image"),
            "这个作用域必须回落到数据根"
        );
    }
}

// ───────────────────────── 路径归一化 ─────────────────────────

#[test]
fn lexical_normalize_collapses_dot_and_parent() {
    assert_eq!(
        lexical_normalize(Path::new("C:/work/./a/../b.png")),
        PathBuf::from("C:/work/b.png")
    );
    // 不能把盘符弹掉
    assert_eq!(
        lexical_normalize(Path::new("C:/../a.png")),
        PathBuf::from("C:/a.png")
    );
}

// ───────────────────────── 文件名 ─────────────────────────

/// 连续两次生成的名字不能相同 —— 同毫秒落两张图是真实场景（批量截图）。
#[test]
fn generated_names_do_not_collide() {
    let a = next_file_name("image/png");
    let b = next_file_name("image/png");
    assert_ne!(a, b);
    assert!(a.ends_with(".png"));
    assert!(next_file_name("image/webp").ends_with(".webp"));
}

// ───────────────────────── 聊天图落盘（S-224） ─────────────────────────

/// 同一份字节必须落同一个文件，不同字节不能撞名。
///
/// 反向验证点：把文件名换成 `next_file_name`（时间戳），第一条断言立刻挂 ——
/// 那正是「重发一张图就在磁盘上多一份」的老行为。
#[test]
fn chat_images_are_named_by_content_hash() {
    let a = chat_image_path(&data_root(), "2026-12", b"same-bytes", "image/png");
    let b = chat_image_path(&data_root(), "2026-12", b"same-bytes", "image/png");
    let c = chat_image_path(&data_root(), "2026-12", b"other-bytes", "image/png");

    assert_eq!(a, b);
    assert_ne!(a, c);
    assert_eq!(
        a.parent().unwrap(),
        PathBuf::from("C:/data/images/2026-12").as_path()
    );
    assert!(a.to_string_lossy().ends_with(".png"));

    // 同一份字节但 mime 不同必须两个文件 —— 前端按扩展名渲染，
    // 把 jpeg 存成 .png 会让浏览器按 PNG 解，直接裂图。
    let jpeg = chat_image_path(&data_root(), "2026-12", b"same-bytes", "image/jpeg");
    assert!(jpeg.to_string_lossy().ends_with(".jpg"));
    assert_ne!(a, jpeg);
}

/// `data:` 前缀要剥掉并贡献 mime；裸 base64 原样返回。
#[test]
fn data_url_prefix_is_stripped() {
    let (payload, mime) = split_data_url("data:image/webp;base64,AAAA");
    assert_eq!(payload, "AAAA");
    assert_eq!(mime.as_deref(), Some("image/webp"));

    let (payload, mime) = split_data_url("  AAAAAAAA  ");
    assert_eq!(payload, "AAAAAAAA");
    assert_eq!(mime, None);

    // 不像 data URL 的东西不能被当成「已剥前缀」吞掉逗号前面的部分
    let (payload, mime) = split_data_url("data:not-a-url,AAAA");
    assert_eq!(payload, "data:not-a-url,AAAA");
    assert_eq!(mime, None);
}
