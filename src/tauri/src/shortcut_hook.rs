//! 低级键盘钩子（T-308）。
//!
//! ## 为什么不能用 `RegisterHotKey`
//!
//! `Alt+Space` 是 Windows **窗口系统菜单**的硬编码快捷键：先按下 `Alt`，再按
//! `Space`，前台窗口的 `DefWindowProc` 会把它解释成 `SC_KEYMENU` 并弹出菜单。
//!
//! `RegisterHotKey` 的判定发生在**消息投递之后** —— 等它有机会判，系统菜单
//! 已经弹出来了。所以热键要么不触发，要么触发时菜单已经在屏幕上。
//!
//! 更糟的是注册本身会**成功**：`shortcuts.rs` 的 `register_toggle` 返回 `true`，
//! 界面显示「已注册」，但按下去没反应。这个状态位是骗人的。
//!
//! ## 为什么钩子能赢
//!
//! `WH_KEYBOARD_LL` 是**最底层**的钩子，按键在进入系统消息队列之前就经过它。
//! 在这里 `return LRESULT(1)` 吃掉，`DefWindowProc` 根本没机会看到这个组合。
//!
//! ## 主仓的做法与本仓的区别
//!
//! 主仓是 Electron，主进程挂不了 Win32 钩子，只能另起一个 PowerShell 进程编 C#
//! （`priority-hotkey-bridge-script.ts`），再用 stdin/stdout 传 JSON。本仓是 Rust
//! 常驻壳，**进程内直接挂**，少一个进程、少一套协议、少一处退出照料。
//!
//! ## 三个必须照抄的坑
//!
//! 1. **过滤 `LLKHF_INJECTED`** —— 我们自己也用 `SendInput` 合成修饰键 KEYUP。
//!    不过滤的话，合成的事件会回流进钩子，形成无限递归（轻则卡死键位，重则卡死输入）。
//! 2. **合成修饰键的 KEYUP，并把真实 UP 吞掉** —— 匹配到完整组合时，`Alt` 的
//!    DOWN **已经漏给应用了**（钩子只能吞掉当前这一个键）。不补这一下，Chrome
//!    这类应用会停在「菜单模式」，焦点跑到菜单按钮上。
//! 3. **钩子线程必须有消息循环** —— 没有 `GetMessageW` 循环，`SetWindowsHookExW`
//!    装上也不会回调。这是最容易漏的一条：代码跑通了、没报错、就是不触发。
//!
//! ## 回调里绝不能调 Tauri
//!
//! 钩子回调运行在**钩子线程**，不是 Tauri 主线程。在里面直接操作窗口会阻塞
//! 整个系统的按键输入（钩子超时会被系统静默摘掉，表现为「用着用着快捷键没了」）。
//! 所以回调里只做两件事：整数比较、往 channel 里塞一个 id。动作由主线程执行。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use std::time::Duration;

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_KEYUP, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx,
    KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, LLKHF_INJECTED, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP,
    WM_QUIT, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

/// Windows 虚拟键码（`VK_*`）。
const VK_SHIFT: i32 = 0x10;
const VK_CONTROL: i32 = 0x11;
const VK_MENU: i32 = 0x12;
const VK_LWIN: i32 = 0x5B;
const VK_RWIN: i32 = 0x5C;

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

/// 钩子全局状态。只有一个线程读写，用 `Mutex` 足够，不必上原子。
struct State {
    hotkeys: Vec<HotkeySpec>,
    /// 已被我们吞掉、等真实 UP 到来时要一并吞掉的键码。
    suppressed: Vec<u32>,
    /// 我们合成过 KEYUP 的修饰键。真实 UP 到来时吞掉，避免应用看到第二次按下。
    released_mods: Vec<u32>,
    /// 动作出口。命中时只往里塞 id，由主线程执行。
    sink: Option<Sender<&'static str>>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// 钩子是否装上了。`false` 时调用方应回退到 `RegisterHotKey`。
static HOOK_READY: AtomicBool = AtomicBool::new(false);
/// 钩子线程 id，用于退出时投递 `WM_QUIT`。
static HOOK_THREAD: Mutex<Option<u32>> = Mutex::new(None);

/// 装钩子。返回 `true` 表示装上、可以接管键位。
///
/// `sink` 收到的是动作 id，**在主线程被调用**（见模块头最后一段）。
pub fn install(sink: Sender<&'static str>) -> bool {
    {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(State {
            hotkeys: Vec::new(),
            suppressed: Vec::new(),
            released_mods: Vec::new(),
            sink: Some(sink),
        });
    }

    let (ready_tx, ready_rx) = channel::<bool>();
    std::thread::Builder::new()
        .name("shortcut-hook".into())
        .spawn(move || hook_thread(ready_tx))
        .ok();

    // 最多等 5 秒。装不上就回退，不能把启动卡死。
    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(ok) => ok,
        Err(_) => false,
    }
}

/// 钩子线程：装钩子 → 报就绪 → 跑消息循环。
fn hook_thread(ready_tx: Sender<bool>) {
    let thread_id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
    {
        let mut guard = HOOK_THREAD.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(thread_id);
    }

    // 模块句柄传 None：`WH_KEYBOARD_LL` 的文档明确说 dwMod 可以是 NULL。
    let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), None, 0) };
    let Ok(hook) = hook else {
        crate::log::log_from("shortcut", "低级键盘钩子安装失败，将回退到 RegisterHotKey");
        let _ = ready_tx.send(false);
        return;
    };

    HOOK_READY.store(true, Ordering::Release);
    let _ = ready_tx.send(true);

    // ⚠️ 这个循环不能省：没有它，钩子装上也不会被调用。
    let mut message = MSG::default();
    loop {
        // GetMessageW 返回 0 = WM_QUIT；-1 = 错误。两者都退出。
        let result = unsafe { GetMessageW(&mut message, None, 0, 0) };
        if result.0 <= 0 {
            break;
        }
    }

    unsafe {
        let _ = UnhookWindowsHookEx(hook);
    }
    HOOK_READY.store(false, Ordering::Release);
}

/// 钩子回调。
///
/// **这里是全局按键的关键路径**：只做整数比较，不分配堆、不打日志、不碰 Tauri。
unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // 小于 0 必须原样传下去，文档要求。
    if code < 0 {
        return CallNextHookEx(None, code, wparam, lparam);
    }

    let data = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
    let flags = data.flags;

    // 坑 1：我们自己 SendInput 出去的事件不能再进逻辑，否则死循环。
    if flags.contains(LLKHF_INJECTED) {
        return CallNextHookEx(None, code, wparam, lparam);
    }

    let event = wparam.0 as u32;
    let is_down = event == WM_KEYDOWN || event == WM_SYSKEYDOWN;
    let is_up = event == WM_KEYUP || event == WM_SYSKEYUP;
    let vk = data.vkCode;

    let mut guard = match STATE.try_lock() {
        Ok(g) => g,
        // 拿不到锁（另一线程正在改配置）就放行，绝不阻塞按键。
        Err(_) => return CallNextHookEx(None, code, wparam, lparam),
    };
    let Some(state) = guard.as_mut() else {
        return CallNextHookEx(None, code, wparam, lparam);
    };

    if is_up {
        // 坑 2 的后半段：我们合成过 KEYUP 的修饰键，真实 UP 到来时吞掉。
        if let Some(pos) = state.released_mods.iter().position(|&k| k == vk) {
            state.released_mods.remove(pos);
            return LRESULT(1);
        }
        if let Some(pos) = state.suppressed.iter().position(|&k| k == vk) {
            state.suppressed.remove(pos);
            return LRESULT(1);
        }
        return CallNextHookEx(None, code, wparam, lparam);
    }
    if !is_down {
        return CallNextHookEx(None, code, wparam, lparam);
    }
    // 已经吞过按下、正在等 UP 的键，重复的 DOWN（自动重复）也吞掉。
    if state.suppressed.contains(&vk) {
        return LRESULT(1);
    }

    let ctrl = is_pressed(VK_CONTROL);
    let alt = flags.contains(LLKHF_ALTDOWN) || is_pressed(VK_MENU);
    let shift = is_pressed(VK_SHIFT);
    let win = is_pressed(VK_LWIN) || is_pressed(VK_RWIN);

    let hit = state
        .hotkeys
        .iter()
        .find(|spec| {
            spec.vk == vk && spec.ctrl == ctrl && spec.alt == alt && spec.shift == shift && spec.win == win
        })
        .map(|spec| spec.id);

    let Some(id) = hit else {
        return CallNextHookEx(None, code, wparam, lparam);
    };

    state.suppressed.push(vk);

    // 坑 2：修饰键的 DOWN 早已漏给应用，这里补一个合成的 UP，并记下来等真实 UP 吞掉。
    // 不补的话，Alt+Space 会把前台应用留在「菜单模式」（Chrome 焦点跑菜单按钮上）。
    state.released_mods.clear();
    if ctrl && is_pressed(VK_CONTROL) {
        send_key(VK_CONTROL as u16, KEYEVENTF_KEYUP);
        state.released_mods.push(VK_CONTROL as u32);
    }
    if shift && is_pressed(VK_SHIFT) {
        send_key(VK_SHIFT as u16, KEYEVENTF_KEYUP);
        state.released_mods.push(VK_SHIFT as u32);
    }
    if alt && is_pressed(VK_MENU) {
        send_key(VK_MENU as u16, KEYEVENTF_KEYUP);
        state.released_mods.push(VK_MENU as u32);
    }

    // 动作只投递 id，执行交给主线程（模块头最后一段）。
    if let Some(sink) = state.sink.as_ref() {
        let _ = sink.send(id);
    }

    // 吃掉：系统永远看不到这个按键，`SC_KEYMENU` 也就无从产生。
    LRESULT(1)
}

/// 更新键位表。配置改动后调用，**不需要重装钩子**。
pub fn set_hotkeys(specs: Vec<HotkeySpec>) -> bool {
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let Some(state) = guard.as_mut() else {
        return false;
    };
    state.hotkeys = specs;
    state.suppressed.clear();
    state.released_mods.clear();
    true
}

/// 停钩子。进程退出时调用，非必需（进程结束系统会收），但显式清理更好排查。
pub fn uninstall() {
    let thread_id = {
        let guard = HOOK_THREAD.lock().unwrap_or_else(|e| e.into_inner());
        *guard
    };
    if let Some(id) = thread_id {
        unsafe {
            let _ = PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

fn is_pressed(vk: i32) -> bool {
    unsafe { (GetAsyncKeyState(vk) & 0x8000u16 as i16) != 0 }
}

fn send_key(vk: u16, flags: KEYBD_EVENT_FLAGS) {
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
    }
}
