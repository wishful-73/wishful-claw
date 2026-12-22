//! 由壳自己回答的同步通道（T-239 从 `bridge.rs` 拆出）。
//!
//! 这里的每一条都对应 `src/main/ipc/*.ts` 里的同名 handler，**语义照抄** ——
//! 这些形状是渲染层直接消费的，改一点界面就崩。
//!
//! 只放**不需要 await worker** 的：窗口控制、环境判定、settings、ai-provider、
//! 日志文件、自启项、主窗口配置。要 await 的一律在 `dispatch` 的异步段，
//! 放到这里会让整条分派退化成同步阻塞。
//!
//! 返回 `None` 表示「不归我管」，交回 `dispatch` 继续往下走。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::external::{open_external, open_path, show_item_in_folder};
use super::provider_store::{read_provider_store, write_provider_store};
use super::settings_store::{read_settings_key, write_settings};
use super::value::{home_dir_string, map_get, map_str, mp_to_json, path_string};
use super::AppState;

/// 由壳自己回答的 channel。返回 `None` 表示不归它管。
///
/// 每个实现都对应 `src/main/ipc/*.ts` 里的同名 handler，语义照抄，
/// 因为这些形状是渲染层直接消费的，改一点界面就崩。
pub(super) fn local_channel(
    app: &tauri::AppHandle,
    state: &AppState,
    caller_window: &str,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    use tauri::Manager;

    // ## 为什么用 `get_window` 不是 `get_webview_window`（T-274-A）
    //
    // 开过内置浏览器之后 `get_webview_window("main")` 恒 `None` ⇒
    // `window:minimize` / `window:maximize` / `window:isMaximized` / `window:close` /
    // `window:start-drag` **全部报「主窗口不存在」**，用户看到的是最小化点了没反应。
    //
    // 根因见 `tray::toggle_main_window` 的注释（`is_webview_window()` 的 `all()` 判断）。
    // 下面这些都只用 `Window` 的方法（`minimize` / `maximize` / `is_maximized` /
    // `close` / `start_dragging`），不需要 webview 句柄 ⇒ 用 `get_window` 绕开。
    // 窗口控制作用在**调用者那扇窗**上（T-576）。
    //
    // 原来这里写死 `get_window("main")`：主窗是唯一有无边框自绘标题栏的窗，所以一直
    // 「能用」。免费对话窗去描系统标题栏后也会自绘按钮，那一刻写死主窗就成了硬伤 ——
    // 点最小化缩的是主窗，点关闭关的是主窗，而用户眼前那扇窗纹丝不动。
    //
    // 保留「取不到就回落 main」：调用方 label 异常时宁可打在主窗上，也好过报错让按钮彻底失效。
    let window = || {
        app.get_window(caller_window)
            .or_else(|| app.get_window("main"))
            .ok_or("窗口不存在".to_string())
    };

    let result: Result<JsonValue, String> = match channel {
        // ── 环境判定（`WorkspaceSidebar` 用它决定显示「Wishful Claw」还是「开发版」）──
        "app:is-development" => Ok(json!(state.is_dev)),
        "app:homedir" => Ok(json!(home_dir_string())),
        "app:global-memory-home" => Ok(json!(path_string(&state.data_dir))),
        // T-079：Kimi（Moonshot）OAuth 的设备指纹请求头靠它取值。
        // 之前没有本地实现，会落进 `guess_worker_method` 发给 worker（worker 无此方法），
        // 前端 catch 后只兜出 `{ platform }` —— `X-Msh-Device-Name` 变 `unknown`、
        // `X-Msh-Os-Version` 全空、`X-Msh-Device-Model` 退化成 `Windows 10 Unknown`。
        // 服务端不校验这些，所以「能登录」会把这条缺口永久藏起来。
        "app:system-info" => Ok(crate::sysinfo_channel::system_info()),

        // ── 渲染层设置持久化（Zustand persist 的落盘端）──
        "settings:get" | "config:get" => Ok(read_settings_key(&state.data_dir, args)),
        "settings:set" | "config:set" => {
            let written = write_settings(&state.data_dir, args);
            // 保存即生效：设置→日志 里改了等级，下一次写盘就要按新等级过滤（T-381）。
            // T-683：dev 也按设置生效，不再钉在 debug。
            if written.is_ok() {
                crate::log::apply_level_for_build(&state.data_dir, state.is_dev);
            }
            written
        }

        // ── 每日记忆整理的「设置已变更」通知（T-082）──
        //
        // 调用方是 `App.tsx:182` ← `notifyMemoryOrganizationSettingsChanged`，
        // 用户在设置页改了整理时间/开关时发一次。
        //
        // 旧实现这里是「重算一次性定时器 + 日志打印」，真正的重算逻辑在
        // `memory-organization-scheduler.ts:171`。壳侧的调度器是 30 秒轮询、
        // **每轮都重读设置**，所以这里不需要重算任何东西 —— 但必须回 `{ ok: true }`
        // 并且**不能落进兜底**：猜成 `memory-organization/settings-changed`
        // 发给 worker 会失败，前端 `catch(() => {})` 把它静默吞掉。
        "memory-organization:settings-changed" => {
            let (settings, watermark) = crate::memory_organization::read_org_settings(&state.data_dir);
            crate::log::log_from(
                "memory-organization",
                &format!(
                    "设置已变更，下一轮轮询生效: enabled={} schedule={:?} nightlyMinute={} watermark={}",
                    settings.enabled, settings.schedule, settings.nightly_minute, watermark
                ),
            );
            Ok(json!({ "ok": true }))
        }

        // ── 服务商配置（拆分成 index.json + provider-*.json）──
        "ai-provider:get" => Ok(read_provider_store(&state.data_dir)),
        "ai-provider:set" => write_provider_store(&state.data_dir, args),

        // ── 登录 / 更新 / 通知这类「有界面消费，但壳侧暂时没有等价实现」的 ──
        // 返回结构性占位而不是报错：报错会在界面上弹一堆 toast，掩盖真正的问题。
        "agents:list" | "prompts:list" => Ok(json!([])),

        // ── 渲染层日志（T-381）──
        //
        // 之前是 `Ok(json!(null))` / `Ok(json!(""))` 两个空壳：设置→系统→日志 里
        // 那个等级只存不生效，`console.warn` 一条都进不了文件（T-376 取不到证据的根子）。
        //
        // 落盘留在壳里、不转给 sidecar：sidecar 崩了/被杀/还没起来时，
        // 正好是最需要这段日志的时候。
        "log:write" => {
            let level = map_str(args, "level").unwrap_or_else(|| "info".to_string());
            let mut body = map_str(args, "message").unwrap_or_default();
            if let Some(stack) = map_str(args, "stack") {
                if !stack.is_empty() {
                    body.push('\n');
                    body.push_str(&stack);
                }
            }
            if let Some(extra) = map_get(args, "extra") {
                let rendered = mp_to_json(extra);
                if rendered != JsonValue::Null {
                    body.push_str("\n  extra: ");
                    body.push_str(&rendered.to_string());
                }
            }
            crate::log::log_at(&level, "renderer", &body);
            Ok(json!(null))
        }
        "log:read" => {
            let max_lines = map_get(args, "maxLines")
                .and_then(|v| v.as_u64())
                .unwrap_or(500) as usize;
            Ok(json!(crate::log::read_recent(&state.data_dir, max_lines)))
        }
        // ── 日志文件管理（设置 → 日志页，T-004）──
        // 语义照 `src/main/lib/logger.ts`。不实现的话会落进 `guess_worker_method`
        // 猜成 `log/list-files` 发给 worker —— worker 没这个方法，**报错但不弹窗**，
        // 表现就是「日志页一直空白」。
        "log:list-files" => Ok(json!(crate::log::list_log_files(&state.data_dir))),
        "log:read-file" => {
            let name = map_str(args, "name").unwrap_or_default();
            Ok(match crate::log::read_log_file(&state.data_dir, &name) {
                Some(value) => value,
                // 名字不合法 / 文件不在 ⇒ null（前端按「读不到」处理）
                None => JsonValue::Null,
            })
        }
        "log:cleanup" => {
            let days = map_get(args, "days")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            Ok(crate::log::cleanup_old_log_files(&state.data_dir, days))
        }
        // ── 媒体文件老化清理（T-597）──
        // `days` 不给就用设置里那份（默认 30 天）。给 0 / 负数由 `clamp_keep_days`
        // 夹成 1 天 —— 设置页已经做过校验，这里是防止别的调用方绕过。
        "media:cleanup" => {
            let days = map_get(args, "days")
                .and_then(|v| v.as_i64())
                .unwrap_or_else(|| crate::media_retention::keep_days_from_settings(&state.data_dir));
            Ok(crate::media_retention::cleanup(&state.data_dir, days))
        }
        // ── 桌面通知（T-069）──
        // 此前这里固定返回 `{success:true}`，界面以为弹出去了、实际什么都没发生。
        // 通知是窗口不在前台时唯一能把用户拉回来的通道，静默假成功比报错更恶劣。
        "notify:desktop" | "notification:show" => crate::notify::show_from_args(app, args),
        // ── 开机自启（T-070）──
        // 这两条不在权威分母（`MESSAGEPACK_INVOKE_CHANNELS`）里：`window.api.invoke`
        // 会给任意通道拼 `:msgpack`，不查表。所以审计一直看不见它们，
        // 设置页的开关从落地起就是坏的。见 `login_item.rs` 顶部。
        //
        // T-177：多传一个 `hideWindowOnLaunch` —— 注册表里存的是**一条写死的
        // 命令行**，`--hidden` 要不要带取决于当前配置。由这里从
        // `main_window_config` 读出来交给 `login_item`，两个模块不用互相依赖。
        "app:get-login-item-settings" | "app:set-login-item-settings" => {
            let hide_window = state.main_window.config().hide_window_on_launch;
            crate::login_item::handle(app, channel, args, hide_window)
                .unwrap_or_else(|| Err(channel.into()))
        }
        // ── 主窗口快捷键配置（T-177）──
        //
        // 这两条**不在权威分母**里，原因与 `app:*` 那两条相同：`window.api.invoke`
        // 给任意通道拼 `:msgpack` 后直接发，不查表。T-177 之前它们一直落进
        // `guess_worker_method` 被猜成 `main-window/get-config` 发给 worker，
        // worker 没有这个方法 ⇒ 设置 → 快捷键 → **主窗口**（面板默认 tab）全空白。
        //
        // `update` 的语义照旧实现 `registerMainWindowHandlers`：合并 patch → 落盘 →
        // **按需重注册快捷键 / 重写自启项** → 返回整份配置 + `shortcutRegistered`。
        // 三件事缺一不可：
        //   - 只存不重注册 ⇒ 用户把键位从 A 改成 B，按 B 没反应、按 A 还能用；
        //   - 只存不重写自启项 ⇒ 注册表里那条命令行没变，改 `hideWindowOnLaunch`
        //     要等到下次开机才生效，而它恰恰只在下次开机才有意义。
        "main-window:get-config" => Ok(crate::shortcuts::with_blocked(
            crate::main_window_config::config_to_json(&state.main_window.config()),
            &state.main_window.config().accelerators,
        )),
        "main-window:update-config" => {
            let patch = crate::bridge::mp_to_json(args);
            let next = state.main_window.update(&patch);
            let mut shortcut_registered = true;
            if patch.get("enabled").is_some() || patch.get("accelerators").is_some() {
                shortcut_registered = crate::shortcuts::apply(app).main_window_ok;
            }
            // 注册表是快照，不是对配置的引用 —— 改了必须重写，否则要等下次开机。
            // 判据用「patch 里有没有这个字段」（照旧实现 `patch.hideWindowOnLaunch
            // !== undefined`），不是「值变没变」：用户把开关点成原值也是一次
            // 明确意图，顺手把条目修对没有坏处。
            if patch.get("hideWindowOnLaunch").is_some() {
                // `reconcile` 内部只对**已存在**的自启项重写：不能因为改了个
                // 隐藏开关就替用户创建他没要求的自启项。
                crate::login_item::reconcile(app, next.hide_window_on_launch);
            }
            let mut value = crate::main_window_config::config_to_json(&next);
            if let Some(object) = value.as_object_mut() {
                object.insert("shortcutRegistered".into(), json!(shortcut_registered));
            }
            Ok(crate::shortcuts::with_blocked(value, &next.accelerators))
        }
        // 设置 → 快捷键 → 「唤起预览」：复用主窗口显隐切换，不经过全局钩子。
        "main-window:toggle" => {
            crate::tray::toggle_main_window(app);
            Ok(JsonValue::Null)
        }
        // `diagnostics:memory` 不在这里 —— 它要 await worker 且读缓存，
        // 放在 dispatch 的异步段（见 `crate::memory`）。返回全 0 的占位
        // 会让面板显示「一切正常」，比不实现更糟。
        "browser:emulation-status" => Ok(json!({
            "success": true,
            "status": { "reuseEnabled": false, "userAgent": "" }
        })),

        // ── 内置浏览器的两条设备/缓存操作（T-207）──
        //
        // 名字和参数形状都是渲染层原有的（`{ webContentsId, mode, custom }` /
        // `{ webContentsId }`），落地在 `pane.rs`。此前两条都没有实现，一路落到
        // `guess_worker_method` 兜底，猜成 `browser/set-device` 发给 worker ——
        // worker 不认识，渲染层拿到的是「壳侧没有实现」。表现：
        // 「清除浏览数据」按钮点了没反应；agent 工具 `browser-device-native`
        // 切设备永远失败。
        "browser:set-device" => crate::pane::set_device(state, args),
        "browser:clear-cache" => crate::pane::clear_cache(state, args),
        // `browser:clear-cookies` —— 同 T-207 那一批漏网的一条（T-242）。
        // 渲染层在「设置 → App 插件 → 内置浏览器」里有两个独立按钮：
        // 「清除缓存」走 `Network.clearBrowserCache`，「清除 Cookie」本该走
        // `Network.clearBrowserCookies`。此前只有前一条实现，后一条一路落到
        // `guess_worker_method`，猜成 `browser/clear-cookies` 发给 worker ——
        // worker 不认识，按钮点了只弹一个失败 toast。
        "browser:clear-cookies" => crate::pane::clear_cookies(state, args),
        // `browser:import-cookies` —— 同上面两个按钮是一组，但**本版不实现**（T-242）。
        //
        // 为什么不做：要从系统 Chrome / Edge 的 profile 里读登录态，得解析
        // `Local State` 的 `encrypted_key`、走 DPAPI 解出 AES-256 key、再用
        // AES-GCM 逐行解 `Network/Cookies` 的 `v10/v11` 密文 —— 壳侧目前
        // **没有任何 SQLite 依赖**（数据库全在 C# worker 里），为一个按钮引
        // `rusqlite` + `aes-gcm` + 一个加密特性不划算。
        // 旧实现 Electron 版同样是零实现（`src/main` 搜 `import-cookies` 无命中），
        // 所以这属于「补新功能」，不属主线「补齐旧实现已有功能」。
        //
        // 但**不能让它落回 `guess_worker_method`**：那样渲染层拿到的是
        // 「worker 不认识 browser/import-cookies」，toast 上显示一句天书。
        // 这里给一条人话，兄弟一眼知道是「这个版本没做」，而不是「坏了」。
        "browser:import-cookies" => Ok(json!({
            "success": false,
            "error": "本版本不支持从系统浏览器导入 Cookie（旧实现 Electron 版同样未实现）。\
                      在内置浏览器里重新登录一次即可，登录态会存在本应用自己的分区里。"
        })),

        // ── 窗口控制（无边框窗口的必要配套）──
        // T-060v2：最小化就是最小化（任务栏图标保留）。T-060 初版的「最小化转隐藏」
        // 行为错误已回滚：隐藏会让任务栏图标消失，与兄弟定义的预期相反
        // ——「点缩小任务栏还在，只有点关闭才只有托盘」。
        "window:minimize" => window().map(|w| {
            let _ = w.minimize();
            json!(null)
        }),
        "window:maximize" => window().and_then(|w| {
            let maximized = w.is_maximized().map_err(|e| e.to_string())?;
            // T-060 顺手修 bug：已最大化时应还原（unmaximize），原实现写成
            // unminimize —— 点最大化按钮收不回来。
            let _ = if maximized { w.unmaximize() } else { w.maximize() };
            Ok(json!(null))
        }),
        "window:isMaximized" => window()
            .and_then(|w| w.is_maximized().map_err(|e| e.to_string()))
            .map(|maximized| json!(maximized)),
        "window:close" => window().map(|w| {
            let _ = w.close();
            json!(null)
        }),
        // 前端 `-webkit-app-region: drag` 在 WebView2 里无效，标题栏拖动由这里接管
        "window:start-drag" => window().map(|w| {
            let _ = w.start_dragging();
            json!(null)
        }),
        // ── 免费对话独立窗口（T-402）──
        //
        // 侧栏那个按钮以前调 `openFreeChatPage()`，把内容区整块换成 `FreeChatPage`
        // 并顺手收起左栏 —— 「开着免费对话看不到操作」。现在改成开/聚焦一扇自己的窗：
        // 已有就置前，没有才建（单例，label = `free-chat`）。
        //
        // 返回值 `{ existed: bool }` 只是给前端日志用的，界面不依赖它。
        "free-chat:open" => crate::free_chat_window::open(app).map(|existed| json!({ "existed": existed })),

        // ── 外部链接 / 本地文件交给系统（授权、官网、产物目录都走这三个）──
        // `lib/auth/oauth.ts` 靠 `shell:openExternal` 拉起浏览器完成授权，
        // `BashArtifactsCard` 靠 `shell:openPath` 打开产物；壳侧没有等价实现时
        // 点击就是一路静默失败 —— 没有报错，也没有窗口。
        "shell:openExternal" => open_external(args),
        "shell:openPath" => open_path(args),
        "shell:showItemInFolder" => show_item_in_folder(args),

        _ => return None,
    };

    Some(result)
}
