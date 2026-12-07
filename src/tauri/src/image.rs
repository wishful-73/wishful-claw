//! 生成图片落盘（T-068 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么需要它
//!
//! 渲染层截图时，如果调用方没给 `targetPath`，就走这条 channel 让壳决定落哪
//! （`browser-native-ui.ts:203` 的 `resolveScreenshotPersistScope` 就是为它准备的）。
//! 壳侧没有实现时，兜底逻辑会把它猜成 `image/persist-generated` 发给 worker ——
//! worker 没这个方法，表现是**截图成功后图片消失**，界面上只剩一个破图标。
//!
//! ## 语义照抄主仓（`src/main/lib/image-persist.ts` + `misc-handlers.ts:299`）
//!
//! 三件事必须一致，否则「同一张截图在两个壳上落点不同」：
//!
//! 1. **扩展名**：`mediaType` → 扩展名；目标路径已有已知图片扩展名就不追加，
//!    否则追加一个（`docs/images/panel` ⇒ `panel.png`，避免产出文档工具渲染不出来的文件）。
//! 2. **默认目录**：没给 `targetPath` 时按会话作用域三分（详见 [`resolve_generated_dir`]），
//!    保证落点**在会话沙箱内** —— 否则 agent 截完图读不回来。
//! 3. **文件名**：`{毫秒时间戳}-{随机串}{扩展名}`。

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{map_str, AppState};

/// 会认作「已经是图片文件名」的扩展名。对齐 `image-extension.ts:KNOWN_IMAGE_EXTENSIONS`。
const KNOWN_IMAGE_EXTENSIONS: [&str; 6] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];

/// 生成文件名的去重序号：同一毫秒内连续落盘也不会撞名。
static SEQ: AtomicU64 = AtomicU64::new(0);

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub fn handle(state: &AppState, channel: &str, args: &MpValue) -> Option<Result<JsonValue, String>> {
    match channel {
        "image:persist-generated" => Some(Ok(persist_generated(state, args))),
        "image:persist-chat" => Some(Ok(persist_chat(state, args))),
        _ => None,
    }
}

/// 主入口。
///
/// **永远返回 `Ok`** —— 照主仓的写法，失败走 `{ error }` 字段而不是抛异常：
/// 截图链路里 `persisted?.mediaType` 之类的可选链到处都在，抛异常会让整条工具调用
/// 变成硬错误，用户看到的是「截图失败」，实际只是落盘没成功。
fn persist_generated(state: &AppState, args: &MpValue) -> JsonValue {
    let Some(data) = map_str(args, "data").filter(|d| !d.trim().is_empty()) else {
        return json!({ "error": "Missing image data" });
    };

    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()) else {
        return json!({ "error": "图片数据不是合法 base64" });
    };

    let media_type = map_str(args, "mediaType")
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| "image/png".to_string());

    let default_dir = resolve_generated_dir(
        args,
        &state.data_dir,
        &state.project_dir,
    );

    let target = map_str(args, "targetPath").unwrap_or_default();
    let base_dir = map_str(args, "baseDir").unwrap_or_default();

    let plan = match plan_path(&target, &base_dir, &default_dir, &media_type, &next_file_name(&media_type)) {
        Ok(plan) => plan,
        Err(error) => return json!({ "error": error }),
    };

    if let Some(parent) = plan.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return json!({ "error": format!("创建目录 `{}` 失败: {e}", parent.display()) });
        }
    }
    if let Err(e) = std::fs::write(&plan, &bytes) {
        return json!({ "error": format!("写入 `{}` 失败: {e}", plan.display()) });
    }

    // `data` 原样回传：渲染层 `persisted?.data || encodedImage.data` 直接吃，
    // 少这个字段它就得自己再编码一遍。
    json!({
        "filePath": plan.to_string_lossy(),
        "mediaType": media_type,
        "data": data,
    })
}

/// 聊天图片落盘（S-224）。
///
/// 渲染层发送前把图片块的 base64 交过来，换回磁盘路径写进 `block.source.filePath`
/// （`image-persist-chat.ts:47`）。落点 `{dataRoot}/images/{yyyy-MM}/`，文件名是
/// **内容哈希前 16 字节**——同一张图重发、编辑重发都落回同一个文件，不会越积越多。
///
/// 这条以前**壳侧根本没人接**：`api-shim.js:422` 发 `image:persist-chat`，而 `handle`
/// 只认 `image:persist-generated`，于是落到 dispatch 兜底被猜成 `image/persist-chat`
/// 发给 worker；worker 零注册 ⇒ 返回错误 ⇒ `attachChatImagePaths` 静默降级回内联
/// base64（`image-persist-chat.ts:48`）⇒ 消息库里没有路径，上游一过期历史图就是裂图。
///
/// **永远返回 `Ok`**，失败走 `{ error }` 字段：落盘失败不能挡住发送。
fn persist_chat(state: &AppState, args: &MpValue) -> JsonValue {
    let Some(raw) = map_str(args, "data").filter(|d| !d.trim().is_empty()) else {
        return chat_fail("Missing image data".to_string());
    };

    // 渲染层递的是裸 base64；渠道 / 剪贴板那条线偶尔整条 data URL 递进来。
    // 两种都认。前缀里的 mime 比入参 `mediaType` 可信 —— 它跟着字节走。
    let (payload, mime_from_url) = split_data_url(&raw);

    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload.as_bytes()) else {
        return chat_fail("图片数据不是合法 base64".to_string());
    };

    let media_type = mime_from_url
        .or_else(|| map_str(args, "mediaType"))
        .map(|m| m.trim().to_lowercase())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "image/png".to_string());

    // 本地时间分月（`images/{yyyy-MM}/`）。用 UTC 会让 8 点以后的图落进「下个月」。
    let month = chrono::Local::now().format("%Y-%m").to_string();
    let target = chat_image_path(&state.data_dir, &month, &bytes, &media_type);

    if let Some(parent) = target.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return chat_fail(format!("创建目录 `{}` 失败: {e}", parent.display()));
        }
    }
    // 同内容已在盘上就不再写：重发同一张图不该刷新 mtime，
    // 否则 T-597 的按期老化永远等不到它。
    if !target.exists() {
        if let Err(e) = std::fs::write(&target, &bytes) {
            return chat_fail(format!("写入 `{}` 失败: {e}", target.display()));
        }
    }

    json!({
        "filePath": target.to_string_lossy(),
        "mediaType": media_type,
    })
}

/// 落盘失败的统一出口：写一条日志再回 `{ error }`。
///
/// 不记账的代价有前车之鉴（T-596 §9.1 #3）：这条链从 10-29 断到 12-07
/// 一个多月没人发现，因为渲染层故意静默降级、壳侧又根本没人接这条通道。
/// 消息里带「失败」⇒ `classify` 会判成 ERROR，用户在「仅错误」模式下也能看到。
fn chat_fail(message: String) -> JsonValue {
    crate::log::log_from("image", &format!("聊天图落盘失败：{message}"));
    json!({ "error": message })
}

/// `data:image/png;base64,xxx` → `("xxx", Some("image/png"))`；裸 base64 原样返回。
///
/// 解析不了就当裸 base64 用，交给下面的解码器报错 —— 这里不制造第二种失败路径。
fn split_data_url(raw: &str) -> (String, Option<String>) {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("data:") else {
        return (trimmed.to_string(), None);
    };
    let Some((meta, payload)) = rest.split_once(',') else {
        return (trimmed.to_string(), None);
    };
    if !meta.contains("base64") {
        return (trimmed.to_string(), None);
    }
    let mime = meta.split(';').next().unwrap_or("").trim();
    (
        payload.to_string(),
        if mime.contains('/') {
            Some(mime.to_string())
        } else {
            None
        },
    )
}

/// 聊天图的最终落点：`{dataRoot}/images/{yyyy-MM}/{sha256 前 16 hex}{扩展名}`。
///
/// 抽成纯函数给单测直接打生产实现（同 `plan_path` 的理由）。
fn chat_image_path(data_root: &Path, month: &str, bytes: &[u8], media_type: &str) -> PathBuf {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(bytes);
    let name: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    data_root
        .join("images")
        .join(month)
        .join(format!("{name}{}", extension_for(media_type)))
}

/// 把一段**已经解码好的字节**按 §「语义照抄主仓」那三条规则落盘。
///
/// 给截图那条线用（`desktop::capture`）：那边手里是 PNG 字节，没有也不会先 base64
/// 再解码 —— 桌面截图动辄几 MB，绕一圈纯属白做。文件名由调用方按内容哈希给，
/// 所以同一帧重复捕获落同一个文件。
pub(crate) fn persist_image_bytes(
    bytes: &[u8],
    media_type: &str,
    target_path: &str,
    base_dir: &str,
    default_dir: &Path,
    generated_name: &str,
) -> Result<PathBuf, String> {
    let plan = plan_path(
        target_path,
        base_dir,
        default_dir,
        media_type,
        generated_name,
    )?;
    if let Some(parent) = plan.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录 `{}` 失败: {e}", parent.display()))?;
    }
    std::fs::write(&plan, bytes).map_err(|e| format!("写入 `{}` 失败: {e}", plan.display()))?;
    Ok(plan)
}

/// 算出最终写哪个文件。
///
/// 抽成纯函数是为了让单测**直接打生产实现** —— 上一轮 `skills.rs` 踩过
/// 「测试里把逻辑抄一遍，生产代码改坏测试照样绿」的坑，这里不再复发。
fn plan_path(
    target: &str,
    base_dir: &str,
    default_dir: &Path,
    media_type: &str,
    generated_name: &str,
) -> Result<PathBuf, String> {
    let extension = extension_for(media_type);
    let target = target.trim();

    // ── 没给目标：落到会话作用域目录 ──
    if target.is_empty() {
        return Ok(default_dir.join(generated_name));
    }

    // ── 给了目标：相对路径按 baseDir 解析，绝对路径原样 ──
    //
    // 扩展名规则：目标里已经是已知图片扩展名就**不追加**，否则追加一个。
    // 这样 `docs/images/panel` → `panel.png`，而不是写一个没有扩展名的文件。
    let with_extension = if has_known_image_extension(target) {
        target.to_string()
    } else {
        format!("{target}{extension}")
    };

    let path = Path::new(&with_extension);
    if is_absolute(&with_extension) {
        Ok(lexical_normalize(path))
    } else {
        let base = if base_dir.trim().is_empty() {
            std::env::current_dir().map_err(|e| format!("取当前目录失败: {e}"))?
        } else {
            PathBuf::from(base_dir.trim())
        };
        Ok(lexical_normalize(&base.join(path)))
    }
}

/// 会话作用域 → 默认输出目录。对齐 `generated-image-dir.ts:resolveGeneratedImagesDir`。
///
/// ```text
/// 本地项目 → {workingFolder}/{项目目录名}/image
/// SSH 项目 → {dataRoot}/projects/{projectId}/image
/// 其他     → {dataRoot}/image
/// ```
///
/// 落点必须在**会话沙箱内**：数据根永远被挂进沙箱，项目的工作目录本身就是沙箱根，
/// 所以 agent 产出什么就能读回什么。历史上这里是固定的 `~/wishful-claw/image`，
/// 结果 agent 截完图被拒绝读取自己刚产生的文件。
fn resolve_generated_dir(args: &MpValue, data_root: &Path, project_dir_name: &str) -> PathBuf {
    let scope = map_str(args, "scope").unwrap_or_default();
    if scope == "project" {
        let ssh = map_str(args, "sshConnectionId").unwrap_or_default();
        let working_folder = map_str(args, "workingFolder").unwrap_or_default();

        // SSH 会话优先用 projectId；本地会话用工作目录。
        // 缺字段就往下掉到数据根 —— 那是唯一保证在沙箱里的位置。
        if !ssh.trim().is_empty() {
            if let Some(project_id) = map_str(args, "projectId").filter(|p| !p.trim().is_empty()) {
                return data_root.join("projects").join(project_id.trim()).join("image");
            }
        } else if !working_folder.trim().is_empty() {
            return Path::new(working_folder.trim())
                .join(project_dir_name)
                .join("image");
        }
    }
    data_root.join("image")
}

/// `mediaType` → 扩展名。对齐 `image-extension.ts:guessExtensionFromMimeType`。
fn extension_for(media_type: &str) -> &'static str {
    match media_type.trim().to_lowercase().as_str() {
        "image/jpeg" => ".jpg",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        "image/bmp" => ".bmp",
        _ => ".png",
    }
}

fn has_known_image_extension(target: &str) -> bool {
    let ext = Path::new(target)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()));
    match ext {
        Some(ext) => KNOWN_IMAGE_EXTENSIONS.contains(&ext.as_str()),
        None => false,
    }
}

/// `{毫秒时间戳}-{16 位随机串}{扩展名}`。
///
/// 不用 `uuid` crate：为这一个用途拉一个依赖不划算。时间戳 + 计数器 +
/// 纳秒低位已经足够避免同机同毫秒撞名，而文件名本来就不需要密码学强度。
fn next_file_name(media_type: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!(
        "{millis}-{nanos:08x}{seq:04x}{}",
        extension_for(media_type)
    )
}

/// 绝对路径判定。
///
/// 与 Node 的 `path.isAbsolute` 有一处差异：Rust 在 Windows 上认为 `/foo` **不是**绝对路径
/// （缺盘符），而 Node 认为是。这里补齐，否则 `/tmp/a.png` 会被拼到 baseDir 下面，
/// 落点跟主仓不一致。
fn is_absolute(path: &str) -> bool {
    Path::new(path).is_absolute() || path.starts_with('/') || path.starts_with('\\')
}

/// 词法归一化：消掉 `.` 与 `..`，不碰文件系统。
///
/// 不能用 `canonicalize` —— 目标文件通常还不存在，而且它会解析符号链接，
/// 把路径改成另一条（`C:\Users\X` → `\\?\C:\Users\X`），渲染层拿到的路径就变了。
fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => match out.components().next_back() {
                // 上一步是普通目录名 ⇒ 回退一层
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                // 上一步是盘符 / 根 ⇒ 丢掉这个 `..`。
                // Node 的 `path.normalize('C:/../a')` 也是 `C:/a`，根的父目录还是根。
                Some(_) => {}
                // 已经在最前面 ⇒ 保留（`../a` 不能变成 `a`，那是两条不同的路径）
                None => out.push(".."),
            },
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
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
        // 未知一律 png —— 主仓 default 分支也是这个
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
    /// 这条防的是「给了 D:/shot.png 却落到工作目录下」—— 主仓 `isAbsolute` 分支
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
}
