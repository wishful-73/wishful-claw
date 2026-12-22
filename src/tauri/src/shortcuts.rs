//! 全局快捷键的**唯一注册入口**（T-174 剪贴板 + T-177 主窗口）。
//!
//! ## 为什么必须合成一个入口
//!
//! `tauri-plugin-global-shortcut` 的 `unregister_all()` 是**全局清空**，不是按窗口
//! 清空。所以「剪贴板注册一次、主窗口再注册一次」时，后注册的会把先注册的整组
//! 抹掉 —— 用户改一次主窗口键位，`Ctrl+Shift+V` 就静默失效，反之亦然。
//!
//! 两个模块各持一份配置（`clipboard_history::Store` / `main_window_config::Store`），
//! 但**注册动作只能有一份**：这里读两份配置，清空一次，按顺序全注册。
//!
//! ## 谁该调用
//!
//! - 启动时（`main.rs` setup 里）
//! - 任一配置被改时（`clipboard:update-config` / `main-window:update-config`）
//!
//! 不要在任何别处直接调 `app.global_shortcut()`。

use tauri::{AppHandle, Manager};

use crate::bridge::AppState;
/// 本次注册的结果。
///
/// 拆成三块而不是一个 bool：每个面板都要回自己的 `shortcutRegistered` 给渲染层
/// （旧实现 `MainWindowConfigUpdateResult` / `launcher:update-config` / 剪贴板
/// `clipboard:update-config`，T-678 起三条通道同形状）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ApplyResult {
    /// 剪贴板面板的键位全部注册成功（空列表算成功）。
    pub clipboard_ok: bool,
    /// 主窗口的键位全部注册成功（空列表 / 总开关关闭算成功）。
    pub main_window_ok: bool,
    /// 快捷启动的键位全部注册成功（空列表 / 总开关关闭算成功）。
    pub launcher_ok: bool,
}

/// 按两份当前配置重新注册全部快捷键。
///
/// 失败**不致命**：`Ctrl+Shift+V` 常被输入法 / 其它工具占用，注册失败时用户至少
/// 还能从托盘或设置里换一个键，不能因为注册不上就让启动失败。
///
/// ## T-308：优先走低级键盘钩子，失败才回退 `RegisterHotKey`
///
/// `Alt+Space` 是系统菜单的硬编码快捷键，`RegisterHotKey` 的判定在消息投递之后，
/// 抢不过 `DefWindowProc` —— 而且它还会**返回成功**，界面显示「已注册」而按下去
/// 没反应。钩子（`shortcut_hook`）在按键进消息队列之前就吞掉，才真正赢。
///
/// 回退路径保留：安全软件可能拦 `SetWindowsHookExW`。那种情况下 `Ctrl+Shift+V`
/// 这类不冲突的键位仍应可用，只有 `Alt+Space` 会失效 —— 比整组全废好。
pub fn apply(app: &AppHandle) -> ApplyResult {
    let Some(state) = app.try_state::<AppState>() else {
        // 理论上不会发生（setup 里 AppState 先 manage 再调用）。真发生了就返回
        // 全 false —— 报 true 会让设置面板显示「已注册」，而实际是没注册过。
        crate::log::log_from("shortcut", "AppState 未就绪，快捷键未注册");
        return ApplyResult {
            clipboard_ok: false,
            main_window_ok: false,
            launcher_ok: false,
        };
    };

    let clipboard = state.clipboard.config();
    let clipboard_list = if clipboard.enabled {
        clipboard.accelerators.clone()
    } else {
        Vec::new()
    };

    let main_window = state.main_window.config();
    let main_list = if main_window.enabled {
        main_window.accelerators.clone()
    } else {
        Vec::new()
    };

    // T-175：快捷启动。默认 `Alt+Space`（有默认值，与主窗口相反 ——
    // 启动器没键位等于没功能，见 `launcher/config.rs` 模块头）。
    let launcher = state.launcher.config();
    let launcher_list = if launcher.enabled {
        launcher.accelerators.clone()
    } else {
        Vec::new()
    };

    if hook_ready(app) {
        return apply_via_hook(app, &clipboard_list, &main_list, &launcher_list);
    }

    apply_via_plugin(app, &clipboard_list, &main_list, &launcher_list)
}

/// 钩子是否已装上；没装就装一次。
///
/// 进程内只能装一个 `WH_KEYBOARD_LL` 钩子（每装一个就多一层回调），所以这里做成
/// **惰性单例**：第一次 `apply()` 时装，之后只查标志。
///
/// 动作从钩子线程投回来后，用 `run_on_main_thread` 回到主线程执行 —— 回调里
/// 直接调 Tauri 会阻塞全系统按键输入（见 `shortcut_hook` 模块头）。
fn hook_ready(app: &AppHandle) -> bool {
    use std::sync::OnceLock;

    static INSTALLED: OnceLock<bool> = OnceLock::new();

    *INSTALLED.get_or_init(|| {
        // T-373：诊断开关 —— 强制走回退车道。
        //
        // 「钩子被安全软件拦掉」那类机器（`Alt+Space` 弹系统菜单的那台）平时没法
        // 现成复现，设 `WISHFUL_CLAW_NO_SHORTCUT_HOOK=1` 就能把同一台机器拉回回退
        // 车道，验证设置页的提示与判定是不是真的生效。不设它一切照旧。
        if std::env::var("WISHFUL_CLAW_NO_SHORTCUT_HOOK").as_deref() == Ok("1") {
            crate::log::log_from(
                "shortcut",
                "WISHFUL_CLAW_NO_SHORTCUT_HOOK=1：按诊断要求跳过钩子，走 RegisterHotKey 回退车道",
            );
            return false;
        }

        // T-549：通道里除了动作 id 还带**按下时刻**。
        //
        // 不带它的话，「建窗期间按下的那几次」没法被认出来：它们在 `run_on_main_thread`
        // 里排队，等 build 结束、`CREATING` 早就复位了才执行，照样把刚 show 出来的
        // 窗口 toggle 掉。带上时刻，收端才能判断「这次按键发生在窗口出现之前」。
        let (tx, rx) = std::sync::mpsc::channel::<(
            &'static str,
            u64,
            crate::shortcut_hook::ModifierRelease,
        )>();
        if !crate::shortcut_hook::install(tx) {
            return false;
        }

        let handle = app.clone();
        // 专职收件线程：只做转发，不碰配置。
        std::thread::Builder::new()
            .name("shortcut-dispatch".into())
            .spawn(move || {
                for (id, hit_ms, release) in rx {
                    let handle = handle.clone();
                    let inner = handle.clone();
                    // 主线程执行动作。投递失败（窗口已销毁）就忽略。
                    let _ = handle.run_on_main_thread(move || dispatch(&inner, id, hit_ms));
                    // T-677：修饰键的合成 KEYUP 在钩子线程之外发，先排好动作再补发，
                    // 不让 SendInput 的可能阻塞拖慢窗口显示。
                    crate::shortcut_hook::release_hit_modifiers(release);
                }
            })
            .ok();

        true
    })
}

/// 执行一个快捷键动作。**在主线程调用**。
///
/// `hit_ms` 是按键**被钩子命中的时刻**（与 `launcher::window::now_ms` 同一基准）。
/// 排队期间它不会变，所以能拿它和「窗口何时出现的」作比较。
fn dispatch(app: &AppHandle, id: &'static str, hit_ms: u64) {
    // T-549：与钩子里的「命中」那行配对，两者时间差就是投递到主线程的延迟。
    if crate::shortcut_hook::diag_enabled() {
        crate::log::log_from("shortcut", &format!("主线程开始执行 {id}"));
    }
    match id {
        "clipboard" => crate::clipboard_window::toggle_from_shortcut_at(app, hit_ms),
        "main-window" => crate::tray::toggle_main_window(app),
        "launcher" => crate::launcher::toggle_from_shortcut_at(app, hit_ms),
        other => crate::log::log_from("shortcut", &format!("未知快捷键动作: {other}")),
    }
}

/// 钩子车道：把三组键位交给 `shortcut_hook`。
///
/// 钩子命中后只把 id 投回来，**动作必须在主线程执行** —— 钩子回调里不能碰 Tauri
/// （见 `shortcut_hook` 模块头最后一段）。
fn apply_via_hook(
    app: &AppHandle,
    clipboard_list: &[String],
    main_list: &[String],
    launcher_list: &[String],
) -> ApplyResult {
    let mut specs = Vec::new();
    let mut clipboard_ok = true;
    let mut main_window_ok = true;
    let mut launcher_ok = true;

    // 解析失败要分别记账：某个键写错了不该拖累别的组。
    let mut collect = |list: &[String], tag: &str, id: &'static str, ok: &mut bool| {
        for raw in list {
            match crate::shortcut_hook::parse(id, raw) {
                Some(spec) => specs.push(spec),
                None => {
                    crate::log::log_from(tag, &format!("快捷键 `{raw}` 解析失败，已跳过"));
                    *ok = false;
                }
            }
        }
    };
    collect(clipboard_list, "clipboard", "clipboard", &mut clipboard_ok);
    collect(main_list, "main-window", "main-window", &mut main_window_ok);
    collect(launcher_list, "launcher", "launcher", &mut launcher_ok);

    if !crate::shortcut_hook::set_hotkeys(specs) {
        // 理论上不会发生：`hook_ready` 已确认装上了。真发生了当回退处理。
        crate::log::log_from("shortcut", "钩子键位表更新失败，回退到 RegisterHotKey");
        return apply_via_plugin(app, clipboard_list, main_list, launcher_list);
    }

    // 钩子不存在「某键被别的程序占用」的概念 —— 除非安全软件拦了钩子本身，
    // 否则注册就是成功。这里如实返回：只有解析失败才算失败。
    ApplyResult {
        clipboard_ok,
        main_window_ok,
        launcher_ok,
    }
}

/// 插件车道（回退路径）：原来的 `RegisterHotKey` 实现，行为不变。
fn apply_via_plugin(
    app: &AppHandle,
    clipboard_list: &[String],
    main_list: &[String],
    launcher_list: &[String],
) -> ApplyResult {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    // 全清一次。两个模块共用这一条，见模块头。
    let _ = app.global_shortcut().unregister_all();

    let clipboard_ok = register_toggle(
        app,
        clipboard_list,
        "clipboard",
        |app| {
            if let Err(error) = crate::clipboard_window::toggle(app) {
                crate::log::log_from("clipboard", &format!("切换剪贴板面板失败: {error}"));
            }
        },
    );

    let main_window_ok = register_toggle(app, main_list, "main-window", |app| {
        crate::tray::toggle_main_window(app);
    });

    let launcher_ok = register_toggle(app, launcher_list, "launcher", |app| {
        crate::launcher::toggle_from_shortcut(app);
    });

    ApplyResult {
        clipboard_ok,
        main_window_ok,
        launcher_ok,
    }
}

/// T-330：设置页录入快捷键 —— 让壳侧钩子进入捕获模式。
///
/// 为什么非得走壳：`Alt+Space` 在进系统消息队列之前就被 `DefWindowProc`
/// 解释成 `SC_KEYMENU`（弹窗口菜单），WebView2 页面根本收不到这次 keydown。
/// 渲染层再怎么写 `onKeyDown` 都等不到它 —— 实测就是系统菜单弹出来、
/// 输入框一动不动。只有最底层的 `WH_KEYBOARD_LL` 看得见它。
///
/// 捕获到第一个完整组合后，钩子自动退出捕获模式（不会一直吞键），
/// 结果以 `shortcut:captured` 事件推回渲染层。
#[tauri::command]
pub async fn shortcut_capture_start(app: AppHandle) -> Result<bool, String> {
    let (tx, rx) = std::sync::mpsc::channel::<(String, bool)>();

    if !crate::shortcut_hook::start_capture(tx) {
        return Ok(false);
    }

    let handle = app.clone();
    // 钩子回调在钩子线程，emit 也必须在主线程（同 `hook_ready` 的理由）。
    std::thread::Builder::new()
        .name("shortcut-capture".into())
        .spawn(move || {
            if let Ok((accelerator, is_cancel)) = rx.recv() {
                // 落一行日志：录制结果只显在设置页那一行里，关掉页面就什么都不剩。
                // T-338 连着两次「只录到 Space」都只能靠老大口述现象，这次先把事实存下来。
                crate::log::log_from(
                    "shortcut",
                    &format!("捕获结果：{accelerator}（cancel={is_cancel}）"),
                );
                let inner = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    crate::events::emit_to_renderer(
                        &inner,
                        "shortcut:captured",
                        serde_json::json!({
                            "accelerator": accelerator,
                            "cancel": is_cancel,
                        }),
                    );
                });
            }
        })
        .ok();

    Ok(true)
}

/// T-330：退出捕获模式（用户点取消、或录制组件卸载）。
#[tauri::command]
pub fn shortcut_capture_stop() {
    crate::shortcut_hook::stop_capture();
}

/// 注册一组「按下即切换」的键位。返回是否全部成功。
///
/// `F` 要求 `Clone` 而不是取引用：`on_shortcut` 的回调必须是 `'static`，
/// 而 `&F` 的生命周期只到本函数返回。每个键位克隆一份闭包是最省事的写法
/// （闭包本身只捕获一个 `&'static str` 之类的轻量值）。
fn register_toggle<F>(app: &AppHandle, accelerators: &[String], tag: &str, action: F) -> bool
where
    F: Fn(&AppHandle) + Send + Sync + Clone + 'static,
{
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    if accelerators.is_empty() {
        // 没有要注册的，不算失败 —— 「一个都不绑」是合法配置。
        return true;
    }

    let manager = app.global_shortcut();
    let mut all_ok = true;
    for raw in accelerators {
        // T-373：回退车道上、系统独占的组合**必须**记失败。
        //
        // 这里以前是直推给 `RegisterHotKey` —— 它对 `Alt+Space` 会一口回「成功」，
        // 然后按键在消息队列里先被 `DefWindowProc` 解释成 `SC_KEYMENU`，
        // 轮到注册者时已经没得抢了。界面显示「已生效」、用户按下去弹系统菜单，
        // 只能怀疑软件坏了。跳过并记失败，至少让设置页有机会说实话。
        if is_system_owned(raw) {
            crate::log::log_from(
                tag,
                &format!(
                    "快捷键 `{raw}` 是系统独占组合，回退车道（RegisterHotKey）抢不到 —— 钩子没装上？"
                ),
            );
            all_ok = false;
            continue;
        }
        let Ok(shortcut) = raw.parse::<Shortcut>() else {
            crate::log::log_from(tag, &format!("快捷键 `{raw}` 解析失败，已跳过"));
            all_ok = false;
            continue;
        };
        let action = action.clone();
        let result = manager.on_shortcut(shortcut, move |app, _shortcut, event| {
            // 只认按下。不判的话按住不放会反复触发，面板一开一关地闪。
            if event.state() != ShortcutState::Pressed {
                return;
            }
            action(app);
        });
        if let Err(error) = result {
            crate::log::log_from(
                tag,
                &format!("快捷键 `{raw}` 注册失败（可能被别的程序占用）: {error}"),
            );
            all_ok = false;
        }
    }
    all_ok
}

/// T-373：系统独占、`RegisterHotKey` 抢不下来的组合。
///
/// 判据是「按下后由系统（`DefWindowProc` / `Win32`）直接处理，不会再派发给注册者」。
/// 这张表**宁可短**：每多列一个键，就多劝退一个本来能用的组合。
/// 只有实打实确认过的才放进来，不要凭印象扩充。
const SYSTEM_OWNED: &[&str] = &[
    "Alt+Space",   // 窗口系统菜单（SC_KEYMENU）
    "Alt+Tab",     // 任务切换
    "Alt+Escape",  // 窗口循环
    "Alt+F4",      // 关闭当前窗口
    "Ctrl+Escape", // 开始菜单
];

/// 把 `alt + space` / `ALT+SPACE` 之类的写法归一成 `Alt+Space`。
///
/// 只做修饰键的拼写归一，**不改顺序**：`Space+Alt` 这种反写法本来就不是
/// 合法 accelerator，归一了也不会变合法。
fn normalize_accelerator(raw: &str) -> String {
    raw.split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| match part.to_ascii_lowercase().as_str() {
            "alt" | "option" => "Alt".to_string(),
            "ctrl" | "control" | "cmdorctrl" | "commandorcontrol" => "Ctrl".to_string(),
            "shift" => "Shift".to_string(),
            "super" | "meta" | "win" | "cmd" | "command" => "Win".to_string(),
            // 主键只统一首字母：`space` → `Space`、`f12` → `F12`。
            // 不做全大写 —— `F12` 和 `F1 2` 不是同一个键，别把拼写差异当等价。
            _ => {
                let lower = part.to_ascii_lowercase();
                let mut chars = lower.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                    None => String::new(),
                }
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// 这个组合是不是系统独占（回退车道上注定抢不到）。
pub fn is_system_owned(accelerator: &str) -> bool {
    let normalized = normalize_accelerator(accelerator);
    SYSTEM_OWNED
        .iter()
        .any(|known| known.eq_ignore_ascii_case(&normalized))
}

/// T-373：当前配置里、在**当前车道**下注定不会生效的组合。
///
/// 给设置页用的 —— 它要能在用户还没按键之前就说「这个组合在你机器上不行」。
/// 钩子车道上没有这个概念（钩子比系统早一步吞键），所以一律返回空。
pub fn blocked_by_system(accelerators: &[String]) -> Vec<String> {
    if crate::shortcut_hook::is_ready() {
        return Vec::new();
    }
    accelerators
        .iter()
        .filter(|raw| is_system_owned(raw))
        .cloned()
        .collect()
}

/// T-373：给配置 JSON 补上 `shortcutBlocked`（给设置页看的「哪些组合注定不生效」）。
///
/// 三条 `*:get-config` / `*:update-config` 通道共用一个 helper —— 形状必须一致，
/// 否则设置页要按通道分三套判法。
pub fn with_blocked(
    mut value: serde_json::Value,
    accelerators: &[String],
) -> serde_json::Value {
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "shortcutBlocked".into(),
            serde_json::json!(blocked_by_system(accelerators)),
        );
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_modifier_spelling() {
        assert_eq!(normalize_accelerator("alt + space"), "Alt+Space");
        assert_eq!(normalize_accelerator("ALT+SPACE"), "Alt+Space");
        assert_eq!(normalize_accelerator("Control+Alt+F12"), "Ctrl+Alt+F12");
        // 反写不改：不合法就是不合法，归一不能把它变合法。
        assert_eq!(normalize_accelerator("Space+Alt"), "Space+Alt");
    }

    #[test]
    fn detects_system_owned_combinations() {
        assert!(is_system_owned("Alt+Space"));
        assert!(is_system_owned("alt+space"));
        assert!(is_system_owned(" Alt + Space "));
        assert!(is_system_owned("Alt+F4"));
        assert!(is_system_owned("Ctrl+Escape"));
        // 常被输入法占用的组合不是「系统独占」，不应被误杀 ——
        // 它们注册得上注册不上由 `RegisterHotKey` 自己回答。
        assert!(!is_system_owned("Ctrl+Shift+V"));
        assert!(!is_system_owned("Ctrl+Alt+Space"));
        assert!(!is_system_owned("Alt+Shift+Space"));
    }

    #[test]
    fn system_owned_survives_as_is_when_hook_is_up() {
        // 测试进程里钩子没装，`is_ready()` 为 false —— 这里只验「子集筛选」的正确性。
        let list = vec![
            "Alt+Space".to_string(),
            "Ctrl+Shift+V".to_string(),
            "Alt+F4".to_string(),
        ];
        let blocked = blocked_by_system(&list);
        assert_eq!(blocked, vec!["Alt+Space".to_string(), "Alt+F4".to_string()]);
    }
}
