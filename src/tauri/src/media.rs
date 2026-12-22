//! `oc-media://` 本地媒体协议（T-087 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么必须有它
//!
//! 渲染端 `local-media-url.ts:15` 一直在生成 `oc-media://local/<encoded>`，
//! 但注册端只存在于 Electron（`src/main/lib/local-media-protocol.ts`）。
//! Tauri 壳从来没注册过这个 scheme，所以**聊天里的本地图片/视频全部加载失败**。
//!
//! 之前没暴露，是因为图片块带内联 base64 时走不到这条分支；S-224 之后落库只存
//! `filePath`，显示侧**只能**靠这条协议读盘 —— 于是缺口变成了「历史截图全白」。
//!
//! 实测证据（2026-11-05，CDP 9334，壳 PID 8508）：
//! `oc-media://local/<path>` 与 `http://oc-media.localhost/<path>` 两种形式
//! `<img>` 都是 `onerror`，`fetch` 报 `TypeError: Failed to fetch`。
//!
//! ## Windows 上的地址形态差异（这是最容易写错的一处）
//!
//! WebView2 只认 http/https/file 这些标准 scheme，自定义 scheme 必须靠
//! 「workaround」：wry 把 `oc-media://host/path` 改写成
//! `http://oc-media.host/path` 再装 `http://oc-media.*` 的拦截器。
//! 页面里**直接写 `oc-media://` 的资源请求根本不会进拦截器**（过滤器按 http 前缀匹配），
//! 所以渲染端在 Tauri 下必须发 workaround 形式，见 `local-media-url.ts`。
//!
//! 而 wry 交给 handler 之前又会把前缀还原（`custom_protocol_workaround::revert_uri_work_around`
//! 把 `http://oc-media.` 换回 `oc-media://`）。于是同一个路径在两侧有三种写法：
//!
//! ```text
//! 渲染端发：   http://oc-media.localhost/local/C%3A%5Cdir%5Ca.png
//! wry 还原后：  oc-media://localhost/local/C%3A%5Cdir%5Ca.png   ← handler 实际收到
//! Electron 是： oc-media://local/C%3A%5Cdir%5Ca.png            ← host 是 local
//! ```
//!
//! 注意还原后 **host 变成 `localhost`、路径多了 `/local` 一段**，与 Electron 的
//! 形态不同。所以解析必须两种都认：先看 host 是不是 `local`，不是再剥路径前缀 `/local`。
//! 只按 Electron 那一种写，协议能注册成功但**每张图都是 400** —— 这个坑不实测看不出来。

use std::path::{Path, PathBuf};

use tauri::http::{header, Response, StatusCode};

/// scheme 名，必须与渲染端 `LOCAL_MEDIA_SCHEME` 字面一致。
pub const SCHEME: &str = "oc-media";
/// Electron 形态里的 host（`oc-media://local/...`）。
pub const HOST: &str = "local";

/// 允许经协议读取的扩展名，对齐 `local-media-url.ts:ALLOWED_MEDIA_EXTENSIONS`。
///
/// 这个协议等于给页面开了一条「按路径读任意文件」的通道，不设白名单就是把整台机器
/// 的文件读权限交给渲染层。只放媒体类型够用（调用方只有图片/视频显示）。
const ALLOWED_EXTENSIONS: [&str; 13] = [
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".mp4", ".webm", ".mov", ".mkv", ".avi",
    ".ogv", ".m4v",
];

/// 单次读取上限，对齐 Electron 兜底路径的 64 MB。
///
/// 这里是**整读进内存**（没有流式），超过上限宁可报 413 也不把壳的堆打爆 ——
/// 本项目正在治内存问题，不能自己再开一个泄洪口。大视频的 Range/流式支持是后续项。
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// 从 URI 还原出磁盘路径。
///
/// 返回 `None` 表示「不是本协议能处理的地址」，调用方给 400。
/// 安全约束（与 Electron 侧逐条对齐）：
/// - 只接受绝对路径 —— 相对路径会按进程 cwd 解析，语义不可预期
/// - 拒绝 UNC（`\\server\share`、`//server/share`）—— Windows 上会发起 SMB 连接，
///   远端可以借此把壳挂住
/// - 拒绝 `..` 段 —— 协议只负责读一个具体文件，没有穿目录的需求
pub fn parse_media_url_path(url: &str) -> Option<PathBuf> {
    // ① 统一去掉 scheme 前缀。三种写法都要认（见模块注释）。
    let rest = url
        .strip_prefix("oc-media://")
        // wry 在 Windows 上没来得及还原的形态
        .or_else(|| url.strip_prefix("http://oc-media."))
        .or_else(|| url.strip_prefix("https://oc-media."))?;

    // ② 取 host 与其后的路径部分
    let (host, after_host) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };

    // ③ 定位编码后的路径段
    //
    // Electron 形态：host == "local"，路径就是 `/<encoded>`
    // wry 还原形态：host == "localhost"，路径是 `/local/<encoded>`
    let encoded = if host == HOST {
        after_host.trim_start_matches('/')
    } else {
        after_host
            .strip_prefix("/local/")
            .or_else(|| after_host.strip_prefix("/local"))?
            // host 既不是 local 也不是标准 workaround 形态，不是我们的地址
            .trim_start_matches('/')
    };

    if encoded.is_empty() {
        return None;
    }

    let decoded = percent_decode(encoded)?;
    if decoded.trim().is_empty() {
        return None;
    }

    let path = PathBuf::from(&decoded);
    if !path.is_absolute() {
        return None;
    }

    let text = decoded.replace('\\', "/");
    if text.starts_with("//") || text.starts_with("\\\\") {
        return None;
    }
    if text.split('/').any(|segment| segment == "..") {
        return None;
    }

    Some(path)
}

/// 只解码 `%XX`，其余原样保留。
///
/// 不用 `urlencoding` 之类的依赖：这里只需要「还原 encodeURIComponent 的结果」，
/// 而 `encodeURIComponent` 不编码 `/`，所以解码后分隔符仍是分隔符，符合预期。
fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
            let value = u8::from_str_radix(hex, 16).ok()?;
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }

    // 路径必须仍是合法 UTF-8：解码失败说明请求本身是坏的，直接拒绝而不是猜。
    String::from_utf8(out).ok()
}

/// 扩展名白名单判定。大小写不敏感（`.PNG` 也要放行 —— Windows 上截图工具常这么写）。
pub fn is_allowed_media_path(file_path: &Path) -> bool {
    let Some(ext) = file_path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    let dotted = format!(".{}", ext.to_ascii_lowercase());
    ALLOWED_EXTENSIONS.contains(&dotted.as_str())
}

/// 响应头里的 Content-Type，对齐 Electron 侧 `guessMediaTypeFromPath`。
pub fn guess_media_type(file_path: &Path) -> &'static str {
    match file_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("ogv") => "video/ogg",
        Some("m4v") => "video/x-m4v",
        _ => "application/octet-stream",
    }
}

/// 处理一次 `oc-media://` 请求，返回可直接交给 WebView2 的响应。
///
/// 状态码与 Electron 侧一致：400 地址不合法、403 扩展名不允许、413 文件过大、404 读不到。
///
/// `origin` 是请求方页面的 Origin（取 `Origin` 请求头，`<img>` 这类不发的传 `None`）。
/// 它只影响是否回 CORS 头，见 [`cors_allow_origin`]。
pub fn serve(uri: &str, origin: Option<&str>) -> Response<Vec<u8>> {
    let Some(path) = parse_media_url_path(uri) else {
        crate::log::log_line(&format!("oc-media 拒绝：地址不合法 {uri}"));
        return empty(StatusCode::BAD_REQUEST, origin);
    };

    if !is_allowed_media_path(&path) {
        crate::log::log_line(&format!("oc-media 拒绝：扩展名不在白名单 {}", path.display()));
        return empty(StatusCode::FORBIDDEN, origin);
    }

    // 先看大小再读：直接 read 一个 4 GB 的视频会把壳当场打死。
    match std::fs::metadata(&path) {
        Ok(meta) if meta.len() > MAX_BYTES => {
            crate::log::log_line(&format!(
                "oc-media 拒绝：文件过大 {} 字节 {}",
                meta.len(),
                path.display()
            ));
            return empty(StatusCode::PAYLOAD_TOO_LARGE, origin);
        }
        Ok(_) => {}
        Err(error) => {
            crate::log::log_line(&format!("oc-media 读不到 {}: {error}", path.display()));
            return empty(StatusCode::NOT_FOUND, origin);
        }
    }

    match std::fs::read(&path) {
        Ok(bytes) => {
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, guess_media_type(&path))
                .header(header::CONTENT_LENGTH, bytes.len())
                // 本地文件不会原地变内容（截图落盘后不再改），给个短缓存省掉重复读盘。
                // 不能给 immutable：同一路径可能被同名覆盖（罕见但存在）。
                .header(header::CACHE_CONTROL, "private, max-age=60");

            if let Some(allowed) = cors_allow_origin(origin) {
                builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, allowed);
            }

            builder
                .body(bytes)
                .unwrap_or_else(|_| empty(StatusCode::INTERNAL_SERVER_ERROR, origin))
        }
        Err(error) => {
            crate::log::log_line(&format!("oc-media 读盘失败 {}: {error}", path.display()));
            empty(StatusCode::NOT_FOUND, origin)
        }
    }
}

/// 决定要不要给这次响应放 CORS，返回要回写的 `Access-Control-Allow-Origin` 值。
///
/// ## 为什么需要
///
/// Tauri 下这个地址是 `http://oc-media.localhost/...`（wry 的 workaround），
/// 与页面**不同源**：T-655 起页面 origin 是 `http://wishful.localhost`（两模式同源），
/// 历史 origin 为 dev `http://127.0.0.1:5273` / 正式包 `http://tauri.localhost`。
/// `<img src>` 不受同源策略约束所以能显示，但 `fetch` 拿字节（复制/下载/转 base64）
/// 会因为读不到响应而被判 `TypeError: Failed to fetch` —— 实测确认过：
/// 同一张图 `<img>` 成功、`fetch` 失败、`mode:'no-cors'` 只拿到 opaque。
///
/// ## 为什么不能直接回 `*`
///
/// 回 `*` 等于允许**任何**页面（包括内置浏览器里打开的第三方站点）读取本机任意
/// 媒体文件 —— 只要它猜到路径。白名单只挡扩展名，挡不住路径枚举。
/// 所以只对自家 origin 放行：dev 的本地回环（任意端口）、打包后的 `tauri.localhost`
/// 与 T-655 的 `wishful.localhost`。
fn cors_allow_origin(origin: Option<&str>) -> Option<String> {
    let origin = origin?;
    let trusted = [
        "http://127.0.0.1",
        "http://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        // T-655：主/其它窗口统一走 `wishful://`（Windows 浏览器侧 origin）。
        "http://wishful.localhost",
    ]
    .iter()
    .any(|prefix| {
        // 端口可以任意：dev 端口会变（5273 / 5173），不必逐个数。
        origin == *prefix
            || origin
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with(':'))
    });

    trusted.then(|| origin.to_string())
}

/// 构造一个空响应体。错误响应也带 CORS 头 —— 否则前端只能看到 `fetch-fail`，
/// 分不清「文件不存在」「被白名单拦了」「路径非法」，排查全靠翻壳日志。
fn empty(status: StatusCode, origin: Option<&str>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, 0);

    if let Some(allowed) = cors_allow_origin(origin) {
        builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, allowed);
    }

    builder.body(Vec::new()).expect("空响应体不可能构造失败")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Electron 形态：host 是 `local`，路径直接跟在后面。
    #[test]
    fn electron_form_parses_to_absolute_path() {
        let path = parse_media_url_path("oc-media://local/C%3A%5Cdir%5Ca.png").expect("应能解析");
        // 解码后 `%5C` 还原成 `\`，PathBuf 在 Windows 上认它作分隔符
        assert_eq!(path, PathBuf::from(r"C:\dir\a.png"));
    }

    /// wry 在 Windows 上还原后的形态：host 变成 `localhost`，路径多一段 `/local`。
    ///
    /// 这条**必须**有：只支持 Electron 形态时协议能注册成功但每张图都 400，
    /// 而那种失败在日志里只是四条「地址不合法」，很容易被当成「请求没到」。
    #[test]
    fn wry_workaround_form_parses_to_same_path() {
        let electron = parse_media_url_path("oc-media://local/C%3A%5Cdir%5Ca.png");
        let wry = parse_media_url_path("oc-media://localhost/local/C%3A%5Cdir%5Ca.png");
        assert_eq!(wry, electron, "两种形态必须解析出同一条路径");
        assert_eq!(wry, Some(PathBuf::from(r"C:\dir\a.png")));
    }

    /// 没被 wry 还原的 http 形态也要认 —— handler 收到的可能是它，取决于 wry 版本。
    #[test]
    fn unrewritten_http_form_parses_too() {
        assert_eq!(
            parse_media_url_path("http://oc-media.localhost/local/C%3A%5Cdir%5Ca.png"),
            Some(PathBuf::from(r"C:\dir\a.png"))
        );
    }

    /// 中文路径：`encodeURIComponent` 会把每个汉字编成三段 `%XX`，必须按字节还原。
    /// 兄弟的 Windows 用户名就是中文，这条不是假想场景。
    #[test]
    fn chinese_path_round_trips() {
        let url = format!("oc-media://local/{}", encode_like_js(r"C:\用户\截图\图片.png"));
        let path = parse_media_url_path(&url).expect("中文路径应能解析");
        assert_eq!(path, PathBuf::from(r"C:\用户\截图\图片.png"));
    }

    /// 安全约束：UNC、`..`、相对路径全部要拒。
    #[test]
    fn rejects_unsafe_paths() {
        // UNC：会发起 SMB 连接
        assert_eq!(parse_media_url_path("oc-media://local/%5C%5Cserver%5Cshare%5Ca.png"), None);
        assert_eq!(parse_media_url_path("oc-media://local//server/share/a.png"), None);
        // 穿目录
        assert_eq!(parse_media_url_path("oc-media://local/C%3A%5Cdir%5C..%5C..%5Csecret.png"), None);
        // 相对路径
        assert_eq!(parse_media_url_path("oc-media://local/a.png"), None);
        // 空路径 / 别的协议 / 别的 host
        assert_eq!(parse_media_url_path("oc-media://local/"), None);
        assert_eq!(parse_media_url_path("https://example.com/a.png"), None);
        assert_eq!(parse_media_url_path("oc-media://other/C%3A%5Ca.png"), None);
    }

    /// 扩展名白名单：媒体类型放行，其它一律拒；大小写不敏感。
    #[test]
    fn extension_whitelist() {
        assert!(is_allowed_media_path(Path::new(r"C:\a\b.png")));
        assert!(is_allowed_media_path(Path::new(r"C:\a\b.PNG")));
        assert!(is_allowed_media_path(Path::new(r"C:\a\b.mp4")));
        assert!(!is_allowed_media_path(Path::new(r"C:\a\b.txt")));
        assert!(!is_allowed_media_path(Path::new(r"C:\a\b.exe")));
        // 无扩展名：`.extension()` 为 None，必须拒而不是 panic
        assert!(!is_allowed_media_path(Path::new(r"C:\a\b")));
    }

    /// Content-Type 映射，对齐 Electron 的 EXTENSION_MEDIA_TYPES。
    #[test]
    fn media_type_mapping() {
        assert_eq!(guess_media_type(Path::new("a.png")), "image/png");
        assert_eq!(guess_media_type(Path::new("a.JPEG")), "image/jpeg");
        assert_eq!(guess_media_type(Path::new("a.mp4")), "video/mp4");
        assert_eq!(guess_media_type(Path::new("a.bin")), "application/octet-stream");
    }

    /// 模拟 `encodeURIComponent`：保留 `A-Za-z0-9-_.!~*'()` 与 `/`，其余按 UTF-8 字节转 `%XX`。
    ///
    /// 测试里不能依赖 JS 运行时，所以自己实现一份最小等价物；只覆盖这里用到的语义。
    fn encode_like_js(input: &str) -> String {
        let mut out = String::new();
        for byte in input.as_bytes() {
            let ch = *byte as char;
            if ch.is_ascii_alphanumeric()
                || matches!(ch, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')' | '/')
            {
                out.push(ch);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
        out
    }

    /// 自家 origin 要放行：dev 的本地回环（任意端口）、打包后的 tauri.localhost，
    /// 以及 T-655 起两模式共用的 `http://wishful.localhost`。
    ///
    /// 缺了这些，`fetch` 拿字节这条路（复制/下载/转 base64）会全部
    /// `TypeError: Failed to fetch` —— 实测过，同一张图 `<img>` 成功、`fetch` 失败。
    #[test]
    fn cors_allows_own_origins() {
        assert_eq!(
            cors_allow_origin(Some("http://127.0.0.1:5273")).as_deref(),
            Some("http://127.0.0.1:5273")
        );
        assert_eq!(
            cors_allow_origin(Some("http://localhost:5273")).as_deref(),
            Some("http://localhost:5273")
        );
        assert_eq!(
            cors_allow_origin(Some("http://tauri.localhost")).as_deref(),
            Some("http://tauri.localhost")
        );
        assert_eq!(
            cors_allow_origin(Some("tauri://localhost")).as_deref(),
            Some("tauri://localhost")
        );
        // T-655：wishful 协议页面（无端口）。
        assert_eq!(
            cors_allow_origin(Some("http://wishful.localhost")).as_deref(),
            Some("http://wishful.localhost")
        );
    }

    /// **这条是安全判据，不能放松。**
    ///
    /// 回 `*` 等于让内置浏览器里任何第三方站点都能按路径读本机媒体文件
    /// （白名单只挡扩展名，挡不住路径枚举）。所以陌生 origin 必须一个都不放。
    #[test]
    fn cors_rejects_foreign_origins() {
        for evil in [
            "https://evil.com",
            // 前缀伪装：域名以自家串开头但主体是别人的
            "http://127.0.0.1.evil.com",
            "http://localhost.evil.com",
            "https://tauri.localhost.evil.com",
            // T-655：wishful 仿冒域（后缀不是端口，必须拒）。
            "http://wishful.localhost.evil.com",
            "https://wishful.localhost.evil.com",
            // 没带 Origin（`<img>` 请求）：不需要 CORS，也就不该回
            "",
        ] {
            assert_eq!(
                cors_allow_origin(if evil.is_empty() { None } else { Some(evil) }),
                None,
                "{evil} 不该被放行"
            );
        }
    }
}
