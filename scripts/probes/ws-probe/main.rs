// 一次性诊断工具：从「壳自己的进程」读指定 pid 的工作集，看是否与 PowerShell 一致。
// 用法：ws-probe.exe <pid>
// 这不是产品代码，验证完即删。

#[repr(C)]
#[derive(Default)]
struct Counters {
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
    private_usage: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
}

#[link(name = "psapi")]
extern "system" {
    fn GetProcessMemoryInfo(
        process: *mut std::ffi::c_void,
        counters: *mut Counters,
        cb: u32,
    ) -> i32;
}

fn main() {
    let pid: u32 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .expect("用法: ws-probe.exe <pid>");

    println!("struct size = {}", std::mem::size_of::<Counters>());

    for access in [
        0x1000u32 | 0x0010, // QUERY_LIMITED_INFORMATION | VM_READ
        0x0400u32 | 0x0010, // QUERY_INFORMATION | VM_READ
        0x1000u32,          // QUERY_LIMITED_INFORMATION only
    ] {
        unsafe {
            let handle = OpenProcess(access, 0, pid);
            if handle.is_null() {
                println!("access=0x{access:04x} OpenProcess 失败: {}", std::io::Error::last_os_error());
                continue;
            }
            let mut c = Counters::default();
            c.cb = std::mem::size_of::<Counters>() as u32;
            let ok = GetProcessMemoryInfo(handle, &mut c, c.cb);
            CloseHandle(handle);
            if ok == 0 {
                println!("access=0x{access:04x} GetProcessMemoryInfo 失败: {}", std::io::Error::last_os_error());
            } else {
                println!(
                    "access=0x{access:04x} WorkingSet={:.1}MB Peak={:.1}MB Private={:.1}MB",
                    c.working_set_size as f64 / 1048576.0,
                    c.peak_working_set_size as f64 / 1048576.0,
                    c.private_usage as f64 / 1048576.0,
                );
            }
        }
    }
}
