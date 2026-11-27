//! 文件搜索的 IPC 通道（T-176 step2）：8 条 `file-search:*` + 快捷启动器的 2 条联动。
//!
//! 对应旧实现 `src/main/quick-launcher/file-search.ts` 的 IPC 段（`ipc.ts:230-330`）。
//!
//! ## 通道与形状（**以渲染层为准，不是以旧实现为准**）
//!
//! | 通道 | 入参 | 返回 |
//! |---|---|---|
//! | `file-search:query` | `{keyword, category, sort, offset, pageSize}` | `EsSearchResult` |
//! | `file-search:count` | `{keyword, category}` | `{total: number\|null}` |
//! | `file-search:icons` | `string[]`（裸数组） | `{路径: dataURL\|null}` |
//! | `file-search:redetect` | `null` | `null` |
//! | `file-search:take-initial-keyword` | `null` | `string` |
//! | `file-search:close` | `null` | `null` |
//! | `launcher:open-file-search` | `{keyword?}` | `{ok}` |
//! | `launcher:open-hit` | `{path, reveal}` | `{ok}` |
//!
//! `file-search:init` 与 `file-search:status` 是**出站事件**，不是 invoke
//! （渲染层 `main.tsx:209` / `:318` 都是 `on(...)`），所以不在 `handle` 里出现。
//!
//! ## 失败必须分类
//!
//! 见 [`es::parse::EsFailure`]：没装 / 装了没跑 / 起了但报错 / 输出坏了，
//! 四类用户该做的事完全不同。笼统回空列表等于告诉用户「你没搜到」，
//! 而真相是「你根本没装」—— 这是旧实现 S-253 踩穿过的坑。

pub mod probe;
mod window;

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use super::es::{self, EsFailure};
use super::config::Config;
use crate::bridge::AppState;

/// 临时输出目录（`%TEMP%\wishful-claw-es`）。
///
/// 不用系统 TEMP 根：一次查询会落一个文件、读完即删，但进程被强杀时可能残留，
/// 单独一个子目录至少不污染用户 `%TEMP%`，也方便我们以后加清理。
fn temp_dir() -> std::path::PathBuf {
    let base = std::env::temp_dir().join("wishful-claw-es");
    let _ = std::fs::create_dir_all(&base);
    base
}

/// 处理全部 `file-search:*` + 两条 launcher 联动。返回 `None` 表示不归本模块管。
pub fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    let result = match channel {
        // ── 取数 ──
        "file-search:query" => Ok(query(app, state, args)),

        // 总数单独一次进程（`-get-result-count` 与导出互斥）。
        // **失败不报错**：读不到就返回 null，界面退化成「已加载 N 条」。
        "file-search:count" => Ok(count(state, args)),

        // ── 图标 ──
        "file-search:icons" => Ok(icons(args)),

        // ── 探测 ──
        //
        // 重探要**作废缓存**（用户刚装好 Everything、或刚手选了一个新路径）。
        // 深探要几秒，所以渲染层那边会先清提示再转圈（`main.tsx:192-200`）。
        "file-search:redetect" => {
            probe::invalidate();
            let config = state.launcher.config();
            probe::es_status(&config, true);
            Ok(JsonValue::Null)
        }

        // ── 交接 ──
        "file-search:take-initial-keyword" => Ok(json!(state.launcher.take_initial_keyword())),

        // ── 窗口 ──
        "file-search:close" => window::close(app).map(|()| JsonValue::Null),

        // ── 快捷启动器联动（T-175 留的占位，本刀真接）──
        "launcher:open-file-search" => {
            let keyword = crate::bridge::map_str(args, "keyword").unwrap_or_default();
            window::open(app, &keyword).map(|()| json!({ "ok": true }))
        }
        "launcher:open-hit" => open_hit(app, args),

        _ => return None,
    };
    Some(result)
}

// ─────────────────────────── 查询 ───────────────────────────

/// `file-search:query` 的实现。
///
/// 入参是 `{keyword, category, sort:{key,order}, offset, pageSize}`
/// （`file-search/main.tsx:123-129`）。**字段名一律以渲染层为准**。
fn query(app: &tauri::AppHandle, state: &AppState, args: &MpValue) -> JsonValue {
    let keyword = crate::bridge::map_str(args, "keyword").unwrap_or_default();
    let category = crate::bridge::map_str(args, "category").unwrap_or_else(|| "all".to_string());
    // `sort` 是嵌套对象 `{key, order}`，两个字段任一缺失都回落默认（见 `build_sort_arg`）。
    let (sort_key, sort_order) = sort_fields(args);
    let offset = number_field(args, "offset").unwrap_or(0.0).max(0.0) as u64;
    let page_size = number_field(args, "pageSize");

    let config = state.launcher.config();

    // 空查询 + 全部分类 = 不发给 es.exe（铁律 3）。
    // 返回 `ok: true` + 空列表：这不是错误，是「还没输关键词」的正常状态。
    let Some(built) = es::build_query_args(
        &keyword,
        &category,
        sort_key.as_deref(),
        sort_order.as_deref(),
        offset,
        page_size,
        std::path::Path::new("placeholder"),
    ) else {
        return json!({ "ok": true, "hits": [] });
    };

    let Some(es_path) = resolve_es_path(&config) else {
        // 没装：必须明确分类，不能回空列表（渲染层据此引导去下载）。
        return json!({
            "ok": false,
            "hits": [],
            "failure": EsFailure::NotInstalled.as_str(),
        });
    };

    let outcome = es::run_query(&es_path, &built, &temp_dir());

    // `not-running` 时顺手替用户拉起 Everything 本体再重试一次（旧实现 S-253）。
    //
    // 三个结局必须分开标（渲染层 `fileSearchFailureView` 据此给不同的下一步）：
    // - 拉起来了、重试成功        → `autostartAttempted: true`，`ok: true`
    // - 拉起来了、但索引还没读完  → `autostartAttempted: true`，`autostartFailed: false`（让它等）
    // - 压根没探到本体 / 起进程失败 → `autostartFailed: true`（让它去查权限或重装）
    if outcome.failure != Some(EsFailure::NotRunning) {
        return outcome.to_json();
    }

    // 过程态：界面上要说清「在等 Everything 起来」，而不是干转圈（`main.tsx:210`）。
    window::emit_to_window(app, "file-search:status", json!({ "phase": "starting-everything" }));

    let autostart = autostart_everything(&config);
    let value = match autostart {
        // 没探到本体路径 —— 跟「没装」是一件事，不给用户「重试」按钮。
        Ok(false) => {
            let mut value = outcome.to_json();
            if let Some(object) = value.as_object_mut() {
                object.insert("autostartAttempted".into(), json!(false));
            }
            value
        }
        // 起进程就失败（UAC 拒绝 / 映像损坏）—— 等多久都没用。
        Err(error) => {
            crate::log::log_from("file-search", &format!("拉起 Everything 失败: {error}"));
            let mut value = outcome.to_json();
            if let Some(object) = value.as_object_mut() {
                object.insert("autostartAttempted".into(), json!(true));
                object.insert("autostartFailed".into(), json!(true));
            }
            value
        }
        Ok(true) => {
            // T-184：单次 800 ms 等不到建索引完成。
            //
            // 800 ms 是旧实现「刚 spawn 完本体」的经验值，那时索引是现成的、只要等 IPC 起来。
            // 但本机实测「进程早就在跑、正在重建索引」也要几十秒 —— 一次 800 ms 必然落空。
            // 改成递增重试，累计约 8.8 s，覆盖建索引早期；每轮都推状态，界面不干转圈。
            //
            // 这里**不是一次长睡**：这条 invoke 落在 IPC 线程上，长睡会把同线程的
            // 其它请求一起卡住。多轮短睡，轮与轮之间让出时间片。
            const BACKOFF_MS: [u64; 3] = [800, 3000, 5000];
            let mut retry = es::run_query(&es_path, &built, &temp_dir());
            for (round, wait) in BACKOFF_MS.iter().enumerate() {
                if retry.failure != Some(EsFailure::NotRunning) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(*wait));
                window::emit_to_window(
                    app,
                    "file-search:status",
                    json!({ "phase": "waiting-index", "round": round + 1 }),
                );
                retry = es::run_query(&es_path, &built, &temp_dir());
            }

            let mut value = retry.to_json();
            if let Some(object) = value.as_object_mut() {
                object.insert("autostartAttempted".into(), json!(true));
                // 重试仍失败 ⇒ 拉起动作本身是成功的，只是索引还没就绪，不是「拉起失败」。
                if retry.failure.is_some() {
                    object.insert("autostartFailed".into(), json!(false));
                }
            }
            value
        }
    };

    // 清掉过程态。渲染层还有个不依赖推送的兜底（`main.tsx:149-161`），
    // 但这条推得出去就别让它靠兜底 —— 兜底那侧要等到查询返回才生效。
    window::emit_to_window(app, "file-search:status", json!({ "phase": "done" }));
    value
}

/// `file-search:count`。读不到就 `null`，界面退化成「已加载 N 条」。
fn count(state: &AppState, args: &MpValue) -> JsonValue {
    let keyword = crate::bridge::map_str(args, "keyword").unwrap_or_default();
    let category = crate::bridge::map_str(args, "category").unwrap_or_else(|| "all".to_string());
    let config = state.launcher.config();

    let Some(built) = es::build_count_args(&keyword, &category) else {
        return json!({ "total": JsonValue::Null });
    };
    let Some(es_path) = resolve_es_path(&config) else {
        return json!({ "total": JsonValue::Null });
    };
    match es::run_count(&es_path, &built) {
        Some(total) => json!({ "total": total }),
        None => json!({ "total": JsonValue::Null }),
    }
}

// ─────────────────────────── 图标 ───────────────────────────

/// `file-search:icons`。入参是**裸字符串数组**（`main.tsx:303`）。
fn icons(args: &MpValue) -> JsonValue {
    let paths: Vec<String> = match args {
        MpValue::Array(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        // 万一将来改成分包 `{paths: [...]}`，别让整批图标哑掉。
        other => match crate::bridge::map_str(other, "path") {
            Some(single) => vec![single],
            None => Vec::new(),
        },
    };
    super::icons::icons_for(&paths)
}

// ─────────────────────────── 打开命中项 ───────────────────────────

/// `launcher:open-hit`：`{path, reveal}`。
///
/// - `reveal = true` → 资源管理器里定位（回车 / 单击的默认动作），**窗口留着**；
/// - `reveal = false` → 用默认程序打开（双击），渲染层自己调 `file-search:close`。
fn open_hit(app: &tauri::AppHandle, args: &MpValue) -> Result<JsonValue, String> {
    let path = crate::bridge::map_str(args, "path").ok_or_else(|| "缺少 path 参数".to_string())?;
    let reveal = map_bool(args, "reveal").unwrap_or(false);

    if !std::path::Path::new(&path).exists() {
        // 搜到之后被删是常态，报明确错误让渲染层保持窗口（它能换个结果重试）。
        return Err(format!("文件不存在: {path}"));
    }

    if reveal {
        super::launch::reveal_in_explorer(&path)?;
    } else {
        super::launch::launch(&path)?;
        // 打开文件后收起窗口 —— 旧实现同语义（`file-search/main.tsx:110` 是渲染层调的，
        // 这里再兜一次：万一渲染层那次 invoke 失败，窗口不该一直吊在最上面）。
        let _ = window::close(app);
    }
    Ok(json!({ "ok": true }))
}

// ─────────────────────────── 取数小工具 ───────────────────────────

/// `es.exe` 的最终落点：探测缓存优先；探测没结果时再看配置里的手选路径。
///
/// 两段的顺序**不能反过来**：用户手选的路径在 `detect_es` 里已经是第一优先级，
/// 只是那条路径要真实存在才算数；这里第二段兜的是「探测缓存里没有、但文件确实在」
/// 的情形（比如用户在探测之后才把文件放过去）。
fn resolve_es_path(config: &Config) -> Option<std::path::PathBuf> {
    let (_, found) = probe::es_status(config, false);
    if let Some(found) = found {
        return Some(found.path);
    }
    // 探测没结果时再看一眼配置里的手选路径 —— 用户可能在探测之后才填的。
    let manual = config.es_exe_path.trim();
    if !manual.is_empty() {
        let path = std::path::PathBuf::from(manual);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// 拉起 Everything 本体。`Ok(true)` = 投递成功，`Ok(false)` = 没探到本体路径。
fn autostart_everything(config: &Config) -> Result<bool, String> {
    // T-184：**先判进程，再决定要不要 spawn。**
    //
    // 走到这里的前提是 `es.exe` 回了 `exit 8`（IPC not found），而这只说明
    // 「IPC 没就绪」，**不说明本体没在跑** —— Everything 正在建索引时同样回 exit 8。
    // 以前不判这一下，实测就会在 Everything 已经在跑时再拉一个实例
    // （多一个进程、多一个托盘图标、两套索引）。
    if probe::everything_running() {
        return Ok(true);
    }

    let (_, found) = probe::everything_status(config);
    let Some(found) = found else {
        return Ok(false);
    };
    let mut command = std::process::Command::new(&found.path);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // `-minimized` 是 Everything 自己的参数：不抢焦点，用户正在输入的关键词还在。
    command.arg("-minimized");
    let spawned = command.spawn().map(|_| true).map_err(|e| e.to_string());
    // 刚拉起来的进程要能被下一次判断看见，别让 2 s 缓存把它当成「还没有」。
    probe::invalidate_process_cache();
    spawned
}

/// `sort` 是嵌套对象 `{key, order}`。
fn sort_fields(args: &MpValue) -> (Option<String>, Option<String>) {
    let MpValue::Map(pairs) = args else {
        return (None, None);
    };
    let Some(sort) = pairs.iter().find_map(|(key, value)| {
        if key.as_str() == Some("sort") {
            Some(value)
        } else {
            None
        }
    }) else {
        return (None, None);
    };
    let field = |name: &str| -> Option<String> {
        match sort {
            MpValue::Map(inner) => inner.iter().find_map(|(key, value)| {
                if key.as_str() == Some(name) {
                    value.as_str().map(str::to_string)
                } else {
                    None
                }
            }),
            _ => None,
        }
    };
    (field("key"), field("order"))
}

/// 取一个数字字段（MessagePack 可能是整数也可能是浮点）。
fn number_field(args: &MpValue, name: &str) -> Option<f64> {
    let MpValue::Map(pairs) = args else {
        return None;
    };
    pairs.iter().find_map(|(key, value)| {
        if key.as_str() != Some(name) {
            return None;
        }
        value.as_f64()
    })
}

fn map_bool(args: &MpValue, name: &str) -> Option<bool> {
    let MpValue::Map(pairs) = args else {
        return None;
    };
    pairs.iter().find_map(|(key, value)| {
        if key.as_str() != Some(name) {
            return None;
        }
        value.as_bool()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: Vec<(&str, MpValue)>) -> MpValue {
        MpValue::Map(
            pairs
                .into_iter()
                .map(|(key, value)| (MpValue::from(key), value))
                .collect(),
        )
    }

    /// 嵌套 `sort` 对象要能拆出两个字符串。
    #[test]
    fn sort_fields_reads_nested_object() {
        let args = map(vec![(
            "sort",
            map(vec![
                ("key", MpValue::from("size")),
                ("order", MpValue::from("ascending")),
            ]),
        )]);
        assert_eq!(
            sort_fields(&args),
            (Some("size".to_string()), Some("ascending".to_string()))
        );
    }

    /// 没有 `sort` 字段时返回两个 `None`，交给 `build_sort_arg` 回落默认。
    #[test]
    fn sort_fields_missing_is_none() {
        assert_eq!(sort_fields(&MpValue::Nil), (None, None));
        assert_eq!(sort_fields(&map(vec![("keyword", MpValue::from("a"))])), (None, None));
    }

    /// `offset` / `pageSize` 可能是整数也可能是浮点，都要认。
    #[test]
    fn number_field_accepts_int_and_float() {
        let args = map(vec![
            ("offset", MpValue::from(200)),
            ("pageSize", MpValue::from(50.0)),
        ]);
        assert_eq!(number_field(&args, "offset"), Some(200.0));
        assert_eq!(number_field(&args, "pageSize"), Some(50.0));
        assert_eq!(number_field(&args, "missing"), None);
    }

    /// 图标入参是**裸数组**，非字符串项要丢掉而不是整批失败。
    #[test]
    fn icons_accepts_bare_array() {
        let args = MpValue::Array(vec![
            MpValue::from("C:\\definitely\\not\\here.png"),
            MpValue::from(42),
        ]);
        let value = icons(&args);
        assert_eq!(value.as_object().expect("object").len(), 1);
    }

    /// `reveal` 只认真正的布尔，字符串 "true" 不算 —— 来自渲染层的值一律当不可信。
    #[test]
    fn map_bool_requires_real_boolean() {
        assert_eq!(
            map_bool(&map(vec![("reveal", MpValue::from(true))]), "reveal"),
            Some(true)
        );
        assert_eq!(
            map_bool(&map(vec![("reveal", MpValue::from("true"))]), "reveal"),
            None
        );
    }
}
