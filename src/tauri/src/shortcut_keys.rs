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
//! 1. `key_code`（名字→码）与 `key_name`（码→名字）互为逆向，增删键名要成对改
//!    （标点键共用 `PUNCTUATION` 一张表），否则录制出来的串解析不回去 —— 表现是
//!    「录上了，按了没反应」。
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

/// 左 / 右键版的修饰键码。`WH_KEYBOARD_LL` 的 `vkCode` 报的是**这几个**，
/// 不是上面那三个通用码（T-338 真机失败的真因）。
pub const VK_LSHIFT: i32 = 0xA0;
pub const VK_RSHIFT: i32 = 0xA1;
pub const VK_LCONTROL: i32 = 0xA2;
pub const VK_RCONTROL: i32 = 0xA3;
pub const VK_LMENU: i32 = 0xA4;
pub const VK_RMENU: i32 = 0xA5;

/// 把左右键版的修饰键码折成通用码，其它键原样返回。
///
/// 为什么必须有这一步：钩子看到的是 `0xA4`（左 Alt），而拼串那侧比对的是
/// `VK_MENU`（`0x12`）。不折一下，`is_modifier(0xA4)` 会判成「不是修饰键」——
/// 按下 Alt 当场被当成主键收尾，录出 `vk164`，捕获模式也随之关掉，
/// 后面那下 Space 就只剩页面级兜底能看见，录出来自然只有 `Space`。
pub fn normalize_modifier(vk: u32) -> u32 {
    match vk as i32 {
        VK_LSHIFT | VK_RSHIFT => VK_SHIFT as u32,
        VK_LCONTROL | VK_RCONTROL => VK_CONTROL as u32,
        VK_LMENU | VK_RMENU => VK_MENU as u32,
        _ => vk,
    }
}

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

/// 标点 / 符号主键词表（VK ↔ 加速键串里的名字）。
///
/// 名字取 `keyboard-types` 的 `Code`、`global-hotkey` 的 `parse_key` 与钩子车道
/// `parse` 都认的写法，保证钩子与 `Shortcut::from_str` 回退车道吃同一串都能解析。
/// 刻意不收录 `+` 作为名字 —— `parse` 按 `+` 拆串，名字里带 `+` 会被拆坏。
const PUNCTUATION: &[(u32, &str)] = &[
    (0xC0, "Backquote"),    // ` ~
    (0xBD, "Minus"),        // - _
    (0xBB, "Equal"),        // = +
    (0xDB, "BracketLeft"),  // [ {
    (0xDD, "BracketRight"), // ] }
    (0xDC, "Backslash"),    // \ |
    (0xBA, "Semicolon"),    // ; :
    (0xDE, "Quote"),        // ' "
    (0xBC, "Comma"),        // , <
    (0xBE, "Period"),       // . >
    (0xBF, "Slash"),        // / ?
];

/// 旧版本渲染层兜底录制把符号主键存成了裸字符（如 `Ctrl+\``、`Ctrl+-`）。
/// T-678 起存盘改成规范名，这里仍认裸符号，历史配置升级后无需重录即可生效。
fn symbol_key_code(ch: char) -> Option<u32> {
    Some(match ch {
        '`' | '~' => 0xC0,
        '-' | '_' => 0xBD,
        '=' | '+' => 0xBB,
        '[' | '{' => 0xDB,
        ']' | '}' => 0xDD,
        '\\' | '|' => 0xDC,
        ';' | ':' => 0xBA,
        '\'' | '"' => 0xDE,
        ',' | '<' => 0xBC,
        '.' | '>' => 0xBE,
        '/' | '?' => 0xBF,
        _ => return None,
    })
}

/// 键名 → 虚拟键码。只覆盖加速键串里会出现的写法，不做通用键码表。
///
/// 另外认 `key_name` 对未收录键（小键盘等）兜底产出的 `vkNNN`，保证两者严格互逆。
fn key_code(key: &str) -> Option<u32> {
    if key.len() == 1 {
        let ch = key.chars().next()?;
        // 字母与数字：ASCII 大写即 VK 值（`A`=0x41，`0`=0x30）。
        if ch.is_ascii_alphanumeric() {
            return Some(ch.to_ascii_uppercase() as u32);
        }
        if let Some(vk) = symbol_key_code(ch) {
            return Some(vk);
        }
    }
    if let Some((code, _)) = PUNCTUATION.iter().find(|(_, name)| name.eq_ignore_ascii_case(key)) {
        return Some(*code);
    }
    let upper = key.to_ascii_uppercase();
    if let Some(rest) = upper.strip_prefix("VK") {
        let vk = rest.parse::<u32>().ok()?;
        return (1..=0xFE).contains(&vk).then_some(vk);
    }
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
    for (code, name) in PUNCTUATION {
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
    // 其它键（小键盘等）不收录：拼成 `vkNNN`，`key_code` 能反向兜底；
    // 渲染层录制时按 `+vk\d+$` 过滤，不会把这类键当主键存下来。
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
///
/// 认通用码**也**认左右键版：钩子报的是 `0xA0~0xA5` 那一档。
pub fn is_modifier(vk: u32) -> bool {
    matches!(
        normalize_modifier(vk) as i32,
        VK_SHIFT | VK_CONTROL | VK_MENU | VK_LWIN | VK_RWIN
    )
}

/// T-338：进入捕获前就已经按着的修饰键，按固定顺序返回它们的 VK 码。
///
/// 抽成纯函数是因为这段**固定错过两次**：T-330 第一版没记（只看 `is_pressed`，
/// 而捕获模式下修饰键的 DOWN 已被吞、系统侧没按过）；T-330 第二版记了，
/// 但紧接着被 `start_capture` 末尾的 `clear()` 抹掉。
/// 给它一条单测，比再看一遍注释可靠。
pub fn preheld_modifiers(pressed: impl Fn(i32) -> bool) -> Vec<u32> {
    // 每组写「通用码 + 左右键版」：`GetAsyncKeyState` 对左右键版才最可靠，
    // 而累积集合里只存折好的通用码（见 `normalize_modifier`）。
    let groups: [(i32, &[i32]); 5] = [
        (VK_CONTROL, &[VK_CONTROL, VK_LCONTROL, VK_RCONTROL]),
        (VK_SHIFT, &[VK_SHIFT, VK_LSHIFT, VK_RSHIFT]),
        (VK_LWIN, &[VK_LWIN]),
        (VK_RWIN, &[VK_RWIN]),
        (VK_MENU, &[VK_MENU, VK_LMENU, VK_RMENU]),
    ];
    groups
        .into_iter()
        .filter(|(_, probes)| probes.iter().any(|vk| pressed(*vk)))
        .map(|(generic, _)| generic as u32)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preheld_lists_only_pressed_modifiers() {
        // T-338 的真机场景：点「录入」时手已经在 Alt 上，别的都没有
        assert_eq!(preheld_modifiers(|vk| vk == VK_MENU), vec![VK_MENU as u32]);
        assert!(preheld_modifiers(|_| false).is_empty());
    }

    #[test]
    fn preheld_keeps_every_modifier() {
        let held = preheld_modifiers(|_| true);
        assert_eq!(held.len(), 5);
        for vk in [VK_CONTROL, VK_SHIFT, VK_LWIN, VK_RWIN, VK_MENU] {
            assert!(held.contains(&(vk as u32)), "缺了 VK {vk:#x}");
        }
    }

    #[test]
    fn normalize_folds_left_right_modifiers() {
        // 钩子实际报的那一档（T-338 真机失败的真因）
        assert_eq!(normalize_modifier(VK_LMENU as u32), VK_MENU as u32);
        assert_eq!(normalize_modifier(VK_RMENU as u32), VK_MENU as u32);
        assert_eq!(normalize_modifier(VK_LCONTROL as u32), VK_CONTROL as u32);
        assert_eq!(normalize_modifier(VK_RCONTROL as u32), VK_CONTROL as u32);
        assert_eq!(normalize_modifier(VK_LSHIFT as u32), VK_SHIFT as u32);
        assert_eq!(normalize_modifier(VK_RSHIFT as u32), VK_SHIFT as u32);
        // 非修饰键原样返回，别把 `Space` 折成别的
        assert_eq!(normalize_modifier(0x20), 0x20);
        assert_eq!(normalize_modifier(VK_LWIN as u32), VK_LWIN as u32);
    }

    #[test]
    fn left_alt_is_a_modifier() {
        // 不折的话这里会是 false：Alt 被当成主键，当场收尾录出 `vk164`
        assert!(is_modifier(VK_LMENU as u32));
        assert!(is_modifier(VK_RMENU as u32));
        assert!(is_modifier(VK_LCONTROL as u32));
        assert!(!is_modifier(0x20));
    }

    #[test]
    fn preheld_accepts_left_right_keys() {
        // 有的系统上 `GetAsyncKeyState(0x12)` 回 0、只有 `0xA4` 回按下，两边都要认
        let held = preheld_modifiers(|vk| vk == VK_LMENU);
        assert_eq!(held, vec![VK_MENU as u32], "折好的通用码，不是 0xA4");
        let held = preheld_modifiers(|vk| vk == VK_RCONTROL || vk == VK_RSHIFT);
        assert_eq!(held, vec![VK_CONTROL as u32, VK_SHIFT as u32]);
    }

    #[test]
    fn punctuation_names_round_trip() {
        // 每个收录的标点键：名字 ↔ 码双向互逆，且都能被钩子车道 `parse` 解出。
        for &(vk, name) in PUNCTUATION {
            assert_eq!(key_code(name), Some(vk), "{name} 应解出 {vk:#x}");
            assert_eq!(key_name(vk), name, "{vk:#x} 应产出 {name}");
            assert_eq!(key_code(&key_name(vk)), Some(vk), "{name} 互逆失败");
            let spec = parse("clipboard", &format!("Ctrl+{name}")).expect("钩子车道应能解析");
            assert_eq!(spec.vk, vk, "{name}");
            assert!(spec.ctrl && !spec.alt && !spec.shift && !spec.win, "{name}");
        }
    }

    #[test]
    fn parses_backquote_shortcut() {
        let spec = parse("clipboard", "Ctrl+Backquote").expect("Ctrl+Backquote 应能解析");
        assert!(spec.ctrl);
        assert!(!spec.alt && !spec.shift && !spec.win);
        assert_eq!(spec.vk, 0xC0);
    }

    #[test]
    fn legacy_bare_symbol_accelerators_parse() {
        // 旧版本存盘的裸符号（`Ctrl+\``）升级后不重录也要能解析。
        assert_eq!(parse("clipboard", r"Ctrl+`").map(|s| s.vk), Some(0xC0));
        assert_eq!(parse("clipboard", "Ctrl+-").map(|s| s.vk), Some(0xBD));
        assert_eq!(parse("clipboard", "Ctrl+/").map(|s| s.vk), Some(0xBF));
        let shifted = parse("clipboard", "Ctrl+Shift+~").expect("Ctrl+Shift+~ 应能解析");
        assert!(shifted.ctrl && shifted.shift);
        assert_eq!(shifted.vk, 0xC0);
        assert_eq!(key_code("?"), Some(0xBF));
    }

    #[test]
    fn unknown_keys_round_trip_through_vk_name() {
        // 小键盘 * 不在词表里，key_name 仍产出 vkNNN，key_code 必须能反向解出。
        assert_eq!(key_name(0x6A), "vk106");
        assert_eq!(key_code("vk106"), Some(0x6A));
        assert_eq!(key_code("VK106"), Some(0x6A));
        assert_eq!(parse("clipboard", "Ctrl+vk106").map(|s| s.vk), Some(0x6A));
        assert_eq!(key_code("vk0"), None);
    }

    #[cfg(windows)]
    #[test]
    fn fallback_lane_accepts_punctuation_names() {
        // 回退车道 `Shortcut::from_str` 必须也认同一串名字，否则钩子没装上时标点键失效。
        use tauri_plugin_global_shortcut::Shortcut;
        for &(_, name) in PUNCTUATION {
            let raw = format!("Ctrl+{name}");
            assert!(raw.parse::<Shortcut>().is_ok(), "回退车道不认识 {raw}");
        }
        assert!("Ctrl+Backquote".parse::<Shortcut>().is_ok());
    }

    #[test]
    fn preheld_alt_plus_space_builds_alt_space() {
        // 主判据 6 的纯逻辑那一段：Alt 进集合、主键是 Space，拼串不能丢掉 Alt
        let held = preheld_modifiers(|vk| vk == VK_MENU);
        let hold_alt = held.contains(&(VK_MENU as u32));
        assert_eq!(
            build_accelerator(false, hold_alt, false, false, "Space"),
            "Alt+Space"
        );
        // 反证：没记下来时就只能得到 Space —— 这正是 T-338 的现象
        assert_eq!(
            build_accelerator(false, false, false, false, "Space"),
            "Space"
        );
    }
}
