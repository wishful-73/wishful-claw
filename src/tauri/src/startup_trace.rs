//! T-185 启动期打点：定位「启动后约 70 秒 `STATUS_HEAP_CORRUPTION`」到底崩在哪个阶段。
//!
//! ## 为什么要这么干
//!
//! `0xC0000374` 在现代 Windows 上是 **fastfail** 语义 —— 堆管理器检测到损坏后走
//! `RaiseFailFastException`，**不调用 `SetUnhandledExceptionFilter`，也不生成 WER 转储**。
//! 实测坐实：注册表 `LocalDumps\wishful-work.exe` 配了 `DumpType=2`，
//! `.wishful-claw/crashdumps` 目录建好了，崩了两次仍然一个 dump 都没有；
//! `Get-WinEvent` 里也搜不到任何 `wishful-work` 记录。
//!
//! 所以「装调试器抓 dump」这条路对本问题**无效**，别再花时间。
//! 剩下能用的只有两条：页堆（让越界写当场变 AV，但要改 HKLM + gflags）和**打点**。
//!
//! 打点的价值：崩溃时刻本身就是强线索。已知 `npm run dev:tauri` 从启动到 CDP 可用
//! 约 75 秒，而崩溃落在 70–80 秒 —— 两者重合，说明崩溃很可能发生在
//! **前端首屏加载、大量 IPC 涌入**的那个窗口，而不是「用户无交互的静止期」。
//! 每次崩溃后回看日志里最后一条 `startup +Ns`，就能确认这个判断。
//!
//! ## 只在启动早期打点
//!
//! 崩溃全部落在 120 秒内，所以打到 `+120s` 就停，正常运行时只多 12 行日志。
//! 用另一个线程而不是 tokio 任务：崩溃排查要求这条线程不受 tokio 调度影响。

use std::time::{Duration, Instant};

/// 打点总时长。覆盖观测到的全部崩溃时刻（70–80 秒）并留出余量。
const TRACE_WINDOW: Duration = Duration::from_secs(120);

/// 打点间隔。
const TRACE_STEP: Duration = Duration::from_secs(10);

/// 装一个启动期打点线程。幂等程度足够：只在 `main` 里调一次。
pub fn install() {
    std::thread::Builder::new()
        .name("startup-trace".to_string())
        // 栈开到 64 KB 足够：这里只拼格式化字符串，没有递归。
        // 用 spawn 而不是 Builder::default() —— 出了事要在日志里看到线程名。
        .stack_size(64 * 1024)
        .spawn(|| {
            let started = Instant::now();
            loop {
                std::thread::sleep(TRACE_STEP);
                let elapsed = started.elapsed();
                if elapsed > TRACE_WINDOW {
                    crate::log::log_info(
                        "trace",
                        "startup 打点结束（+120s 内未崩溃，后续崩溃不在本窗口内）",
                    );
                    return;
                }
                crate::log::log_info(
                    "trace",
                    &format!("startup +{}s", elapsed.as_secs()),
                );
            }
        })
        .ok();
}
