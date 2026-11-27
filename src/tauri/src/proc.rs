//! 后台子进程的统一启动口（T-284）。
//!
//! ## 为什么需要这个文件
//!
//! 壳的 release 二进制是 **`windows` 子系统**（GUI，没有控制台）。当一个 GUI 进程
//! spawn 一个 **`console` 子系统**程序时，Windows 的默认行为是**为它新建一个控制台窗口** ——
//! 用户看到黑框一闪，或者一个常驻的 cmd 窗口挂在任务栏上。
//!
//! worker（C# AOT）和 sidecar（`node.exe`）都是控制台程序，都由壳 spawn：
//!
//! - 启动壳 → 两个黑框
//! - worker 断线重连（T-254 的 `ensure`）→ 又一个
//! - 渠道重载 → sidecar 重启 → 又一个
//!
//! 用户的原话是「执行过程中老是弹出 cmd 命令窗」。**这不是提示，是噪音** ——
//! 这些进程的输出全都走管道 / 日志文件，没有任何一样东西需要那个窗口。
//!
//! ## 为什么不影响日志
//!
//! `CREATE_NO_WINDOW` 的语义是「**不要为它分配控制台**」，不是「掐断标准流」。
//! 已继承的句柄照旧有效：dev 模式壳挂在终端上、worker 的 stderr 走
//! `Stdio::inherit()`，输出仍然落到同一个终端窗口。
//!
//! ## 哪些地方**不该**用
//!
//! `launcher/launch.rs` 的 `spawn_detached` —— 那是用户在「快捷启动」里主动
//! 选中的程序。用户选了 `cmd` / `.bat` 就是想要那个窗口，替他藏掉等于把功能弄坏。

/// Windows `CREATE_NO_WINDOW`（`winbase.h`）：不为子进程分配控制台窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 让 `std::process::Command` 起的子进程不弹控制台窗口。非 Windows 上是空操作。
pub fn hide_console(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 同上，给 `tokio::process::Command` 用（sidecar 走异步 spawn）。
pub fn hide_console_async(
    cmd: &mut tokio::process::Command,
) -> &mut tokio::process::Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}
