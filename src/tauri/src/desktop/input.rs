//! 鼠标 / 键盘注入（`SendInput`）—— `desktop-control.ts` 的 Rust 版。
//!
//! Electron 侧靠 `@jitsi/robotjs`（一层原生插件）。Tauri 侧不引第二个原生依赖：
//! `SendInput` 是系统 API，行为比 robotjs 更可控 —— 尤其绝对坐标可以直接走
//! `MOUSEEVENTF_VIRTUALDESK`，多屏负坐标不会被切断。
//!
//! ## 与 robotjs 的两处对齐细节
//!
//! 1. **绝对坐标一律是物理像素**。`GetSystemMetrics(SM_*VIRTUALSCREEN)` 在
//!    per-monitor-v2 aware 进程里返回物理像素，与截图同一套坐标系。
//! 2. **滚轮单位是「格」**，一格 = `WHEEL_DELTA`(120)。`DesktopScroll` 的
//!    `scrollY: 3` 就是滚三格，和 robotjs 的 `scrollMouse(0, 3)` 一致。

use serde_json::{json, Value as JsonValue};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_F1, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT,
    VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
#[cfg(test)]
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};
#[cfg(test)]
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

use super::{capture, last_frame, resolve_coordinate_pair};

/// 一次 `SendInput` 最多带上限条事件：数组放在栈上，几千条会把栈打穿；
/// 分批送对结果没有影响（系统按调用顺序排队）。
const INPUT_BATCH: usize = 64;

/// 滚轮一格。
const WHEEL_DELTA: i32 = 120;

fn err(message: impl Into<String>) -> JsonValue {
    json!({ "success": false, "error": message.into() })
}

fn get_number(args: &JsonValue, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| v.as_f64())
}

fn get_text(args: &JsonValue, key: &str) -> Option<String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

/// 虚拟屏幕（所有屏幕的并集）的物理像素原点和尺寸。
fn virtual_screen() -> (i32, i32, i32, i32) {
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

/// 物理像素 → `SendInput` 的绝对坐标（0~65535 归一化，覆盖整个虚拟屏）。
///
/// 分母用 `size - 1`：归一化坐标是闭区间，用 `size` 会让最右一列永远点不到。
fn to_absolute(x: f64, y: f64) -> (i32, i32) {
    let (origin_x, origin_y, width, height) = virtual_screen();
    let span_x = (width - 1).max(1) as f64;
    let span_y = (height - 1).max(1) as f64;
    (
        (((x - origin_x as f64) / span_x) * 65535.0).round() as i32,
        (((y - origin_y as f64) / span_y) * 65535.0).round() as i32,
    )
}

fn mouse_input(dx: i32, dy: i32, flags: MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_input(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// 送一批事件。返回实际被插入系统输入流的事件数，少于请求数就是被挡了。
fn send(events: &[INPUT]) -> Result<(), String> {    if events.is_empty() {
        return Ok(());
    }
    let mut sent_total = 0usize;
    for chunk in events.chunks(INPUT_BATCH) {
        let sent = unsafe { SendInput(chunk, std::mem::size_of::<INPUT>() as i32) };
        sent_total += sent as usize;
    }
    if sent_total == events.len() {
        return Ok(());
    }
    // UIPI：目标窗口权限比我们高，或者桌面被锁 —— 这两种情况系统会静默拒绝。
    Err(format!(
        "SendInput 只被接受 {sent_total}/{} 条（目标窗口可能权限更高，或桌面处于锁屏/安全桌面）。",
        events.len()
    ))
}

/// 当前光标的物理像素位置。
///
/// 只给「`SendInput` 到底通不通」这条判据用：把光标挪到它**原来在的地方**，
/// 不点击不按键，就不会动到用户的任何界面。见 `desktop::tests::send_input_is_accepted_by_the_os`。
///
/// 仅测试构建：生产路径不需要读光标位置（`move_to` 拿的是外部传进来的坐标），
/// 不标 `cfg(test)` 会让 `cargo build` 报 never used —— T-238 拆 `desktop/tests.rs` 时
/// 顺手收掉的既有警告。
#[cfg(test)]
pub(super) fn cursor_position() -> Result<(f64, f64), String> {
    let mut point = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut point) }
        .map_err(|e| format!("GetCursorPos 失败: {e}"))?;
    Ok((point.x as f64, point.y as f64))
}

/// 把光标挪到绝对物理像素点。
pub(super) fn move_to(x: f64, y: f64) -> Result<(), String> {
    let (dx, dy) = to_absolute(x, y);
    send(&[mouse_input(
        dx,
        dy,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        0,
    )])
}

/// 鼠标键的按下 / 抬起标志。
fn button_flags(button: &str) -> Result<(MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS), String> {
    match button {
        "left" => Ok((MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)),
        "right" => Ok((MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)),
        "middle" => Ok((MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP)),
        other => Err(format!("Unsupported button: {other}.")),
    }
}

/// `desktop:input:click`。
pub fn click(args: &JsonValue) -> JsonValue {
    let (Some(x), Some(y)) = (get_number(args, "x"), get_number(args, "y")) else {
        return err("DesktopClick requires numeric x and y coordinates.");
    };
    let button = get_text(args, "button").unwrap_or_else(|| "left".to_string());
    let action = get_text(args, "action").unwrap_or_else(|| "click".to_string());

    if !matches!(action.as_str(), "click" | "double_click" | "down" | "up") {
        return err(format!("Unsupported action: {action}."));
    }
    let (down_flag, up_flag) = match button_flags(button.as_str()) {
        Ok(flags) => flags,
        Err(error) => return err(error),
    };

    // 相对 / 绝对判定放在这里而不是调用方：`desktop:input:scroll` 的锚点也要用同一套，
    // 两处各写一遍必然分叉。
    let (rx, ry, relative) = match resolve_coordinate_pair(x, y, last_frame()) {
        Ok(point) => point,
        Err(error) => return err(error),
    };
    if let Err(error) = capture::inside_desktop(rx, ry) {
        return err(error);
    }

    if let Err(error) = move_to(rx, ry) {
        return err(error);
    }

    let mut events = Vec::new();
    match action.as_str() {
        "down" => events.push(mouse_input(0, 0, down_flag, 0)),
        "up" => events.push(mouse_input(0, 0, up_flag, 0)),
        "double_click" => {
            events.push(mouse_input(0, 0, down_flag, 0));
            events.push(mouse_input(0, 0, up_flag, 0));
            events.push(mouse_input(0, 0, down_flag, 0));
            events.push(mouse_input(0, 0, up_flag, 0));
        }
        _ => {
            events.push(mouse_input(0, 0, down_flag, 0));
            events.push(mouse_input(0, 0, up_flag, 0));
        }
    }
    if let Err(error) = send(&events) {
        return err(error);
    }

    json!({
        "success": true,
        "x": rx,
        "y": ry,
        "button": button,
        "action": action,
        "relative": relative,
    })
}

/// `desktop:input:type`。
///
/// 三条互斥的路：`text`（逐字符 Unicode 注入，中文/emoji 都能打）、`key`（单键）、
/// `hotkey`（修饰键 + 主键）。顺序照抄 `desktopInputType`。
pub fn type_text(args: &JsonValue) -> JsonValue {
    if let Some(text) = get_text(args, "text") {
        let events = unicode_events(&text);
        if let Err(error) = send(&events) {
            return err(error);
        }
        return json!({ "success": true, "mode": "text", "textLength": text.chars().count() });
    }

    if let Some(key) = get_text(args, "key") {
        let Some(vk) = resolve_key(&key) else {
            return err(format!("Unsupported key: {key}."));
        };
        let events = [key_input(vk, 0, KEYBD_EVENT_FLAGS(0)), key_input(vk, 0, KEYEVENTF_KEYUP)];
        if let Err(error) = send(&events) {
            return err(error);
        }
        return json!({ "success": true, "mode": "key", "key": key });
    }

    let hotkey: Vec<String> = args
        .get("hotkey")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    if hotkey.len() > 1 {
        let mut resolved: Vec<(&str, VIRTUAL_KEY)> = Vec::new();
        let mut unsupported: Vec<String> = Vec::new();
        for name in &hotkey {
            match resolve_key(name) {
                Some(vk) => resolved.push((name.as_str(), vk)),
                None => unsupported.push(name.clone()),
            }
        }
        if !unsupported.is_empty() {
            return err(format!(
                "Hotkey contains unsupported key name(s): {}.",
                unsupported.join(", ")
            ));
        }

        let (main_name, main_vk) = resolved[resolved.len() - 1];
        let modifiers = &resolved[..resolved.len() - 1];
        let mut events = Vec::with_capacity(modifiers.len() * 2 + 2);
        for (_, vk) in modifiers {
            events.push(key_input(*vk, 0, KEYBD_EVENT_FLAGS(0)));
        }
        events.push(key_input(main_vk, 0, KEYBD_EVENT_FLAGS(0)));
        events.push(key_input(main_vk, 0, KEYEVENTF_KEYUP));
        // 修饰键逆序抬起：正序抬会让 Shift+A 变成「A 还是按着 Shift 的 A」在个别
        // 应用里被记成另一个组合。
        for (_, vk) in modifiers.iter().rev() {
            events.push(key_input(*vk, 0, KEYEVENTF_KEYUP));
        }
        let _ = main_name;
        if let Err(error) = send(&events) {
            return err(error);
        }
        return json!({ "success": true, "mode": "hotkey", "hotkey": hotkey });
    }

    err("Desktop input requires text, key, or hotkey.")
}

/// 文本 → Unicode 键盘事件。
///
/// `KEYEVENTF_UNICODE` 绕过键盘布局直接送 UTF-16 码元，中文、emoji（代理对）都能过 ——
/// 这也是 robotjs `typeString` 在 Windows 上的做法。
pub(super) fn unicode_events(text: &str) -> Vec<INPUT> {
    let mut events = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        events.push(key_input(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE));
        events.push(key_input(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }
    events
}

/// 合成一个组合键（如 `["Ctrl", "V"]`），供壳内部使用（T-333 的剪贴板回填）。
///
/// 与 `type_text` 的 `hotkey` 分支同一套事件顺序：修饰键按下 → 主键按下 →
/// 主键抬起 → 修饰键**逆序**抬起。逆序抬起的原因见 `type_text` 里的注释。
///
/// 返回 `Result` 而不是静默忽略：调用方需要知道「到底发出去了没有」。
/// 剪贴板回填那一侧只关心剪贴板本身写没写成，所以它会忽略返回值，
/// 但接口不该让调用方以为一定成功了。
pub fn send_hotkey(keys: &[&str]) -> Result<(), String> {
    if keys.is_empty() {
        return Err("Hotkey requires at least one key.".to_string());
    }
    let mut resolved: Vec<VIRTUAL_KEY> = Vec::with_capacity(keys.len());
    for name in keys {
        let Some(vk) = resolve_key(name) else {
            return Err(format!("Unsupported key: {name}."));
        };
        resolved.push(vk);
    }

    let main_vk = resolved[resolved.len() - 1];
    let modifiers = &resolved[..resolved.len() - 1];
    let mut events = Vec::with_capacity(modifiers.len() * 2 + 2);
    for vk in modifiers {
        events.push(key_input(*vk, 0, KEYBD_EVENT_FLAGS(0)));
    }
    events.push(key_input(main_vk, 0, KEYBD_EVENT_FLAGS(0)));
    events.push(key_input(main_vk, 0, KEYEVENTF_KEYUP));
    for vk in modifiers.iter().rev() {
        events.push(key_input(*vk, 0, KEYEVENTF_KEYUP));
    }
    send(&events)
}

/// `desktop:input:scroll`。
pub fn scroll(args: &JsonValue) -> JsonValue {
    let anchor_x = get_number(args, "x");
    let anchor_y = get_number(args, "y");
    let scroll_x = get_number(args, "scrollX").unwrap_or(0.0);
    let scroll_y = get_number(args, "scrollY").unwrap_or(0.0);

    if !scroll_x.is_finite() || !scroll_y.is_finite() {
        return err("Invalid scroll delta.");
    }

    let mut resolved_x: Option<f64> = None;
    let mut resolved_y: Option<f64> = None;
    let mut relative = false;

    if anchor_x.is_some() || anchor_y.is_some() {
        let (Some(x), Some(y)) = (anchor_x, anchor_y) else {
            return err("Invalid scroll anchor coordinates.");
        };
        let (rx, ry, is_relative) = match resolve_coordinate_pair(x, y, last_frame()) {
            Ok(point) => point,
            Err(error) => return err(error),
        };
        if let Err(error) = capture::inside_desktop(rx, ry) {
            return err(error);
        }
        if let Err(error) = move_to(rx, ry) {
            return err(error);
        }
        resolved_x = Some(rx);
        resolved_y = Some(ry);
        relative = is_relative;
    }

    let mut events = Vec::new();
    if scroll_y != 0.0 {
        events.push(mouse_input(0, 0, MOUSEEVENTF_WHEEL, wheel_data(scroll_y)));
    }
    if scroll_x != 0.0 {
        events.push(mouse_input(0, 0, MOUSEEVENTF_HWHEEL, wheel_data(scroll_x)));
    }
    if let Err(error) = send(&events) {
        return err(error);
    }

    json!({
        "success": true,
        "x": resolved_x,
        "y": resolved_y,
        "scrollX": scroll_x,
        "scrollY": scroll_y,
        "relative": relative,
    })
}

/// 格数 → 滚轮增量。正数朝上/朝右，与 robotjs 一致。
pub(super) fn wheel_data(amount: f64) -> u32 {
    let delta = (amount * WHEEL_DELTA as f64).round() as i32;
    delta as u32
}

/// 键名 → 虚拟键码。接受 `desktop-control.ts` 的 `KEY_MAP` 键名（`ArrowUp`）、
/// 小写形式（`arrowup` / `up`）和单字符字母数字。
pub(super) fn resolve_key(name: &str) -> Option<VIRTUAL_KEY> {
    let normalized = name.trim().to_lowercase();
    let named = match normalized.as_str() {
        "enter" | "return" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "escape" | "esc" => Some(VK_ESCAPE),
        "backspace" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "arrowup" | "up" => Some(VK_UP),
        "arrowdown" | "down" => Some(VK_DOWN),
        "arrowleft" | "left" => Some(VK_LEFT),
        "arrowright" | "right" => Some(VK_RIGHT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" => Some(VK_PRIOR),
        "pagedown" => Some(VK_NEXT),
        "space" => Some(VK_SPACE),
        "control" | "ctrl" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" => Some(VK_MENU),
        "meta" | "command" | "cmd" | "win" => Some(VK_LWIN),
        _ => None,
    };
    if named.is_some() {
        return named;
    }

    // F1~F12：虚拟键码连续，`VK_F1 = 0x70`。
    if let Some(rest) = normalized.strip_prefix('f') {
        if let Ok(number) = rest.parse::<u16>() {
            if (1..=12).contains(&number) {
                return Some(VIRTUAL_KEY(VK_F1.0 + number - 1));
            }
        }
    }

    // 单字符字母数字：虚拟键码就是大写 ASCII。
    let mut chars = name.trim().chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        if c.is_ascii_alphanumeric() {
            return Some(VIRTUAL_KEY(c.to_ascii_uppercase() as u16));
        }
    }

    None
}
