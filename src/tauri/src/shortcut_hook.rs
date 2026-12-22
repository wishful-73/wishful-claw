// 超标待拆分（2026-12-02，行数以实际为准）：按「状态机」与「回调」分家 ——
// `State` / `CAPTURING_KEYS` 及其读写（install/set_hotkeys/start_capture/stop_capture）
// 挪到 `shortcut_state.rs`；`hook_proc` 只留「读状态 → 匹配 → 投递」，
// 门面（parse/is_ready/now_ms/diag_enabled）继续由本文件 re-export。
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
//! ## 旧实现的做法与本仓的区别
//!
//! 旧实现是 Electron，主进程挂不了 Win32 钩子，只能另起一个 PowerShell 进程编 C#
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

// 键位表与解析搬到了 `shortcut_keys`（纯函数，可单测）。这里 re-export，
// 让 `shortcuts.rs` 继续走 `crate::shortcut_hook::parse` 这个门面 —— 调用点不感知拆分。
pub use crate::shortcut_keys::{build_accelerator, is_modifier, key_name, parse, HotkeySpec};
use crate::shortcut_keys::{
    normalize_modifier, preheld_modifiers, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
};

/// T-677：这次快捷键命中需要补发的修饰键 KEYUP。
///
/// 钩子回调里不再直接调 `SendInput`（那是可能阻塞系统输入链的 OS 调用），
/// 只把要补发的修饰键记在命中消息里，由 `shortcut-dispatch` 线程真正发出去。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModifierRelease {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
}

/// 钩子全局状态。只有一个线程读写，用 `Mutex` 足够，不必上原子。
struct State {
    hotkeys: Vec<HotkeySpec>,
    /// 已被我们吞掉、等真实 UP 到来时要一并吞掉的键码。
    suppressed: Vec<u32>,
    /// 我们合成过 KEYUP 的修饰键。真实 UP 到来时吞掉，避免应用看到第二次按下。
    released_mods: Vec<u32>,
    /// 动作出口。命中时只往里塞 id，由主线程执行。
    ///
    /// T-549：第二个元素是**按下时刻**（[`now_ms`] 基准）。主线程执行时拿它判断
    /// 「这次按键是不是在窗口出现之前按的」—— 排队积压的那几次靠它认出来。
    /// T-677：第三个元素是待补发的修饰键 KEYUP，钩子线程不直接调 SendInput。
    sink: Option<Sender<(&'static str, u64, ModifierRelease)>>,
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

/// T-549 诊断开关：`WISHFUL_WORK_SHORTCUT_DIAG=1`。
///
/// 为什么要它：「快捷键按下去到窗口出现」这段以前**一条日志也没有**，
/// 而且钩子会主动跳过 `SendInput` 注入的事件（坑 1），自动化根本按不出真实按键。
///
/// 打开后做两件事，都只影响诊断，不影响生产：
/// 1. 允许**注入的按下**参与匹配（我们合成的 UP 仍过滤，避免坑 1 的死循环）
/// 2. 在钩子命中和主线程执行两处各记一行，能算出「投递到主线程」的延迟
///
/// 与 T-373 的 `WISHFUL_WORK_NO_SHORTCUT_HOOK` 同一类东西：让「平时没法复现」的
/// 时序问题变得可测。默认关闭，不设它一切照旧。
static DIAG: AtomicBool = AtomicBool::new(false);

/// T-373：当前是否在低级键盘钩子车道上。
///
/// 设置页要用它来解释「为什么 `Alt+Space` 按下去弹的是系统菜单」：钩子车道能抢在
/// `DefWindowProc` 之前吞键，回退车道（`RegisterHotKey`）抢不过系统保留键。
/// `install()` 之前恒为 `false` —— 调用方据此给「还没确定」留余地，别把它当结论用。
pub fn is_ready() -> bool {
    HOOK_READY.load(Ordering::Acquire)
}

/// 进程内的单调毫秒。
///
/// 钩子线程打时间戳、主线程比对，**两边必须是同一个基准** —— 所以只有这一份。
/// （`launcher` 的宽限期计时也用它。）
pub fn now_ms() -> u64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// T-549：诊断开关是否打开（见 [`DIAG`]）。`shortcuts.rs` 用它决定要不要记录
/// 「主线程开始执行」—— 与钩子里的命中行配对，才能算出投递延迟。
pub fn diag_enabled() -> bool {
    DIAG.load(Ordering::Relaxed)
}

/// 装钩子。返回 `true` 表示装上、可以接管键位。
///
/// `sink` 收到的是动作 id，**在主线程被调用**（见模块头最后一段）。
pub fn install(sink: Sender<(&'static str, u64, ModifierRelease)>) -> bool {
    let diag = std::env::var("WISHFUL_WORK_SHORTCUT_DIAG").as_deref() == Ok("1");
    DIAG.store(diag, Ordering::Relaxed);
    if diag {
        crate::log::log_from(
            "shortcut",
            "WISHFUL_WORK_SHORTCUT_DIAG=1：允许注入按键、记录钩子命中与主线程执行时间",
        );
    }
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

    let event = wparam.0 as u32;
    let is_down = event == WM_KEYDOWN || event == WM_SYSKEYDOWN;
    let is_up = event == WM_KEYUP || event == WM_SYSKEYUP;

    // 坑 1：我们自己 SendInput 出去的事件不能再进逻辑，否则死循环。
    // T-549：诊断开关下注入事件全部放行 —— UP 分支里没有 SendInput，不会造成
    // 坑 1 的递归；而只放开 DOWN 不放 UP，会让 `suppressed` 永远清不掉，
    // 第二次按同一个键就被当成自动重复吞掉，测出来的现象是假的。
    if flags.contains(LLKHF_INJECTED) && !DIAG.load(Ordering::Relaxed) {
        return CallNextHookEx(None, code, wparam, lparam);
    }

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
        // T-677：`released_mods` 里存的是通用码（`VK_CONTROL` 等），而这里的 `vk`
        // 是左右分键码（`0xA0~0xA5`），直接比永远对不上 —— 交给纯函数折一下再比。
        if take_released_mod(&mut state.released_mods, vk) {
            return LRESULT(1);
        }
        if let Some(pos) = state.suppressed.iter().position(|&k| k == vk) {
            state.suppressed.remove(pos);
            return LRESULT(1);
        }
        // T-330：捕获模式下松键只从累积集合里划掉，不吞。
        // T-338：集合里存的是折好的通用码，而这里到的 `vk` 是左右键版（`0xA4`），
        // 不折一下划不掉，会造成「按过 Alt 就一直算 Alt 按着」。
        if state.capture {
            drop(guard);
            let mut keys = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
            keys.retain(|k| *k != normalize_modifier(vk));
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
        //
        // T-338：`is_modifier` 现在连 `0xA0~0xA5` 那一档也认；存进集合前先折成
        // 通用码，否则下面的 `held.contains(&VK_MENU)` 永远对不上。
        // 上一版没折，导致按 Alt 这一下就被当成主键收了尾：录出 `vk164`、
        // 捕获模式当场关掉，紧接着的 Space 只剩页面级兜底看得见 —— 现象就是
        // 「只录到一个空格」。
        if is_modifier(vk) {
            let mod_vk = normalize_modifier(vk);
            drop(guard);
            let mut keys = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
            if !keys.contains(&mod_vk) {
                keys.push(mod_vk);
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

    // 坑 2：修饰键的 DOWN 早已漏给应用，需要补一个合成的 UP，并记下来等真实 UP 吞掉。
    // 不补的话，Alt+Space 会把前台应用留在「菜单模式」（Chrome 焦点跑菜单按钮上）。
    //
    // T-677：`SendInput` 不在这里（钩子回调）调，避免持着 STATE 锁做可能阻塞的 OS 调用；
    // 只记下要补发哪些修饰键，交给 `shortcut-dispatch` 线程在投递动作时发送。
    // 注意必须按这里的 `is_pressed` 结果无条件补发，不能在派发线程再判一次——
    // 用户可能已经松开真实键，真实 UP 会被 `released_mods` 吞掉，再判一次就漏发合成 UP。
    state.released_mods.clear();
    let mut release = ModifierRelease::default();
    if ctrl && is_pressed(VK_CONTROL) {
        release.ctrl = true;
        state.released_mods.push(VK_CONTROL as u32);
    }
    if shift && is_pressed(VK_SHIFT) {
        release.shift = true;
        state.released_mods.push(VK_SHIFT as u32);
    }
    if alt && is_pressed(VK_MENU) {
        release.alt = true;
        state.released_mods.push(VK_MENU as u32);
    }

    // 动作只投递 id，执行交给主线程（模块头最后一段）。
    if DIAG.load(Ordering::Relaxed) {
        crate::log::log_from("shortcut", &format!("钩子命中 {id}，投递给主线程"));
    }
    if let Some(sink) = state.sink.as_ref() {
        let _ = sink.send((id, now_ms(), release));
    }

    // 吃掉：系统永远看不到这个按键，`SC_KEYMENU` 也就无从产生。
    LRESULT(1)
}

/// T-677：在钩子线程之外补发命中时记下的修饰键 KEYUP。
///
/// 这里**不再检查** `is_pressed`：是否要补发已在钩子回调里按当时状态决定，
/// 此刻真实键可能已松开，再查一次会漏发，导致修饰键卡在按下状态。
pub fn release_hit_modifiers(release: ModifierRelease) {
    if release.ctrl {
        send_key(VK_CONTROL as u16, KEYEVENTF_KEYUP);
    }
    if release.shift {
        send_key(VK_SHIFT as u16, KEYEVENTF_KEYUP);
    }
    if release.alt {
        send_key(VK_MENU as u16, KEYEVENTF_KEYUP);
    }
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
    // 进入捕获前把「用户已经按着的修饰键」**如实记下来**，再按需释放。
    //
    // T-338：上一版只做了「释放」没做「记录」。释放确实让系统退出了菜单模式
    // （有效，保留），但紧接着的 `CAPTURING_KEYS.clear()` 把「用户按过 Alt」
    // 这个事实一起抹掉了，拼串时只能看见主键 —— 现象正是设置页录
    // `Alt+Space` 只得到 `Space`。
    // 两件事必须分开看：释放是给**系统**看的，记录是给**拼串**看的。
    //
    // 只有 `Alt` 需要额外释放：`Ctrl` / `Shift` / `Win` 的 DOWN 漏出去不会
    // 让窗口进菜单模式，多补一发合成 UP 反而改变了它们的原有手感，所以
    // 这三类只记录、不释放。
    let preheld = preheld_modifiers(is_pressed);
    if preheld.contains(&(VK_MENU as u32)) {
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
    let mut keys = CAPTURING_KEYS.lock().unwrap_or_else(|e| e.into_inner());
    keys.clear();
    // 紧接着把刚记下的「进捕获前已按住」补回去。真实 UP 到来时由
    // 钩子的 UP 分支（capture 为真那段）从集合里划掉，不会留半截状态。
    for vk in preheld {
        if !keys.contains(&vk) {
            keys.push(vk);
        }
    }
    drop(keys);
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

/// T-677：真实修饰键 UP 到来时，从已合成过 KEYUP 的集合里匹配并移除。
///
/// 命中组合时存进去的是通用码（`VK_CONTROL` / `VK_SHIFT` / `VK_MENU`），
/// 而 `WH_KEYBOARD_LL` 的 `vkCode` 报的是左右分键码 `0xA0~0xA5`，
/// 必须先 `normalize_modifier` 再比，否则永远对不上。
fn take_released_mod(released_mods: &mut Vec<u32>, up_vk: u32) -> bool {
    let key = normalize_modifier(up_vk);
    if let Some(pos) = released_mods.iter().position(|&k| k == key) {
        released_mods.remove(pos);
        true
    } else {
        false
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

#[cfg(test)]
mod tests {
    use super::take_released_mod;

    #[test]
    fn take_released_mod_matches_side_specific_up_vk() {
        // 命中组合时存的是通用码（0x11 Ctrl / 0x10 Shift / 0x12 Alt），
        // 真实 UP 来的是左右分键码（0xA0~0xA5）。
        let mut released = vec![0x11, 0x10, 0x12];
        assert!(take_released_mod(&mut released, 0xA2)); // 左 Ctrl
        assert_eq!(released, vec![0x10, 0x12]);
        assert!(take_released_mod(&mut released, 0xA1)); // 右 Shift
        assert_eq!(released, vec![0x12]);
        assert!(take_released_mod(&mut released, 0xA5)); // 右 Alt
        assert!(released.is_empty());

        // 没记录过的键不吞，集合保持不变。
        let mut released = vec![0x12];
        assert!(!take_released_mod(&mut released, 0x20)); // 空格
        assert!(!take_released_mod(&mut released, 0xA3)); // 右 Ctrl，未释放过
        assert_eq!(released, vec![0x12]);

        // 通用码本身到来也能匹配（直接合成分支等场景）。
        assert!(take_released_mod(&mut released, 0x12));
        assert!(released.is_empty());
    }
}
