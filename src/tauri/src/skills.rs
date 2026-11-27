//! 技能目录相关（T-068 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么单独一个模块
//!
//! `bridge.rs` 已经 847 行，早就超了 520 的行数硬线；再往里塞只会让它更难读。
//! 这里只放「需要先 await worker、再动手做壳侧动作」的那种复合 channel ——
//! 纯同步的仍然留在 `bridge.rs::local_channel`。
//!
//! ## `skills:open-folder` 为什么不能放 `local_channel`
//!
//! 旧实现语义（`src/main/ipc/skill-handlers.ts:87`）是**两步**：
//!
//! 1. `nativeSkillsRequest('skills/resolve-path', { name })` ⇒ `{ success, path, error? }`
//! 2. `shell.openPath(path)` ⇒ 成功空串，失败给错误文案
//!
//! 第一步要等 worker 回包，而 `local_channel` 是同步签名（返回 `Option<Result<..>>`，
//! 中间不能 `.await`）。硬塞进去只能靠阻塞 runtime，那是拿线程换代码整齐，不划算。
//!
//! ## 与 `shell:openPath` 的关系
//!
//! 第二步直接复用 `bridge::open_path_value`，不重写一遍 `rundll32` 调用 ——
//! 两处各写一份，迟早有一份忘了做路径存在性检查，表现就是「有的能开有的不能」，
//! 而且没有任何报错。

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::{call_worker_public, map_str, mp_to_json, AppState};

// T-095 曾经在这里加过一个 `install()`，启动时 fire-and-forget 打
// `skills/ensure-builtins`，理由是「Electron 在注册 handler 时就打这一发」。
// **核实后撤掉了，因为它本身就是空转**：
//
//   - `SkillCatalog.EnsureBuiltinsCore` 第一步就要 `bundledDirCandidates`，
//     拿不到就 `return`（`SkillCatalog.cs:292-298`）；
//   - 旧实现 `skill-handlers.ts:60` 传的是空对象 `{}` ⇒ 旧实现这发也是空操作；
//   - 全仓唯一传该参数的是 `extension-native-bridge.ts:30`（扩展用，不关技能）；
//   - 仓库与 `electron-builder.yml` 里**没有** `resources/skills` 这个目录，
//     打包也不会注入。
//
// 内置技能的真实来源是用户全局的 `~/.agents/skills`（`SkillCatalog.cs:449`），
// 本机已有 41 个。所以壳侧什么都不用做，`skills:list` 自己就会读它。
// 加一个「看起来在初始化」的空调用，只会让下一个人以为这里有初始化逻辑。

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        "skills:open-folder" => Some(open_folder(state, args).await),
        _ => None,
    }
}

/// 先问 worker 要技能目录，再用系统默认程序打开。
///
/// 返回形状照 `MutationResult`（`{ success, error? }`）—— 渲染层
/// `skills-store.ts:190` 直接吃这个结构，多塞字段不会出错，但不能少 `success`。
async fn open_folder(state: &AppState, args: &MpValue) -> Result<JsonValue, String> {
    // `name` 缺失不该走到 worker：`resolve-path` 收到空名字要么报一个含糊的错，
    // 要么（更糟）返回根目录。在这里拦掉，错误信息能精确到参数。
    let Some(name) = map_str(args, "name").filter(|n| !n.trim().is_empty()) else {
        return Ok(json!({ "success": false, "error": "缺少 name 参数" }));
    };

    let resolved = call_worker_public(
        &state.worker,
        "skills/resolve-path",
        MpValue::Map(vec![(MpValue::from("name"), MpValue::from(name.clone()))]),
    )
    .await?;

    let value = mp_to_json(&resolved);

    // 解析交给纯函数，测试才能锁住同一份实现 ——
    // 早先测试里把这段逻辑**内联重写了一遍**，改坏生产代码测试照样全绿，
    // 那种测试等于没测。教训记在这里，别再复发。
    match resolve_path_outcome(&value) {
        Ok(path) => {
            // `open_path_value` 收 `{ path }`；路径不存在时它返回**错误字符串**而不是 `Err`
            // （Electron 的 `shell.openPath` 也是这个语义：返回空串表示成功）。
            let opened = crate::bridge::open_path_value(&MpValue::Map(vec![(
                MpValue::from("path"),
                MpValue::from(path),
            )]))?;

            match opened.as_str() {
                // 空串 = 成功（照 Electron `shell.openPath` 的约定）
                Some("") => Ok(json!({ "success": true })),
                // 非空 = 系统给回来的错误文案（常见是「路径不存在」）
                Some(message) => Ok(json!({ "success": false, "error": message })),
                None => Ok(json!({ "success": true })),
            }
        }
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// 从 `resolve-path` 类回包中取出可用路径。
///
/// `skills/resolve-path` 与 `extension/resolve-path` 返回同一个形状，所以这份解析
/// 被两边共用（见 `extension.rs`）—— 各写一份迟早有一份忘了判空。
///
/// 抽成纯函数是为了让单测**直接打生产实现**。worker 的返回可能被包成字符串
/// （和 `web/fetch` 同样的毛病），先解开再判字段。
///
/// 判据：`success == true` **且** `path` 非空白 —— 两个条件缺一不可。
/// 早先的写法是 `.unwrap_or(true)`，那会让 worker 报错时壳仍然往下走，
/// 拿着空路径去 `rundll32`，弹一个「找不到文件」的系统框。
pub(crate) fn resolve_path_outcome(value: &JsonValue) -> Result<String, String> {
    let obj = match value {
        JsonValue::String(text) => serde_json::from_str(text).unwrap_or(JsonValue::Null),
        other => other.clone(),
    };

    let success = obj.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
    let path = obj
        .get("path")
        .and_then(|v| v.as_str())
        .filter(|p| !p.trim().is_empty());

    if success {
        if let Some(path) = path {
            return Ok(path.to_string());
        }
    }

    Err(obj
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or("Skill path not found")
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// worker 可能把结果包成字符串，两种情况都要能判出路径。
    ///
    /// 这条防的是「worker 明明成功了，壳却报 Skill path not found」——
    /// 那种症状看起来像技能丢了，实际是解包少一层。
    #[test]
    fn resolve_path_result_is_unwrapped_from_string() {
        let plain = json!({ "success": true, "path": "D:/skills/demo" });
        assert_eq!(resolve_path_outcome(&plain).as_deref(), Ok("D:/skills/demo"));

        let nested = JsonValue::String(plain.to_string());
        assert_eq!(resolve_path_outcome(&nested).as_deref(), Ok("D:/skills/demo"));
    }

    /// 核心判据：`success` 与 `path` 缺一不可。
    ///
    /// 把 `resolve_path_outcome` 里的 `.unwrap_or(false)` 改成 `true`，
    /// 这条必须变红（实测过：改成 true 后 `{}` 与 `{"success":true}` 会误判成功）。
    #[test]
    fn missing_success_or_path_is_failure() {
        let cases = [
            json!({}),
            json!({ "success": false, "error": "技能不存在" }),
            json!({ "success": true }),
            json!({ "path": "D:/skills/demo" }),
            json!({ "success": true, "path": "" }),
            json!({ "success": true, "path": "   " }),
        ];
        for case in cases {
            assert!(
                resolve_path_outcome(&case).is_err(),
                "这个样本必须判成失败: {case}"
            );
        }
    }

    /// worker 给了 `error` 就原样透出，不要换成笼统的兜底文案 ——
    /// 用户看到「技能不存在」才知道该去配置里看一眼。
    #[test]
    fn worker_error_message_is_passed_through() {
        let case = json!({ "success": false, "error": "技能「demo」不存在" });
        assert_eq!(
            resolve_path_outcome(&case),
            Err("技能「demo」不存在".to_string())
        );

        // 没给 error 才用兜底文案
        assert_eq!(
            resolve_path_outcome(&json!({ "success": false })),
            Err("Skill path not found".to_string())
        );
    }
}
