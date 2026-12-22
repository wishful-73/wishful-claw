//! 快捷启动（T-175）：配置 / 索引 / 窗口 / 启动动作。
//!
//! 对应旧实现 `src/main/quick-launcher.ts` + `src/main/quick-launcher/`（13 文件）。
//! 渲染层资产本仓本来就完整存在（`src/renderer/src/launcher/main.tsx`，
//! 多页入口见 `vite.renderer.config.mts:55`），缺的只有壳侧这条数据链。
//!
//! ## 本刀的范围：14 条通道
//!
//! | 通道 | 归属 |
//! |---|---|
//! | `launcher:get-config` / `update-config` | 本文件（[`handle`]） |
//! | `launcher:search` / `get-recent` / `launch` | 本文件 → [`index`] / [`launch`] |
//! | `launcher:get-custom-apps` / `add-custom-app` / `remove-custom-app` | 本文件 |
//! | `launcher:pick-exe` | 本文件（`tauri-plugin-dialog`） |
//! | `launcher:hide` / `reset` | 本文件 → [`window`] |
//! | `launcher:open-file-search` / `open-hit` | **T-176**，本刀只做占位返回 |
//! | `launcher:get-everything-status` 等 5 条 Everything 探测 | **T-176**，本刀返回「未就绪」 |
//!
//! 需求单 §三 原本把这些留给 T-176，理由是「做完 T-175 还得改一次」。**实际做的时候
//! 换了个判断**：渲染层一挂载就无条件调 `get-custom-apps` / `get-everything-status` /
//! `get-es-status` 三条（`main.tsx:370-380`），一条不接就整片 `Promise` 打日志报错；
//! 而 `open-file-search` 在列表里是个**恒存在**的入口（`:134` 搜索文件永远吊在末尾），
//! 点它必须有个明确反应。所以这 7 条必须现在就接上，只是**实现浅一点**：
//! 探测类返回「不支持/未检出」的诚实状态，文件搜索类返回「未实现」并留日志。
//! 这样 T-176 补的时候只换函数体，不用再动分发。

mod config;
mod es;
pub mod file_search;
mod icons;
mod index;
pub(crate) mod launch;
mod window;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{mp_to_json, AppState};

pub use config::Store;
pub use index::Index;
pub use window::{toggle_from_shortcut, toggle_from_shortcut_at};

/// 处理全部 `launcher:*`。返回 `None` 表示不归本模块管。
///
/// **必须在 `bridge.rs` 里排在兜底之前**，否则会被猜成 `launcher/...` 发给 worker
/// —— worker 零注册，渲染层拿到 `{error}` 当配置对象读，字段全是 `undefined`，
/// 界面表现为「设置页空白 + 按快捷键没反应」，日志里没有任何异常。
pub fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    // 文件搜索（T-176）：8 条 `file-search:*` + 两条 `launcher:open-file-search` /
    // `launcher:open-hit` 联动。**统一在这里转发**，不在下面的 match 里各写一臂 ——
    // 这两组共用 `state.launcher`（待消费关键词、窗口尺寸），拆开写容易漏一条。
    // 返回 `None` 的（不属于它）继续往下走本模块的分发。
    if let Some(result) = file_search::handle(app, state, channel, args) {
        return Some(result);
    }

    let result = match channel {
        // ── 配置 ──
        // T-373：除了配置本身，再带一份 `shortcutBlocked` ——「当前车道下注定不生效的组合」。
        // 设置页靠它在用户按键之前就能说「这个组合在你机器上不行」，
        // 而不是等用户按半天、弹了系统菜单再来问。
        "launcher:get-config" => Ok(crate::shortcuts::with_blocked(
            config::config_to_json(&state.launcher.config()),
            &state.launcher.config().accelerators,
        )),

        // 合并 patch → 落盘 → **按需重注册快捷键** → 回整份配置 + `shortcutRegistered`。
        //
        // 三件事缺一不可，理由与 `main-window:update-config` 完全相同（见 bridge.rs）：
        // 只存不重注册，用户把键位从 A 改成 B，按 B 没反应、按 A 还能用。
        //
        // `shortcutRegistered` 是旧实现 `ipc.ts:148` 的返回类型里就有的字段，
        // 渲染层拿它决定要不要提示「被其它程序占用」。少了它，用户改了个被占用的
        // 键位会以为改成功了，然后一直按不出来。
        "launcher:update-config" => {
            let patch = mp_to_json(args);
            let next = state.launcher.update(&patch);
            let mut shortcut_registered = true;
            // 判据照旧实现 `ipc.ts:154`：只有「开关变了」或「键位变了」才重注册。
            // 改自定义应用时重注册一遍会把正在按的键位短暂注销，白闪。
            if patch.get("enabled").is_some() || patch.get("accelerators").is_some() {
                shortcut_registered = crate::shortcuts::apply(app).launcher_ok;
            }
            let mut value = config::config_to_json(&next);
            if let Some(object) = value.as_object_mut() {
                object.insert("shortcutRegistered".into(), json!(shortcut_registered));
            }
            Ok(crate::shortcuts::with_blocked(value, &next.accelerators))
        }

        // ── 搜索 / 最近 ──
        //
        // 预热索引（T-680）：页面显示后由渲染层先调一次，把冷索引（UWP 枚举 + 快捷方式扫描）
        // 提前建好，用户输入关键词时 `launcher:search` 直接命中 5 分钟缓存。
        // 只碰索引，不搜索、不取图标；缓存还新鲜时立即返回。
        "launcher:warm-index" => {
            let started = std::time::Instant::now();
            let config = state.launcher.config();
            let _ = state.launcher_index.entries(&config, &state.data_dir);
            crate::log::log_from(
                "launcher",
                &format!("索引预热完成 {}ms", started.elapsed().as_millis()),
            );
            Ok(JsonValue::Null)
        }

        // 入参是**裸字符串**（`main.tsx:129` `invoke('launcher:search', q)`），
        // 不是 `{ query }`。`bridge_invoke` 不解包参数，所以这里要同时接受裸串和对象：
        // 旧实现的 `registerMessagePackHandler<string, ...>` 也是只认裸串。
        "launcher:search" => {
            let query = scalar_string(args).unwrap_or_default();
            let entries = state
                .launcher_index
                .entries(&state.launcher.config(), &state.data_dir);
            let hits = index::search(&entries, &query);
            Ok(index::to_json_list_with_icons(&hits))
        }
        "launcher:get-recent" => {
            let recent = index::recent(&state.launcher.config());
            Ok(index::to_json_list_with_icons(&recent))
        }

        // ── 启动 ──
        //
        // 入参同样是裸字符串（`main.tsx:163` `invoke('launcher:launch', app.path)`）。
        // 选中即收（T-682）：先收起面板再触发启动，不等 ShellExecuteW 返回；
        // 返回布尔仅保留失败标记（`false`），渲染层当前未消费。
        "launcher:launch" => {
            let target = scalar_string(args).unwrap_or_default();
            if target.is_empty() {
                return Some(Ok(json!(false)));
            }
            let _ = window::hide(app);
            match launch::launch(&target) {
                Ok(()) => {
                    record_launch_history(state, &target);
                    Ok(json!(true))
                }
                Err(error) => {
                    // 面板已收起，只写日志，不回弹。
                    crate::log::log_from("launcher", &format!("启动失败 {target}: {error}"));
                    Ok(json!(false))
                }
            }
        }

        // ── 自定义应用 ──
        "launcher:get-custom-apps" => Ok(custom_apps_json(&state.launcher.config())),
        "launcher:add-custom-app" => Ok(add_custom_app(state, args)),
        "launcher:remove-custom-app" => Ok(remove_custom_app(state, &scalar_string(args).unwrap_or_default())),

        // ── 选 exe ──
        //
        // 返回 `{ canceled, path?, name? }`，与旧实现 `ipc.ts:103` 逐字段一致。
        // `name` 由路径推出来（去掉扩展名），旧实现也是这么干的（`:117`）。
        "launcher:pick-exe" => Ok(pick_exe(app)),

        // ── 窗口 ──
        // 注意这里**不能用 `?`**：外层返回 `Option<Result<..>>`，`?` 会按 `Option` 解析。
        // 每个 match 臂的类型必须是 `Result<JsonValue, String>`（下面统一被 `Some(...)` 包住）。
        "launcher:hide" => window::hide(app).map(|()| JsonValue::Null),
        // 设置 → 快捷键 → 「唤起预览」：直接触发启动器切换动作，不经过全局钩子。
        "launcher:toggle" => window::toggle(app).map(JsonValue::Bool),
        // `launcher:reset` 在壳侧是**出站事件**（窗口被唤起时推给渲染层清空输入），
        // 不是入站 invoke。渲染层确实不发它（`main.tsx:205` 是 `on(...)`），
        // 这里登记成空操作而不是漏掉：旧实现 `ipc.ts` 也没有它的 handler。
        "launcher:reset" => Ok(JsonValue::Null),

        // ── T-176：Everything / es.exe 探测 ──
        //
        // 渲染层挂载即读这两条（`main.tsx:374-379`）。形状必须对得上，
        // 否则设置视图读 `status.detected` 会拿到 undefined。
        "launcher:get-everything-status" => {
            let config = state.launcher.config();
            Ok(file_search::probe::everything_status(&config).0)
        }
        "launcher:get-es-status" => {
            let config = state.launcher.config();
            Ok(file_search::probe::es_status(&config, false).0)
        }
        // 「本机检测」：作废缓存重探一棵，命中就**自动绑定**到配置槽位。
        "launcher:detect-everything" => Ok(detect_everything(state)),
        // 手选 / 清除 Everything 本体。
        "launcher:pick-everything-exe" => Ok(pick_everything_exe(app, state)),
        "launcher:clear-everything-exe" => Ok(clear_everything(state)),
        // 手选 / 清除 es.exe。
        "launcher:set-es-exe" => Ok(pick_es_exe(app, state)),
        "launcher:clear-es-exe" => Ok(clear_es(state)),
        // 下载页跳转在旧实现是 `shell.openExternal(EVERYTHING_DOWNLOAD_URL)`。
        // 这条能真做 —— 它不依赖 Everything 本机存在。
        "launcher:open-everything-download" => {
            crate::bridge::open_external_str("https://www.voidtools.com/downloads/")
                .map(|()| JsonValue::Null)
        }

        _ => return None,
    };
    Some(result)
}

/// 取「裸标量」字符串参数。
///
/// 渲染层这条链有三种形状，都要吃：
/// - `invoke('launcher:search', "微信")` → `String`
/// - `invoke('launcher:remove-custom-app', path)` → `String`
/// - 万一将来改成分包 → `{ query }` / `{ path }`
fn scalar_string(args: &MpValue) -> Option<String> {
    if let MpValue::String(text) = args {
        return text.as_str().map(str::to_string);
    }
    crate::bridge::map_str(args, "query")
        .or_else(|| crate::bridge::map_str(args, "path"))
        .or_else(|| crate::bridge::map_str(args, "value"))
}

/// `customApps` 的 JSON 形状（与配置里的字段同名，渲染层 `CustomApp` 直接用）。
fn custom_apps_json(config: &config::Config) -> JsonValue {
    json!(config
        .custom_apps
        .iter()
        .map(|app| json!({ "name": app.name, "path": app.path }))
        .collect::<Vec<_>>())
}

/// 加一条自定义应用。入参 `{ name, path }`。
///
/// 三种拒绝条件与旧实现 `ipc.ts:132-134` 逐条一致，**拒绝时返回原列表而不是报错**：
/// 渲染层把返回值直接 `setCustomApps(...)`，报错会让它保持旧 state（也没差），
/// 但旧实现就是这么写的，保持一致便于对照。
fn add_custom_app(state: &AppState, args: &MpValue) -> JsonValue {
    let name = crate::bridge::map_str(args, "name").unwrap_or_default();
    let path = crate::bridge::map_str(args, "path").unwrap_or_default();
    if name.is_empty() || path.is_empty() || !std::path::Path::new(&path).exists() {
        return custom_apps_json(&state.launcher.config());
    }
    let next = state.launcher.mutate(|config| {
        if config.custom_apps.iter().any(|app| app.path == path) {
            return;
        }
        config.custom_apps.push(config::CustomApp { name, path });
    });
    // 索引里塞的是扫描结果 + 自定义应用，加了新的必须失效，否则搜不到。
    state.launcher_index.invalidate();
    custom_apps_json(&next)
}

/// 删一条自定义应用。入参是裸路径字符串。
fn remove_custom_app(state: &AppState, path: &str) -> JsonValue {
    let next = state.launcher.mutate(|config| {
        config.custom_apps.retain(|app| app.path != path);
    });
    state.launcher_index.invalidate();
    custom_apps_json(&next)
}

/// 记一条启动历史（只对索引里认识的条目录，与旧实现 `ipc.ts:88-89` 一致：
/// 从合并列表里找回 `name`，找不到就不记 —— 避免历史里出现一条没名字的死项）。
fn record_launch_history(state: &AppState, path: &str) {
    let config = state.launcher.config();
    let entries = state.launcher_index.entries(&config, &state.data_dir);
    let Some(found) = entries.iter().find(|entry| entry.path == path) else {
        return;
    };
    let name = found.name.clone();
    state.launcher.mutate(|next| {
        config::record_launch(
            &mut next.launch_history,
            config::CustomApp {
                name,
                path: path.to_string(),
            },
        );
    });
    // 历史顺序变了 ⇒ 下一次搜索的「历史置顶」要重排。
    state.launcher_index.invalidate();
}

/// 弹「选择应用程序」对话框。返回 `{ canceled, path?, name? }`。
///
/// 用阻塞式 API：这条本来就是「用户点了按钮，等选完再继续」（与 `dialog.rs` 同理由 ——
/// `bridge_invoke` 是 async，Tauri 会把它放到线程池里跑，不占主线程）。
fn pick_exe(app: &tauri::AppHandle) -> JsonValue {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("选择应用程序")
        .add_filter("应用程序", &["exe", "bat", "cmd"])
        .blocking_pick_file();

    let Some(path) = picked else {
        return json!({ "canceled": true });
    };
    let path = path.to_string();
    // 名字 = 文件名去掉扩展名，与旧实现 `ipc.ts:117` 的正则同口径。
    let name = std::path::Path::new(&path)
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_default();
    json!({ "canceled": false, "path": path, "name": name })
}

// ─────────────────────── T-176：Everything / es.exe 槽位 ───────────────────────

/// 「本机检测」：作废缓存重探，命中就自动绑定到配置槽位。
///
/// **必须写回配置**，不然「检测成功」只活在这次调用的返回值里，下次挂载
/// `get-everything-status` 又变回「未就绪」—— 用户会以为检测没生效。
fn detect_everything(state: &AppState) -> JsonValue {
    file_search::probe::invalidate();
    let config = state.launcher.config();
    let (status, found) = file_search::probe::everything_status(&config);
    let Some(found) = found else {
        return status;
    };
    let path = found.path.to_string_lossy().to_string();
    let next = state.launcher.mutate(|inner| {
        inner.everything_exe_path = path;
        // 自动绑定要打标记：渲染层据此显示「本机检测」而不是「手动指定」。
        inner.everything_exe_path_auto = true;
    });
    file_search::probe::everything_status(&next).0
}

/// 手选 Everything 本体。返回 `{ canceled, status, error? }`。
fn pick_everything_exe(app: &tauri::AppHandle, state: &AppState) -> JsonValue {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("选择 Everything.exe")
        .add_filter("Everything", &["exe"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return json!({ "canceled": true });
    };
    let path = picked.to_string();

    // 认文件名：用户很容易顺手选了 es.exe 或者别的 exe。
    // 判据照旧实现 `EVERYTHING_EXE_BASENAMES`（`:47`）—— 两个名字都认。
    let stem = std::path::Path::new(&path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if stem != "everything" && stem != "everything64" {
        let config = state.launcher.config();
        return json!({
            "canceled": false,
            "error": "not-everything-exe",
            "status": file_search::probe::everything_status(&config).0,
        });
    }

    file_search::probe::invalidate();
    let next = state.launcher.mutate(|inner| {
        inner.everything_exe_path = path;
        // 手选 ⇒ 不是自动绑定，`detected` 要为 false。
        inner.everything_exe_path_auto = false;
    });
    json!({
        "canceled": false,
        "status": file_search::probe::everything_status(&next).0,
    })
}

/// 清除 Everything 槽位，回到自动探测。
fn clear_everything(state: &AppState) -> JsonValue {
    file_search::probe::invalidate();
    let next = state.launcher.mutate(|inner| {
        inner.everything_exe_path.clear();
        inner.everything_exe_path_auto = false;
    });
    file_search::probe::everything_status(&next).0
}

/// 手选 `es.exe`。返回 `{ canceled, status, error? }`。
fn pick_es_exe(app: &tauri::AppHandle, state: &AppState) -> JsonValue {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("选择 es.exe")
        .add_filter("es.exe", &["exe"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return json!({ "canceled": true });
    };
    let path = picked.to_string();

    let stem = std::path::Path::new(&path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if stem != "es" {
        let config = state.launcher.config();
        return json!({
            "canceled": false,
            "error": "not-es-exe",
            "status": file_search::probe::es_status(&config, false).0,
        });
    }

    file_search::probe::invalidate();
    let next = state.launcher.mutate(|inner| {
        inner.es_exe_path = path;
        inner.es_exe_path_auto = false;
    });
    json!({
        "canceled": false,
        "status": file_search::probe::es_status(&next, false).0,
    })
}

/// 清除 `es.exe` 槽位，回到自动探测。
fn clear_es(state: &AppState) -> JsonValue {
    file_search::probe::invalidate();
    let next = state.launcher.mutate(|inner| {
        inner.es_exe_path.clear();
        inner.es_exe_path_auto = false;
    });
    file_search::probe::es_status(&next, false).0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 三种入参形状都要能吃（裸串 / `{query}` / `{path}`）。
    #[test]
    fn scalar_string_accepts_all_shapes() {
        assert_eq!(
            scalar_string(&MpValue::from("微信")).as_deref(),
            Some("微信")
        );
        // 包成对象那种形状：直接用 rmpv 造，别经 serde_json 转一圈。
        let wrapped = MpValue::Map(vec![(
            MpValue::from("query"),
            MpValue::from("notepad"),
        )]);
        assert_eq!(scalar_string(&wrapped).as_deref(), Some("notepad"));
        let by_path = MpValue::Map(vec![(
            MpValue::from("path"),
            MpValue::from("C:\\a.exe"),
        )]);
        assert_eq!(scalar_string(&by_path).as_deref(), Some("C:\\a.exe"));
    }

    /// 空白/缺失入参返回 None，让调用方决定默认值（搜索是空结果、启动是失败）。
    #[test]
    fn scalar_string_returns_none_for_missing() {
        assert!(scalar_string(&MpValue::Nil).is_none());
        assert!(scalar_string(&MpValue::Map(vec![])).is_none());
    }
}
