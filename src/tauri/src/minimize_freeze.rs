//! 最小化期间冻结 WebView2 视口，页面完全感知不到尺寸变化（T-061 / T-062）。
//!
//! ## 为什么需要它
//!
//! 反复打补丁的教训（T-060 / v3 / v4 / v5 一共四轮）：症状一直是「最小化→恢复后
//! 聊天滚动位置丢失、内容高度重算、hover 卡死」。每一轮都在症状出现**之后**补救
//! （冻结 scrollTop / 禁言窗口 / 写回 / SetBounds / 补 mousemove），越补越乱 ——
//! 因为根因从来没被拿掉。
//!
//! 真正的根因链：
//!
//! 1. 最小化 → `DefWindowProc` 把宿主窗口尺寸设为 0×0（或极小占位）；
//! 2. tao 的 `WM_SIZE` 处理照常把新尺寸转发给 wry；
//! 3. wry 对每个 resize 调 `ICoreWebView2Controller::put_Bounds`；
//! 4. WebView2 内部按新 bounds 重排 → 页面收到 144×18 的 viewport；
//! 5. 渲染层的 ResizeObserver / 虚拟列表按 144×18 重算：行被卸载 → 内容高度骤减
//!    → 浏览器把 scrollTop 钳到底；
//! 6. 恢复后 144×18 → 1440×940，行补回来，但 scrollTop 已钳死，于是表现为
//!    「拉到底 / 重刷 / 高度重算」。
//!
//! `SetIsVisible(false)` 挡的是第 4 步的「绘制」，挡不住「排版」—— 所以页面照样收到
//! 小视口、前端照样重算。这也是为什么之前加 SetBounds 补救之后仍不对：那只是恢复之后
//! 又调了一次 bounds，中间那一次致命的重排已经发生了。
//!
//! ## 正确做法
//!
//! **在第 3 步之前把尺寸变化吃掉**，让 `put_Bounds` 从头到尾拿到的都是最小化之前的
//! 真实客户区。页面收不到任何 resize，第 4/5/6 步全部不会发生 —— 滚动位置天然不动，
//! 前端不需要一行补丁。
//!
//! 实现：拦 `WM_SIZE`。`SIZE_MINIMIZED`（以及尺寸退化成 0×0 / 极小的情形）一律不往下发，
//! 改为把 webview 的 bounds 重新钉成「最小化前的客户区」；恢复后的第一个真实尺寸
//! `WM_SIZE` 正常放行（此时 tao/wry 会自己算对）。最小化本身仍交给系统默认处理
//! （任务栏图标保留，与 Electron 行为一致）。
//!
//! ## T-062：恢复后清除 Chromium 残留的 :hover
//!
//! 复现：鼠标悬停在最小化按钮上 → 最小化 → 恢复 → 按钮仍是 hover 样式（鼠标其实
//! 已不在上面），必须二次移入再移出才消失，且等多久都不会自己好。
//!
//! 根因：Chromium 的 hover 状态由「鼠标进入/离开」驱动。最小化的那一下窗口被系统夺走，
//! `WM_MOUSEMOVE` / `WM_MOUSELEAVE` 全部断掉，Chromium 收不到「离开」信号，于是把
//! 最后一次命中结果（悬停在最小化按钮）一直保留着。它靠下一个鼠标事件纠正 —— 而用户
//! 点了任务栏，光标根本不在窗口上，于是这个「下一个事件」迟迟不来。
//!
//! 修法：恢复时往渲染窗口投一个**落在视口之外**的 `WM_MOUSEMOVE(-100,-100)`。Chromium
//! 命中测试不到任何元素 → 清空 hover。用视口外坐标而不是读真实光标位置，是因为点任务栏时
//! `GetCursorPos` 拿到的位置在不同显示器/DPR 下换算容易出错，而「视口外」这个语义永远成立。
//!
//! 注意：只碰 `Chrome_RenderWidgetHostHWND` 这个子窗口。发给 `WRY_WEBVIEW` 或宿主窗口
//! 没用 —— 事件被 Chromium 自己的宿主层吞掉，到不了渲染层。
//!
//! ## 已知泄漏（刻意保留）
//!
//! `Box::into_raw(Box::new(controller))` 之后没有 `from_raw`，泄漏一个 Box + 一份 COM
//! 引用。T-185 查过：`controller()` 返回的是引用计数克隆，指针不会悬垂；泄漏量恒定
//! （建窗只跑一次），**不是堆损坏来源**。没有改是因为 subclass 至今没有
//! `RemoveWindowSubclass` 的落点，改错的风险远大于几十字节的收益。

use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};

static SUBCLASS_ID: AtomicUsize = AtomicUsize::new(0x060_061);
// 最小化前的 webview 客户区尺寸（cw, ch 打包成 isize）。0 表示还没记录。
static FROZEN_SIZE: AtomicIsize = AtomicIsize::new(0);
// T-062：是否处于「最小化期间」。用于在所有恢复路径上清一次残留 hover，
// 同时保证普通 resize（拖边）不会误清。
static WAS_MINIMIZED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[link(name = "comctl32")]
unsafe extern "system" {
    fn SetWindowSubclass(
        hwnd: *mut std::ffi::c_void,
        pfn_subclass: unsafe extern "system" fn(
            *mut std::ffi::c_void, u32, usize, isize, usize, usize,
        ) -> isize,
        id_subclass: usize,
        ref_data: usize,
    ) -> i32;
    fn DefSubclassProc(
        hwnd: *mut std::ffi::c_void, msg: u32, wparam: usize, lparam: isize,
    ) -> isize;
}

unsafe extern "system" fn t061_subclass_proc(
    hwnd: *mut std::ffi::c_void,
    msg: u32,
    wparam: usize,
    lparam: isize,
    _id: usize,
    data: usize,
) -> isize {
    const WM_SIZE: u32 = 0x0005;
    const WM_SYSCOMMAND: u32 = 0x0112;
    const SIZE_MINIMIZED: usize = 1;
    const SC_MINIMIZE: usize = 0xF020;
    const SC_MAXIMIZE: usize = 0xF030;
    const SC_RESTORE: usize = 0xF120;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetClientRect(hwnd: *mut std::ffi::c_void, rect: *mut i32x4) -> i32;
        fn IsIconic(hwnd: *mut std::ffi::c_void) -> i32;
        fn EnumChildWindows(
            hwnd: *mut std::ffi::c_void,
            cb: unsafe extern "system" fn(*mut std::ffi::c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn GetClassNameW(
            hwnd: *mut std::ffi::c_void,
            buf: *mut u16,
            max: i32,
        ) -> i32;
        fn PostMessageW(
            hwnd: *mut std::ffi::c_void,
            msg: u32,
            wparam: usize,
            lparam: isize,
        ) -> i32;
    }
    // RECT 的字段顺序（left, top, right, bottom）与这里只关心宽高的用法一致。
    #[repr(C)]
    struct i32x4(i32, i32, i32, i32);

    // ── T-062：恢复后清除 Chromium 残留的 :hover ──
    //
    // 复现：鼠标悬停在最小化按钮上 → 最小化 → 恢复 → 按钮仍是 hover 样式
    // （鼠标其实已不在上面），必须二次移入再移出才消失，且等多久都不会自己好。
    //
    // 根因：Chromium 的 hover 状态由「鼠标进入/离开」驱动。最小化的那一下
    // 窗口被系统夺走，WM_MOUSEMOVE / WM_MOUSELEAVE 全部断掉，Chromium 收不到
    // 「离开」信号，于是把最后一次命中结果（悬停在最小化按钮）一直保留着。
    // 它靠下一个鼠标事件纠正 —— 而用户点了任务栏，光标根本不在窗口上，
    // 于是这个"下一个事件"迟迟不来。
    //
    // 修法：恢复时往渲染窗口投一个**落在视口之外**的 WM_MOUSEMOVE(-100,-100)。
    // Chromium 命中测试不到任何元素 → 清空 hover。用视口外坐标而不是读真实
    // 光标位置，是因为点任务栏时 GetCursorPos 拿到的位置在不同显示器/DPR 下
    // 换算容易出错，而"视口外"这个语义永远成立。
    //
    // 注意：只碰 Chrome_RenderWidgetHostHWND 这个子窗口。发给 WRY_WEBVIEW
    // 或宿主窗口没用 —— 事件被 Chromium 自己的宿主层吞掉，到不了渲染层。
    unsafe fn clear_stale_hover(hwnd: *mut std::ffi::c_void) {
        unsafe extern "system" fn find_render_host(
            child: *mut std::ffi::c_void,
            out: isize,
        ) -> i32 {
            // T-185：`GetClassNameW` 在缓冲区不够时返回**所需长度**，
            // 不是「实际写入长度」。直接 `&buf[..n]` 就是越界读，
            // 越界到堆上会写坏相邻块 —— 这正是 `0xc0000374` 的形态。
            // 先夹到缓冲区大小再切片。
            const CAP: usize = 64;
            let mut buf = [0u16; CAP];
            let n = GetClassNameW(child, buf.as_mut_ptr(), CAP as i32);
            if n > 0 {
                let len = (n as usize).min(CAP);
                let name = String::from_utf16_lossy(&buf[..len]);
                if name == "Chrome_RenderWidgetHostHWND" {
                    *(out as *mut *mut std::ffi::c_void) = child;
                    return 0; // 找到即停
                }
            }
            1
        }

        let mut host: *mut std::ffi::c_void = std::ptr::null_mut();
        EnumChildWindows(
            hwnd,
            find_render_host,
            &mut host as *mut *mut std::ffi::c_void as isize,
        );
        if host.is_null() {
            return;
        }
        // (-100, -100) 打包进 lparam：低 16 位 x、高 16 位 y（补码）。
        let lx = (-100i32 as u32 & 0xFFFF) as isize;
        let ly = ((-100i32 as u32 & 0xFFFF) as isize) << 16;
        PostMessageW(host, 0x0200, 0, lx | ly);
    }

    // 把 webview 的 bounds 钉成给定尺寸（位置保持 0,0）。
    unsafe fn pin_bounds(
        controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
        cx: i32,
        cy: i32,
    ) {
        let bounds = windows::Win32::Foundation::RECT {
            left: 0,
            top: 0,
            right: cx,
            bottom: cy,
        };
        let _ = controller.SetBounds(bounds);
    }

    if data == 0 {
        return DefSubclassProc(hwnd, msg, wparam, lparam);
    }
    let controller = &*(data
        as *const webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller);

    // 最小化前记录真实客户区（只在窗口可见且非最小化时记录，避免
    // 把 0×0 的退化尺寸当成基准）。
    let remember_client_size = || {
        if IsIconic(hwnd) != 0 {
            return;
        }
        let mut rc = i32x4(0, 0, 0, 0);
        if GetClientRect(hwnd, &mut rc) != 0 && rc.2 > 0 && rc.3 > 0 {
            let packed = ((rc.2 as isize) << 16) | (rc.3 as isize & 0xFFFF);
            FROZEN_SIZE.store(packed, Ordering::Relaxed);
        }
    };

    if msg == WM_SYSCOMMAND {
        let cmd = wparam & 0xFFF0;
        if cmd == SC_MINIMIZE || cmd == SC_MAXIMIZE {
            // 记录「最小化之前」的真实尺寸，随后照常放行让窗口最小化。
            remember_client_size();
        }
        let r = DefSubclassProc(hwnd, msg, wparam, lparam);
        if cmd == SC_MINIMIZE {
            WAS_MINIMIZED.store(true, Ordering::Relaxed);
        }
        // T-062：恢复后清一次残留 hover。这里只是兜底 —— 主路径在 WM_SIZE
        // （点任务栏还会走 SC_RESTORE，两条路都覆盖）。
        if cmd == SC_RESTORE && WAS_MINIMIZED.swap(false, Ordering::Relaxed) {
            clear_stale_hover(hwnd);
        }
        return r;
    }

    if msg == WM_SIZE {
        // 最小化事件：**不往下传**。tao/wry 因此不会调 put_Bounds，
        // 页面完全看不到尺寸变化。
        if wparam == SIZE_MINIMIZED {
            WAS_MINIMIZED.store(true, Ordering::Relaxed);
            remember_client_size();
            // 但 webview 自己的子窗口仍可能被系统改尺寸 —— 补一次 pin，
            // 保证页面视口停在最小化前的真实值。
            let packed = FROZEN_SIZE.load(Ordering::Relaxed);
            if packed != 0 {
                let cx = ((packed >> 16) & 0xFFFF) as i32;
                let cy = (packed & 0xFFFF) as i32;
                pin_bounds(controller, cx, cy);
            }
            return 0;
        }
        // 退化尺寸（0×0 或极小，最小化/还原过程中的中间态）：同样吃掉。
        let cx = (lparam & 0xFFFF) as i32;
        let cy = ((lparam >> 16) & 0xFFFF) as i32;
        if cx <= 1 || cy <= 1 {
            let packed = FROZEN_SIZE.load(Ordering::Relaxed);
            if packed != 0 && IsIconic(hwnd) != 0 {
                let fx = ((packed >> 16) & 0xFFFF) as i32;
                let fy = (packed & 0xFFFF) as i32;
                pin_bounds(controller, fx, fy);
                return 0;
            }
        }
        // 正常尺寸变化：放行，并记下新尺寸供下次最小化冻结。
        let r = DefSubclassProc(hwnd, msg, wparam, lparam);
        if cx > 1 && cy > 1 {
            let packed = ((cx as isize) << 16) | (cy as isize & 0xFFFF);
            FROZEN_SIZE.store(packed, Ordering::Relaxed);
            // T-062：从最小化恢复上来的第一个真实尺寸 —— 此刻清残留 hover。
            // 用 swap 保证一次最小化只清一次（拖边改尺寸不会误触发，
            // 因为没有经历 SIZE_MINIMIZED）。
            if WAS_MINIMIZED.swap(false, Ordering::Relaxed) {
                clear_stale_hover(hwnd);
            }
        }
        return r;
    }

    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// 给主窗口装 subclass：把最小化期间的尺寸变化吃掉。
///
/// 必须在主窗口 `build()` 之后调用一次 —— 重复调用会装两层，最小化事件被吃两次。
pub fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd_ptr = window.hwnd().map(|h| h.0).unwrap_or(std::ptr::null_mut());
    if hwnd_ptr.is_null() {
        crate::log::log_line("[T-061] hwnd 为空，subclass 未安装");
    } else {
        let hwnd_usize = hwnd_ptr as usize;
        window.with_webview(move |platform| {
            let controller = platform.controller();
            // 存 `Box<ICoreWebView2Controller>` 并把裸指针交给 subclass。
            //
            // T-185 查过这里：`controller()` 返回的是 COM 接口的**引用计数克隆**
            // （wry `lib.rs:2381` `self.controller.clone()`），所以指针本身不会悬垂；
            // `into_raw` 之后没有 `from_raw` 确实泄漏一个 Box + 一份 COM 引用，
            // 但建窗只跑一次、泄漏量恒定，**不是堆损坏的来源**。
            // 结论记在这里，避免下次又从头查一遍；没有改动是因为改了要处理
            // 释放时机（subclass 至今没有 RemoveWindowSubclass 的落点），
            // 收益（几十字节）远小于改错的风险。
            let data = Box::into_raw(Box::new(controller)) as usize;
            unsafe {
                SetWindowSubclass(
                    hwnd_usize as *mut std::ffi::c_void,
                    t061_subclass_proc,
                    SUBCLASS_ID.load(Ordering::Relaxed),
                    data,
                );
            }
            crate::log::log_line("[T-061] subclass 已安装（bounds 冻结）");
        })
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
