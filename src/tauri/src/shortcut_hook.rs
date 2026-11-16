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
    /// T-330：设置页录入快捷键时置 `true`。此模式下**不匹配热键表**，
    /// 而是把按下的组合拼成加速键串，经 `capture_sink` 送回渲染层，并吞掉按键。
    ///
    /// 为什么必须在钩子里做：`Alt+Space` 在进系统消息队列前就被 `DefWindowProc`
    /// 解释成 `SC_KEYMENU`，WebView2 页面根本收不到这次 keydown —— 渲染层
    /// 再怎么写都等不到事件。只有最底层的钩子看得见它。
    capture: bool,
    /// 捕获出口：`(accelerator, is_cancel)`。`is_cancel` 为真表示用户按了 Esc。
    capture_sink: Option<Sender<(String, bool)>>,
}

/// T-330：捕获模式里已按下、还没松开的键（按加速键串顺序记名字，如 `Ctrl`、`Space`）。
/// 单独放 `STATE` 外面，因为 `hook_proc` 里 `STATE` 的锁要尽快放掉，
/// 而这份记录在同一个回调里还要连续读写。
static CAPTURING_KEYS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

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
            capture: false,
            capture_sink: None,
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
        // T-330：捕获模式下松键只从累积集合里划掉，不吞。
        if state.capture {
            drop(guard);
            let mut keys = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
            keys.retain(|k| *k != vk);
            return CallNextHookEx(None, code, wparam, lparam);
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

    // —— T-330：设置页录入中 ——
    // 不匹配热键表，把组合拼成加速键串送回渲染层，无论如何都吞掉按键，
    // 否则 Alt+Space 依旧会弹出系统菜单（这就是录入不了它的原因）。
    if state.capture {
        let ctrl = is_pressed(VK_CONTROL);
        let alt = flags.contains(LLKHF_ALTDOWN) || is_pressed(VK_MENU);
        let shift = is_pressed(VK_SHIFT);
        let win = is_pressed(VK_LWIN) || is_pressed(VK_RWIN);

        // 纯修饰键：只记下，不当作完成，等真正的主键。
        if is_modifier(vk) {
            drop(guard);
            let mut keys = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
            if !keys.contains(&vk) {
                keys.push(vk);
            }
            return LRESULT(1);
        }

        let name = key_name(vk);

        // T-330 第二版：修饰键**只能信 `CAPTURING_KEYS`，不能信 `is_pressed`**。
        //
        // 原来的写法用 `is_pressed(VK_MENU)` 现查 `GetAsyncKeyState`，结果老
        // 大实测只能录到 `Space`，`Alt` 丢了。原因：捕获模式下修饰键的 DOWN
        // 已经被我们 `return LRESULT(1)` 吞掉，**系统层面它从未处于按下状态**，
        // `GetAsyncKeyState` 自然是 0。`LLKHF_ALTDOWN` 也不可靠 —— 它靠的是
        // 内核看到过这次 DOWN，而 DOWN 没进内核。
        //
        // 唯一知道「用户按过 Alt」的地方，就是 L313-322 那个累积集合。
        let held = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
        let hold_alt = held.contains(&(VK_MENU as u32));
        let hold_ctrl = held.contains(&(VK_CONTROL as u32));
        let hold_shift = held.contains(&(VK_SHIFT as u32));
        let hold_win = held.contains(&(VK_LWIN as u32)) || held.contains(&(VK_RWIN as u32));
        drop(held);

        let accelerator = build_accelerator(
            ctrl || hold_ctrl,
            alt || hold_alt,
            shift || hold_shift,
            win || hold_win,
            &name,
        );
        state.capture = false;
        state.suppressed.push(vk);
        state.released_mods.clear();
        let is_escape = vk == 0x1B;
        if let Some(sink) = state.capture_sink.as_ref() {
            // 修饰键的 DOWN 已经漏给应用了，收尾要补合成 UP（同坑 2）。
            let _ = sink.send((accelerator, is_escape));
        }
        drop(guard);
        CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner()).clear();
        release_modifiers(ctrl, shift, alt);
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

/// 键码 → 加速键串里的名字（T-330 录制用）。与 `key_code` 互为逆向，两边增删要一起改。
fn key_name(vk: u32) -> String {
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
fn build_accelerator(ctrl: bool, alt: bool, shift: bool, win: bool, main: &str) -> String {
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
fn is_modifier(vk: u32) -> bool {
    matches!(vk as i32, VK_SHIFT | VK_CONTROL | VK_MENU | VK_LWIN | VK_RWIN)
}

/// T-330：进入捕获模式。
///
/// 进入前要求钩子已装上；没装返回 `false`，调用方应提示录不了，
/// 而不是默默无反应。
///
/// `sink` 收到 `(accelerator, is_cancel)`；`is_cancel` 为真表示用户按了 Esc。
pub fn start_capture(sink: Sender<(String, bool)>) -> bool {
    if !HOOK_READY.load(Ordering::Acquire) {
        return false;
    }
    // T-330 追加：进入捕获前先把可能已经漏出去的 `Alt` 收拾掉。
    //
    // 渲染层点击「录入」到本函数执行之间隔着一次 IPC 往返 + 线程 spawn，
    // 用户的手往往已经到了 `Alt` 上 —— 那次 DOWN 发生时 `capture` 还是
    // `false`，被放行给系统，`DefWindowProc` 据此进入窗口菜单模式。
    // 之后按 `Space` 即便被我们吞掉，系统也已经「在等菜单键」，菜单照弹，
    // 而录制框因为 `Space` 被吞同样收不到 —— 现象正是「弹菜单 + 录不上」。
    //
    // 这里补一发合成 KEYUP 把菜单模式掐掉。`SendInput` 带上
    // `LLKHF_INJECTED`，钩子自己会过滤，不会触发递归。
    if is_pressed(VK_MENU) {
        send_key(VK_MENU as u16, KEYEVENTF_KEYUP);
    }
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let Some(state) = guard.as_mut() else {
        return false;
    };
    state.capture = true;
    state.capture_sink = Some(sink);
    // 上一轮遗留的修饰键状态清掉，避免把这轮的主键拼上过期的修饰符。
    state.suppressed.clear();
    state.released_mods.clear();
    drop(guard);
    CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner()).clear();
    true
}

/// T-330：退出捕获模式（用户点取消、组件卸载）。重复调用无害。
pub fn stop_capture() {
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(state) = guard.as_mut() {
        state.capture = false;
        state.capture_sink = None;
    }
    CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner()).clear();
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

/// T-330：捕获收尾时把还按着的修饰键补一发合成 KEYUP。
///
/// 为什么必须补：修饰键的 DOWN 在捕获模式下被吞掉，真实 UP 到来前系统侧的
/// 修饰键状态没变。直接返回会让应用停在「修饰键按下中」，下一个字母变成快捷键。
/// `Alt` 更要命——它的 DOWN 若曾漏给系统，不补 UP 窗口菜单模式就一直在。
fn release_modifiers(ctrl: bool, shift: bool, alt: bool) {
    if ctrl && is_pressed(VK_CONTROL) {
        send_key(VK_CONTROL as u16, KEYEVENTF_KEYUP);
    }
    if shift && is_pressed(VK_SHIFT) {
        send_key(VK_SHIFT as u16, KEYEVENTF_KEYUP);
    }
    if alt && is_pressed(VK_MENU) {
        send_key(VK_MENU as u16, KEYEVENTF_KEYUP);
    }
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
