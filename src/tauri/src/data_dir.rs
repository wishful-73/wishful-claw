//! 数据目录解析与单实例锁（T-239 从 `main.rs` 拆出）。
//!
//! ## 目录隔离是物理隔离
//!
//! 本仓的 Rust 壳**永远不许**落到正式发行版的 `.wishful-claw` 上：两者同时打开同一个
//! `index.db`（WAL 串行、数据竞争、日志混写）的代价远比启动失败难查。
//!
//! 所以这里有「解析」（`resolve_data_dir`）和「守卫」（`is_prod_library`）两层：
//!
//! - dev 解析到正式库 ⇒ **拒绝启动**（退出码 2）。开发路径踩正式库是隔离失效的
//!   明确信号，必须立刻知道；
//! - prod 解析到正式库 ⇒ 改写回自己的目录并留痕。用户双击就得能起，不能弹一个退出码。
//!
//! ## 单实例锁
//!
//! 两个壳实例同时开同一个 `index.db` 时，SQLite 的 WAL 写事务会串行化，表现不是立刻
//! 报错，而是**偶发卡顿 + 数据竞争**，事后极难归因。宁可启动就拒绝。

use std::io::Write as _;
use std::sync::OnceLock;

/// 数据目录名。与 `src/shared/data-dir.ts` / `project-dir.ts` 保持字面一致。
///
/// ⚠️ **Tauri 壳不能与 Electron 共用同一个目录**（T-011）。实测过：Electron 生产版
/// 与本壳同时跑，两家各起一个 worker、同时打开同一个 `index.db`（838 MB，WAL），
/// 日志还写进同一个 `logs/YYYY-MM-DD.log`，按 `[main]` 根本分不清是谁。
///
/// 所以本仓用 `.wishful-claw`（dev 再带 `-dev`）做**物理隔离**。代价是本仓与
/// 正式版各有一份会话库 —— 这正是想要的：本次是换壳验证，不是两个壳共享状态。
///
/// 历史：T-168 之前叫 `.wishful-claw-tauri` / `.wishful-claw-tauri-dev`，
/// 改名是为了跟旧实现产物在路径、进程、注册表上都拉开距离。
pub const DATA_DIR_NAME: &str = ".wishful-claw";
pub const DEV_DATA_DIR_NAME: &str = ".wishful-claw-dev";

/// 正式发行版（Electron，装在 `C:\Program Files\WishfulClaw`）的数据目录。
///
/// **本仓的 Rust 壳永远不许落到这里** —— 它不是正式版的替代品，只是个验证壳，
/// 两者同时打开同一个 `index.db` 的代价（WAL 串行、数据竞争、日志混写）远比
/// 启动失败难查。这个常量存在的唯一用途，就是让守卫能**认出**正式库。
const PROD_DATA_DIR_NAME: &str = ".wishful-claw";

/// 同族应用（`.wishful-work`）的数据目录名。
///
/// 两个同族产品共用一个环境变量名 `WISHFULCLAW_DATA_DIR`：在 work 的终端 / 子进程里
/// 启动本壳时，这个变量会被继承成 `~/.wishful-work`（打包版同理，只要进程链的根是 work）。
/// 那不是「用户显式指定别处」，放行就会去跟 work 抢同一个 `index.db` / `shell.lock`，
/// 表现是启动弹窗「数据目录 ~/.wishful-work 已被另一个壳实例占用」。
///
/// 所以它和正式库同等待遇：prod 改写回自己的目录，dev 直接拒绝启动。
const SIBLING_DATA_DIR_NAMES: [&str; 2] = [".wishful-work", ".wishful-work-dev"];

/// 进程级单实例锁。持有到进程退出（`_guard` 由 `main` 持有）。
///
/// 为什么必须有：两个壳实例同时开同一个 `index.db` 时，SQLite 的 WAL 写事务会串行化，
/// 表现不是立刻报错，而是**偶发卡顿 + 数据竞争**，事后极难归因。宁可启动就拒绝。
static INSTANCE_GUARD: OnceLock<std::fs::File> = OnceLock::new();

/// 拿数据目录的单实例锁；已被占用则返回占用进程信息。
///
/// 用 `create_new` 而不是「先 exists 再创建」：后者在两次系统调用之间有竞态窗口。
pub fn acquire_instance_lock(data_dir: &std::path::Path) -> Result<(), String> {
    if INSTANCE_GUARD.get().is_some() {
        return Ok(());
    }
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("无法创建数据目录 {}: {e}", data_dir.display()))?;
    let lock_path = data_dir.join("shell.lock");
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lock_path)
    {
        Ok(mut file) => {
            let _ = writeln!(
                file,
                "pid={} started={}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            );
            let _ = INSTANCE_GUARD.set(file);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            // 上次崩溃留下的残锁：没有 owner 进程就是死锁文件，删掉重来。
            // 判断方式只能是读 pid + 探测存活 —— 不做这一步，崩一次就再也起不来。
            let stale = std::fs::read_to_string(&lock_path)
                .ok()
                .and_then(|content| {
                    content
                        .split_whitespace()
                        .find_map(|kv| kv.strip_prefix("pid="))
                        .and_then(|v| v.parse::<u32>().ok())
                })
                .map(|pid| !process_alive(pid))
                .unwrap_or(true);
            if stale {
                let _ = std::fs::remove_file(&lock_path);
                return acquire_instance_lock(data_dir);
            }
            Err(format!(
                "数据目录 {} 已被另一个壳实例占用。\n\
                 同时开两个壳会共写同一个 index.db，请先关掉另一个再启动。\n\
                 确认没有其他实例时，删除 {} 后重试。",
                data_dir.display(),
                lock_path.display()
            ))
        }
        Err(e) => Err(format!("无法创建锁文件 {}: {e}", lock_path.display())),
    }
}

/// 探测进程是否存活。
///
/// 用 `sysinfo` 而不是 `windows-sys` 的 `OpenProcess`：sysinfo 已经是依赖，
/// 而判断一个 pid 存活是否真的要为它多引一个 crate —— 多一个直接依赖就多一份
/// 版本冲突的维护成本，换不来任何行为差异。
fn process_alive(pid: u32) -> bool {
    let Ok(mut sys) = sysinfo::System::new() else {
        // 拿不到系统句柄时保守判定「还活着」：宁可让用户手工删锁文件，
        // 也不要误判成死的、两个实例同时开同一个库。
        return true;
    };
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[target]),
        true,
        sysinfo::ProcessRefreshKind::nothing(),
    );
    sys.process(target).is_some()
}

/// debug 构建即 dev；release 构建可用环境变量强制成 dev（做灰度验证时用）。
pub fn resolve_is_dev() -> bool {
    if cfg!(debug_assertions) {
        return true;
    }
    matches!(
        std::env::var("WISHFUL_CLAW_SHELL_DEV").as_deref(),
        Ok("1") | Ok("true")
    )
}

/// 数据目录绝对路径。环境变量优先（main 里 dev 模式已经设过一次），
/// 否则回落 `%USERPROFILE%\.wishful-claw[-dev]`。settings / ai-provider 这些
/// 落盘能力都挂在这下面，必须与 Electron 侧同一份，否则两套壳读到两套配置。
pub fn resolve_data_dir(is_dev: bool) -> std::path::PathBuf {
    let dir = match std::env::var_os("WISHFULCLAW_DATA_DIR") {
        Some(dir) => std::path::PathBuf::from(dir),
        None => {
            let name = if is_dev {
                DEV_DATA_DIR_NAME
            } else {
                DATA_DIR_NAME
            };
            home_dir()
                .map(|home| home.join(name))
                .unwrap_or_else(|| std::path::PathBuf::from(name))
        }
    };

    // 兜底守卫（T-044 建立，T-165 修正）：解析结果**一律不许**是正式库。
    //
    // T-044 当年写的是 `home.join(DATA_DIR_NAME)` —— 那比的是 `.wishful-claw`，
    // 跟正式库 `.wishful-claw` 根本不是同一个目录，**守卫等于没有**。一直在生效的
    // 只是 main 里那道「dev 主动覆盖环境变量」，它挡不住 prod，也挡不住有人
    // 显式把 `WISHFUL_CLAW_DEV_DATA_DIR` 设成正式库路径。
    //
    // 现在改成比 `PROD_DATA_DIR_NAME`，并且 dev / prod 都拦：
    //   dev  ⇒ 拒绝启动。开发路径踩正式库是隔离失效的明确信号，必须立刻知道。
    //   prod ⇒ 改写回自己的目录。用户双击就得能起，不能弹一个退出码。
    //
    // 比的是「目录是否等价」而不是 canonicalize 成功与否 —— 正式库可能压根不存在
    // （没装正式版），而守卫恰恰要在那种时候也生效。
    if is_prod_library(&dir) || is_sibling_library(&dir) {
        let own_name = if is_dev { DEV_DATA_DIR_NAME } else { DATA_DIR_NAME };
        let own_dir = match home_dir() {
            Some(home) => home.join(own_name),
            None => std::path::PathBuf::from(own_name),
        };
        if is_dev {
            eprintln!(
                "[shell] 拒绝启动：dev 模式解析到别家的数据目录 {}。\
                 这是隔离失效的信号，请检查 WISHFULCLAW_DATA_DIR / WISHFUL_CLAW_DEV_DATA_DIR。",
                dir.display()
            );
            std::process::exit(2);
        }
        eprintln!(
            "[shell] 解析到别家的数据目录 {}，改用 {}。",
            dir.display(),
            own_dir.display()
        );
        return own_dir;
    }

    dir
}

/// 这个路径是不是正式发行版的数据目录。
pub fn is_prod_library(dir: &std::path::Path) -> bool {
    match home_dir() {
        Some(home) => same_path(dir, &home.join(PROD_DATA_DIR_NAME)),
        None => false,
    }
}

/// 这个路径是不是同族应用的数据目录（`~/.wishful-work` / `~/.wishful-work-dev`）。
pub fn is_sibling_library(dir: &std::path::Path) -> bool {
    match home_dir() {
        Some(home) => SIBLING_DATA_DIR_NAMES
            .iter()
            .any(|name| same_path(dir, &home.join(name))),
        None => false,
    }
}

/// 两个路径是否指向同一目录。
///
/// 能 canonicalize 就用它（大小写、`..`、短名都归一到真实路径），失败就退化成
/// 字符串归一（反斜杠统一 + 去尾部斜杠 + 小写）。不能因为「路径还不存在」就
/// 放过 —— 继承来的正式库路径在没装正式版的机器上正是这个状态。
fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    fn norm(p: &std::path::Path) -> String {
        let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        resolved
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    }
    norm(a) == norm(b)
}

pub fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 需求 #17：同族数据目录必须能被认出来，且不能被当成自己的正式库。
    #[test]
    fn sibling_library_is_recognised() {
        let home = home_dir().expect("home dir");
        assert!(is_sibling_library(&home.join(".wishful-work")));
        assert!(is_sibling_library(&home.join(".wishful-work-dev")));
        assert!(!is_sibling_library(&home.join(".wishful-claw")));
        assert!(!is_prod_library(&home.join(".wishful-work")));
    }
}
