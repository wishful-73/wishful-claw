//! 启动一个索引条目（T-175）。
//!
//! 对应旧实现 `app-scan.ts:97` `spawnHidden` + `:110` `launchSystemCommand`，以及
//! `ipc.ts:67` 里 `launcher:launch` 的分流。
//!
//! ## 为什么不用 `rundll32 url.dll,FileProtocolHandler`
//!
//! `bridge.rs::open_path` 用的是那条（它服务「用系统默认程序打开任意文件」）。
//! 这里**不能**照抄：
//!
//! - 那条走的是 `url.dll` 的协议处理器，对 `.lnk` 会**先解析再打开目标**，
//!   但会丢掉 `.lnk` 里的工作目录与启动参数 —— 有些应用（比如 Visual Studio
//!   的快捷方式）依赖 `Start in` 才能正常启动。
//! - 而且它不接受「带参数的命令行」，而 `syscmd:` 那一批（`rundll32 sysdm.cpl,
//!   EditEnvironmentVariables`、`control.exe keyboard`）必须能带参数。
//!
//! 所以三类目标分开走：`.lnk` / `.exe` → `ShellExecuteW`（等价双击）；
//! `syscmd:` → 按命令形态分流（见 [`launch_system_command`]）。
//!
//! ## `ShellExecuteW` 而不是 `Command::new`
//!
//! `Command::new("x.lnk")` 会直接失败（`lnk` 不是可执行映像）。`.lnk` 只有交给
//! shell 才等价于双击 —— 这也是旧实现走 `shell.openPath` 的原因（Electron 的
//! `openPath` 内部就是 `ShellExecuteW`）。

use std::path::Path;

use super::index::SYS_CMD_PREFIX;

/// 启动目标。返回 `Ok(())` 表示**已经交出去**，不保证目标真的起来了
/// （`ShellExecuteW` 成功只说明 shell 接了活）。
///
/// 与旧实现 `ipc.ts:77` 的差别：那边 `shell.openPath` 返回错误字符串，这里
/// `ShellExecuteW` 返回值 > 32 算成功。两边语义一致 —— 都是「交出去成功」。
pub fn launch(target: &str) -> Result<(), String> {
    if let Some(command) = target.strip_prefix(SYS_CMD_PREFIX) {
        return launch_system_command(command);
    }
    // `shell:` 命名空间（T-358 的 UWP 条目）：不是文件系统路径，
    // 判存在一定为假 —— 交给 `explorer.exe`，与 `SysCommand::Explorer` 同一条路。
    if is_shell_namespace(target) {
        return spawn_detached("explorer.exe", &[target]);
    }
    if !Path::new(target).exists() {
        return Err(format!("目标不存在: {target}"));
    }
    shell_execute(target)
}

/// 是不是 `shell:` 命名空间目标（`shell:AppsFolder\<AUMID>` 这类）。
///
/// 抽成函数只为了可测：真去 `launch` 一个命名空间目标会弹 Explorer，
/// 测试里只能断言这个判断本身。
pub fn is_shell_namespace(target: &str) -> bool {
    target.to_ascii_lowercase().starts_with("shell:")
}

/// `ShellExecuteW` 打开任意路径 —— 对 `.lnk` 等价于双击。
fn shell_execute(target: &str) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    // 安全：`ShellExecuteW` 只读这几个宽字符串，调用期间一直活着。
    let operation = HSTRING::from("open");
    let file = HSTRING::from(target);
    // `lpDirectory` 传 NULL 让 shell 自己决定（对 `.lnk` 就是它内部记的 Start in，
    // 显式传值反而会覆盖掉快捷方式里的设置）。
    let result = unsafe {
        ShellExecuteW(
            None,
            &operation,
            &file,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // Win32 约定：返回值 > 32 才算成功（≤ 32 是错误码，见 ShellExecute 文档表）。
    // `HINSTANCE` 在 windows 0.62 是个裸指针包装，按 usize 取。
    let code = result.0 as usize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!(
            "ShellExecuteW 失败（code {code}）: {target}"
        ))
    }
}

/// `syscmd:` 命令的分流结果。
///
/// **抽成数据而不是直接起进程**，是为了让分流逻辑可测而不用真启动程序 ——
/// 见 [`classify_system_command`] 的文档。
#[derive(Debug, PartialEq, Eq)]
pub enum SysCommand {
    /// `ms-settings:` / 无特殊形态的 `.exe`：交给 `ShellExecuteW`
    ShellExecute(String),
    /// `shell:` 命名空间：交给 `explorer.exe`
    Explorer(String),
    /// 带空格：首段当程序、其余整段当一个参数
    Spawn(String, String),
    /// `.msc`：交给 `mmc.exe`
    Mmc(String),
    /// `.cpl`：交给 `control.exe`
    ControlPanel(String),
}

/// 按「命令形态」分流，**纯函数，不启动任何东西**。
///
/// ## 为什么要有这个函数
///
/// 原来的测试直接调 [`launch_system_command`] 来断言分流命中，结果
/// **每次 `cargo test` 都真的弹出「设备管理器」和「程序和功能」窗口** ——
/// `spawn_detached` 是分离进程，注释里那句「测试退出时会被系统回收」是错的。
///
/// 分流本来就是纯字符串判断，抽出来以后测试只断言 [`SysCommand`] 变体，
/// 零副作用。
///
/// ## 顺序不能换
///
/// `control.exe keyboard` 同时带空格和 `.exe`，必须先判空格。
pub fn classify_system_command(command: &str) -> Result<SysCommand, String> {
    if command.is_empty() {
        return Err("系统命令为空".to_string());
    }
    let lowered = command.to_ascii_lowercase();

    if lowered.starts_with("ms-settings") {
        return Ok(SysCommand::ShellExecute(command.to_string()));
    }
    if lowered.starts_with("shell:") {
        return Ok(SysCommand::Explorer(command.to_string()));
    }
    if let Some(space) = command.find(' ') {
        let program = &command[..space];
        let rest = command[space + 1..].trim();
        // 旧实现把整段剩余部分当作**一个**参数传（`args: [command.slice(space + 1)]`），
        // 而不是按空格再拆 —— `rundll32 sysdm.cpl,EditEnvironmentVariables` 就是这么写的，
        // 再拆一次会把 `EditEnvironmentVariables` 拆坏（虽然只一个词，但同样的写法
        // 在 `control.exe desk.cpl,,@display` 上就必须保持整段）。
        return Ok(SysCommand::Spawn(program.to_string(), rest.to_string()));
    }
    if lowered.ends_with(".msc") {
        return Ok(SysCommand::Mmc(command.to_string()));
    }
    if lowered.ends_with(".cpl") {
        return Ok(SysCommand::ControlPanel(command.to_string()));
    }
    Ok(SysCommand::ShellExecute(command.to_string()))
}

/// 启动 `syscmd:` 后面的命令。对应旧实现 `app-scan.ts:110`。
///
/// 分流规则见 [`classify_system_command`]：
///
/// | 形态 | 处理 | 例子 |
/// |---|---|---|
/// | `ms-settings:` URI | 系统协议处理器 | `ms-settings:display` |
/// | `shell:` 命名空间 | `explorer.exe` | `shell:AppsFolder\...` |
/// | 带空格（命令行） | 拆首段 + 其余当参数 | `rundll32 sysdm.cpl,EditEnvironmentVariables` |
/// | `.msc` | `mmc.exe` | `devmgmt.msc` |
/// | `.cpl` | `control.exe` | `appwiz.cpl` |
/// | 其余 | `ShellExecuteW`（`.exe` 一类） | `regedit.exe` |
pub fn launch_system_command(command: &str) -> Result<(), String> {
    match classify_system_command(command)? {
        // 走协议处理器。`shell_execute` 对 URI 同样有效 —— 不要用 `open_external_str`
        // 那个白名单（它只放 http/https/mailto，`ms-settings:` 会被拦掉）。
        SysCommand::ShellExecute(target) => shell_execute(&target),
        SysCommand::Explorer(cmd) => spawn_detached("explorer.exe", &[&cmd]),
        SysCommand::Spawn(program, rest) => spawn_detached(&program, &[&rest]),
        SysCommand::Mmc(cmd) => spawn_detached("mmc.exe", &[&cmd]),
        SysCommand::ControlPanel(cmd) => spawn_detached("control.exe", &[&cmd]),
    }
}

/// 在资源管理器里定位一个文件（T-176 `launcher:open-hit` 的 `reveal=true`；T-701 改实现）。
///
/// 对应旧实现 `file-search.ts:250` 的 `shell.showItemInFolder(fullPath)`。Electron 的
/// `showItemInFolder` 内部就是 Shell API `SHOpenFolderAndSelectItems`，这里走同一条，
/// 换壳前后行为一致（T-701 起 `bridge::external::show_item_in_folder` 也复用本函数，
/// 全仓只留这一份实现）。
///
/// ## 为什么不再用 `explorer.exe /select,<路径>`（T-176 的旧实现，T-701 换掉）
///
/// - `/select,` 只是 `spawn_detached` 一个 explorer 进程，本进程拿不到成败，出问题
///   只能静默；
/// - 默认「不显示隐藏的项目」的机器上，对 `.xx` 隐藏目录（如 `.git`）里的条目，
///   explorer 会落到自己的默认落点「文档」页，既不进目录也不选中（T-701 的 bug）。
///   `SHOpenFolderAndSelectItems` 由 shell 直接吃 PIDL，不经过「路径字符串 → explorer
///   命令行」这一跳。
///
/// 历史注记：旧实现 `explorer /select,` 只认反斜杠，所以那时要先 `replace('/', "\\")`。
///
/// 不用 `ShellExecuteW(path, "open")` —— 那是「打开」不是「定位」，
/// 用户会看到文件被默认程序吃掉，而他要的是「这东西在哪个目录里」。
pub(crate) fn reveal_in_explorer(path: &str) -> Result<(), String> {
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};

    // COM 是**线程级**初始化（`icons.rs:144` 的 OnceLock 只适合那一次图标解析）：
    // 本函数跑在 Tauri 的 IPC 线程池上，每条线程都得自己初始化，且 STA 的引用计数
    // 要与 `CoUninitialize` 配对 —— 所以每次调用各来一次。
    //
    // - `S_OK` / `S_FALSE`（`is_ok()`）：本线程拿到初始化计数，末了必须 `CoUninitialize`；
    // - `RPC_E_CHANGED_MODE`（线程已是 MTA，见 `icons.rs:147`）：COM 已可用，继续往下走，
    //   但**不**反初始化（那次初始化不归我们）；
    // - 其它：初始化失败，返回 Err。
    let initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if !initialized.is_ok() && initialized != RPC_E_CHANGED_MODE {
        return Err(format!(
            "定位文件失败（CoInitializeEx 0x{:08X}）: {path}",
            initialized.0
        ));
    }

    let outcome = reveal_with_com(path);
    if initialized.is_ok() {
        unsafe { CoUninitialize() };
    }
    outcome
}

/// [`reveal_in_explorer`] 的本体：路径 → PIDL → `SHOpenFolderAndSelectItems` → 释放 PIDL。
///
/// 抽出来只为了让 COM 初始化/反初始化在一个出口配对，不管成功失败都走那一段。
fn reveal_with_com(path: &str) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{ILFree, SHOpenFolderAndSelectItems, SHParseDisplayName};

    // 转 UTF-16 并以 0 结尾（与 `icons.rs:153` 同写法）。
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();

    // SAFETY：`wide` 以 0 结尾且在本函数内保持存活；`SHParseDisplayName` 成功时
    // `pidl` 指向 shell 分配的 PIDL，下面无论成功失败都 `ILFree`。
    unsafe {
        if let Err(error) = SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None) {
            if !pidl.is_null() {
                ILFree(Some(pidl));
            }
            return Err(format!("定位文件失败（无法解析路径 {error}）: {path}"));
        }
        if pidl.is_null() {
            return Err(format!("定位文件失败（空 PIDL）: {path}"));
        }
        let opened = SHOpenFolderAndSelectItems(pidl, None, 0);
        ILFree(Some(pidl));
        opened.map_err(|error| {
            format!("定位文件失败（SHOpenFolderAndSelectItems: {error}）: {path}")
        })
    }
}

/// 起一个不等的子进程，三个标准流全部不接。
///
/// 与 `bridge.rs::spawn_detached` 是同一套做法，但**没有复用它**：
/// 那个是 `fn`（模块私有），而把它提成 `pub(crate)` 以后 `bridge` 就得对
/// `launcher` 暴露一个纯实现细节。两个十行的函数各自持有，比一个跨模块耦合便宜。
fn spawn_detached(program: &str, args: &[&str]) -> Result<(), String> {
    use std::process::{Command, Stdio};
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("无法启动 {program}: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 空目标必须明确报错，不能静默成功 —— 渲染层靠返回值决定要不要关面板。
    #[test]
    fn empty_system_command_is_an_error() {
        assert!(launch_system_command("").is_err());
    }

    /// 不存在的路径要在**起进程之前**就失败，否则用户会看到面板关了但什么都没发生。
    #[test]
    fn missing_target_is_reported_before_spawn() {
        let error = launch("C:\\definitely\\not\\here.exe").unwrap_err();
        assert!(error.contains("目标不存在"), "实际: {error}");
    }

    /// T-358：UWP 目标不是文件路径，不能走「目标不存在」那条分支。
    #[test]
    fn shell_namespace_targets_are_recognized() {
        assert!(is_shell_namespace(
            "shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"
        ));
        assert!(is_shell_namespace("SHELL:AppsFolder\\X!App"));
        assert!(!is_shell_namespace("C:\\Windows\\notepad.exe"));
    }

    /// 分流规则：只断言 [`SysCommand`] 变体，**一个进程都不起**。
    ///
    /// ## 这条测试的前身踩过大坑
    ///
    /// 原版直接调 `launch_system_command("appwiz.cpl")` 来「验证分流命中」，
    /// 而 `launch_system_command` 会真的 `spawn_detached("control.exe", ["appwiz.cpl"])`。
    /// 于是**每次 `cargo test` 都弹出「程序和功能」和「设备管理器」窗口**，
    /// 注释里「测试退出时会被系统回收」是错的 —— 分离进程不吃父进程生命周期。
    ///
    /// 分流本来就是纯字符串判断，没有任何理由真启动。以后加分支也只断言变体。
    #[test]
    fn system_commands_are_classified_without_spawning() {
        use SysCommand::*;

        assert_eq!(classify_system_command("").unwrap_err(), "系统命令为空");

        assert_eq!(
            classify_system_command("ms-settings:display").unwrap(),
            ShellExecute("ms-settings:display".to_string())
        );
        assert_eq!(
            classify_system_command("shell:AppsFolder").unwrap(),
            Explorer("shell:AppsFolder".to_string())
        );
        // 带空格的先判，所以 `control.exe keyboard` 命中 Spawn 而不是 .exe 兜底
        assert_eq!(
            classify_system_command("control.exe keyboard").unwrap(),
            Spawn("control.exe".to_string(), "keyboard".to_string())
        );
        // 剩余整段当一个参数，不再按空格拆
        assert_eq!(
            classify_system_command("rundll32 sysdm.cpl,EditEnvironmentVariables").unwrap(),
            Spawn(
                "rundll32".to_string(),
                "sysdm.cpl,EditEnvironmentVariables".to_string()
            )
        );
        assert_eq!(
            classify_system_command("control.exe desk.cpl,,@display").unwrap(),
            Spawn("control.exe".to_string(), "desk.cpl,,@display".to_string())
        );
        assert_eq!(
            classify_system_command("devmgmt.msc").unwrap(),
            Mmc("devmgmt.msc".to_string())
        );
        assert_eq!(
            classify_system_command("appwiz.cpl").unwrap(),
            ControlPanel("appwiz.cpl".to_string())
        );
        // 后缀判断不分大小写
        assert_eq!(
            classify_system_command("APPWIZ.CPL").unwrap(),
            ControlPanel("APPWIZ.CPL".to_string())
        );
        assert_eq!(
            classify_system_command("regedit.exe").unwrap(),
            ShellExecute("regedit.exe".to_string())
        );
    }
}
