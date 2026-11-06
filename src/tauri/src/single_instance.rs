//! 二次启动唤起已有实例（T-086，2026-11-05）。
//!
//! ## 为什么必须做
//!
//! 兄弟实测反馈：「托盘图标里面没看到，点击窗体的关闭就直接关了」。查下来是
//! **两个独立事实叠在一起**：
//!
//! 1. 托盘图标确实注册成功了（`HKCU\Control Panel\NotifyIconSettings` 里能看到
//!    `wishful-work.exe` 那一项，`IconSnapshot` 有字节），但 **Windows 11 把新
//!    出现的托盘图标默认收进溢出区**（注册表项里没有 `IsPromoted` 就是这个意思）。
//!    任务栏可见区截图里只有微信/网络/音量/电池/时钟。
//! 2. 点 X 走 `install_close_guard` → `prevent_close + hide`，进程还活着，只是窗口
//!    不见了。用户找不到托盘图标，**唯一能想到的动作是再双击一次 exe** —— 而那时
//!    `acquire_instance_lock` 失败，弹一个「数据目录已被另一个壳实例占用」的错误框
//!    然后 `exit(1)`。
//!
//! 两步合起来的观感就是「点了关闭，软件就没了，还打不开」。**根因不在托盘图标，
//! 在二次启动没做交接。** 图标是系统行为，改不了；交接是代码行为，必须补。
//!
//! ## 为什么不引 `tauri-plugin-single-instance`
//!
//! 本机 cargo 缓存里没有它，而本仓要在离线环境下能编。用的是 Windows 现成的
//! **命名事件**（`CreateEventW` / `SetEvent` / `WaitForSingleObject`），二十行 FFI
//! 搞定，且语义正合需求：第二个实例只负责「敲一下门」，不参与任何状态。
//!
//! ## 事件名的隔离
//!
//! 名称里带数据目录的哈希。dev 与 prod 用不同数据目录 ⇒ 不同事件名 ⇒ **dev 壳
//! 不会把正式版叫醒**。这条与 `SHELL_LOCK` 的隔离口径一致（同为「谁在写这个
//! index.db」的边界），两处必须用同一种身份，否则会出现「锁说占用了、事件却敲到
//! 别人家门上」——表现就是双击后毫无反应。

use std::sync::atomic::{AtomicBool, Ordering};

/// 事件名前缀。带 `Local\` 是为了**不跨会话**：多用户登录时各看各的窗口，
/// 全局命名事件会让 A 用户的壳去敲 B 用户的门。
const EVENT_PREFIX: &str = "Local\\WishfulWork.Reveal.";

/// 唤醒线程是否已启动。防止 setup 被重入时起两条监听线程。
static LISTENER_STARTED: AtomicBool = AtomicBool::new(false);

/// 由数据目录算事件名。
///
/// 用 `std::collections::hash_map::DefaultHasher`（SipHash，key 固定为 0/0）：
/// 同一个输入串在**不同进程**里算出的值一致，这才是跨进程约定的前提。
/// 换成 `RandomState` 就变成每个进程一个种子，第二次启动永远敲不中。
pub fn event_name(data_dir: &std::path::Path) -> String {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    // 规范化后再哈希：相对路径与绝对路径、含 `..` 的路径必须落到同一个事件名。
    let key = data_dir
        .canonicalize()
        .unwrap_or_else(|_| data_dir.to_path_buf());
    key.hash(&mut hasher);
    format!("{EVENT_PREFIX}{:016x}", hasher.finish())
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(
            lp_event_attributes: *const std::ffi::c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> *mut std::ffi::c_void;
        fn OpenEventW(dw_desired_access: u32, b_inherit: i32, lp_name: *const u16) -> *mut std::ffi::c_void;
        fn SetEvent(h_event: *mut std::ffi::c_void) -> i32;
        fn WaitForSingleObject(h_handle: *mut std::ffi::c_void, dw_millis: u32) -> u32;
        fn CloseHandle(h: *mut std::ffi::c_void) -> i32;
    }

    /// `EVENT_MODIFY_STATE`。敲别人的门只需要这个权限。
    const EVENT_MODIFY_STATE: u32 = 0x0002;
    /// `WAIT_OBJECT_0`。
    const WAIT_OBJECT_0: u32 = 0;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 第一个实例：建一个**自动重置**事件并起线程等它。
    ///
    /// `b_manual_reset = 0`：一次 `SetEvent` 只放行一个 `Wait`。用自动重置是因为
    /// 唤醒信号本身就是「一次事件」，连点三次图标只需要醒一次（窗口早就在前台）。
    pub fn install_listener<F>(name: String, on_reveal: F)
    where
        F: Fn() + Send + 'static,
    {
        if LISTENER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }

        let Some(handle) = (unsafe {
            let h = CreateEventW(std::ptr::null(), 0, 0, wide(&name).as_ptr());
            if h.is_null() {
                None
            } else {
                Some(h)
            }
        }) else {
            crate::log::log_line(&format!("单实例唤醒事件创建失败: {name}"));
            return;
        };

        // 句柄值要跨线程用。用 usize 转一道是因为裸指针不是 Send。
        let raw = handle as usize;
        std::thread::Builder::new()
            .name("single-instance".into())
            .spawn(move || {
                let h = raw as *mut std::ffi::c_void;
                loop {
                    // INFINITE。这个线程要么等信号、要么随进程结束 —— 不需要退出条件：
                    // 进程没了句柄自然释放，比手工维护停止标志更难写错。
                    let rc = unsafe { WaitForSingleObject(h, 0xFFFF_FFFF) };
                    if rc != WAIT_OBJECT_0 {
                        crate::log::log_line(&format!("单实例唤醒等待异常 rc={rc}，线程退出"));
                        break;
                    }
                    on_reveal();
                }
                unsafe { CloseHandle(h) };
            })
            .map_err(|e| format!("单实例监听线程启动失败: {e}"))
            .map(|_| ())
            .unwrap_or_else(|e| {
                crate::log::log_line(&e);
            });
    }

    /// 第二个实例：敲一下门。返回 `true` 表示已成功通知到已有实例。
    ///
    /// 失败（事件不存在 / 权限不足）返回 `false`，由调用方回落到「弹错误框」——
    /// 那种情况说明锁文件是**上一个崩溃实例留下的**，不是真有人在跑。
    pub fn signal_existing(name: &str) -> bool {
        unsafe {
            let h = OpenEventW(EVENT_MODIFY_STATE, 0, wide(name).as_ptr());
            if h.is_null() {
                return false;
            }
            let ok = SetEvent(h) != 0;
            CloseHandle(h);
            ok
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;

    /// 非 Windows 占位：不做事，行为等同「没有已有实例」，回落到原错误提示。
    pub fn install_listener<F>(_name: String, _on_reveal: F)
    where
        F: Fn() + Send + 'static,
    {
    }

    pub fn signal_existing(_name: &str) -> bool {
        false
    }
}

pub use imp::{install_listener, signal_existing};

#[cfg(test)]
mod tests {
    use super::*;

    /// **含 `..` 的路径必须与规范路径算出同一个事件名。**
    ///
    /// 这是 `canonicalize` 唯一不可省的理由，也是本模块唯一能被测出来的错：
    /// 启动方传进来的数据目录可能带 `..`（比如 `%USERPROFILE%\..\.wishful-claw-tauri-dev`
    /// 这类拼接、或用户自己设的 `WISHFUL_CLAW_DEV_DATA_DIR`），不归一化就会得到
    /// 两个事件名，表现是「从这个目录起的壳唤不醒，从那个能唤醒」——极难归因。
    ///
    /// 注：**别拿「带不带尾分隔符」或 `.` 当判据**。`Path` 的 `Hash` 实现自己就会
    /// 忽略尾分隔符和 `.`，去掉 `canonicalize` 那条测试照样绿 —— 我一开始就是那么
    /// 写的，反向验证时没变红才发现。`..` 是 `Path` **不会**折叠的，才测得出来。
    #[test]
    fn event_name_normalizes_dotdot() {
        let dir = std::env::temp_dir();
        let name = dir.file_name().expect("临时目录必须有名字");
        // `<tmp>/../<tmp>` 指回 `<tmp>`，但字面量不同。
        let roundabout = dir.join("..").join(name);
        assert_ne!(
            dir.as_os_str(),
            roundabout.as_os_str(),
            "测试前提：两条路径的字面量必须不同，否则测不出归一化"
        );
        assert_eq!(
            dir.canonicalize().unwrap(),
            roundabout.canonicalize().unwrap(),
            "测试前提：两条路径确实指向同一目录"
        );
        assert_eq!(
            event_name(&dir),
            event_name(&roundabout),
            "含 `..` 的同一目录必须得到同一事件名"
        );
    }

    /// 不同目录必须得到不同事件名 —— dev 与 prod 不能互相唤醒。
    #[test]
    fn event_name_differs_per_directory() {
        let a = event_name(std::path::Path::new("C:\\data\\one"));
        let b = event_name(std::path::Path::new("C:\\data\\two"));
        assert_ne!(a, b, "dev 与 prod 的数据目录必须产生不同事件名");
    }

    /// 前缀固定：改了前缀等于所有老实例都收不到唤醒。
    #[test]
    fn event_name_has_session_local_prefix() {
        let n = event_name(std::path::Path::new("C:\\x"));
        assert!(n.starts_with("Local\\"), "不能跨会话唤醒别人的窗口: {n}");
        assert_eq!(n.len(), EVENT_PREFIX.len() + 16, "哈希必须是固定 16 位十六进制");
    }

    /// **没有监听者时 `signal_existing` 必须返回 `false`。**
    ///
    /// 这是错误分流那条判据的地基：`main` 里靠 `signal_existing` 的返回值决定
    /// 「安静退出」还是「弹错误框」。如果它在事件不存在时也返回 `true`，
    /// 那么崩溃残留的锁文件会导致**进程静默退出、什么提示都没有** ——
    /// 用户双击 exe，屏幕上连个错误框都不出现，比原来那个框还糟。
    #[test]
    fn signal_returns_false_when_nobody_listens() {
        // 用一个绝不会有人用的名字，避免撞上真实实例。
        let name = format!(
            "Local\\WishfulWork.Test.NoListener.{:x}",
            std::process::id()
        );
        assert!(
            !signal_existing(&name),
            "事件不存在时必须返回 false，否则崩溃残留锁会让进程静默退出"
        );
    }

    /// **装了监听器之后，信号必须真的被收到。**
    ///
    /// 只测「函数被调用没报错」是不够的 —— 事件名拼错、`b_manual_reset` 用反、
    /// 线程没起来，任何一种都会让函数「成功返回但永远收不到」。这里用通道
    /// **等实际回调**，收不到就超时失败。
    ///
    /// 只跑 Windows：非 Windows 的 `install_listener` 是空实现，语义上等价于
    /// 「没有监听」，那条判据在这里不成立（也不该假装成立）。
    #[cfg(target_os = "windows")]
    #[test]
    fn listener_receives_signal() {
        use std::sync::mpsc;
        use std::time::Duration;

        let name = format!("Local\\WishfulWork.Test.Roundtrip.{:x}", std::process::id());
        let (tx, rx) = mpsc::channel::<()>();

        install_listener(name.clone(), move || {
            // 忽略发送失败：接收端可能已超时退出，那不是被测行为的问题。
            let _ = tx.send(());
        });

        // 监听线程刚 spawn，事件可能还没建出来。重试敲门，别用固定 sleep 赌运气。
        let mut delivered = false;
        for _ in 0..50 {
            if signal_existing(&name) {
                delivered = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(delivered, "监听器装好之后必须能敲门成功（说明事件真的建出来了）");

        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "敲了门但监听线程没收到 —— 事件名或自动重置语义写错了"
        );
    }
}
