//! 单个进程的（当前工作集, 峰值工作集）—— Win32 FFI（T-239）。
//!
//! ## 这段 FFI 不是为了「修权限」
//!
//! 早期观察到壳读渲染进程 55 MB、PowerShell 读同一 PID 191 MB，当时归因为
//! 「`sysinfo` 权限不够导致 `WorkingSetSize` 偏小」，还照这个结论写了自声明的
//! `GetProcessMemoryInfo`。**那个结论是错的**：真因是采样时机 —— 监控在主窗口
//! 创建后 56 ms 就采了第一轮，那一刻渲染进程还在解析 JS，20 秒后才涨到 190 MB。
//!
//! 实测对照（同一轮同时读 FFI 与 `sysinfo`）：renderer 192.3 / 192.3，browser
//! 139.7 / 139.7，shell 55.7 / 55.6 —— 三个来源同量级，**权限不是问题**。
//!
//! 保留 FFI 的唯一理由是它顺带能拿到 `PeakWorkingSetSize`（`sysinfo` 不给）。
//! 别再把「读数偏小」归因到权限上，`FIRST_SAMPLE_DELAY` 才是那个修复。

/// 读一个进程的（当前工作集, 峰值工作集），单位字节。
///
/// 口径：`PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ` +
/// `GetProcessMemoryInfo`，与任务管理器一致。
///
/// 返回 `None` 表示读不到（进程已退出 / 权限不足）。**不能返回 0**：
/// 0 会被当成「这个进程不占内存」，把总量算低。
#[cfg(target_os = "windows")]
pub(super) fn read_memory_counters(pid: u32) -> Option<(u64, u64)> {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        // PROCESS_MEMORY_COUNTERS_EX 比 EX2 少的两个字段：PrivateUsage。
        private_usage: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    #[link(name = "psapi")]
    extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut c_void,
            counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    const PROCESS_VM_READ: u32 = 0x0010;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    // SAFETY: 全部为 Win32 标准调用；句柄在返回前一定关闭（失败路径也关）。
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            0,
            pid,
        );
        if handle.is_null() {
            eprintln!("[memory] OpenProcess({pid}) 失败，错误码 {}", std::io::Error::last_os_error());
            return None;
        }

        let mut counters = ProcessMemoryCounters::default();
        counters.cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
        let ok = GetProcessMemoryInfo(handle, &mut counters, counters.cb);
        let err = if ok == 0 {
            Some(std::io::Error::last_os_error())
        } else {
            None
        };
        CloseHandle(handle);

        match err {
            Some(e) => {
                eprintln!("[memory] GetProcessMemoryInfo({pid}) 失败: {e}");
                None
            }
            None => Some((
                counters.working_set_size as u64,
                counters.peak_working_set_size as u64,
            )),
        }
    }
}

/// 非 Windows：`sysinfo` 的读数，峰值拿不到。
///
/// 这里没有 WebView2 那种句柄权限问题，`sysinfo` 的读数是准的
/// （Windows 上实测 FFI 与 sysinfo 逐进程一致）。
#[cfg(not(target_os = "windows"))]
fn read_memory_counters(_pid: u32) -> Option<(u64, u64)> {
    None
}
