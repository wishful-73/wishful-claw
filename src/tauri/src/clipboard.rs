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
//! ## 语义照抄旧实现（`src/main/clipboard-enhancer.ts:426/444`）
//!
//! 1. **read**：只接受 `clipboard-images` 目录下的**纯文件名** ——
//!    旧实现用 `file !== basename(file)` 挡路径穿越，这里等价地拒绝两种分隔符与盘符冒号。
//!    成功返回 `{ dataUrl: 'data:image/png;base64,...' }`，失败返回 `{ error }`。
//! 2. **write**：容错接受整个 data URL（按第一个 `,` 切），空数据报 `Missing image data`，
//!    解不出图报 `Unsupported image data`，成功返回 `{}`。
//!
//! ## 分工（2026-11-16 拆分）
//!
//! 图片那半边（`read-image` / `write-image` / RGBA 解码）搬到了 `clipboard_image`，
//! 这里只管**通道分发**与**面板/回填动作**。拆的是纯函数与副作用，行为没变。
//!
//! **图片通道都永远返回 `Ok`** —— 照旧实现的写法，失败走 `{ error }` 字段。
//! 抛 Err 会让 msgpack 线上返回「编码过的 error」，调用方 `result?.error` 拿到 undefined，
//! 错误就被彻底吞掉。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{map_str, AppState};
use crate::clipboard_history as history;
use crate::clipboard_image::{async_wrap_image_write, read_image, write_image, IMAGES_DIR_NAME};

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
        "clipboard:get-config" => Some(Ok(crate::shortcuts::with_blocked(
            history::config_to_json(&state.clipboard.config()),
            &state.clipboard.config().accelerators,
        ))),
        "clipboard:update-config" => {
            let patch = crate::bridge::mp_to_json(args);
            let now = now_millis();
            let next = state.clipboard.update_config(&patch, now);
            // 配置变了要立刻落盘 —— 用户改完设置就关掉面板，等 30 秒定时刷
            // 会丢；而且 `enabled` 关掉后捕获线程要马上停。
            state.clipboard.flush(data_dir);
            // **键位或开关变了要重注册**（旧实现 `clipboard-enhancer.ts:510-516` 同款）：
            // 只存配置不重注册的话，用户在设置面板里把快捷键从 A 改成 B，
            // 按 B 没反应、按 A 还能用 —— 看着像设置没保存。
            //
            // T-177：走 `shortcuts::apply` 而不是本模块自己注册。那个函数是全局
            // 唯一入口 —— 它内部先 `unregister_all()`，两个模块各注册各的会互相抹掉。
            let re_register = patch.get("accelerators").is_some() || patch.get("enabled").is_some();
            let mut shortcut_registered = true;
            if re_register {
                shortcut_registered = crate::shortcuts::apply(app).clipboard_ok;
            }
            // T-678：与 main-window / launcher 两条 update-config 保持同一形状。
            // 渲染层靠 `shortcutRegistered === false` 提示「未生效」；不改键位/开关的
            // 更新（如 maxDays）沿用同一语义回 true，不触发提示。
            let mut value = history::config_to_json(&next);
            if let Some(object) = value.as_object_mut() {
                object.insert("shortcutRegistered".into(), json!(shortcut_registered));
            }
            Some(Ok(crate::shortcuts::with_blocked(
                value,
                &next.accelerators,
            )))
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
/// ## 与旧实现的对应（T-333）
///
/// 旧实现 `clipboard-enhancer.ts:388-421`：写剪贴板 → 提条目到顶 → `hide()` →
/// `pasteToForegroundWindow(targetWindow, targetFocus, true, clearMenu)`。
/// 本仓之前少了最后一步（当时壳侧没有前景窗口追踪，注释见 git 历史）。
/// 现在 `clipboard_window.rs::remember_previous_window` 补上了那个前提，
/// 所以这条链路可以对齐旧实现。
///
/// **抄错窗口的代价比不粘大得多**，因此 `paste_to_previous_window` 每一关都
/// 验不过就不发按键（见它的注释）。这里的返回值语义保持与旧实现一致：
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
        // 顺序照旧实现 `clipboard-enhancer.ts:419-420`：**先 hide 再回填**。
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
/// 第 4 条是旧实现没有的（Electron 侧 `pasteToForegroundWindow` 只等一小段就发）。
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
        // 给系统一点时间真的切过去；这一步照抄旧实现 `pasteToForegroundWindow`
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