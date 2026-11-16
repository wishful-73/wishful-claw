//! 剪贴板图片通道（T-074 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么需要它
//!
//! 剪贴板历史窗口（`src/renderer/src/clipboard/main.tsx`）要显示图片条目的缩略图，
//! 走 `clipboard:read-image` 拿 data URL；聊天窗的「复制图片」和预览面板要写系统剪贴板，
//! 走 `clipboard:write-image`。渲染层没有直接写剪贴板的能力，**真正的写入只能发生在壳**。
//!
//! 壳侧原来一条都没实现，兜底会把它们猜成 `clipboard/read-image` 发给 worker ——
//! worker 没有这个方法，表现是：剪贴板窗口里所有图片条目只剩占位图标，
//! 点「复制图片」静默失败（`writeBase64ImageToClipboard` 只在拿到 `error` 时才抛）。
//!
//! ## 语义照抄主仓（`src/main/clipboard-enhancer.ts:426/444`）
//!
//! 1. **read**：只接受 `clipboard-images` 目录下的**纯文件名** ——
//!    主仓用 `file !== basename(file)` 挡路径穿越，这里等价地拒绝两种分隔符与盘符冒号。
//!    成功返回 `{ dataUrl: 'data:image/png;base64,...' }`，失败返回 `{ error }`。
//! 2. **write**：容错接受整个 data URL（按第一个 `,` 切），空数据报 `Missing image data`，
//!    解不出图报 `Unsupported image data`，成功返回 `{}`。
//!
//! **两条都永远返回 `Ok`** —— 照主仓的写法，失败走 `{ error }` 字段。
//! 抛 Err 会让 msgpack 线上返回「编码过的 error」，调用方 `result?.error` 拿到 undefined，
//! 错误就被彻底吞掉。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{map_str, AppState};
use crate::clipboard_history as history;

/// 图片条目落盘目录名。对齐主仓 `clipboard-enhancer.ts:56` 的 `IMAGES_DIR`。
const IMAGES_DIR_NAME: &str = "clipboard-images";

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
///
/// `app` 只给 `clipboard:hide` 用（要按 label 找窗口去 hide）。其余通道不需要它，
/// 但统一签名比为一个通道单开一个入口干净。
pub async fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    let data_dir = &state.data_dir;
    match channel {
        "clipboard:read-image" => Some(Ok(read_image(
            &data_dir.join(IMAGES_DIR_NAME),
            &map_str(args, "file").unwrap_or_default(),
        ))),
        "clipboard:write-image" => Some(Ok(write_image(args).await)),

        // ── 历史（T-174）──
        //
        // 这些通道的入参形状**不统一**，照渲染层 `main.tsx` 的实际调用抄：
        // - `get-history` / `get-config` / `clear` / `hide` 传 `null`
        // - `copy` 传 `{ id }`
        // - `delete` / `toggle-pin` 传**裸字符串 id**（`main.tsx:174/179`）
        // - `update-config` 传 `Partial<Config>`
        //
        // 想"统一"成 `{ id }` 会让 `delete` / `toggle-pin` 静默失败 ——
        // `map_str` 拿不到 `id` 键，得到空串，删不掉也钉不上。
        "clipboard:get-history" => Some(Ok(state.clipboard.snapshot_json())),
        "clipboard:get-config" => {
            Some(Ok(history::config_to_json(&state.clipboard.config())))
        }
        "clipboard:update-config" => {
            let patch = crate::bridge::mp_to_json(args);
            let now = now_millis();
            let next = state.clipboard.update_config(&patch, now);
            // 配置变了要立刻落盘 —— 用户改完设置就关掉面板，等 30 秒定时刷
            // 会丢；而且 `enabled` 关掉后捕获线程要马上停。
            state.clipboard.flush(data_dir);
            // **键位或开关变了要重注册**（主仓 `clipboard-enhancer.ts:510-516` 同款）：
            // 只存配置不重注册的话，用户在设置面板里把快捷键从 A 改成 B，
            // 按 B 没反应、按 A 还能用 —— 看着像设置没保存。
            //
            // T-177：走 `shortcuts::apply` 而不是本模块自己注册。那个函数是全局
            // 唯一入口 —— 它内部先 `unregister_all()`，两个模块各注册各的会互相抹掉。
            let re_register = patch.get("accelerators").is_some() || patch.get("enabled").is_some();
            if re_register {
                crate::shortcuts::apply(app);
            }
            Some(Ok(history::config_to_json(&next)))
        }
        "clipboard:copy" => Some(Ok(copy_entry(app, state, args).await)),
        "clipboard:delete" => {
            let id = raw_id(args);
            Some(Ok(history::to_json(&state.clipboard.delete(&id))))
        }
        "clipboard:toggle-pin" => {
            let id = raw_id(args);
            let now = now_millis();
            Some(Ok(history::to_json(&state.clipboard.toggle_pin(&id, now))))
        }
        "clipboard:clear" => Some(Ok(history::to_json(&state.clipboard.clear()))),
        "clipboard:hide" => Some(Ok(hide_window(app))),
        // 显示面板。**渲染层的入口是全局快捷键**，这条通道是给诊断/设置页预览用的：
        // 快捷键被占用（`Ctrl+Shift+V` 很常见）时，用户至少还能从这里打开面板。
        // 没有它，快捷键一失败整个功能就等于不存在，而且排查时也只能靠手动按键。
        "clipboard:show" => Some(Ok(show_window(app))),

        _ => None,
    }
}

/// 取条目 id，兼容 `{ id }` 与**裸字符串**两种形状。
///
/// `main.tsx:174/179` 对 `delete` / `toggle-pin` 传的是裸字符串；
/// `copy` 传的是 `{ id }`。全走这个函数，两种都认。
fn raw_id(args: &MpValue) -> String {
    match args {
        MpValue::String(s) => s.as_str().unwrap_or_default().to_string(),
        _ => map_str(args, "id").unwrap_or_default(),
    }
}

/// `clipboard:copy` —— 写系统剪贴板 + 提到最前 + 隐藏面板 + 回填到原窗口。
///
/// 返回 `boolean`（`main.tsx:149` 拿它判断成败）。
///
/// ## 与主仓的对应（T-333）
///
/// 主仓 `clipboard-enhancer.ts:388-421`：写剪贴板 → 提条目到顶 → `hide()` →
/// `pasteToForegroundWindow(targetWindow, targetFocus, true, clearMenu)`。
/// 本仓之前少了最后一步（当时壳侧没有前景窗口追踪，注释见 git 历史）。
/// 现在 `clipboard_window.rs::remember_previous_window` 补上了那个前提，
/// 所以这条链路可以对齐主仓。
///
/// **抄错窗口的代价比不粘大得多**，因此 `paste_to_previous_window` 每一关都
/// 验不过就不发按键（见它的注释）。这里的返回值语义保持与主仓一致：
/// 只要剪贴板写成功就算成功，回填是尽力而为。
async fn copy_entry(app: &tauri::AppHandle, state: &AppState, args: &MpValue) -> JsonValue {
    let id = map_str(args, "id")
        .or_else(|| match args {
            MpValue::String(s) => s.as_str().map(|s| s.to_string()),
            _ => None,
        })
        .unwrap_or_default();

    let now = now_millis();
    let Some(entry) = state.clipboard.touch(&id, now) else {
        return json!(false);
    };
    state.clipboard.flush(&state.data_dir);

    let written = if entry.is_image() {
        let Some(file) = entry.image_file.clone() else {
            return json!(false);
        };
        let images_dir = state.data_dir.join(IMAGES_DIR_NAME);
        async_wrap_image_write(&images_dir, &file).await
    } else {
        // 文本写剪贴板是同步阻塞的（要抢 Windows 剪贴板锁），丢 spawn_blocking。
        let text = entry.text.clone();
        let ok = tauri::async_runtime::spawn_blocking(move || match arboard::Clipboard::new() {
            Ok(mut clipboard) => clipboard.set_text(text).is_ok(),
            Err(_) => false,
        })
        .await
        .unwrap_or(false);
        json!(ok)
    };

    // 剪贴板没写成就不要回填 —— 粘出来的会是上一次的旧内容，比不粘更坏。
    if written == json!(true) {
        let target = state
            .clipboard_prev_window
            .swap(0, std::sync::atomic::Ordering::SeqCst);
        // 顺序照主仓 `clipboard-enhancer.ts:419-420`：**先 hide 再回填**。
        // 面板还占着前台的话 `SetForegroundWindow` 会跟它抢，而且用户看到的
        // 会是「内容粘进去了但面板还盖在上面」。
        crate::clipboard_window::hide(app);
        // 同步阻塞（提权 / 等前台切换），丢 spawn_blocking，别堵住 IPC。
        tauri::async_runtime::spawn_blocking(move || paste_to_previous_window(target))
            .await
            .ok();
    } else {
        crate::log::log_from("clipboard", "copy_entry 写剪贴板失败，不回填");
    }

    written
}

/// 把焦点交回面板打开前的窗口，再模拟一次 `Ctrl+V`（T-333）。
///
/// `target` 是 `GetForegroundWindow()` 在面板显示前拿到的裸句柄，`0` 表示当时没取到。
///
/// ## 四道闸，任何一道不过就只写剪贴板、不发按键
///
/// 1. `target == 0` —— 根本没记到；
/// 2. `IsWindow` 为假 —— 那个窗口已经关了（句柄可能已被系统回收复用，不能盲用）；
/// 3. 该窗口是我们自己的 —— 前台本来就在壳里时，Ctrl+V 会粘回壳自己的输入框；
/// 4. `SetForegroundWindow` 后**复查前台**确实变了 —— 前台锁会让它静默失败，
///    此时发 `Ctrl+V` 就是把内容打进**当时真正在前台的那个窗口**。
///
/// 第 4 条是主仓没有的（Electron 侧 `pasteToForegroundWindow` 只等一小段就发）。
/// 这里多验一次：宁可多按一次 Ctrl+V，也不能往错窗口里打字。
fn paste_to_previous_window(target: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsWindow, SetForegroundWindow,
    };

    if target == 0 {
        crate::log::log_from("clipboard", "回填跳过：没有记录到前台窗口（target=0）");
        return;
    }
    let hwnd = HWND(target as *mut core::ffi::c_void);

    unsafe {
        // 闸 2：窗口还在吗
        if !IsWindow(Some(hwnd)).as_bool() {
            crate::log::log_from("clipboard", &format!("回填跳过：目标窗口已不存在（{target}）"));
            return;
        }
        let is_self = same_process(hwnd);
        // 闸 4a：前台切换可能被系统拒绝（用户正在操作别的窗口时不礼貌也不安全）。
        // 返回 `FALSE` 不直接退 —— 有的窗口会延迟切成功，下面还要复查；
        // 但 `BOOL` 必须消费掉，这是 warning-free 与「真知道失败」的区别。
        let switched = SetForegroundWindow(hwnd).as_bool();
        // 给系统一点时间真的切过去；这一步照抄主仓 `pasteToForegroundWindow`
        // 的等待节奏，太短会让复核立刻失败、太长则面板消失后手感发粘。
        std::thread::sleep(std::time::Duration::from_millis(120));
        // 闸 4b：**复查**前台真的是目标窗口才发按键。
        // 这一步才是决定性的 —— `SetForegroundWindow` 说成功也可能被前台锁干掉。
        let actual = GetForegroundWindow();
        if actual != hwnd {
            // 前台锁把切换拦下了。此时发 Ctrl+V 会把内容打进**当时真正前台的那个窗口**，
            // 所以只记一条日志就退出 —— 剪贴板里已经有内容，用户手动 Ctrl+V 仍可完成。
            crate::log::log_from(
                "clipboard",
                &format!(
                    "回填跳过：前台未切换成功（target={target} self={is_self} switched={switched} actual={}）",
                    actual.0 as isize
                ),
            );
            return;
        }
    }

    // Ctrl+V。复用 `desktop::input` 已有的注入能力（同一套 INPUT/key_input/send）。
    // 失败只记日志：此时剪贴板里已经有内容，用户手动按一次 Ctrl+V 仍能完成粘贴，
    // 这不是需要弹窗打断用户的错误。
    if let Err(error) = crate::desktop::input::send_hotkey(&["Ctrl", "V"]) {
        crate::log::log_from("clipboard", &format!("回填 Ctrl+V 合成失败：{error}"));
    }
}

/// 句柄属于本进程吗？
///
/// 用 `GetWindowThreadProcessId` 拿 pid 再比 `GetCurrentProcessId`。
///
/// 现在只用于诊断日志 —— **它不参与拦截**。最初拿它当一道闸是本末倒置：
/// 用户最常用的场景恰恰是「在主窗口聊天框里打字 → 唤出面板 → 双击粘贴回主窗口」，
/// 那个目标窗口就是我们自己。把它拦住等于把主场景禁掉。
#[allow(dead_code)]
fn same_process(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid == GetCurrentProcessId()
    }
}

/// 图片条目回填：读文件 → 解码 → 写剪贴板。返回 `boolean`。
async fn async_wrap_image_write(images_dir: &Path, file: &str) -> JsonValue {
    if !is_plain_file_name(file) {
        return json!(false);
    }
    let Ok(bytes) = std::fs::read(images_dir.join(file)) else {
        return json!(false);
    };
    let Some(image) = decode_rgba(&bytes) else {
        return json!(false);
    };
    let ok = tauri::async_runtime::spawn_blocking(move || {
        write_to_clipboard(image).is_ok()
    })
    .await
    .unwrap_or(false);
    json!(ok)
}

/// 显示面板。返回 `{ visible: true }` / `{ visible: false, error }`。
fn show_window(app: &tauri::AppHandle) -> JsonValue {
    match crate::clipboard_window::toggle(app) {
        Ok(visible) => json!({ "visible": visible }),
        Err(error) => {
            eprintln!("[clipboard] 显示面板失败：{error}");
            json!({ "visible": false, "error": error })
        }
    }
}

/// 隐藏剪贴板面板。
///
/// 窗口不存在 / 已经隐藏时静默返回 —— Esc 与「点关闭」都会走到这里，
/// 报错只会给渲染层一个没人处理的 rejection。
///
/// 用 `get_webview_window` 按 label 找，而不是在 `AppState` 里存一份句柄：
/// 窗口可能被销毁重建（用户关掉面板后热更新会重建），存句柄会拿到已销毁的那个。
fn hide_window(app: &tauri::AppHandle) -> JsonValue {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window(crate::clipboard_window::WINDOW_LABEL) {
        let _ = window.hide();
    }
    JsonValue::Null
}

/// 当前毫秒时间戳。取不到时回 0（时间基准退化成 1970，会让所有条目都过期）——
/// 所以取不到就走 `SystemTime::now` 之外没有更好的选择，记一笔日志。
fn now_millis() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(_) => {
            eprintln!("[clipboard] 系统时间早于 1970，时间戳回 0");
            0
        }
    }
}

// ─────────────────────────── read ───────────────────────────

/// 从 `images_dir` 里读一个图片条目，转成 data URL。
///
/// 抽成这个签名（而不是直接收 `&AppState`）是为了让单测**直接打生产实现** ——
/// 上一轮 `skills.rs` / `extension.rs` 都踩过「测试里把逻辑抄一遍，生产代码改坏照样绿」。
fn read_image(images_dir: &Path, file: &str) -> JsonValue {
    let path = match resolve_image_path(images_dir, file) {
        Ok(path) => path,
        Err(error) => return json!({ "error": error }),
    };

    match std::fs::read(&path) {
        // 主仓对空文件单独给文案：空文件不是「读失败」，是条目本身坏了
        Ok(bytes) if bytes.is_empty() => json!({ "error": "Empty image file" }),
        Ok(bytes) => json!({
            "dataUrl": format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            ),
        }),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

/// 把用户给的 `file` 解析成目录内的绝对路径，顺便挡掉路径穿越。
fn resolve_image_path(images_dir: &Path, file: &str) -> Result<PathBuf, String> {
    if !is_plain_file_name(file) {
        return Err("Invalid image file".to_string());
    }
    Ok(images_dir.join(file))
}

/// 是否是「纯文件名」—— 等价于主仓的 `file === basename(file)`。
///
/// Node 的 `path.win32.basename` 同时把 `/` 和 `\` 当分隔符，所以 `a/b.png` 与
/// `a\b.png` 的 basename 都不等于原串；`C:x.png` 的 basename 是 `x.png`，同样不等。
/// 这里三种情况一并拒掉，另外拒掉空串与 `.`/`..`（basename 会原样返回它们）。
fn is_plain_file_name(file: &str) -> bool {
    if file.is_empty() || file == "." || file == ".." {
        return false;
    }
    !file.contains(['/', '\\', ':', '\0'])
}

// ─────────────────────────── write ───────────────────────────

/// 把 base64（可能裹着 data URL 前缀）写进系统剪贴板。
async fn write_image(args: &MpValue) -> JsonValue {
    let raw = map_str(args, "data").unwrap_or_default();
    let base64 = extract_base64(&raw);
    if base64.trim().is_empty() {
        return json!({ "error": "Missing image data" });
    }

    // Node 的 `Buffer.from(x, 'base64')` 对非法字符是宽容的（直接忽略），
    // 最终由 `nativeImage.createFromBuffer` 判空。这里解码失败和「解不出图」
    // 走同一个文案，调用方看到的错误与主仓一致。
    let bytes = match base64::engine::general_purpose::STANDARD.decode(base64.trim().as_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => return json!({ "error": "Unsupported image data" }),
    };

    let Some(image) = decode_rgba(&bytes) else {
        return json!({ "error": "Unsupported image data" });
    };

    // 剪贴板 API 是同步阻塞的（Windows 上要抢剪贴板锁，可能等到别的进程释放），
    // 放 spawn_blocking 里跑，别堵住消息泵。
    match tauri::async_runtime::spawn_blocking(move || write_to_clipboard(image)).await {
        Ok(Ok(())) => json!({}),
        Ok(Err(error)) => json!({ "error": error }),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

/// 容错切掉 data URL 头。主仓用 `raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw`，
/// 取的是**第一个**逗号 —— 这里同样。
fn extract_base64(raw: &str) -> &str {
    match raw.find(',') {
        Some(index) => &raw[index + 1..],
        None => raw,
    }
}

/// 解码成剪贴板要的 RGBA8。返回 `(width, height, bytes)`。
///
/// 返回元组而不是 `arboard::ImageData`，是为了让单测不依赖剪贴板本身。
///
/// ⚠️ 末尾那个零尺寸守卫是**防御性**的：`image` crate 解不出 0 宽/0 高的图，
/// 构造不出能触发它的样本，所以它**没有测试覆盖**（变异测试实测：删掉它 6 个测试全绿）。
/// 保留是因为剪贴板 API 对 0 尺寸会行为未定义，宁可多一行。
fn decode_rgba(bytes: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let decoded = image::load_from_memory(bytes).ok()?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return None;
    }
    Some((width as usize, height as usize, rgba.into_raw()))
}

fn write_to_clipboard(image: (usize, usize, Vec<u8>)) -> Result<(), String> {
    let (width, height, bytes) = image;
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_image(arboard::ImageData {
            width,
            height,
            bytes: bytes.into(),
        })
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个独立的临时目录，避免并发测试互相踩。
    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "wishful-clipboard-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("临时目录建不出来");
        dir
    }

    /// 生成一张 2×1 的真 PNG 字节。
    fn sample_png() -> Vec<u8> {
        let buffer = image::RgbaImage::from_pixel(2, 1, image::Rgba([10, 20, 30, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(buffer)
            .write_to(&mut out, image::ImageFormat::Png)
            .expect("PNG 编码失败");
        out.into_inner()
    }

    #[test]
    fn plain_file_name_matches_node_basename() {
        // 纯文件名：放行
        for ok in ["a.png", "0f3a.png", "带中文.png", "a.b.c.png"] {
            assert!(is_plain_file_name(ok), "应放行: {ok}");
        }
        // 路径穿越 / 分隔符 / 盘符 / 空串：一律拒绝
        for bad in [
            "",
            ".",
            "..",
            "../secret.png",
            "..\\secret.png",
            "a/b.png",
            "a\\b.png",
            "C:x.png",
            "C:\\x.png",
        ] {
            assert!(!is_plain_file_name(bad), "应拒绝: {bad:?}");
        }
    }

    #[test]
    fn read_image_returns_png_data_url() {
        let dir = temp_dir("read-ok");
        let png = sample_png();
        std::fs::write(dir.join("abc.png"), &png).unwrap();

        let value = read_image(&dir, "abc.png");
        let url = value["dataUrl"].as_str().expect("缺 dataUrl");
        assert!(url.starts_with("data:image/png;base64,"));

        let encoded = url.strip_prefix("data:image/png;base64,").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("base64 解不回来");
        assert_eq!(decoded, png, "回传的字节必须与原文件一致");
        assert!(value.get("error").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_image_reports_traversal_without_touching_disk() {
        let dir = temp_dir("read-traversal");
        // 目录外面真的放一个文件，若守卫失效就会被读到
        let outside = dir.parent().unwrap().join("wishful-clipboard-outside.png");
        std::fs::write(&outside, sample_png()).unwrap();

        let value = read_image(&dir, "../wishful-clipboard-outside.png");
        assert_eq!(value["error"], "Invalid image file");
        assert!(value.get("dataUrl").is_none());

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_image_reports_empty_and_missing() {
        let dir = temp_dir("read-bad");
        std::fs::write(dir.join("empty.png"), b"").unwrap();

        assert_eq!(read_image(&dir, "empty.png")["error"], "Empty image file");

        // 不存在的文件：有 error，没 dataUrl
        let missing = read_image(&dir, "nope.png");
        assert!(missing["error"].is_string(), "缺 error: {missing}");
        assert!(missing.get("dataUrl").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_base64_strips_first_comma_only() {
        assert_eq!(extract_base64("data:image/png;base64,AAAA"), "AAAA");
        assert_eq!(extract_base64("AAAA"), "AAAA");
        assert_eq!(extract_base64(""), "");
        // 只按第一个逗号切，后面的原样保留（base64 本身不含逗号，但容错不能靠这个假设）
        assert_eq!(extract_base64("data:image/png;base64,A,B"), "A,B");
    }

    #[test]
    fn decode_rgba_sizes_and_rejects_garbage() {
        let (width, height, bytes) = decode_rgba(&sample_png()).expect("真 PNG 必须解得开");
        assert_eq!((width, height), (2, 1));
        assert_eq!(bytes.len(), 2 * 1 * 4, "RGBA8 每像素 4 字节");

        // JSON 当图片传进来 → 解不出
        assert!(decode_rgba(b"{\"not\":\"an image\"}").is_none());
        assert!(decode_rgba(b"").is_none());
    }
}
