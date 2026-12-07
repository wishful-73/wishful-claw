//! 崩溃取证（T-262）
//!
//! ## 为什么需要它
//!
//! 2026-11-11 13:34 那次「壳静默消失、只剩一个 `Error launching CrashSender.exe` 弹窗」，
//! 七条取证途径**全部落空**：日志没有异常行、Application 日志 0 条、Crashpad 空、
//! `LocalDumps` 配了 `DumpType=2` 却产出 0 个文件、`CrashSender.exe` 全盘不存在、
//! `WerSvc` 是 Stopped。
//!
//! 结论：**崩溃本身不可怕，看不见才可怕。** 没有现场，后面所有修复都是猜。
//!
//! ## 两个必须分开处理的原因
//!
//! 崩溃有两类，走的路径完全不同：
//!
//! | 类型 | 例子 | 走 `panic::set_hook` 吗 | 走 `SetUnhandledExceptionFilter` 吗 |
//! |---|---|---|---|
//! | Rust panic | `unwrap()` 失败、数组越界 | ✅ 会 | ❌ 不会（先被 hook 接住） |
//! | SEH 异常 | `0xC0000005` 访问违例、`0xC0000374` 堆损坏 | ❌ **不会** | ✅ 会（`0xC0000374` 除外，见下） |
//!
//! **只装 panic hook 是不够的** —— T-247 那个 `0xC0000374` 根本不走 Rust panic 路径。
//!
//! ## `0xC0000374` 为什么连 SEH filter 也接不住
//!
//! `STATUS_HEAP_CORRUPTION` 在现代 Windows 上走 `RaiseFailFastException`：
//! 它**不是**普通异常分发，会跳过 `SetUnhandledExceptionFilter`，也不生成 WER 转储。
//! 这是 `startup_trace.rs` 模块头早就记下的结论，本轮实测再次确认
//! （`LocalDumps` 配置正确、目录存在、崩了两次一个 dump 都没有）。
//!
//! 所以本模块对 `0xC0000374` **不承诺能抓到现场**。能做的只有一条：
//! **让崩溃之前的最后状态留在磁盘上**（已有 `startup_trace` + 内存采样）；
//! 以及让**其余所有类型的崩溃**（AV、纯 panic、abort）都能拿到完整栈。
//!
//! ## 为什么自己写文件而不是走 `log_from`
//!
//! `log_from` 走 `today_file()` + `OpenOptions`，正常路径没问题。但崩溃现场可能
//! 恰恰发生在**堆已经很脏**的时候 —— 任何一次额外分配都可能让情况更糟。
//! 所以这里：
//!
//! 1. 优先往**已打开的句柄**写（`OnceLock<Mutex<File>>`），不重新 open；
//! 2. 写失败就退回 `log_from`（stdout + 每日日志）；
//! 3. 全程 `write_all` 而不是 `println!`，避免 `stdout` 锁。
//!
//! ## 路径
//!
//! ```text
//! ~/.wishful-claw-dev/crash/crash-2026-11-11T05-34-26-123Z.txt
//! ```
//!
//! 用**独立目录**而不是混进 `logs/`：`logs/` 有按天清理逻辑（`cleanup_old_log_files`），
//! 崩溃现场不该被顺手删掉。

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 崩溃现场目录。`init` 之前为空，此时只能退回 `log_from`。
static CRASH_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 一个常驻句柄，崩溃时直接往里写，不重新 open。
///
/// `Mutex` 而不是 `RwLock`：只有写，且写的时候已经没别人了。
/// 用 `Mutex` 的代价是崩溃线程可能等一个持锁线程 —— 但持锁时间只有一次
/// `write_all`，拿到锁的概率远高于死锁的概率。
static SINK: Mutex<Option<File>> = Mutex::new(None);

/// 「最后一条进入的 channel」句柄（T-264）。
///
/// 与 `SINK` 分开：`SINK` 是崩溃时才写的现场文件，这个**每次 IPC 都写**。
static TRACE: Mutex<Option<File>> = Mutex::new(None);

/// 打点记录的固定长度上限。定长 = 落地内容永远不会累积增长。
///
/// 13 位毫秒时间戳 + 空格 + 最多 64 字节 channel + 换行 = 79，留点余量。
const TRACE_RECORD: usize = 96;
/// channel 名截断长度。`pane:nav-state` 这类全 ASCII，64 足够，也保证不会写出 `TRACE_RECORD`。
const TRACE_CHANNEL_MAX: usize = 64;

/// 记下「当前正在处理哪个 channel」（T-264）。
///
/// ## 为什么需要这条打点
///
/// `0xC0000374` 走 `RaiseFailFastException`，**跳过** `SetUnhandledExceptionFilter`、
/// 不生成 WER 转储、panic hook 也不经手（见模块头）。所以崩溃现场永远是空的 ——
/// 2026-11-11 14:22 那次就是：日志停在 `startup +120s`，之后 80 秒空闲，
/// Application 日志 0 条，`crash-live.txt` 0 字节，**根本不知道死在哪**。
///
/// 既然抓不到崩溃本身，就抓**崩溃前的最后一步**：每进一条 channel 覆盖写一行，
/// 崩完打开 `crash/trace.txt`，最后那行就是嫌疑入口。
///
/// ## 为什么写得这么抠
///
/// 这个函数在**热路径**上（每次 IPC 都调），而且崩溃时堆可能已经脏了：
///
/// 1. **零堆分配**：`write!` 直接写进栈上的 `[u8; 96]`，不碰 `String` / `format!`；
/// 2. **一次 seek + 一次 write + 一次 set_len**，不追加、不轮转；
/// 3. 任何一步失败**直接返回**，绝不 panic —— 取证是尽力而为，不能因为它坏主流程。
///
/// 不记 payload：可能含密钥、可能几百 KB，写它反而更容易把崩溃提前。
pub fn note_channel(channel: &str) {
    // 拿到不锁就退：`init` 之前（或锁中毒）时静默跳过
    let Ok(mut slot) = TRACE.lock() else { return };
    let Some(file) = slot.as_mut() else { return };

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    // 按字节截断，且回退到合法 UTF-8 边界（channel 正常都是 ASCII，这里只是兜底）
    let mut cut = channel.len().min(TRACE_CHANNEL_MAX);
    while cut > 0 && !channel.is_char_boundary(cut) {
        cut -= 1;
    }
    let name = &channel[..cut];

    let mut buf = [0u8; TRACE_RECORD];
    let used = {
        let mut w: &mut [u8] = &mut buf;
        match std::io::Write::write_fmt(&mut w, format_args!("{now} {name}\n")) {
            Ok(()) => TRACE_RECORD - w.len(),
            // 写不开（正常不会，缓冲够大）就整条放弃，不留半截记录
            Err(_) => return,
        }
    };

    use std::io::{Seek, SeekFrom, Write};
    if file.seek(SeekFrom::Start(0)).is_err() {
        return;
    }
    if file.write_all(&buf[..used]).is_err() {
        return;
    }
    // 上一次的记录更长时，尾巴会留在文件里 —— 截断掉，保证文件只有当前这一行
    let _ = file.set_len(used as u64);
}

/// 一次崩溃现场。
pub struct Report {
    /// 崩溃类型，进文件名和正文首行（`panic` / `seh` / `failfast` / `abort`）。
    pub kind: &'static str,
    /// 一行摘要，正文第二行。
    pub summary: String,
    /// 详细信息（栈、寄存器、参数），正文剩余部分。
    pub detail: String,
}

/// 装好钩子。必须在 `log::init` **之后**调 —— 目录解析要先就绪。
///
/// 幂等：重复调用只会重复设置 hook，不会泄漏额外资源（旧 hook 被替换掉）。
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("crash");
    if let Err(e) = fs::create_dir_all(&dir) {
        // 建不出来就退回 log_from，不能因为取证失败影响启动
        crate::log::log_from(
            "crash",
            &format!("崩溃目录建不出来 {}: {e}（只能退回每日日志）", dir.display()),
        );
        return;
    }

    // 常驻句柄：`crash-live.txt` 只存**最后一次**崩溃的现场。
    //
    // 为什么不按时间戳开一个新文件：崩溃那一刻再 open 需要分配 + 路径拼接，
    // 而 heap 可能已经脏了。预先开好，写的时候只剩一次 write_all。
    // 历史现场由 `archive()` 在启动早期搬走（见 `rotate_previous`）。
    let live = dir.join("crash-live.txt");
    match OpenOptions::new().create(true).append(true).open(&live) {
        Ok(file) => {
            let _ = SINK.lock().map(|mut slot| *slot = Some(file));
        }
        Err(e) => {
            crate::log::log_from("crash", &format!("崩溃句柄打不开 {}: {e}", live.display()));
        }
    }

    let _ = CRASH_DIR.set(dir.clone());

    // T-264：`trace.txt` 句柄。每次 IPC 覆盖写一行，用于定位「崩溃前最后一条 channel」。
    // 独立于 `crash-live.txt`，也不轮转 —— 它只有一行，永远反映当前那一次。
    let trace = dir.join("trace.txt");
    match OpenOptions::new().create(true).write(true).truncate(false).open(&trace) {
        Ok(file) => {
            let _ = TRACE.lock().map(|mut slot| *slot = Some(file));
        }
        Err(e) => {
            crate::log::log_from("crash", &format!("trace 句柄打不开 {}: {e}", trace.display()));
        }
    }

    rotate_previous();
    install_panic_hook();
    install_seh_filter();

    crate::log::log_info(
        "crash",
        "崩溃取证已就绪：panic hook + SEH filter，现场写 crash/crash-live.txt",
    );

    maybe_selftest();
}

/// T-262 自检：**故意**制造一次崩溃，验证取证链路真的通。
///
/// ## 为什么必须有这个
///
/// 这一整轮的教训就是「配置看着对、实际不生效」——
/// `LocalDumps` 配了 `DumpType=2`、目录建好了，崩了两次一个 dump 都没有。
/// 所以「我装了 hook」不能算证据，**磁盘上出现现场文件**才算。
///
/// ## 用法
///
/// ```powershell
/// $env:WISHFUL_CLAW_CRASH_SELFTEST = 'panic'   # Rust panic 路径
/// $env:WISHFUL_CLAW_CRASH_SELFTEST = 'seh'     # 空指针解引用（SEH 路径）
/// npm run dev:tauri
/// ```
///
/// 不设变量时这里什么都不做，**不会**影响正常启动。
fn maybe_selftest() {
    let Ok(mode) = std::env::var("WISHFUL_CLAW_CRASH_SELFTEST") else {
        return;
    };
    match mode.trim().to_ascii_lowercase().as_str() {
        // 空串或 `0` 当作没设：方便用 `$env:X = ''` 撤销
        "" | "0" | "off" | "false" => {}
        "panic" => {
            crate::log::log_from("crash", "[自检] 即将 panic，验证 panic hook");
            // 下一条日志**不应该**出现 —— 出现了说明 panic 没触发
            crate::log::log_from("crash", "[自检] 如果看到这行紧接着崩了，说明 hook 生效");
            panic!("[T-262 自检] 故意 panic，用于验证崩溃取证链路");
        }
        "seh" => {
            crate::log::log_from("crash", "[自检] 即将写空指针，验证 SEH filter");
            // 写空指针：`0xC0000005` STATUS_ACCESS_VIOLATION。
            // 用 `write_volatile` 而不是普通赋值 —— 后者会被优化掉。
            unsafe {
                let p = std::ptr::null_mut::<u8>();
                std::ptr::write_volatile(p, 1);
            }
        }
        other => {
            crate::log::log_from(
                "crash",
                &format!("[自检] 未知模式 `{other}`，可选 panic / seh"),
            );
        }
    }
}

/// 把上一次运行留下的 `crash-live.txt` 改名归档。
///
/// 每次启动调一次。这样 `crash-live.txt` **非空就说明上一次是异常退出** ——
/// 不用去比对时间戳，也不用担心「上次崩过但被这次正常启动覆盖」。
fn rotate_previous() {
    let Some(dir) = CRASH_DIR.get() else { return };
    let live = dir.join("crash-live.txt");
    let Ok(meta) = fs::metadata(&live) else { return };
    if meta.len() == 0 {
        return;
    }

    let archive = dir.join(format!("crash-{}.txt", crate::log::file_stamp()));
    match fs::rename(&live, &archive) {
        Ok(()) => {
            crate::log::log_from(
                "crash",
                &format!(
                    "上一次运行留下了崩溃现场（{} 字节），已归档为 {}",
                    meta.len(),
                    archive.file_name().unwrap_or_default().to_string_lossy()
                ),
            );
            // 重新打开空文件给本次使用
            if let Ok(file) = OpenOptions::new().create(true).append(true).open(&live) {
                let _ = SINK.lock().map(|mut slot| *slot = Some(file));
            }
        }
        Err(e) => {
            crate::log::log_from("crash", &format!("崩溃现场归档失败: {e}"));
        }
    }
}

/// 判断「上一次运行是否异常退出」，给启动日志用。
///
/// 返回 `Some(路径)` 表示找到上次的崩溃现场。**必须在 `rotate_previous` 之后调**，
/// 否则看到的是本次刚建的目录。
pub fn last_crash_archive() -> Option<PathBuf> {
    let dir = CRASH_DIR.get()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("crash-") || name == "crash-live.txt" {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() == 0 {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
            best = Some((modified, entry.path()));
        }
    }
    best.map(|(_, p)| p)
}

/// 把一次崩溃写进现场文件。**这是唯一落盘入口**，panic hook 和 SEH filter 都走它。
pub fn record(report: &Report) {
    let mut body = String::with_capacity(4096);
    body.push_str("==== wishful-claw 崩溃现场 ====\n");
    body.push_str(&format!("kind    : {}\n", report.kind));
    body.push_str(&format!("time    : {}\n", crate::log::iso_stamp()));
    body.push_str(&format!("pid     : {}\n", std::process::id()));
    body.push_str(&format!("summary : {}\n", report.summary));
    body.push_str("---- detail ----\n");
    body.push_str(&report.detail);
    if !report.detail.ends_with('\n') {
        body.push('\n');
    }
    body.push_str("==== end ====\n\n");

    // 主路径：常驻句柄，不重新 open、不新分配路径
    let written = SINK
        .lock()
        .ok()
        .and_then(|mut slot| {
            slot.as_mut().and_then(|file| {
                file.write_all(body.as_bytes())
                    .and_then(|_| file.flush())
                    .ok()
            })
        })
        .is_some();

    // 兜底：常驻句柄拿不到（init 失败 / 锁中毒）就退回每日日志
    if !written {
        crate::log::log_from("crash", &body.replace('\n', " | "));
    }
}

// ───────────────────────── panic ─────────────────────────

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // 先让默认 hook 打 stderr：dev 终端里要能立刻看到
        previous(info);

        let payload = panic_message(info);
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "(未知位置)".into());

        // 取栈。`force_capture` 不走 `RUST_BACKTRACE` 开关 —— 这是崩溃路径，
        // 不能指望用户提前设了环境变量。
        //
        // 注意：`panic = "abort"` 下这里仍会执行（hook 在 abort 之前跑），
        // 所以栈能拿到；拿到之后进程才被 abort。
        let backtrace = std::backtrace::Backtrace::force_capture().to_string();

        record(&Report {
            kind: "panic",
            summary: format!("{payload} @ {location}"),
            detail: backtrace,
        });
    }));
}

fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    if let Some(s) = info.payload().downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = info.payload().downcast_ref::<String>() {
        s.clone()
    } else {
        "(payload 不是字符串)".to_string()
    }
}

// ───────────────────────── SEH ─────────────────────────

#[cfg(windows)]
fn install_seh_filter() {
    // 注意两个版本差异，都是编译错误逼出来的（`windows 0.62.2`）：
    //
    // 1. `EXCEPTION_CONTINUE_SEARCH` 不在 `Foundation` 下，在
    //    `System::Diagnostics::Debug` 下，且**类型是 `i32`**
    //    （`windows-0.62.2/src/Windows/Win32/System/Diagnostics/Debug/mod.rs:3305`）；
    // 2. `EXCEPTION_RECORD::ExceptionCode` 是 `NTSTATUS`（newtype），
    //    不是裸 `u32`（同文件 `:3331`），取 `.0` 才是数值。
    use windows::Win32::System::Diagnostics::Debug::{
        SetUnhandledExceptionFilter, EXCEPTION_CONTINUE_SEARCH, EXCEPTION_POINTERS,
    };

    unsafe extern "system" fn filter(info: *const EXCEPTION_POINTERS) -> i32 {
        // 这个函数运行在**异常上下文里**，能用的东西极少：不能 panic、不能
        // 长时间持锁、不能假设堆可用。所以只做「拼一段固定格式文本然后写出去」。
        let mut detail = String::with_capacity(512);
        let mut code: u32 = 0;

        if !info.is_null() {
            let record = unsafe { (*info).ExceptionRecord };
            if !record.is_null() {
                code = unsafe { (*record).ExceptionCode.0 } as u32;
                let address = unsafe { (*record).ExceptionAddress };
                let count = unsafe { (*record).NumberParameters } as usize;
                detail.push_str(&format!("exceptionCode : 0x{code:08X}\n"));
                detail.push_str(&format!("exceptionAddr : {address:p}\n"));

                // 0xC0000005 = 访问违例：参数 0 是「读还是写」，参数 1 是访问的地址。
                // 这两个值决定了是「空指针解引用」还是「野指针写了别人的内存」。
                if code == 0xC000_0005 && count >= 2 {
                    let op = unsafe { (*record).ExceptionInformation[0] };
                    let target = unsafe { (*record).ExceptionInformation[1] };
                    let op_text = match op {
                        0 => "读取",
                        1 => "写入",
                        8 => "执行",
                        _ => "未知",
                    };
                    detail.push_str(&format!("accessViolation: {op_text} 地址 0x{target:X}\n"));
                }
            }
        }

        detail.push_str(&describe_code(code));

        // 栈在 SEH 上下文里抓：`Backtrace::force_capture` 会走 dbghelp，
        // 在异常上下文里**不保证**能跑通（可能重入、可能分配）。
        // 所以包一层 `catch_unwind`，失败就算了 —— 拿到 code + 地址已经比现在强。
        let stack = std::panic::catch_unwind(std::backtrace::Backtrace::force_capture)
            .map(|b| b.to_string())
            .unwrap_or_else(|_| "(栈抓取失败，异常上下文里 Backtrace 不可用)\n".to_string());
        detail.push_str("---- backtrace ----\n");
        detail.push_str(&stack);

        record(&Report {
            kind: "seh",
            summary: "未处理的结构化异常（SetUnhandledExceptionFilter）".to_string(),
            detail,
        });

        // CONTINUE_SEARCH：交给系统继续走默认处理（WER / 终止进程）。
        // 不返回 EXCEPTION_EXECUTE_HANDLER —— 那会把异常吞掉，进程带着脏状态活下去。
        EXCEPTION_CONTINUE_SEARCH
    }

    unsafe {
        SetUnhandledExceptionFilter(Some(filter));
    }
}

#[cfg(not(windows))]
fn install_seh_filter() {}

/// 常见异常码的人话解释。查表比每次现搜快，也让现场文件自解释。
fn describe_code(code: u32) -> String {
    let text = match code {
        0xC000_0005 => "STATUS_ACCESS_VIOLATION —— 访问违例（读写非法地址）",
        0xC000_0374 => {
            "STATUS_HEAP_CORRUPTION —— 堆损坏。\
             **注意**：这个码通常走 RaiseFailFastException，收不到这里；\
             真收到了说明是普通异常分发路径"
        }
        0xC000_001D => "STATUS_ILLEGAL_INSTRUCTION —— 非法指令",
        0xC000_0094 => "STATUS_STACK_OVERFLOW —— 栈溢出（可能是无限递归）",
        0xC000_00FD => "STATUS_STACK_BUFFER_OVERRUN —— GS 检查失败（/GS 栈保护）",
        0x8000_0003 => "STATUS_BREAKPOINT —— 断点（调试器 / int3）",
        0xE06D_7363 => "MSVC C++ 异常（0xE06D7363 = 'msc'）",
        _ => "未知异常码",
    };
    format!("explain : {text}\n")
}
