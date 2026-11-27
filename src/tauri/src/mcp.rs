//! MCP 服务器清单（T-076 / t3-iter-2，2026-11-05）。
//!
//! ## 为什么需要它
//!
//! `mcp:list` 在渲染层是真调用（`mcp-store.ts:138` 的 `loadServers`，MCP 设置页与
//! `ensureConversationReady` 都等它），壳侧原来的映射是
//! `("mcp:list", "mcp/list")` —— **worker 全仓零注册**（`src/runtime` 下 `mcp/list`
//! 零命中）。而 `bridge.rs:125` 那段注释还写着「转发到 worker 只是同语义的等价路径，
//! 功能可跑」，**这句话是错的**：转发出去必然查无此法。
//!
//! 后果不是「MCP 面板空着」这么轻 —— `loadServers` 拿到错误后 `serversLoaded` 仍会被
//! 置真，于是**整场会话都认为「用户一个 MCP server 都没配」**，内置代码图谱也跟着消失。
//!
//! ## 语义照抄旧实现（`src/main/ipc/mcp-handlers.ts`）
//!
//! 旧实现**不经 worker**，主进程直接读 `{dataDir}/mcp-servers.json`：
//!
//! 1. `loadPersistedServers`：读文件 → 必须是数组 → 把 legacy id `builtin:codegraph`
//!    就地改名成 `builtin-codegraph` **并写回**（否则每次读都迁移一遍，而且那条记录
//!    会以「用户自建 server」的样子在面板上多出一个可删的重复项）。
//! 2. `builtinServers`：引擎 exe 存在时才出现内置项；`enabled` 以持久化里那条
//!    override 记录为准，默认 `true`。
//! 3. `readServers`：内置项排在**前面**；persisted 里凡是 id 等于内置 id 的一律剔除。
//!
//! 第 3 步用的是**两条**排除条件（`s.id !== BUILTIN_ID` 与 `!builtinIds.has(s.id)`），
//! 不是一条。原因写在旧实现注释里、也是这里最容易写错的地方：引擎没装时 `builtins`
//! 是空数组，`builtinIds` 是空集合，**只靠集合过滤挡不住** —— 那条 override 记录会
//! 漏成普通条目，没有内置徽章、可删、点连接发的是空 command。

use std::path::{Path, PathBuf};

use rmpv::Value as MpValue;
use serde_json::{json, Value as JsonValue};

use crate::bridge::AppState;

/// 内置代码图谱 server 的固定 id。对齐 `mcp-handlers.ts:22`。
const BUILTIN_CODEGRAPH_SERVER_ID: &str = "builtin-codegraph";

/// 改名前的 id，只用于迁移存量配置。对齐 `mcp-handlers.ts:25`。
const LEGACY_BUILTIN_CODEGRAPH_SERVER_ID: &str = "builtin:codegraph";

/// 配置文件相对 `data_dir` 的位置。对齐 `mcp-handlers.ts:12`。
const CONFIG_FILE_NAME: &str = "mcp-servers.json";

/// 引擎相对 `data_dir` 的路径：`plugins/codegraph/bin/codegraph[.exe]`。
///
/// 对齐 `codegraph-assets.ts:resolveCodeGraphEnginePath`。平台后缀不同，
/// 用 `cfg!` 而不是运行时判断 —— 壳只有 Windows 目标，但这样写不会误导。
fn engine_relative_path() -> PathBuf {
    let exe = if cfg!(windows) { "codegraph.exe" } else { "codegraph" };
    PathBuf::from("plugins").join("codegraph").join("bin").join(exe)
}

/// 处理归本模块管的 channel。返回 `None` 表示不归它管。
pub async fn handle(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Option<Result<JsonValue, String>> {
    match channel {
        // ── 配置层：壳本地读写（T-076）──
        "mcp:list" => Some(Ok(list_servers(&state.data_dir))),
        "mcp:add" => Some(Ok(add_server(&state.data_dir, args))),
        "mcp:update" => Some(Ok(update_server(&state.data_dir, args))),
        "mcp:remove" => {
            let result = remove_server(&state.data_dir, args);
            // 旧实现 `mcp:remove` 会先 `await mcpManager.disconnectServer(id)` 再删配置。
            // 本仓连接在 sidecar 里，同样要断 —— 否则那个 stdio 子进程会一直活着
            // 且持着命令的 exe（Windows 上重装同一条命令直接 EPERM）。
            //
            // **只在 sidecar 已经在跑时才断**：删一条从没连过的配置不该把整个
            // Node 运行时拉起来（`ensure` 会启动进程）。
            if result.get("success").and_then(|v| v.as_bool()) == Some(true) {
                let id = read_id(args);
                if !id.is_empty() {
                    if let Some(live) = state.sidecar.current().await {
                        let params = MpValue::Map(vec![(MpValue::from("id"), MpValue::from(id))]);
                        if let Err(error) = live.invoke("mcp/disconnect", params).await {
                            log_line(&format!("删除 MCP 配置后断开连接失败：{error}"));
                        }
                    }
                }
            }
            Some(Ok(result))
        }
        // ── 运行时层：全部转给 sidecar（T-178）──
        _ if is_runtime_channel(channel) => Some(forward_runtime(state, channel, args).await),
        _ => None,
    }
}

/// 运行时层的 12 条。
///
/// 旧实现 `mcp-handlers.ts` 共 16 条，减去上面 4 条配置层，剩这 12 条。
/// 它们全都需要「长连接 + 子进程」，只有 sidecar 能承载 —— 见
/// `src/host/mcp/mcp-runtime.ts` 文件头。
const RUNTIME_CHANNELS: &[&str] = &[
    "mcp:connect",
    "mcp:disconnect",
    "mcp:status",
    "mcp:server-info",
    "mcp:all-servers-info",
    "mcp:list-tools",
    "mcp:list-resources",
    "mcp:list-prompts",
    "mcp:call-tool",
    "mcp:read-resource",
    "mcp:get-prompt",
    "mcp:refresh-capabilities",
];

fn is_runtime_channel(channel: &str) -> bool {
    RUNTIME_CHANNELS.contains(&channel)
}

/// 转发一条运行时通道到 sidecar。
///
/// 方法名冒号换斜杠（`mcp:connect` → `mcp/connect`），与 `plugin:*` 通道同一规则 ——
/// sidecar 方法表一律用斜杠，别在这里破例。
///
/// **参数原样透传，不重排**：这 12 条里 8 条收到的是**裸字符串 id**
/// （`ipcClient.invoke(IPC.MCP_CONNECT, id)`），另外 4 条是对象。
/// 重排会让裸字符串那条变成 `{ id }`，而 sidecar 侧的 `readServerId` 两种都吃 ——
/// 保原样最省事，也不存在两边形状漂移。
async fn forward_runtime(
    state: &AppState,
    channel: &str,
    args: &MpValue,
) -> Result<JsonValue, String> {
    let live = match state.sidecar.ensure(std::sync::Arc::clone(&state.worker)).await {
        Ok(live) => live,
        // 起不来要说清是「运行时进程」的问题，不是「这条 MCP 命令配错了」。
        // 渲染层的 `connectServer` 会把这个 error 原样显示在面板上。
        Err(error) => return Err(format!("MCP 运行时进程起不来：{error}")),
    };

    let method = channel.replace(':', "/");
    match live.invoke(&method, args.clone()).await {
        Ok(value) => Ok(crate::bridge::mp_to_json(&value)),
        Err(error) => Err(format!("MCP 运行时请求失败（{channel}）：{error}")),
    }
}

/// 从参数里取 server id，两种形状都吃（裸字符串 / `{ id }`）。
fn read_id(args: &MpValue) -> String {
    let raw = crate::bridge::mp_to_json(args);
    match raw {
        JsonValue::String(text) => text,
        other => other
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
    }
}

fn log_line(message: &str) {
    crate::log::log_from("mcp", message);
}

/// 读配置 → 迁移 → 合并内置项。**永远返回数组**，出错也返回空数组。
///
/// 为什么不返回 `{ error }`：渲染层 `mcp-store.ts:139` 是
/// `Array.isArray(servers) ? servers : []`，本来就把非数组当空处理。
/// 这里保持和旧实现一致 —— 旧实现 `readServers` 也是全 try/catch 后回空。
fn list_servers(data_dir: &Path) -> JsonValue {
    JsonValue::Array(read_servers(data_dir))
}

/// 持久化 + 内置，合并后的完整清单（对应旧实现 `readServers()`）。
///
/// 顺带做 legacy id 迁移并写回 —— 迁移后不写回的话每次读都要再迁一遍，
/// 而且那条记录会以「用户自建 server」的样子在面板上多出一个可删的重复项。
fn read_servers(data_dir: &Path) -> Vec<JsonValue> {
    let config_file = data_dir.join(CONFIG_FILE_NAME);
    let (persisted, needs_write) = load_persisted(&config_file);
    if needs_write {
        write_persisted(&config_file, &persisted);
    }
    merge_servers(&persisted, engine_path_in(data_dir).as_deref())
}

/// 引擎可执行文件的**绝对路径** —— 存在才算「装了」。
///
/// 必须给绝对路径：旧实现给的是 `resolveCodeGraphEnginePath()`，
/// MCP 客户端拿相对路径起不来。
fn engine_path_in(data_dir: &Path) -> Option<PathBuf> {
    let engine = data_dir.join(engine_relative_path());
    engine.is_file().then_some(engine)
}

// ─────────────────────────── add / update / remove ───────────────────────────
//
// 这三条在旧实现（`mcp-handlers.ts:193/207/241`）都是**纯配置文件操作**，
// 不碰 MCP 连接。渲染层都在用：`mcp-store.ts:196/202/210`。
//
// ⚠️ 一处**做不到**的地方：旧实现 `mcp:remove` 会先 `await mcpManager.disconnectServer(id)`
// 再删配置。壳里**没有 MCP 客户端**（Electron 版的 McpManager 在主进程，worker 侧
// `mcp/list` 等全部零注册），所以只能删配置、没法主动断开。见 `mcp:connect` 那条缺口 ——
// 连接能力整体缺失，不是这里漏写。

fn add_server(data_dir: &Path, args: &MpValue) -> JsonValue {
    // 旧实现签名是 `(config)` —— 整个 payload 就是那条配置，不是 `{ config }`。
    let config = crate::bridge::mp_to_json(args);
    let config_file = data_dir.join(CONFIG_FILE_NAME);
    let (persisted, _) = load_persisted(&config_file);
    let mut servers = merge_servers(&persisted, engine_path_in(data_dir).as_deref());

    let outcome = apply_add(&mut servers, config);
    if outcome["success"].as_bool() == Some(true) {
        write_persisted(&config_file, &servers);
    }
    outcome
}

/// `mcp:add` 的纯逻辑：id 重复就拒，否则追加。
///
/// 重复判据用**合并后**的清单 —— 跟旧实现 `readServers()` 一致，
/// 这样用户手改配置文件塞一条内置 id 也会被挡。
fn apply_add(servers: &mut Vec<JsonValue>, config: JsonValue) -> JsonValue {
    // payload 必须是对象。前端 `addServer(config)` 动作传空（Enter 直接提交、
    // 或 msgpack 里 payload 缺失）时这里会收到 Null —— 早先直接 push，写出的
    // 就是 `[null]`，读回时把设置页打崩。宁可回一条明确错误。
    if !config.is_object() {
        return json!({ "success": false, "error": "Invalid server config" });
    }
    let id = config.get("id").and_then(|v| v.as_str()).unwrap_or_default();
    if servers.iter().any(|s| s.get("id").and_then(|v| v.as_str()) == Some(id)) {
        return json!({ "success": false, "error": "Server with this ID already exists" });
    }
    servers.push(config);
    json!({ "success": true })
}

fn update_server(data_dir: &Path, args: &MpValue) -> JsonValue {
    let id = crate::bridge::map_str(args, "id").unwrap_or_default();
    let patch = match crate::bridge::map_get(args, "patch") {
        Some(value) => crate::bridge::mp_to_json(value),
        None => JsonValue::Object(Default::default()),
    };
    let config_file = data_dir.join(CONFIG_FILE_NAME);
    let (persisted, _) = load_persisted(&config_file);

    let (servers, outcome) = apply_update(
        &persisted,
        engine_path_in(data_dir).as_deref(),
        &id,
        &patch,
    );
    if outcome["success"].as_bool() == Some(true) {
        write_persisted(&config_file, &servers);
    }
    outcome
}

/// `mcp:update` 的纯逻辑，返回 `(要写回的清单, 结果)`。
///
/// 内置项走**另一条路**（旧实现 `mcp-handlers.ts:210`）：整条配置**不覆盖**，
/// 只持久化 `enabled` 这一个开关，`command` 故意写空、留给插件资产去填。
/// 把 patch 整个合进去的话，用户改个名字就会把内置项的 command 写成空、或者
/// 把引擎路径写死进配置文件，插件换了位置就失联。
fn apply_update(
    persisted: &[JsonValue],
    engine_path: Option<&Path>,
    id: &str,
    patch: &JsonValue,
) -> (Vec<JsonValue>, JsonValue) {
    if id == BUILTIN_CODEGRAPH_SERVER_ID {
        let rest: Vec<JsonValue> = persisted
            .iter()
            .filter(|s| s.get("id").and_then(|v| v.as_str()) != Some(id))
            .cloned()
            .collect();
        // `patch.enabled ?? 当前内置项的 enabled ?? true`
        let enabled = patch
            .get("enabled")
            .and_then(|v| v.as_bool())
            .or_else(|| {
                builtin_servers(persisted, engine_path)
                    .into_iter()
                    .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
                    .and_then(|s| s.get("enabled").and_then(|v| v.as_bool()))
            })
            .unwrap_or(true);

        let mut next = rest;
        next.push(json!({
            "id": id,
            "name": "代码图谱",
            "description": "",
            "enabled": enabled,
            "transport": "stdio",
            "command": "",
            "args": [],
            "createdAt": 0,
        }));
        return (next, json!({ "success": true }));
    }

    let mut merged = merge_servers(persisted, engine_path);
    let Some(index) = merged
        .iter()
        .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
    else {
        return (persisted.to_vec(), json!({ "success": false, "error": "Server not found" }));
    };

    let updated = merge_patch(&merged[index], patch, id);
    merged[index] = updated;
    (merged, json!({ "success": true }))
}

/// 浅合并：`{ ...existing, ...patch, id }` —— **`id` 最后写，patch 改不动它**。
///
/// 顺序不能反：patch 里万一带了 `id`，先合并再覆盖 id 才不会被改掉。
fn merge_patch(existing: &JsonValue, patch: &JsonValue, id: &str) -> JsonValue {
    let mut merged = existing.as_object().cloned().unwrap_or_default();
    if let Some(patch_object) = patch.as_object() {
        for (key, value) in patch_object {
            merged.insert(key.clone(), value.clone());
        }
    }
    merged.insert("id".to_string(), JsonValue::String(id.to_string()));
    JsonValue::Object(merged)
}

fn remove_server(data_dir: &Path, args: &MpValue) -> JsonValue {
    // 旧实现签名是 `(id)` —— **裸字符串**，不是 `{ id }`。渲染层
    // `mcp-store.ts:210` 就是 `invoke(IPC.MCP_REMOVE, id)`。
    let id = read_id(args);

    let config_file = data_dir.join(CONFIG_FILE_NAME);
    let servers = read_servers(data_dir);
    let (next, outcome) = apply_remove(&servers, &id);
    if outcome["success"].as_bool() == Some(true) {
        write_persisted(&config_file, &next);
    }
    outcome
}

/// `mcp:remove` 的纯逻辑。内置项**不可删** —— 它随插件资产存亡。
fn apply_remove(servers: &[JsonValue], id: &str) -> (Vec<JsonValue>, JsonValue) {
    if id == BUILTIN_CODEGRAPH_SERVER_ID {
        return (
            servers.to_vec(),
            json!({ "success": false, "error": "Builtin server cannot be removed" }),
        );
    }
    let next: Vec<JsonValue> = servers
        .iter()
        .filter(|s| s.get("id").and_then(|v| v.as_str()) != Some(id))
        .cloned()
        .collect();
    (next, json!({ "success": true }))
}

/// 读持久化配置，顺带做 legacy id 迁移。
///
/// 返回 `(servers, 是否发生过迁移)`。文件不存在 / 不是数组 / 解析失败 → 空数组。
fn load_persisted(config_file: &Path) -> (Vec<JsonValue>, bool) {
    let Ok(text) = std::fs::read_to_string(config_file) else {
        return (Vec::new(), false);
    };
    let Ok(parsed) = serde_json::from_str::<JsonValue>(&text) else {
        return (Vec::new(), false);
    };
    let Some(items) = parsed.as_array() else {
        return (Vec::new(), false);
    };
    // 丢掉非对象元素。**不能直接信文件**：`mcp:add` 早先没有校验 payload，
    // 一次「空 payload + 点确定」就能把 `[null]` 写进配置（2026-11-09 实测到
    // `.wishful-claw-dev/mcp-servers.json` 正好 10 字节 = `[\n  null\n]`）。
    // 那条 null 会原样回给渲染层，`servers[0].id` 直接把整个设置页打进错误边界。
    // 读的时候过滤 + 标脏触发写回，文件自己就愈合了。
    //
    // T-231（2026-11-10）：只挡 `is_object()` **不够**。实测文件里有 10 条 `{}` ——
    // `{}` 是合法对象，照样放行，于是：
    //   ① 渲染层 `isServerConfig` 把它们滤掉，面板看起来正常（所以一直没被发现）；
    //   ② 但每条占着一个数组位，`mcp:remove` 按 id 匹配、`{}` 没有 id ⇒ **删不掉**；
    //   ③ 探针 `mcp:list` 曾经报「数组 10 通过」，把这条脏数据彻底藏起来。
    // 判据改成「必须有非空 id」：没有 id 的记录在语义上就不是一条 server 配置，
    // 留着只会变成永远删不掉的僵尸项。同样走「过滤 + 标脏写回」这条自愈路径。
    let total = items.len();
    let clean: Vec<JsonValue> = items
        .iter()
        .filter(|item| match item.as_object() {
            Some(map) => !map.is_empty() && item.get("id").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()),
            None => false,
        })
        .cloned()
        .collect();
    let dropped = clean.len() != total;
    let (out, migrated) = migrate_legacy_id(clean);
    (out, dropped || migrated)
}

/// 把 `builtin:codegraph` 就地改名为 `builtin-codegraph`。
///
/// 只改 id 等于 legacy 的那几条，其它字段原样保留。
fn migrate_legacy_id(servers: Vec<JsonValue>) -> (Vec<JsonValue>, bool) {
    let mut migrated = false;
    let out = servers
        .into_iter()
        .map(|mut server| {
            let is_legacy = server.get("id").and_then(|id| id.as_str())
                == Some(LEGACY_BUILTIN_CODEGRAPH_SERVER_ID);
            if !is_legacy {
                return server;
            }
            migrated = true;
            if let Some(object) = server.as_object_mut() {
                object.insert(
                    "id".to_string(),
                    JsonValue::String(BUILTIN_CODEGRAPH_SERVER_ID.to_string()),
                );
            }
            server
        })
        .collect();
    (out, migrated)
}

/// 持久化配置 + 内置配置。内置项排前面，同 id 时以内置为准。
///
/// 抽成纯函数（收 `engine_path` 而不是自己探盘）是为了让单测能构造「装了 / 没装」
/// 两种状态 —— 直接打生产实现，不在测试里抄一份逻辑。
/// `None` = 引擎没装，`Some(path)` = 装好了、`command` 用这个绝对路径。
fn merge_servers(persisted: &[JsonValue], engine_path: Option<&Path>) -> Vec<JsonValue> {
    let builtins = builtin_servers(persisted, engine_path);
    // 用拥有所有权的 String，不能拿 `&str` —— 下面要把 `builtins` move 进 `out`，
    // 借用的话编译器不让过。
    let builtin_ids: Vec<String> = builtins
        .iter()
        .filter_map(|s| s.get("id").and_then(|id| id.as_str()).map(str::to_string))
        .collect();

    let mut out: Vec<JsonValue> = builtins;
    // 两条排除都要有：引擎没装时 `builtin_ids` 是空的，只靠集合过滤会让那条
    // override 记录漏成用户自建 server（旧实现注释点名的坑）。
    out.extend(
        persisted
            .iter()
            .filter(|s| {
                let id = s.get("id").and_then(|id| id.as_str()).unwrap_or_default();
                id != BUILTIN_CODEGRAPH_SERVER_ID && !builtin_ids.iter().any(|b| b == id)
            })
            .cloned(),
    );
    out
}

/// 内置 server 列表。引擎不存在就是空的。
///
/// `enabled` 取持久化里那条 override 记录的开关，没有记录默认 `true`。
/// `command` 用**绝对路径** —— 留空或给相对路径，面板上能看见「代码图谱」但点连接
/// 会发一条起不来的命令，报错还埋在 MCP 客户端内部，用户只看到「连接失败」。
fn builtin_servers(persisted: &[JsonValue], engine_path: Option<&Path>) -> Vec<JsonValue> {
    let Some(engine_path) = engine_path else {
        return Vec::new();
    };
    let override_enabled = persisted
        .iter()
        .find(|s| {
            s.get("id").and_then(|id| id.as_str()) == Some(BUILTIN_CODEGRAPH_SERVER_ID)
        })
        .and_then(|s| s.get("enabled"))
        .and_then(|e| e.as_bool());

    vec![json!({
        "id": BUILTIN_CODEGRAPH_SERVER_ID,
        "name": "代码图谱",
        "description": "代码图谱引擎（符号、引用与影响分析）",
        "enabled": override_enabled.unwrap_or(true),
        "transport": "stdio",
        "command": engine_path.to_string_lossy(),
        "args": [],
        "createdAt": 0,
    })]
}

/// 写回配置文件。失败只记日志，不上抛 —— 旧实现 `writeServers` 也是纯 try/catch。
fn write_persisted(config_file: &Path, servers: &[JsonValue]) {
    if let Some(parent) = config_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string_pretty(&JsonValue::Array(servers.to_vec())) else {
        return;
    };
    if let Err(error) = std::fs::write(config_file, text) {
        eprintln!("[mcp] 配置写回失败：{error}");
    }
}

#[cfg(test)]
mod tests;
