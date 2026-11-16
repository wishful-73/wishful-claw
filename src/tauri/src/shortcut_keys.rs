//! 加速键串 ↔ 虚拟键码（T-308 / T-330）。
//!
//! ## 为什么单独一个模块
//!
//! 这一半是**纯函数**：没有钩子、没有线程、没有全局状态，只做字符串与整数之间的
//! 双向翻译（`parse` 把 `"Ctrl+Shift+V"` 解成键码，`key_name` / `build_accelerator`
//! 把按键拼回字符串）。另一半 `shortcut_hook.rs` 是 Win32 钩子运行时。
//!
//! 拆开的理由不是行数好看：钩子那半边**只能在真机上验**（要真的按键），而翻译这半边
//! 可以单测。混在一个文件里时，改动 `key_code` 一张表要连带重读几百行 `unsafe`。
//!
//! ## 三个「必须一起改」的约定
//!
//! 1. `key_code`（名字→码）与 `key_name`（码→名字）互为逆向，增删键名要成对改，
//!    否则录制出来的串解析不回去 —— 表现是「录上了，按了没反应」。
//! 2. `build_accelerator` 的拼接顺序必须与 `parse` 的消费顺序一致。同一组合换个
//!    顺序就是另一个串，配置比对会认为没变。
//! 3. `is_modifier` 只认纯修饰键。录制时单独按下它不算完成，与渲染层 `toAccelerator`
//!    保持一致。

/// Windows 虚拟键码（`VK_*`）。
pub const VK_SHIFT: i32 = 0x10;
pub const VK_CONTROL: i32 = 0x11;
pub const VK_MENU: i32 = 0x12;
pub const VK_LWIN: i32 = 0x5B;
pub const VK_RWIN: i32 = 0x5C;

/// 一个待匹配的键位。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotkeySpec {
    /// 动作 id（`clipboard` / `main-window` / `launcher`），命中后原样投出去。
    pub id: &'static str,
    /// 主键的虚拟键码。
    pub vk: u32,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub win: bool,
}

/// 解析 `"Ctrl+Shift+V"` / `"Alt+Space"` 这类加速键串。
///
/// 解析失败返回 `None`，由调用方记日志 —— 这里不打印，因为本函数可能在
/// 钩子线程被间接调用（虽然实际只在配置阶段调用）。
pub fn parse(id: &'static str, accelerator: &str) -> Option<HotkeySpec> {
    let mut spec = HotkeySpec {
        id,
        vk: 0,
        ctrl: false,
        alt: false,
        shift: false,
        win: false,
    };
    for raw in accelerator.split('+') {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "commandorcontrol" => spec.ctrl = true,
            "alt" | "option" => spec.alt = true,
            "shift" => spec.shift = true,
            "super" | "meta" | "command" | "win" => spec.win = true,
            _ => spec.vk = key_code(part)?,
        }
    }
    if spec.vk == 0 {
        return None;
    }
    Some(spec)
}

/// 键名 → 虚拟键码。只覆盖加速键串里会出现的写法，不做通用键码表。
fn key_code(key: &str) -> Option<u32> {
    if key.len() == 1 {
        let ch = key.chars().next()?;
        // 字母与数字：ASCII 大写即 VK 值（`A`=0x41，`0`=0x30）。
        if ch.is_ascii_alphanumeric() {
            return Some(ch.to_ascii_uppercase() as u32);
        }
    }
    let upper = key.to_ascii_uppercase();
    let code = match upper.as_str() {
        "SPACE" => 0x20,
        "RETURN" | "ENTER" => 0x0D,
        "ESCAPE" | "ESC" => 0x1B,
        "TAB" => 0x09,
        "BACKSPACE" => 0x08,
        "DELETE" | "DEL" => 0x2E,
        "INSERT" | "INS" => 0x2D,
        "HOME" => 0x24,
        "END" => 0x23,
        "PAGEUP" => 0x21,
        "PAGEDOWN" => 0x22,
        "UP" => 0x26,
        "DOWN" => 0x28,
        "LEFT" => 0x25,
        "RIGHT" => 0x27,
        _ => {
            // F1..F24
            let rest = upper.strip_prefix('F')?;
            let n: u32 = rest.parse().ok()?;
            if (1..=24).contains(&n) {
                0x6F + n
            } else {
                return None;
            }
        }
    };
    Some(code)
}

/// 键码 → 加速键串里的名字（T-330 录制用）。与 `key_code` 互为逆向，两边增删要一起改。
pub fn key_name(vk: u32) -> String {
    const NAMED: &[(u32, &str)] = &[
        (0x20, "Space"),
        (0x0D, "Return"),
        (0x1B, "Escape"),
        (0x09, "Tab"),
        (0x08, "Backspace"),
        (0x2E, "Delete"),
        (0x2D, "Insert"),
        (0x24, "Home"),
        (0x23, "End"),
        (0x21, "PageUp"),
        (0x22, "PageDown"),
        (0x26, "Up"),
        (0x28, "Down"),
        (0x25, "Left"),
        (0x27, "Right"),
    ];
    for (code, name) in NAMED {
        if *code == vk {
            return (*name).to_string();
        }
    }
    // F1..F24 = 0x70..0x87
    if (0x70..=0x87).contains(&vk) {
        return format!("F{}", vk - 0x6F);
    }
    if (0x30..=0x39).contains(&vk) {
        return ((vk as u8) as char).to_string();
    }
    if (0x41..=0x5A).contains(&vk) {
        return ((vk as u8) as char).to_string();
    }
    // 其它键（小键盘、标点等）不收录：录回去会拼出 `key_code` 解不了的串。
    format!("vk{vk}")
}

/// 捕获模式专用：把当前按下的修饰键和主键拼成加速键串。
///
/// 顺序与 `parse` 的消费顺序（Ctrl→Super→Alt→Shift）一致，避免同一个组合
/// 因为顺序差异被当成两个不同键位。
pub fn build_accelerator(ctrl: bool, alt: bool, shift: bool, win: bool, main: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if ctrl {
        parts.push("Ctrl");
    }
    if win {
        parts.push("Super");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    parts.push(main);
    parts.join("+")
}

/// 是否为纯修饰键。捕获时单独按下它不算完成（与渲染层 `toAccelerator` 一致）。
pub fn is_modifier(vk: u32) -> bool {
    matches!(vk as i32, VK_SHIFT | VK_CONTROL | VK_MENU | VK_LWIN | VK_RWIN)
}
