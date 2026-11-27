//! `plugin_view` 新增三条通道（T-179）的回归测试。
//!
//! 只测能脱离窗口跑的部分：`read_plugin_id` 的入参解析、`PluginViewStatus` 的
//! JSON 形状。窗口是否活着那类判据要真开 WebView2，归到 CDP 探针
//! （`scripts/probes/plugin-view-check.mjs`），不进单测。

use crate::plugin_view::registry::{read_plugin_id, PluginViewStatus};
use rmpv::Value as Mp;

// ───────────────────────── 入参解析 ─────────────────────────

/// 裸字符串与 `{pluginId}` 两种形态都要认，且都 lowercase。
///
/// 旧实现 `readPluginId` 两种都收，理由写在 `binary-ipc` 那边：不同调用形态的
/// 编码不完全一致，只认一种必然漏掉一半。
#[test]
fn read_plugin_id_accepts_both_wire_shapes() {
    assert_eq!(read_plugin_id(&Mp::from("demo-panel")), "demo-panel");
    assert_eq!(
        read_plugin_id(&Mp::Map(vec![(Mp::from("pluginId"), Mp::from("demo-panel"))])),
        "demo-panel"
    );
}

/// `{id}` 也要认 —— 旧实现 `args?.pluginId ?? args?.id`。
#[test]
fn read_plugin_id_accepts_short_key() {
    assert_eq!(
        read_plugin_id(&Mp::Map(vec![(Mp::from("id"), Mp::from("demo-panel"))])),
        "demo-panel"
    );
}

/// 大小写必须统一成小写。
///
/// 注册表的键是 `open` 时 lowercase 过的，`close` / `status` 拿原样大小写去比
/// 必然找不到 —— 表现是「关不掉、查不到」，而且不报错。
#[test]
fn read_plugin_id_lowercases() {
    assert_eq!(read_plugin_id(&Mp::from("Demo-Panel")), "demo-panel");
    assert_eq!(
        read_plugin_id(&Mp::Map(vec![(Mp::from("pluginId"), Mp::from("DEMO"))])),
        "demo"
    );
}

/// 前后空格要吃掉，中间的空格不动（那不是合法的 id，留给 `is_valid_extension_id` 拒）。
#[test]
fn read_plugin_id_trims_but_keeps_inner_spaces() {
    assert_eq!(read_plugin_id(&Mp::from("  demo  ")), "demo");
    assert_eq!(read_plugin_id(&Mp::from("de mo")), "de mo");
}

/// 认不出来的形态返回空串，**不 panic** —— 线上什么都可能传进来。
#[test]
fn read_plugin_id_returns_empty_for_foreign_shapes() {
    assert_eq!(read_plugin_id(&Mp::Nil), "");
    assert_eq!(read_plugin_id(&Mp::from(1)), "");
    assert_eq!(read_plugin_id(&Mp::Map(vec![])), "");
    // 键不认识
    assert_eq!(
        read_plugin_id(&Mp::Map(vec![(Mp::from("other"), Mp::from("x"))])),
        ""
    );
}

// ───────────────────────── 返回形状 ─────────────────────────

/// JSON 字段名必须与旧实现 `PluginViewStatus` 对齐（camelCase）。
///
/// 渲染层按字段名取值，写成 snake_case 不报错、只是拿到 `undefined` ——
/// 这正是本仓反复踩的「静默失败」那一类。
#[test]
fn status_json_uses_camel_case() {
    let row = PluginViewStatus {
        plugin_id: "demo".into(),
        view_id: "main".into(),
        title: "示例面板".into(),
        visible: true,
        focused: false,
    };
    let json = row.to_json();

    for key in ["pluginId", "viewId", "title", "visible", "focused", "crashed"] {
        assert!(json.get(key).is_some(), "缺字段 {key}");
    }
    assert_eq!(json["pluginId"], "demo");
    assert_eq!(json["viewId"], "main");
    assert_eq!(json["title"], "示例面板");
    assert_eq!(json["visible"], true);
    assert_eq!(json["focused"], false);
}

/// `pid` 必须是显式 `null`，不能缺字段、也不能给 0。
///
/// 这套壳拿不到 WebView2 渲染进程的 PID（见结构体注释）。缺字段会让渲染层
/// 类型收窄失败；给 0 会被当成真 PID 显示出来。`null` 是唯一诚实的值。
#[test]
fn status_pid_is_explicit_null() {
    let row = PluginViewStatus {
        plugin_id: "a".into(),
        view_id: "b".into(),
        title: String::new(),
        visible: false,
        focused: false,
    };
    let json = row.to_json();
    assert!(json.get("pid").is_some(), "pid 字段必须存在");
    assert!(json["pid"].is_null(), "pid 必须是 null，不是 0");
}

/// `crashed` 恒 false，但要出现在返回里。
///
/// 旧实现渲染层按这个字段决定要不要标红入口，缺字段会让 `result.crashed` 变成
/// `undefined`，条件判断跟着走偏。
#[test]
fn status_reports_crashed_false() {
    let row = PluginViewStatus {
        plugin_id: "a".into(),
        view_id: "b".into(),
        title: String::new(),
        visible: true,
        focused: true,
    };
    assert_eq!(row.to_json()["crashed"], false);
}
