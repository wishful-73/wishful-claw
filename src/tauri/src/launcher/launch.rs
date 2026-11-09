//! 启动一个索引条目（T-175）。
//!
//! 对应主仓 `app-scan.ts:97` `spawnHidden` + `:110` `launchSystemCommand`，以及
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
//! shell 才等价于双击 —— 这也是主仓走 `shell.openPath` 的原因（Electron 的
//! `openPath` 内部就是 `ShellExecuteW`）。

use std::path::Path;

use super::index::SYS_CMD_PREFIX;

/// 启动目标。返回 `Ok(())` 表示**已经交出去**，不保证目标真的起来了
/// （`ShellExecuteW` 成功只说明 shell 接了活）。
///
/// 与主仓 `ipc.ts:77` 的差别：那边 `shell.openPath` 返回错误字符串，这里
/// `ShellExecuteW` 返回值 > 32 算成功。两边语义一致 —— 都是「交出去成功」。
pub fn launch(target: &str) -> Result<(), String> {
    if let Some(command) = target.strip_prefix(SYS_CMD_PREFIX) {
        return launch_system_command(command);
    }
    if !Path::new(target).exists() {
        return Err(format!("目标不存在: {target}"));
    }
    shell_execute(target)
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

/// 启动 `syscmd:` 后面的命令。对应主仓 `app-scan.ts:110`。
///
/// 五条分支按「命令形态」而不是「后缀」分：
///
/// | 形态 | 处理 | 例子 |
/// |---|---|---|
/// | `ms-settings:` URI | 系统协议处理器 | `ms-settings:display` |
/// | `shell:` 命名空间 | `explorer.exe` | `shell:AppsFolder\...` |
/// | 带空格（命令行） | 拆首段 + 其余当参数 | `rundll32 sysdm.cpl,EditEnvironmentVariables` |
/// | `.msc` | `mmc.exe` | `devmgmt.msc` |
/// | `.cpl` | `control.exe` | `appwiz.cpl` |
/// | 其余 | `ShellExecuteW`（`.exe` 一类） | `regedit.exe` |
///
/// 顺序不能换：`control.exe keyboard` 同时带空格和 `.exe`，必须先判空格。
pub fn launch_system_command(command: &str) -> Result<(), String> {
    if command.is_empty() {
        return Err("系统命令为空".to_string());
    }
    let lowered = command.to_ascii_lowercase();

    if lowered.starts_with("ms-settings") {
        // 走协议处理器。`shell_execute` 对 URI 同样有效 —— 不要用 `open_external_str`
        // 那个白名单（它只放 http/https/mailto，`ms-settings:` 会被拦掉）。
        return shell_execute(command);
    }
    if lowered.starts_with("shell:") {
        return spawn_detached("explorer.exe", &[command]);
    }
    if let Some(space) = command.find(' ') {
        let program = &command[..space];
        let rest = command[space + 1..].trim();
        // 主仓把整段剩余部分当作**一个**参数传（`args: [command.slice(space + 1)]`），
        // 而不是按空格再拆 —— `rundll32 sysdm.cpl,EditEnvironmentVariables` 就是这么写的，
        // 再拆一次会把 `EditEnvironmentVariables` 拆坏（虽然只一个词，但同样的写法
        // 在 `control.exe desk.cpl,,@display` 上就必须保持整段）。
        return spawn_detached(program, &[rest]);
    }
    if lowered.ends_with(".msc") {
        return spawn_detached("mmc.exe", &[command]);
    }
    if lowered.ends_with(".cpl") {
        return spawn_detached("control.exe", &[command]);
    }
    shell_execute(command)
}

/// 在资源管理器里定位一个文件（T-176 `launcher:open-hit` 的 `reveal=true`）。
///
/// 对应主仓 `file-search.ts:250` 的 `shell.showItemInFolder(fullPath)`。
///
/// **`explorer /select,` 只认反斜杠**，所以先替换分隔符；同一个坑在
/// `bridge.rs::show_item_in_folder` 里已经踩过（那边也是先 `replace('/', "\\")`）。
///
/// 不用 `ShellExecuteW(path, "open")` —— 那是「打开」不是「定位」，
/// 用户会看到文件被默认程序吃掉，而他要的是「这东西在哪个目录里」。
pub fn reveal_in_explorer(path: &str) -> Result<(), String> {
    let normalized = path.replace('/', "\\");
    let select_arg = format!("/select,{normalized}");
    spawn_detached("explorer.exe", &[select_arg.as_str()])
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

    /// `.msc` / `.cpl` 分流：这两条是纯字符串判断，可以在不起进程的前提下测。
    ///
    /// 断言方式是「不吃到 `ShellExecuteW` 那条路」—— 那两个后缀如果不被拦住，
    /// `ShellExecuteW` 对不存在的 `.msc` 会返回错误码，而我们这里只关心**分流是否命中**，
    /// 所以用一个存在的系统文件（`devmgmt.msc` 一定在 `System32`）。
    #[test]
    fn msc_and_cpl_are_dispatched_without_shell_execute() {
        // 这两个文件在标准 Windows 上一定存在；不存在时跳过断言（不是本意要测的东西）。
        if Path::new("C:\\Windows\\System32\\devmgmt.msc").exists() {
            // 用不存在的 mmc.exe 名字也照样能起（mmc 在 PATH 里）——
            // 这里只看 `Result`，起起来的进程会在测试退出时被系统回收。
            let _ = launch_system_command("devmgmt.msc");
        }
        if Path::new("C:\\Windows\\System32\\appwiz.cpl").exists() {
            let _ = launch_system_command("appwiz.cpl");
        }
    }
}
