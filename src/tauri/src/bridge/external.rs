//! 把活交给系统（T-239 从 `bridge.rs` 拆出）。
//!
//! 外链、本地路径全部走 `spawn_detached`：不接管标准流、
//! 不等退出、不留管道。（资源管理器定位 T-701 起改走 Shell API，
//! 见 `launcher::launch::reveal_in_explorer`。）
//!
//! ## 白名单是安全边界
//!
//! `file:` / `javascript:` 一律拦掉，避免一条构造出来的链接顺手拉起本地可执行文件。
//! `tel:` 是 2026-11-09 补的（T-201）：渲染层的 `EXTERNAL_APP_SCHEME_RE`
//! （`markdown-components.tsx:25`）判的就是 `mailto|tel` 两种，白名单里没有 `tel:`
//! 时拨号链接会被这里拦下 —— 表现为「点了完全没反应」，和渲染层压根没接住没区别。
//! `tel:` 不携带可执行负载，交给 `url.dll,FileProtocolHandler` 最坏就是弹一次
//! 「没有关联的应用」，不会拉起任何本地程序。
//!
//! `is_allowed_external_url` 单独抽成**纯函数**只为可测：`open_external_str` 命中就
//! 真拉起系统程序，单测里不能碰。

use std::path::Path;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::value::map_str;

// ───────────────────────── shell：把活交给系统 ─────────────────────────

/// 允许离开应用的安全协议。
///
/// `file:` / `javascript:` 一律拦掉，避免一条构造出来的链接顺手拉起本地可执行文件。
///
/// `tel:` 是 2026-11-09 补的（T-201）：渲染层的 `EXTERNAL_APP_SCHEME_RE`
/// （`markdown-components.tsx:25`）判的就是 `mailto|tel` 两种，白名单里没有 `tel:`
/// 时，拨号链接会被这里拦下 —— 表现为「点了完全没反应」，和渲染层压根没接住没区别。
/// `tel:` 不携带可执行负载，交给 `url.dll,FileProtocolHandler` 是最坏情况弹一次
/// 「没有关联的应用」，不会拉起任何本地程序。
const ALLOWED_EXTERNAL_PROTOCOLS: &[&str] = &["http:", "https:", "mailto:", "tel:"];

/// 起一个不等的子进程，三个标准流全部不接（不接管、不阻塞、不留管道）。
fn spawn_detached(program: &str, args: &[&str]) -> Result<(), String> {
    use std::process::{Command, Stdio};
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法启动 {program}: {e}"))
}

/// 用系统默认程序打开一个 URL。
///
/// 走 `rundll32 url.dll,FileProtocolHandler` 而不是 `cmd /C start`：后者要过一遍
/// cmd 解析，OAuth 回调之类的 URL 里随便一个 `&` 就会被截断，而且拼命令字符串本身
/// 就是注入面。这里参数原样交给进程，前面再用协议白名单兜一层。
pub(super) fn open_external(args: &MpValue) -> Result<JsonValue, String> {
    let url = match args {
        MpValue::String(value) => value.as_str().map(str::to_string),
        other => map_str(other, "url"),
    }
    .ok_or_else(|| "缺少 url 参数".to_string())?;

    open_external_str(&url)?;
    Ok(json!(null))
}

/// 协议白名单 + 拉起系统浏览器的本体。
///
/// 单独拆出来是因为 **T-067 的导航守卫也要走同一套判据**：`on_navigation` 拿到的是
/// `&tauri::Url` 而不是 MessagePack 值，但它拦下的外链归宿必须和 `shell:openExternal`
/// 完全一致 —— 两份各自维护的白名单，迟早一份加了 `mailto:` 另一份没加。
pub(crate) fn open_external_str(url: &str) -> Result<(), String> {
    if !is_allowed_external_url(url) {
        return Err(format!("已拦截非安全协议的外部链接: {url}"));
    }

    spawn_detached("rundll32", &["url.dll,FileProtocolHandler", url])
}

/// 白名单判定本身，**纯函数**。
///
/// 从 `open_external_str` 里抽出来只为可测：`open_external_str` 命中就 `spawn_detached`
/// 真拉起系统程序，单测里不能碰（T-202 刚在同一类坑里栽过 —— 测试不该制造真实副作用）。
pub(crate) fn is_allowed_external_url(url: &str) -> bool {
    let lowered = url.to_ascii_lowercase();
    ALLOWED_EXTERNAL_PROTOCOLS
        .iter()
        .any(|protocol| lowered.starts_with(protocol))
}

/// 用系统默认关联程序打开本地路径。
///
/// 与 electron 侧同语义：成功返回空串，失败返回错误文案 —— 渲染层拿这个字符串
/// 决定要不要弹 toast，所以路径不存在不能 `Err`。
/// 用系统默认程序打开一个本地路径。
///
/// 公开给 `fs.rs`（`shell:openWithApp`）复用 —— Electron 侧那两个 channel
/// 走的是同一个 `shell.openPath`（`misc-handlers.ts:139` 注释写得很直白：
/// 「appId ignored for now, uses OS default」）。
pub(crate) fn open_path_value(args: &MpValue) -> Result<JsonValue, String> {
    open_path(args)
}

pub(super) fn open_path(args: &MpValue) -> Result<JsonValue, String> {
    let path = map_str(args, "path").ok_or_else(|| "缺少 path 参数".to_string())?;
    if !Path::new(&path).exists() {
        return Ok(json!(format!("路径不存在: {path}")));
    }
    spawn_detached("rundll32", &["url.dll,FileProtocolHandler", path.as_str()])?;
    Ok(json!(""))
}

/// 在资源管理器里定位到某个文件。
///
/// T-701：与快捷搜索的「打开所在位置」（`launcher:open-hit`）共用同一实现
/// [`crate::launcher::launch::reveal_in_explorer`]（Shell API `SHOpenFolderAndSelectItems`），
/// 不再自己拼一份 `explorer /select,` —— 那份在默认不显示隐藏项目的机器上对 `.xx`
/// 隐藏目录里的条目会落到「文档」页。
pub(super) fn show_item_in_folder(args: &MpValue) -> Result<JsonValue, String> {
    let path = map_str(args, "path").ok_or_else(|| "缺少 path 参数".to_string())?;
    crate::launcher::launch::reveal_in_explorer(&path)?;
    Ok(json!(null))
}

