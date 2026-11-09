# t3-iter-2：IPC 缺口补齐（P0/P1）

- 状态：**进行中**
- 分支：`dev/t3-iter-2`（base `dev/t3-iter-1`）
- Plan: `docs/plans/t3-iter-2/plan.md`
- 日期：2026-11-05
- 依据：`docs/tauri-ipc-coverage.md`（T-068 重算的 55 个真缺口）
- 迭代定位：**只补有真实调用方的缺口**。156 个零调用方死通道不碰。

## 范围与状态

| 需求 | 通道 | 状态 | 模块 |
|---|---|---|---|
| T-067 | 顶层导航守卫（`on_navigation` / `on_new_window`） | ✅ | `nav.rs` |
| T-069 | `notify:desktop` / `notification:show` 去假成功 | ✅ | `notify.rs` |
| T-068a | `skills:open-folder` | ✅ | `skills.rs` |
| T-068b | `image:persist-generated` | ✅ | `image.rs` |
| T-068c | `extension:open-folder` / `extension:aggregate-info` | ✅ | `extension.rs` |
| T-074 | `clipboard:read-image` / `clipboard:write-image` | ✅ | `clipboard.rs` |
| T-075 | `agent:changes:` 四条（list-session / diff-content / undo-file / undo-run） | ✅ | `agent_changes.rs` |
| T-076 | `mcp:list`（壳本地读 `mcp-servers.json`） | ✅ | `mcp.rs` |
| T-077 | `mcp:add` / `update` / `remove` | ✅ | `mcp.rs` |
| T-078 | `fs:download-file-copy` | ✅ | `dialog.rs` |
| T-079 | `app:system-info`（Moonshot OAuth 设备指纹） | ✅ | `sysinfo_channel.rs` |
| T-080 | 会话淘汰决策内核可测化 + `reason` 记实因 | ✅ | `SessionConversationManager.cs` |
| T-081 | 托盘 toggle 在最小化时误隐藏（按钮“点了没反应”） | ✅ | `tray.rs` |
| T-082 | 记忆整理调度器整块迁入（`memory-organization:run` 从未发出） | ✅ | `memory_organization.rs` |
| T-083 | **【P0】**设置文件带 BOM 时 `config:set` 清空整份配置 | ✅ | `bridge.rs` |
| T-084 | `plugin-view:open`（插件视图窗口，含复用/摘表） | ✅ | `plugin_view.rs` |
| T-085 | 窗口最小化/隐藏/恢复的页面状态保持：四条路径真机验证 | ✅ | `main.rs`（T-061/T-062 已有实现） |
| T-086 | **【P0】**二次启动被单实例锁弹框顶回，改为唤起已有窗口 | ✅ | `single_instance.rs` |
| T-087 | **【P0】聊天里本地图片/视频全部加载失败**：`oc-media://` 协议壳侧从未注册 | ✅ | `media.rs`（新建）+ `local-media-url.ts` |
| T-088 | **【P0】`session-follow-up:*` 七条通道壳侧零实现**，派发到别的会话再等结果整条链路不可用 | ✅ | `follow_up.rs`（新建） |
| T-089 | **【P0 内存】**切换会话线性泄漏 3.17 MB/次（GPU 1.63 + renderer 1.54）：定性完成，根因未定位 | 🟡 定性完成 | 未改代码，见 §T-089 |
| T-090 | **【P0 功能】**`db/messages-list-locator` 对所有会话恒返回 0 行（右侧回合栏自始为空） | ✅ | `DbMessageToolsQueries.cs` |
| T-091 | **【P0 工作流】**`dev:tauri` 只构建 Debug，壳却优先加载 Release ⇒ **开发期 C# 改动从未生效** | ✅ | `dev-tauri.mjs` |

---

## T-075 `agent:changes:*` 四条

### 为什么是 P0

四条全部有真实调用方（`run-changes-slice.ts:35/61`、`change-summary-utils.ts:69`、`file-change-diff.tsx:182`），壳侧**四条全错**：

| 通道 | 壳原来的落点 | worker 真实方法 |
|---|---|---|
| `agent:changes:list-session` | `agent/changes-list-session` ❌ | `agent-changes/list-session-hydrated` |
| `agent:changes:diff-content` | 无 → 兜底猜 ❌ | `agent-changes/diff-local` |
| `agent:changes:undo-file` | 无 → 兜底猜 ❌ | 壳编排（get + rollback） |
| `agent:changes:undo-run` | 无 → 兜底猜 ❌ | 壳编排（get + 逐个 rollback） |

第一条的错法是**最阴的一种**：名字只差一个分隔符（`agent/` vs `agent-changes/`），`THIN_FORWARDERS` 里明明有这条映射，看起来「已实现」，实际转发出去 worker 查无此法。

后果：变更卡片 diff 打不开，「撤销这一个文件 / 撤销整轮」点了没反应，**而且不弹错** —— 三个调用方都是 catch 后静默。

### 语义（照 `src/main/ipc/agent-change-handlers.ts`）

- `list-session` / `diff-content`：**原样透传** worker 返回，不做任何形状加工。
- `undo-file`：先 `get-hydrated` 拿变更集，按 `changeId` 找那一条，再把**整个 change 对象**交给 `rollback-local-change`。worker 从 change 里读 `filePath`/`op`/`status`/`beforeExists`/`runId`/`id`，少一个字段都会出问题 —— 所以不能只传 id。
- `undo-run`：拿到变更集后**倒序**遍历，只处理 `status == "open"` 的（已回滚的跳过），逐个 rollback 并汇总。
- 失败一律 `{ error }` 字段，不抛 `Err`（调用方 `isAgentChangeError` 就是按这个判的）。

### 三个核实过的事实（不是推测）

worker 源码 `AgentChangeTools.cs` 实测：

1. `RollbackResult(success, handled, revertedAt, reason)` 写出的是 `{success, handled, reverted, revertedAt?, reason?}`，**`reverted` 恒等于 `success`**。所以判据 `success && reverted` 与只看 `success` 等价，但写上两个更稳 —— 万一以后 worker 把两者拆开（比如「撤销了但文件已被外部改动」），只看 `success` 就会误报成功。
2. `get-hydrated` 在没有该 run 时返回 **`{ success: true, changeSet: null }`**，不是报错。所以「没有变更集」和「RPC 失败」必须是两条分支，不能合并。
3. `list-session-hydrated` 返回 `{ changeSets: [...] }`，而渲染层 `run-changes-slice.ts:38` 判的是 `!Array.isArray(result)` → **永远 return，一行都不缓存**。

### 第 3 点为什么不修

去主仓核对过：`src/renderer/src/stores/agent-store/slices/run-changes-slice.ts` **是同一份代码，同样 `Array.isArray`**。也就是说主仓一直是这个状态，不是 Tauri 壳引入的。

本仓的原则是「壳侧照主仓语义原样传」，**不借机改行为** —— 真要修是主仓的独立需求（渲染层拿 `result.changeSets`），归到主仓编号，不占 T-xxx。

### 验证

| 项 | 结果 |
|---|---|
| `cargo check` | 0 错 0 警告 |
| `cargo test agent_changes` | 9/9 |
| `cargo test`（全量） | **116 passed, 0 failed**（原 107 + 新 9） |
| 行数 | `agent_changes.rs` 约 400 行（硬线 520） |

### 反向验证（2 次，2 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | `open_changes_reversed` 去掉 `.rev()` | ✅ 2 项变红 |
| 2 | `summarize_undo` 的 `success` 从 `failures.is_empty()` 改成 `reverted > 0` | ✅ 1 项变红 |

变异 2 是重点：主仓判据是 `failureCount === 0`，改成「至少成功一个」的话，10 个文件撤了 9 个也报「已全部撤销」，用户以为干净了其实没干净。

### 踩到的坑

`bridge.rs` 里那个 `("agent:changes:list-session", "agent/changes-list-session")` 元组删掉时，我顺手把 `main.rs` 的 `mod clipboard;` 一起删了 —— 编辑时 old_string 跨了行。**教训**：`main.rs` 的 mod 列表是密集单行，编辑必须只匹配单行，不能带上下文。

---

## T-076 `mcp:list`

### 为什么是 P0 —— 又是一处「注释说有、实际没有」

`bridge.rs:125` 那段注释原文：

> ⚠️ 其中 fs:stat-path / mcp:list 在 Electron 侧是**主进程本地实现**，这里转发到 worker 只是同语义的**等价路径，功能可跑**

实证：`src/runtime` 全树 `mcp/list` **零命中**，`*Mcp*.cs` 只有 `AgentRuntimeMcpExecutor.cs:47` 的 `mcp:read-resource` / `mcp:call-tool`（反向通道，方向相反）。**那句话是错的**，注释已就地改正并留了教训。

失败后果比「面板空着」重：`mcp-store.ts:139` 拿到非数组后 `serversLoaded` 仍置真，于是**整场会话都认为用户一个 MCP server 都没配**，内置代码图谱一并消失。

### 为什么不能靠补 worker 方法解决

主仓 `mcp-handlers.ts` 的 `mcp:list` 就是 `registerMessagePackHandler('mcp:list', async () => readServers())` —— **完全在主进程本地读 JSON 文件**，worker 从来不管这事。往 worker 加一个方法等于新造一套语义，以后和主仓对不上。所以只能在壳里读文件。

### 三个必须照抄的细节

**1. legacy id 迁移要写回。** `builtin:codegraph` → `builtin-codegraph`（冒号在 capability_id 里会变成双冒号怪串，且以后直注册成 function 就是确定的 400）。迁移后**必须写盘**，否则每次读都迁一遍，且那条记录会以「用户自建 server」的样子在面板上多出一个可删的重复项。

**2. 过滤内置 id 要两条条件，不能一条。** 主仓注释点名的坑：

```ts
persisted.filter((s) => s.id !== BUILTIN_ID && !builtinIds.has(s.id))
```

引擎**没装**时 `builtins` 是空数组、`builtinIds` 是空集合 —— **只靠集合过滤挡不住**，那条 `{ id: 'builtin-codegraph', command: '' }` 的开关记录会漏成普通条目：没有内置徽章、可删、点连接发空 command。

**3. `command` 必须是绝对路径。** 主仓给的是 `resolveCodeGraphEnginePath()`。写空或相对路径，面板上看着正常，点连接起不来，报错还埋在 MCP 客户端内部。

### 验证

| 项 | 结果 |
|---|---|
| `cargo test mcp` | 12/12 |
| `cargo test`（全量） | **126 passed, 0 failed**（原 116 + 新 10） |
| 行数 | `mcp.rs` 约 370 行（含测试；硬线 520） |

### 反向验证（2 次，2 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | 过滤只留 `!builtin_ids.contains(id)`，删掉 `id != BUILTIN_ID` | ✅ 1 项变红（`engine_missing_still_filters_override_record`） |
| 2 | `enabled` 默认值 `true` → `false` | ✅ 1 项变红 |

变异 1 正好证明了「两条条件缺一不可」不是空话 —— 单条就能让测试红。

### 踩到的坑

`merge_servers` 里 `builtin_ids` 先写成 `Vec<&str>` 借用了 `builtins`，紧接着又要 `builtins` move 进 `out` → `E0505: cannot move out of builtins because it is borrowed`。改成 `Vec<String>` 即可。

---

## T-077 `mcp:add` / `mcp:update` / `mcp:remove`

### 调用方与签名

三条都在 `mcp-store.ts` 里真实调用，**参数形状各不相同**，这是最容易抄错的地方：

| 通道 | 渲染层调用 | 入参形状 |
|---|---|---|
| `mcp:add` | `invoke(IPC.MCP_ADD, config)`（:196） | **整个 payload 就是配置对象**，不是 `{ config }` |
| `mcp:update` | `invoke(IPC.MCP_UPDATE, { id, patch })`（:202） | `{ id, patch }` |
| `mcp:remove` | `invoke(IPC.MCP_REMOVE, id)`（:210） | **裸字符串**，不是 `{ id }` |

`mcp:remove` 收裸字符串这点特别容易漏 —— 照 `{ id }` 解析的话拿到的 id 是空串，删不动任何东西，而且返回 `success: true`（因为「删一个不存在的 id」在主仓逻辑里也算成功），用户看到「已删除」但条目还在。

### 三个照抄的语义

**1. `mcp:add` 的重复判据用「合并后」的清单。** 主仓 `readServers()` 含内置项，所以往配置里塞一条内置 id 也会被拒。只用持久化那份判断就能绕过。

**2. `mcp:update` 内置项走独立分支，不进通用合并。** 主仓 `mcp-handlers.ts:210`：内置项**只持久化 `enabled` 一个开关**，`command` 故意写空留给插件资产。这条路必须单独写 —— 走通用 `{...existing, ...patch}` 的话，用户改个名字就会把引擎路径写死进配置文件，插件换位置就失联；或者反过来把 command 改成空。

**3. `id` 必须**在 patch 之后**写。** 顺序反了的话 patch 里带个 `id` 就能把主键改掉，指向另一条记录。

### 一处做不到的（如实标注）

主仓 `mcp:remove` 会先 `await mcpManager.disconnectServer(id)` 再删配置。**壳里没有 MCP 客户端** —— Electron 的 `McpManager` 在主进程，而 worker 侧 `mcp/*` 全部零注册（`mcp/list`、`mcp/connect` 等无一存在）。所以这里只能删配置、没法主动断开连接。

这不是本模块漏写，是**连接能力整体缺失**（`mcp:connect` / `disconnect` / `server-info` / `all-servers-info` 四条仍在缺口里）。要补得先把 MCP 客户端搬进壳或 worker，量级另算。

### 验证

| 项 | 结果 |
|---|---|
| `cargo test mcp` | 21/21 |
| `cargo test`（全量） | **135 passed, 0 failed** |
| 行数 | ⚠️ **`mcp.rs` 558 行，超 520 硬线**（见下） |

### 反向验证（2 次，2 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | `merge_patch` 改成先写 id 再合并 patch | ✅ 1 项变红（`patch 不能改掉 id`） |
| 2 | 内置项分支加 `&& persisted.len() > 9999` 使其永不进入 | ✅ 1 项变红（`内置项名字不能被 patch 改`） |

### ⚠️ 行数超标（如实记）

`mcp.rs` 558 行，**超过 520 硬线 38 行**。里面约 180 行是单测。本轮先记为债：

- 拆分方案：`mcp.rs` 只留 `handle` + 四个通道入口，把 `read_servers` / `apply_*` 纯函数挪到 `mcp/config.rs`，测试跟着走。
- **没在本轮拆**，因为改完还要重跑全部变异验证，而当时的重点是继续清缺口。**不能因为「反正它已经超了」就当没这回事** —— 仓库里 main.rs(903) / bridge.rs(876) / fs.rs(864) / memory.rs(802) / worker.rs(604) 也超，但那是存量，不是新代码可以超的理由。

---

## T-078 `fs:download-file-copy`

### 和 T-074 / T-077 不一样：这条**主仓也没有**

前面几条都是「主仓有实现、被 Tauri 漏迁」。这条不同 —— `src/main` 全树零命中，只有渲染层三个地方写着它：

| 位置 | 内容 |
|---|---|
| `channels.ts:21` | `FS_DOWNLOAD_FILE_COPY: 'fs:download-file-copy'` |
| `messagepack-channel-routing.ts:30` | 路由白名单 |
| `ImagePreview.tsx:83` | `invoke(IPC.FS_DOWNLOAD_FILE_COPY, { sourcePath, defaultName, filters })` |

`docs/tauri-ipc-coverage.md` §4.2 早就把它归进「主仓也没有 —— 不是 Tauri 的锅」。**但「主仓没有」不等于「不该有」**：渲染层在真实调用，拿不到就回落 base64。

### 它解决的是什么问题

`ImagePreview.tsx:75` 注释写得很清楚：

> Save a local file by copying it inside the main process — works for files **beyond the `fs:read-file-binary` size limit**.

大图（比如 20 MB 的 PNG）走 base64 要**先读进渲染进程、编码成字符串、再过 IPC**，峰值内存是文件体积的好几倍。直接在主进程/壳里 `fs::copy` 一个字节都不进渲染层。用户保存大图时那条卡顿和内存尖峰就是这条路断着导致的。

### 三种返回值，渲染层三个分支

`ImagePreview.tsx:88-90`：

```ts
if (result.canceled) return { canceled: true }
if (result.success) return { canceled: false }
return null          // ← 其它一律当失败，回落 base64
```

所以：

| 情况 | 返回 |
|---|---|
| 用户取消 | `{ canceled: true }` |
| 复制成功 | `{ success: true, path }` |
| 源文件不存在 | `{ success: false, error: "Source file not found" }` |
| 参数缺失 | `{ success: false, error: "sourcePath is required" }` |

**源文件不存在时不弹框** —— 用户辛苦选完位置才失败，比直接回落 base64 糟得多。

### 一个会毁数据的地方（重点）

`std::fs::copy` 会以写模式打开目标，**先截断**。所以「源 = 目标」时必须提前返回：

```rust
if same_file(source, target) { return Ok(()) }
```

这不是理论风险。用户点「另存为」、在对话框里直接选中原文件，是很自然的动作 —— 不挡这一下，他本想备份一张图，结果把它清空成 0 字节。`same_file` 先比 `canonicalize`（吃掉 `./`、大小写、短路径），拿不到才退回字面比较。

### 验证

| 项 | 结果 |
|---|---|
| `cargo test dialog` | 5/5 |
| `cargo test`（全量） | **140 passed, 0 failed** |
| 行数 | `dialog.rs` 246 行（硬线 520，合规） |

### 反向验证（1 次，1 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | `copy_into` 的 `same_file` 守卫改成永不成立 | ✅ `copy_into_leaves_source_intact_when_target_is_itself` 变红（源文件被清空） |

### 没做到的

`filters` 传给了对话框（`add_filter`），但**没有做后缀补全** —— 主仓没有实现可参照，我不自己发明行为。用户手敲 `.png` 或从下拉里选都一样能存。

---

## T-074 `clipboard:read-image` / `clipboard:write-image`

### 为什么是 P0

这两条在 `MESSAGEPACK_INVOKE_CHANNELS` 里是 **INVOKE**（要返回值），壳侧 `Select-String src\*.rs "clipboard:"` **零命中**。

兜底会把它们猜成 `clipboard/read-image` 发给 worker —— worker 没有这个方法。后果：

1. **剪贴板历史窗所有图片条目只剩占位图标**（`clipboard/main.tsx:32` 拿不到 `dataUrl` 就一直显示 `<ImageIcon>`）。
2. **聊天窗「复制图片」静默失败**（`image-clipboard.ts:16` 只在拿到 `result.error` 时才抛）。

### 语义（照 `clipboard-enhancer.ts:426/444`）

| 通道 | 入参 | 成功 | 失败 |
|---|---|---|---|
| `clipboard:read-image` | `{ file }` | `{ dataUrl: 'data:image/png;base64,...' }` | `{ error }` |
| `clipboard:write-image` | `{ data }`（可裹 data URL） | `{}` | `{ error }` |

read 的守卫：**只接受纯文件名**。主仓用 `file !== basename(file)`，等价判据是拒绝 `/` `\` `:` `\0` 与 `.` / `..` / 空串。

write 的三个错误文案必须逐字一致：
- 空数据 → `Missing image data`
- 解不出图 → `Unsupported image data`
- 成功 → `{}`（不是 `{ success: true }`）

### 两个容易写错的点

**1. 必须永远返回 `Ok` + `{ error }` 字段，不能抛 `Err`。**

`bridge_invoke` 对 msgpack 线把 `Err` 编码成 `{ error }` 载荷，但调用方 `result?.error` 在解出来的对象上取不到（拿到的是解包前的错误上下文），错误被彻底吞掉。主仓就是这么写的，照抄。

**2. `set_image` 是阻塞调用。**

Windows 上要抢剪贴板锁，可能等到别的进程释放。必须 `spawn_blocking`，否则堵住消息泵 —— 表现是整个界面卡住不动。

### 依赖

| crate | 版本 | 用途 |
|---|---|---|
| `arboard` | 3.7.0 | 写系统剪贴板（纯 Rust，Win/mac/Linux） |
| `image` | 0.25.10 | 解码 PNG/JPEG/BMP/GIF/WebP → RGBA8 |

`arboard` 的 `ImageData` **只收 RGBA 原始像素**，没有 PNG 解码能力（它的 `image` feature 只给 macOS/Linux 用）。所以要自己解一遍。

### 验证

| 项 | 结果 |
|---|---|
| `cargo check` | 0 错 0 警告 |
| `cargo test clipboard` | 6/6 |
| `cargo test`（全量） | **107 passed, 0 failed** |
| 行数 | `clipboard.rs` 210 行（硬线 520） |

### 反向验证（4 次，3 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | `is_plain_file_name` 去掉 `:` 与 `..` 守卫 | ✅ 1 项变红 |
| 2 | `extract_base64` 改取**最后一个**逗号 | ✅ 1 项变红 |
| 3 | `read_image` 空文件当成功 | ✅ 1 项变红 |
| 4 | `decode_rgba` 删掉零尺寸守卫 | ❌ **6 测全绿 —— 没覆盖** |

变异 4 如实记一笔：`image` crate 解不出 0 宽/0 高的图，构造不出触发样本。那段守卫是**纯防御代码，无测试覆盖**，已在 `clipboard.rs` 源码注释里标注，**不假装它被测到**。

### 教训

`Copy-Item` 还原会保留源文件 mtime，cargo 会复用变异版二进制 → 还原后仍然红。必须 `(Get-Item f).LastWriteTime = Get-Date` 强制重编。

---

## T-079 `app:system-info`

### 先说结论上的一个反转

`docs/tauri-ipc-coverage.md` §4.2 把 `app:system-info` 归在「**主仓也没有 —— 死通道**」。**这个判定在本仓是错的**，本轮核实后已改口：

| 位置 | 事实 |
|---|---|
| `src/renderer/src/lib/auth/oauth-utils.ts:106` | `ipcClient.invoke('app:system-info')` —— 真实调用方 |
| `oauth-utils.ts:142` → `oauth.ts:103` → `oauth.ts:105` | `buildMoonshotCommonHeaders` 只在 `isMoonshotOAuthConfig` 为真时被调 |
| `provider-auth-accounts.ts:6` | `import { refreshOAuthFlow } from './oauth'` |
| `components/settings/SettingsPage.tsx:201` | `<ProviderAuthPanel />` —— UI 入口存在 |

也就是说链路是活的：设置页 → ProviderAuthPanel → provider-auth-accounts → oauth.ts → oauth-utils.ts → 本通道。

### 为什么主仓"没有"却在本仓"有" —— 版本差，不是抄错

主仓 `e5e3dfa3`（S-318 刀 2，2026-11-05 16:08）**主动删除**了整个 `src/renderer/src/lib/auth` 目录（6 个文件，含 `oauth-utils.ts` 的 156 行），理由写在提交信息里：

> 公开面移除订阅额度 OAuth 三家（codex / copilot / moonshot 套餐）
> 删 preset：codex-oauth、copilot-oauth、moonshot-coding（含 kimi-cli UA 与 device_code 契约）
> 删 renderer lib/auth 整目录（6 文件）与主进程 api:request 转发通道（含白名单条目）

本仓 `bbd99db` 是那次删除**之前**的快照，所以这条链在本仓仍然是活的。

**这意味着两件事，必须同时记住：**

1. **本仓现在补它不是白干** —— 本仓的 UI 里这个面板还在，用户点它就会走到这条通道。
2. **但它是一条注定要被删的线** —— 主仓已经整体移除该功能。等哪天从主仓同步这一批（S-318），本模块会跟着 `lib/auth` 一起变成无人调用的死代码，届时应当**连同 `bridge.rs` 那行一起删掉**，不要当成"回归"去救。

**同步时的判据**：如果 `src/renderer/src/lib/auth` 目录不存在了 ⇒ `sysinfo_channel.rs` 整个模块和 `"app:system-info"` 分支一起删。

### 缺口造成的实际后果（不是理论推测）

壳此前没有本地实现，调用会落进 `bridge::guess_worker_method` 猜一个 worker 方法名，而 worker 侧 `system-info` / `machineName` 全树零命中 ⇒ RPC 失败 ⇒ `oauth-utils.ts:110` 的 `catch` 兜底只返回 `{ platform }`。

于是三个请求头全部退化：

| 头 | 兜底后的值 | 本该是 |
|---|---|---|
| `X-Msh-Device-Name` | `unknown` | 主机名 |
| `X-Msh-Os-Version` | `unknown`（`release` 为 undefined） | `10.0.26100` |
| `X-Msh-Device-Model` | `Windows 10 Unknown` | `Windows 11 X64` |

**这条缺口不会自己暴露**：服务端不校验这几个头，登录照样成功。只有翻抓包才看得见 —— 属于典型的"静默降级"。

### 为什么不能直接把 `sysinfo` 的原始值透传（本模块最容易写错的地方）

渲染层是按 **Node 语义**消费的（主仓 Electron 曾经原样返回 `os.hostname()` / `process.platform` / `process.arch` / `os.release()`）。`sysinfo` 的返回值有两个形状对不上：

**① `arch`：`sysinfo` 给 `x86_64`，Node 给 `x64`。**

`normalizeMoonshotArch`（`oauth-utils.ts:74`）只特判 `x64` / `arm64` / `x86` / `ia32`，其余走 `charAt(0).toUpperCase() + slice(1)`。透传 `x86_64` 会得到 `X86_64` ⇒ 请求头写成 `Windows 11 X86_64`。

**② `release`：`sysinfo::os_version()` 给 `"11 (26100)"`，Node 给 `"10.0.26100"`。**

`sysinfo` 在 Windows 上把 `is_windows_eleven()` 的结果直接写进 major，拼成 `format!("{major} ({build_number})")`。而 `buildMoonshotDeviceModel`（`oauth-utils.ts:89`）用：

```ts
const build = Number(release?.split('.').pop() ?? '')
const version = Number.isFinite(build) && build >= 22000 ? '11' : '10'
```

喂 `"11 (26100)"` ⇒ `split('.')` 只有一段 ⇒ `Number("11 (26100)")` 是 `NaN` ⇒ **Win11 被判成 Win10**。

所以 `release` 用 `kernel_version()`（Windows 上是裸 build 号 `"26100"`）加 `10.0.` 前缀构造。**这个前缀是判据的一部分，不是装饰** —— 去掉它测试立刻红（见下）。

### 实现

`src/tauri/src/sysinfo_channel.rs`，约 230 行（含测试）。不新增任何依赖，全部走已有的 `sysinfo 0.40`。

| 字段 | 来源 | 变换 |
|---|---|---|
| `machineName` | `System::host_name()` | 空串转 `None`（不输出该键） |
| `platform` | `std::env::consts::OS` | `windows` → `win32`、`macos` → `darwin` |
| `arch` | `System::cpu_arch()` | `x86_64`/`amd64` → `x64`、`aarch64` → `arm64`、`x86` → `ia32` |
| `release` | `System::kernel_version()` | Windows 补 `10.0.` 前缀；已有两段以上不重复补 |

三个设计决定：

1. **读不到的字段不输出，而不是给 `null`。** 渲染层用 `?.` / `||` 判存在，`null` 会让 `toAsciiHeaderValue(null)` 走 `if (!value) return fallback` —— 结果一样，但 `{release: null}` 和 `{}` 在日志里含义不同，前者像是"读到了但为空"。
2. **任何一项失败都不整体失败。** 拿不到主机名不该让整条 OAuth 请求发不出去。
3. **不做平台特判之外的猜测。** 不认识的架构原样小写透传（`riscv64` 就是 `riscv64`），让渲染层走通用分支，比在这里硬编一个值诚实。

### 验证

```
cargo test  →  146 passed; 0 failed（T-079 新增 6 项）
cargo build →  exit 0，零警告
```

6 个单测覆盖：架构映射、release 前缀与 build 提取、前缀幂等、平台命名、`None` 字段省略、真机四字段齐全。

### 反向验证（2 次，2 次变红）

| # | 变异 | 结果 |
|---|---|---|
| 1 | `node_arch` 删掉 `"x86_64" \| "amd64" => "x64"` 分支 | ✅ 2 项变红（`arch_is_mapped_to_node_naming`、`real_machine_has_all_fields` 报 `arch=x86_64 不是 Node process.arch 的口径`） |
| 2 | `node_release` 去掉 `10.0.` 前缀 | ✅ 1 项变红（`release_carries_windows_build`：`left: "26100"` vs `right: "10.0.26100"`） |

第 2 条是必须做的：如果只断言"release 非空"，这两种实现都能过，**变异不会红** —— 那就等于没测到真正会错的地方。

### 一条给自己留的判据

以后凡是补这种"渲染层按 Node 语义消费"的通道，**先去看消费端的用法规**（这里是 `split('.').pop()` 和 `normalizeMoonshotArch` 的白名单），再决定壳侧怎么取值。直接透传系统 API 的原始串，字段名对齐了、语义没对齐，比不实现更难查 —— 因为它**不报错**。

---

## T-080 会话淘汰决策内核可测化 + `reason` 记实因

### 为什么在这条线里做

兄弟给的方向是「会话前后端分离，切会话不涨，只有发消息才涨；但**没有空闲清空的硬手段**」。翻 `SessionConversationManager.cs` 发现：淘汰机制其实**早就在**（`MaxRetainedSessions = 8`、`IdleEvictionMs = 2 h`、`Program.cs:57` 的 10 分钟后台时钟调 `SweepIdle`），问题是——

**它零测试覆盖。** 一个专门治「内存只涨不降」的机制，判据从没被验证过，等于挂在那儿自证。

所以这轮不新造轮子，只做两件事：把判定抽成纯函数让它可测、把写死的日志原因改成实参。

### 抽出来的东西

`SelectEvictions(candidates, idleEvictionMs, maxRetained) -> List<EvictionDecision>`

纯函数：不碰 static 字典、不读时钟、不写日志。`Sweep` 和 `SweepIdle` 现在都只负责「取快照 → 按决定执行」。

语义与 T-040 原实现**逐条等价**，没有借机改行为：

| 档位 | 条件 | reason |
|---|---|---|
| 时间闸 | `idle >= idleEvictionMs` | `idle` |
| 容量闸 | 仅 `maxRetained > 0`；`retained = 幸存者 + 1(keepKey)`，超出按 idle 降序砍 | `capacity` |

`SweepIdle` 传 `maxRetained: 0` ⇒ **后台时钟只走时间闸，绝不按容量砍**。这条是刻意的：后台时钟不知道用户此刻在看哪个会话，按容量砍会在用户读老会话时把它无声清掉。

### 修掉的真实缺陷

`Evict` 的日志原来写死 `reason=idle`。用户一天开十几个会话触发容量淘汰时，日志也会说「闲置超时」——排查会被直接引到错误方向上去。现在 `reason` 是实参。

### 测试（26 passed / 0 failed）

新增 9 条，全部按边界设计，不是凑覆盖：

| # | 判据 | 挡的是什么 |
|---|---|---|
| 7.1 | 空候选不淘汰 | 后台时钟空转成本 |
| 7.2 | idle **恰好等于**阈值也淘汰 | 判据是 `>=` 不是 `>` |
| 7.3 | 差 1 ms 保留 | 判据被写成「总是淘汰」 |
| 7.4 | `maxRetained: 0` 时 9 个候选全留 | 把容量闸误接进 `SweepIdle` |
| 7.5 | 9 候选 + keepKey 砍 2 条，从 idle 大的砍 | 排序方向 |
| 7.6 | 8 候选 + keepKey 砍 1 条 | `overflow` 的 `+1` |
| 7.7 | 7 候选 + keepKey 不砍 | 边界另一侧 |
| 7.8 | 两档叠加：3 idle + 1 capacity | 两档串味 |
| 7.9 | 无重复 key | 决策列表虚多一条 |

**7.5 第一次是红的，错的是我的期望。** 我写的期望是砍 1 条，实际 9+1=10 超上限 8 该砍 2 条。实现是对的。这正好说明抽纯函数的价值——边界口径当面摊开，不用起进程跑两小时去猜。

### 反向验证（2 次，2 次变红）

| 变异 | 变红的测试 |
|---|---|
| ① `overflow` 去掉 `+1` | 7.5 / 7.6 / 7.8 / 7.8-reason 共 4 条 |
| ② 容量淘汰 reason 写回 `"idle"` | 7.5 / 7.6 / 7.8-idle / 7.8-capacity 共 4 条 |

### 没做的（如实记）

- **受保护前缀（`__subagent__` / `__goal__`）不占容量预算** —— 这是 T-040 既有口径，本轮只做可测化，不趁机改行为。它们本来就由各自执行器结束时显式 `Remove`。
- `Evict` 没有回写 `SessionConversation` 的释放钩子 —— 淘汰只从字典摘除，会话对象靠 GC。**没有验证过**淘汰后 worker 的 `usedJSHeapSize` 是否真回落，不宣称有效。

---

## T-081 托盘「点了没反应」：toggle 判据错判最小化状态

### 先说结论上的两个反转

兄弟报的是两件事：「托盘图标里没看到 wishful-work」+「点窗体关闭就直��关了，应该只有托盘才能退出」。

**实测下来两条都不是字面那样。**

| 报的现象 | 实测结论 |
|---|---|
| 托盘里没有图标 | 图标**存在**，被 Windows 11 收进了 `^` 折叠区 |
| 点 X 就直接退出 | **没有退出**。`WM_CLOSE` 后进程存活，窗口 `visible=False` |

但查证过程中撞见一个**真 bug**，而且正好能解释「托盘点了没反应」。

### 证据一：托盘图标确实在

用 `Shell_NotifyIconGetRect` 直接问 Explorer 要图标的屏幕矩形：

```text
pid=6528 tray_hwnd=113838598
miss uid=0 hr=0x80004005
miss uid=1 hr=0x80004005
FOUND uid=2 rect=(1961,1608)-(2009,1680)
```

能拿到 rect 就说明图标已经注册进系统托盘。该矩形换算到逻辑坐标是 `(1307,1072)-(1339,1120)`，落在屏幕右下角任务栏内 —— 但**不在常显区**，在 `^` 折叠弹窗里。DPI 感知截图只看到 `^ | 微信 | 中 | ● | WiFi | 音量 | 电池`，没有橙色图标。

这是 Windows 11 对**新注册托盘图标**的默认收纳策略，不是壳的 bug。主仓 WishfulClaw 之所以常显，是因为它在托盘里存续很久、被用户/系统提升过。

### 证据二：点 X 是隐藏，不是退出

对主窗口发 `WM_CLOSE` 后枚举该进程的所有顶层窗口：

```text
hwnd=5050040 visible=False class=[Tauri Window] title=[Wishful Work (开发版)]
hwnd=113838598 visible=False class=[tray_icon_app]
```

进程还在，主窗口只是 `visible=False`。`install_close_guard` 的 `prevent_close + hide` **是生效的**。

那「看起来像关了」怎么解释：图标在折叠区里，用户不知道去哪儿找，主观上就是「没了」。

### 真 bug：最小化时 visible 仍为 true

这是本轮唯一实打实的代码缺陷。实测（PID 6528，Tauri 2.12.5）：

| 窗口状态 | `IsWindowVisible` | `IsIconic` |
|---|---|---|
| 正常 | false（此时已隐藏）| false |
| **最小化** | **true** | true |
| 恢复 | true | false |

`toggle_main_window` 原来写的是：

```rust
let visible = window.is_visible().unwrap_or(false);
if visible { window.hide(); } else { /* 恢复 */ }
```

窗口最小化时 `visible` 是 **true**，于是走 `hide()` —— 去隐藏一个已经看不见的窗口。用户点托盘图标，屏幕上毫无变化，窗口反而彻底消失。**「点了没反应」「再点又消失」这一串症状都是它。**

注意 `IsWindowVisible` 的语义本来就是「窗口及其父窗口都带 WS_VISIBLE」，跟「是否缩成任务栏按钮」无关。这不是 Tauri 的问题，是判据选错了。

### 修法

判据加上 `minimized`，抽成纯函数以便测试：

```rust
pub fn decide_toggle(visible: bool, minimized: bool) -> TrayToggle {
    if visible && !minimized { TrayToggle::Hide } else { TrayToggle::Restore }
}
```

取不到状态时按「未可见」处理 —— 宁可多恢复一次，也不要把正在用的窗口藏掉。

### 测试（5 条，全过）

| 判据 | 挡的是什么 |
|---|---|
| `visible_and_restored_hides` | 唯一该隐藏的组合 |
| `minimized_restores_even_though_visible` | **核心**：最小化时必须恢复 |
| `hidden_restores` | 点过 X 藏起来后能唤回 |
| `hidden_and_minimized_restores` | 先最小化再藏，也要恢复 |
| `only_one_combination_hides` | 四种组合只有一种 Hide |

**反向验证**：把判据改回「只看 visible」，`minimized_restores_even_though_visible` 与 `only_one_combination_hides` 立刻变红（3 passed / 2 failed）。恢复后全量 `cargo test` **151 passed / 0 failed**。

### 没做到的（如实记）

- **运行时点击复核没跑通**：我用 `mouse_event` 点折叠区的 `^` 再点图标，窗口状态仍是 `iconic=true`。原因是我点的是折叠弹窗坐标，弹窗展开/收起时序没控住 —— **这条没验成**，判据只有单测支撑。
- **图标收纳状态没改**：要不要学 Electron 那样主动「提升」到常显区，涉及写注册表 `NotifyIconSettings`，副作用比收益大，**不做**。用户可从 `^` 里拖出来，系统会记住。
- `install_close_guard` 只在 `CloseRequested` 上 `prevent_close`，没处理 `RunEvent::ExitRequested`。当前实测关闭不会退出，**没复现出缺口，不加防御**。

---

## T-082 记忆整理调度器整条链路在壳里不存在

### 症状：一个不报错的死功能

`events.rs:88` 把 `memory-organization:run` 列进了 `MESSAGEPACK_EVENTS`，看起来「这条通道已经支持了」。**名单只决定 payload 用什么编码，它不产生事件。**

全仓搜索 `memory-organization:run` 的结果：

```text
events.rs:88  "memory-organization:run",     ← 只有这一处
```

没有调度器、没有计时器、没有 emit。所以：

| 现象 | 真实原因 |
|---|---|
| 到了设定时间什么也不发生 | 没有任何代码发 `memory-organization:run`，渲染层收不到事件 |
| 设置页改整理时间，没有任何反馈 | `memory-organization:settings-changed` 未接，落进 `guess_worker_method` 猜成 `memory-organization/settings-changed` → worker 零注册 → 前端 `catch` 吞掉 |
| 没有任何报错 | 两条链路都是「发不出去 / 收不到」型失败，不抛异常 |

主仓是「主进程算时间、渲染层干活」的两段式：`memory-organization-scheduler.ts` 只负责决定何时该跑，到点往渲染层推事件；渲染层 `memory-organization.ts` 收事件后跑引擎（选 provider、整理 MEMORY.md、写报告与水位线）。壳把第二段完整搬过来了（渲染层代码是同一份），**第一段整个没搬**。

### 一个抄错就静默失效的坑：两个同名常量

| 位置 | 常量名 | 值 |
|---|---|---|
| `src/main/lib/settings-store.ts:8` | `SETTINGS_STORAGE_KEY` | `'wishful-claw-settings'`（带连字符） |
| `src/main/ipc/memory-organization-scheduler.ts:18` | `SETTINGS_STORAGE_KEY` | `'wishfulclaw-settings'`（不带） |
| 渲染层 `settings-store.ts:458` 的 persist `name` | — | `'wishfulclaw-settings'` |

**调度器读的是渲染层 persist 的 name，不是那个导出的常量。** 抄成带连字符的那个，结果就是「永远读到 `null` → 走默认值」：设置在界面上怎么改，调度器都按「每日 00:00」跑，而且**不报错、不打日志**。

### 实现（`memory_organization.rs`，337 行 + 测试 214 行）

语义照抄主仓，全部决策抽成纯函数：

| 函数 | 职责 | 判据 |
|---|---|---|
| `parse_settings` | `{state, version}` → `OrgSettings` | `enabled` 用 `!== false`（缺字段 ≠ 关） |
| `parse_hhmm` | `"HH:MM"` → 当天第几分钟 | 形状 + 范围双校验 |
| `should_fire_startup` | 启动模式该不该跑 | 20 h 节流，`>=` |
| `crossed_target` | 两次采样是否跨过目标时刻 | 左开右闭 `(prev, now]`，显式处理跨午夜 |

比主仓多做的两件事：

1. **只有一条 poll 路径（30 s）**。主仓是「一次性定时器 + 5 分钟 tick 兜底」双路径，tick 那条跨午夜时 `target <= now` 判不出来 —— `now` 只有个位数时对 `target = 0` 成立，对 `target = 1439` 不成立。所以 23:59 那类时刻跨午夜后**永远触发不了**。这里用 `crossed_target` 显式处理。
2. **`parse_hhmm` 加范围校验**。主仓正则 `^\d{2}:\d{2}$` 放过 `"99:99"`，然后 `setHours(99, 99)` 滚到四天后。这里当无效值回落 `00:00`。

接入点三处：`main.rs` 注册 `mod`、`bridge.rs` 的 `local_channel` 收 `memory-organization:settings-changed`、`main.rs` 窗口创建后 `install()`（必须在那之后 —— 它要读 `state.data_dir`）。

### 一个测试自己抓出来的真 bug

`should_fire_startup` 初版：

```rust
let elapsed = now_ms.saturating_sub(last_run_ms);   // ❌
elapsed as u64 >= STARTUP_THROTTLE.as_millis() as u64
```

`i64::saturating_sub` **只在 i64 边界饱和**。`now - last = -3_600_000` 是合法 i64，`as u64` 变成 `18446744073309551616`，判据直接反转 —— 用户把系统时间往回调，反而「该跑」。

`startup_ignores_clock_rollback` 当场红了。修法：`.max(0)` 夹住再转。

```rust
let elapsed = now_ms.saturating_sub(last_run_ms).max(0) as u64;   // ✅
```

这类 bug 靠 review 很难看出来 —— `saturating_sub` 这个名字太有欺骗性。

### 反向验证（3 次，全部变红）

| 变异 | 变红的用例 |
|---|---|
| 去掉 `crossed_target` 里 `prev == now` 的短路 | `same_minute_never_crosses`、`same_minute_does_not_double_fire_on_target`（2 红） |
| 跨午夜 `||` 改成 `&&` | `crossed_target_handles_midnight`（1 红，`crossed_target(1438, 3, 0)` 失败） |
| 时钟回拨（实现 bug，非刻意变异） | `startup_ignores_clock_rollback`（1 红） |

恢复后全量 `cargo test`：**167 passed / 0 failed / 0 warning**。

### 行数踩线

初版单文件 548 行，超 520 硬线。把测试拆到 `memory_organization/tests.rs` 后：主文件 **337**，测试 **214**。

拆的时候踩了个坑：用 PowerShell `Set-Content -Encoding UTF8` 截断文件，把中文注释全变成乱码（`姣忔棩璁板繂`）。**结论：改含中文的源文件一律用 Write/Edit 工具，不要用 PowerShell 做文本改写。**

### 运行时端到端验证（2026-11-05 18:13~18:15，T-083 修好之后补做）

第一次验证被 T-083 搅了：配置被清空，调度器读到 `nightlyMinute=0 watermark=0`，等于没验。T-083 修好后重做，这次是完整闭环。

**准备**：把 dev 库 `state.memoryOrganizationNightlyTime` 设为 `18:15`（当时 18:12），用无 BOM 方式写回。壳 18:13:25 启动。

**第一跳 —— 壳读对了配置**：

```text
[10:13:27.362Z] [memory-organization] 调度器已安装: enabled=true schedule=Nightly nightlyMinute=1095 watermark=1793289600538 pollMs=30000
```

`1095 = 18×60 + 15`，正是目标时刻的分钟数。对比 T-083 现场那条 `nightlyMinute=0 watermark=0`，这一行同时证明了两件事：设置解析生效了，BOM 修复也生效了。

**第二跳 —— 到点发出事件**：

```text
[10:15:27.371Z] [memory-organization] 已触发记忆整理: trigger=nightly
```

18:15:27，比目标晚 27 秒 —— 正好是 30 秒轮询周期的正常延迟，不是问题。

**第三跳（关键）—— 渲染层真的接住了**。只看到壳打日志是不够的，壳说「我发了」跟渲染层「我收到了」是两回事。这里用一个不会被巧合伪造的判据：

`memoryOrganizationLastRunAt` 水位线在配置文件里变了：

| | 值 | 本地时间 |
|---|---|---|
| 触发前 | `1793289600538` | 2026-10-30 00:00:00 |
| 触发后 | `1793873727389` | **2026-11-05 18:15:27** |

**与壳发出事件同一个 27 秒**。

这条水位线全仓只有一处写入：`memory-organization/state.ts:44` 的 `writeOrganizationWatermark`，唯一调用方是 `memory-organization.ts:95`，位置在 `runMemoryOrganization` 的 `finally` 里。而 `runMemoryOrganization` 在这个场景下**只可能由事件监听 `handleOrganizationRunEvent` 触发**（另一条入口 `notifyMemoryOrganizationSettingsChanged` 只发设置变更通知，不跑整理，也不写水位线）。

⇒ 水位线变了 = `emit_run` 编码对了 + `:msgpack` 后缀对了 + 渲染层解码成功 + `runMemoryOrganization` 真执行了。**四跳全通。**

**这个验证证明了什么、没证明什么**（不夸大）：

- ✅ 证明了：调度器时序、`crossed_target` 判据、`{__mpBin}` 编码、`to_renderer_event` 后缀、渲染层 msgpack 解码、`handleOrganizationRunEvent` 分发 —— 整条链路通。
- ⚠️ 没证明：整理**内容**是否有效。因为 dev 库没配 provider，`runMemoryOrganization` 会走 `report.error = 'missing_provider'` 分支；而 `finally` 里 `if (!report.error || report.error === 'missing_provider')` 仍然写水位线 —— 也就是说**「跑了但没 provider」也会推进水位线**。真正「几个 scope 被整理、多少条降级」需要配好 provider 才能看。

### 顺带确认的两件事

- `memory-organization:settings-changed` 也实打实通了：启动 1 秒后日志出现 `设置已变更，下一轮轮询生效: enabled=true schedule=Nightly nightlyMinute=1095 watermark=1793289600538`，说明 `bridge.rs` 的 `local_channel` 分支确实在处理，不是摆设。
- 轮询间隔实测符合设计：18:13:27 安装 → 18:15:27 触发，30 秒一轮没有漂移。

### 还没做的

- **`cron` 调度器同样缺失**（`cron.rs:5-6` 头注释自己写明了）。同一类问题，不同域，未立项。
- 启动模式（`schedule='startup'`）那条分支没跑真机：需要等满 60 秒启动窗口 + 20 小时节流判据，本次只验了 nightly 路径。单测覆盖了，运行时没跑。

---

## T-083【P0 数据丢失】配置文件一带 BOM，下一次 `config:set` 就把整份设置写没

### 现场：7164 字节 → 1078 字节

本来在做 T-082 的真机验证。为了把「每日整理」的目标时刻调到几分钟后，我用 PowerShell 改了 dev 库 `settings/general.json` 里的一个字段。

改完启动壳，日志却是：

```text
[memory-organization] 调度器已安装: enabled=true schedule=Nightly nightlyMinute=0 watermark=0
```

`nightlyMinute=0` 而不是我刚设的 `18:10`，`watermark=0` 而不是库里的 `1793289600538`。**两个值都读成了默认值。**

回头查文件：

| 时间 | 大小 | 键 |
|---|---|---|
| 18:06:24（我改完） | 7164 字节 | 5 个，含 `wishfulclaw-settings` / `wishfulclaw-agent` / 水位线 |
| 18:07:00（壳启动后 3 秒） | **1078 字节** | **2 个**，只剩 `wishfulclaw-app-plugins` / `wishfulclaw-extension-activation` |

壳启动 3 秒后写的。我改文件时没删任何东西。

### 根因链（三段，每段单独看都没错）

**第一段：BOM。** PowerShell 5.1 的 `Set-Content -Encoding UTF8` **强制写 BOM**。实测复刻：

```text
probe 前 3 字节: EF BB BF
probe 有 BOM: True
PowerShell 版本: 5.1.26100.9711
```

这不是我的工具用错 —— **Windows 上一堆正常操作都会加 BOM**：PowerShell 5.1 的 `Set-Content`、记事本「UTF-8」另存、若干编辑器默认配置。

**第二段：`serde_json` 不认 BOM。** 字节流以 `EF BB BF` 开头时 `from_str` 直接报 `expected value at line 1 column 1`。

**第三段（致命）：把「解析失败」当成「文件不存在」。**

```rust
let raw = match std::fs::read_to_string(settings_path(data_dir)) {
    Ok(raw) => raw,
    Err(_) => return JsonMap::new(),        // ← IO 错误 → 空表
};
match serde_json::from_str::<JsonValue>(&raw) {
    Ok(JsonValue::Object(map)) => { /* ... */ }
    _ => JsonMap::new(),                    // ← 解析失败 → 也是空表
}
```

只读用途下返回空表是**宽容**（界面按默认值渲染，不算坏）。但同一个函数也被 `config:set` 用来「读-改-写」：拿到空表 → 插入一个键 → 写回。**整份文件就此清零。**

壳启动时渲染层会写水位线等配置，于是 3 秒内就触发了。

### 这是不是主仓也有的问题

不是。主仓 `settings-store.ts` 读的是：

```ts
JSON.parse(fs.readFileSync(filePath, 'utf8'))
```

Node 的 `JSON.parse` **同样不认 BOM**，但它 `catch` 之后返回 `{}` —— 行为一样会丢。差别在于主仓实际用 Node 写文件，Electron 侧没有任何环节会加 BOM，所以从没暴露。**本仓是 PowerShell 环境 + Rust `serde_json`，这条路径才被踩穿。**

### 修法：两条独立防线

**防线一：剥 BOM。**

```rust
fn strip_bom(raw: &str) -> &str {
    raw.strip_prefix('\u{feff}').unwrap_or(raw)
}
```

只剥一个、只在开头剥。正文里出现 U+FEFF 不动（那是零宽不换行空格，合法内容）。

**防线二：把三态分开，写路径拒绝覆盖。**

```rust
pub enum SettingsRead {
    Missing,                          // 文件不存在 —— 首次启动，正常写
    Ok(JsonMap<String, JsonValue>),   // 解析成功 —— 正常合并
    Corrupt(String),                  // 存在但坏了 —— 写路径必须 Err
}
```

- 只读方（`settings:get`、调度器）走 `map_or_empty()`，坏文件给空表，界面按默认值渲染；
- 写方（`config:set`）走 `into_map_for_write()`，坏文件**返回 Err**，原文件一个字节不动。

顺带把 IO 错误也归进 `Corrupt`（只放过 `NotFound`）—— 权限不足、被独占锁住时同样不该拿空表去覆盖。

### 回归测试（11 条，全过）

| 用例 | 挡的是 |
|---|---|
| `bom_prefixed_file_is_parsed_completely` | **正面回归**：带 BOM 的合法文件必须读出 3 个键 |
| `config_set_on_bom_file_keeps_every_key` | **端到端**：复刻现场，`config:set` 后键数必须是 3 |
| `config_set_refuses_to_touch_corrupt_file` | 坏文件下写必须失败，且原文一字不变 |
| `corrupt_file_refuses_overwrite` | `Corrupt` → `into_map_for_write()` 必须是 `Err` |
| `missing_file_is_not_corrupt` | 首次启动不能因为“文件不在”就写不了 |
| `plain_file_still_parses` | 剥 BOM 不能把无 BOM 文件砍首字节 |
| `strip_bom_is_exact` | 只剥开头一个，正文 BOM 不动 |
| `non_object_root_is_corrupt` | 顶层是数组也算坏（不能当空表） |
| `read_only_path_stays_lenient` | 只读路径仍给空表，界面不白屏 |
| `legacy_single_store_is_wrapped` | 老的 `{state,version}` 单存储形状 |
| `legacy_with_bom_is_wrapped` | 两个修复点不能只在新格式上生效 |

### 反向验证（2 次，全红）

| 变异 | 结果 |
|---|---|
| `serde_json::from_str(strip_bom(&raw))` → `from_str(&raw)` | **3 红**：`bom_prefixed_file_is_parsed_completely`、`config_set_on_bom_file_keeps_every_key`、`legacy_with_bom_is_wrapped` |
| `Corrupt(_) => Ok(JsonMap::new())` | **2 红**：`corrupt_file_refuses_overwrite`、`config_set_refuses_to_touch_corrupt_file` |

恢复后全量 `cargo test`：**178 passed / 0 failed / 0 warning**。

### 善后

- dev 库配置已从备份**完整恢复**（7164 字节、5 个键、`nightlyTime=00:00`、水位线 `1793289600538` 全在）。
- 备份文件 `settings/general.json.t082bak` 保留，未删。
- **T-082 的真机验证因此没做成** —— 那次启动读到的全是默认值，等于没验。

### 教训（已固化）

1. **「宽容读」和「读-改-写」不能共用一个返回空表的函数。** 解析失败必须是可区分的状态，不然写路径就是在拿空数据覆盖用户数据。这是通用设计错误，不是 Rust 特有。
2. **Windows 上任何文本配置文件都必须假定对方会带 BOM。** 自己的写路径不加 BOM 只解决一半，读路径必须能剥。
3. 我一度以为是自己改写坏了文件（7164→1078 看着像覆盖），复刻后否掉了 —— 我的改写输出 7167 字节 5 键全在，只多 3 字节 BOM。**壳启动 3 秒后的那次写才是元凶。** 这类归因必须靠时间戳 + 字节数实证，不能凭“我刚动过所以是我”。

---

## T-084 `plugin-view:open` 插件视图窗口

### 为什么是它 —— 覆盖率算完只剩这一块能低成本落地

重跑审计（`.wishful-claw/audit-coverage3.cjs`）：**173 / 368 = 47.0%**，有真实调用方的缺口 **39** 个。逐个看下去，38 个都压在重资产上：

| 域 | 数量 | 为什么这轮不动 |
|---|---|---|
| `plugin:*` | 10 | 渠道服务商体系，要连 IM 协议栈 |
| `plugin-asset:*` | 6 | 下载器（校验、断点续传、进度事件） |
| `terminal:*` | 5 | 要 PTY（ConPTY） |
| `browser:*` | 4 | 要 WebView2 分区管理 API |
| `ssh:*` | 2 | 要 SSH 会话池 |
| `mcp:connect` 等 | 4 | 要真 MCP 客户端 |
| `web:fetch-rendered` | 1 | 要隐藏 WebView2 抓渲染结果 |
| `process:*` / `pet:*` / `commands:load` | 7 | 判定为两仓共有的残缺功能，补它等于从零造 |

剩下 **1 个**有真实调用方、有现成能力可复用、不引新依赖：`plugin-view:open`（`WorkspaceSidebar.tsx:246`）。

### 语义（照主仓 `plugin-view-handlers.ts` + `plugin-window.ts`）

壳**自己**去问 worker 要清单，不接受渲染端传 `entry` —— 否则等于让渲染端决定壳加载哪个本地文件。三步：

1. `extension/list` → 从 `manifest.views[]` 里挑出目标 view；
2. `extension/resolve-path` → 拿到插件根目录；
3. 拼 `file://` → 建窗，每插件一个 `data_directory`。

三个抄错就静默失效的点：

| 坑 | 正确判据 |
|---|---|
| `enabled` 缺字段 | **必须 `== Some(true)`**，缺字段当停用（与 worker `ReadState` 的 `false` 默认一致） |
| `views[]` 的位置 | 在 `manifest` 里面，不在实例顶层 |
| 窗口尺寸字段名 | `minWidth` / `minHeight`（驼峰），不是 snake |

### 路径穿越：`root_key` 后必须带 `/`

目录前缀比对是这类 bug 的经典写法错误：`D:/ext/demo-panel` 是 `D:/ext/demo-panel-evil` 的前缀，`starts_with` 直接放过。

```rust
// ❌ 放过同前缀的兄弟目录
path.starts_with(&root)
// ✅ 比对带上分隔符
path.starts_with(&format!("{root}/")) || path.starts_with(&format!("{root}\\"))
```

单测 `sibling_with_shared_prefix_is_rejected` 专门盯这条。

### 真机验证（2026-11-05 18:29 启动的壳，PID 19860）

**前置坑**：`extensions.json` 在 dev 库里**不存在**。光看「文件不存在」会误以为是零状态 —— 实际 `ListExtensionsCore` 会为每个 `extensions/<id>/` 目录用 `enabled: false` 建默认条目，所以返回的是 `{"error":"Extension is disabled"}` 而不是「未安装」。手写状态文件时**必须无 BOM**（T-083 教训）。

**第一条：开窗**

```text
window.api.invoke('plugin-view:open',{pluginId:'demo-panel',viewId:'main'})
→ {"success":true}
```

只看返回不够（`success:true` 也可能窗口建在屏幕外）。用三路互证：

| 证据 | 值 |
|---|---|
| 壳日志 | `[plugin-view] 窗口已打开 demo-panel/main entry=C:\Users\...\.wishful-claw-tauri-dev\extensions\demo-panel\ui/index.html` |
| 顶层窗口枚举 | `0x7A50F80 vis=True class=Tauri Window title='演示面板'` —— 与主窗口 `title='Wishful Work (开发版)'` **并存**，没顶替 |
| WebView2 数据目录 | `...\.wishful-claw-tauri-dev\webview-plugins\plugin-demo-panel\EBWebView` **真被建出来** ⇒ file:// 真加载了，不是空壳 |

第三条是关键：只看到窗口标题说明不了页面加载成功，专门 `data_directory` 的 EBWebView 落盘才证明渲染进程真跑起来了。

**第二条：复用**

再调一次同样的 open：

```text
→ {"reused":true,"success":true}
```

窗口枚举仍是 `0x7A50F80` + 主窗口两个可见窗口，没有第三个 ⇒ 走的是复用分支，不是重复建窗。

**第三条：关窗摘表**

向 `0x7A50F80` 发 `WM_CLOSE` → 窗口消失。再调 open：

```text
→ {"success":true}          ← 注意：没有 reused 字段
```

日志出现**第二条**`窗口已打开 demo-panel/main ...` ⇒ 走的是重新建窗路径，说明 `on_window_event(Destroyed)` 把注册表条目摘干净了。**这一步最容易漏测**：不摘的话第二次 open 会去 `show` 一个已销毁的窗口，`show()` 失败后静默返回 `success:true`，用户点「已打开」没反应。

### 一个 API 事实（查过，不是猜）

Tauri 2.12.5 **没有 `is_destroyed()`**。判活只能靠真调一次 `show()` / `set_focus()` 看返回值：

```rust
let revived = window.show().is_ok() && window.set_focus().is_ok();
```

另：`create_window` 内部走 `send_user_message(Message::CreateWindow)` + channel 等结果，所以在 async command 里直接建窗是安全的，不需要 `run_on_main_thread`。

### 反向验证（2 次，2 次变红）

| 变异 | 变红的用例 |
|---|---|
| `prefix` 去掉尾部 `/`（改回 `starts_with(&root)`） | `sibling_with_shared_prefix_is_rejected` |
| `enabled` 判据改成 `== Some(false)` | `missing_enabled_field_is_treated_as_disabled` |

均已恢复。恢复后全量 `cargo test`：**205 passed / 0 failed / 0 warning**。

### 没做到的（如实记）

- **崩溃计数没做**，`crashed` 恒 `false`。字段保留是因为渲染层按它决定要不要标红，缺字段会让类型收窄失效 —— 带一个恒假的布尔，好过漏字段。
- `plugin-view:close` / `list` / `status` 未实现：渲染层零调用方，补了没有消费方。
- **一个插件多视图不并存**：注册表键是 `pluginId`，点同插件另一个 view 会复用已有窗口并**留一条日志说明**，不静默。真正做到多视图并存是独立需求。
- 打包（release）产物未验，只在 dev 壳上验过。

### 教训

**「状态文件不存在」≠「没有任何状态」。** 默认值是在代码里生成的，不是靠文件缺席表达的。查这类问题必须先读 `GetOrCreateState` 的 `enabled` 参数，不能只看磁盘。

---

## T-085 窗口最小化 / 隐藏 / 恢复的页面状态保持（真机四路验证）

### 为什么单独立项 —— 这条被反复打回五次

兄弟的原话：「就是正常的窗体隐藏和显示，不需要去触发滚动条，点击最小化前滚动条在哪里，点击任务栏恢复后还在那里。聊天窗也不用重新加载，数据也不用重刷。不需要做一堆特殊操作。」

T-056 / T-060 / v3 / v4 / v5 一共五轮，每轮都在「症状出现之后」补（冻结 scrollTop / 禁言窗口 / 写回 / SetBounds / 补 mousemove），越补越乱。T-061 才把根因拿掉：**拦 `WM_SIZE`，在 tao 转发给 wry 之前把尺寸变化吃掉**，让 `put_Bounds` 从头到尾拿到最小化前的真实客户区。

**但 T-061 之后一直没做过判据级验证** —— 只有「看起来对了」。这轮补上。

### 判据设计：三个「一旦重载就必丢」的标记

不测「看起来对不对」，测**不可伪造的副作用**：

| 标记 | 含义 | 丢失说明什么 |
|---|---|---|
| `window.__probeMark` | 页面内全局变量 | **页面重载** ⇒ `undefined` |
| `window.__probeEvents` | resize / visibilitychange 记录 | 记录为空 ⇒ 监听器没了＝重载；有 `el:resize` ⇒ 真发生了重排 |
| `el.scrollTop` | 滚动容器位置（**先设成 3000，不在两端**） | 变了 ⇒ 被钳位或重算 |
| `innerWidth/Height` | 视口尺寸 | 变成 144×18 之类 ⇒ 占位视口漏进来了 |

`scrollTop` 必须设在中间值。设在底部的话「重载后自动拉到底」和「保住了」读数一样，测不出来 —— 这是之前几轮验证失效的原因之一。

**一个判据写错的坑**（本轮踩到）：找滚动容器不能拿 class 名 `overflow-y-auto` 去 match `getComputedStyle().overflowY`，那个值是 `auto`，永远不成立，直接返回 `NO_SCROLLER`。要判 `/^(auto|scroll)$/`。

### 四条路径，全部实测（壳 PID 19860，视口 1440×940）

| # | 路径 | 怎么触发 | 结果 |
|---|---|---|---|
| 1 | `SW_MINIMIZE` → `SW_RESTORE` | `ShowWindow(hwnd, 6)` / `(hwnd, 9)` | ✅ 全保住 |
| 2 | `SC_MINIMIZE` → `SC_RESTORE` | `SendMessageTimeout(hwnd, WM_SYSCOMMAND, 0xF020/0xF120)` | ✅ 全保住 |
| 3 | **`window:minimize`** → `SW_RESTORE` | 渲染层 `window.api.invoke('window:minimize')` | ✅ 全保住 |
| 4 | `SW_HIDE` → `SW_SHOW`（托盘路径） | `ShowWindow(hwnd, 0)` / `(hwnd, 5)` | ✅ 全保住 |

第 3 条是重点：**标题栏那个最小化按钮走的就是 `window:minimize` 通道**，不是系统 `SC_MINIMIZE`。只验系统路径等于没验用户真实操作。

四条路径的读数完全一致：

```json
{
  "mark": "alive-1793874827674",
  "viewport": { "w": 1440, "h": 940 },
  "scrollTop": 3000,
  "clientH": 690,
  "scrollH": 7465,
  "events": 1,
  "sample": [{ "kind": "el:resize", "t": 1793874827674, "w": 1440, "h": 940, "st": 3000 }]
}
```

`events: 1` 且那一条的时间戳**等于打标记那一刻** —— 是 `ResizeObserver` 订阅时立即回调的初始通知（规范行为），不是最小化引起的。整个最小化→恢复过程**零 resize**。

### 第五种：最大化态 → 最小化 → 恢复（最贴近日常）

```text
打标记时:      viewport 1680×1072, clientH 822, scrollTop 3000
window:minimize → 恢复
读回:          mark 仍在, viewport 1680×1072, clientH 822, scrollTop 3000, events 1
```

`IsZoomed` 前后都是 true（最大化状态被正确保留），页面状态零变化。

### 结论

**T-061 + T-062 的实现在这五条路径上都是对的。** 之前「还是不对」的反馈，现在有了明确边界：

- 最小化 / 恢复 / 托盘隐藏显示 / 最大化态 —— **这四条都不该再复现「拉到底 / 重刷」**。若复现，说明是另一条路径（如 DPI 切换、显示器插拔、WebView2 自身进程重启），需要按现象重新取证，不要回头再改 T-061。
- `WM_SIZE` 被吃掉是**有意为之**：页面在整个最小化期间看不到任何尺寸变化，这是「不需要做一堆特殊操作」的实现方式 —— 特殊操作全在壳侧，渲染层零补丁。

### 复验脚本（留档，别重写）

- `scripts/probes/probe-arm.js` —— 打标记（设 `scrollTop=3000`，装监听器，返回基线）
- `scripts/probes/probe-scrollables.js` —— 列出页面可滚动容器（找聊天窗真实滚动元素）
- 读回：`cdp-eval.mjs --expr "JSON.stringify({mark: window.__probeMark||null, scrollTop: window.__probeEl?Math.round(window.__probeEl.scrollTop):null, events:(window.__probeEvents||[]).length})"`

**判据**：`mark` 非 null 且 `scrollTop === 3000` 且 `events === 1` ⇒ 通过。任何一项不对，先看 `events` 里有没有非初始时间戳的 `el:resize`，那才是真重排。

---

## T-086【P0】二次启动被单实例锁弹框顶回，改为唤起已有窗口

### 兄弟的原话与它真正指的东西

> 「当前 tauri 壳跑起来来的项目，托盘图标里面没看到，点击窗体的关闭就直接关了，这个应该是只有托盘上才可以退出。」

这句话里其实是**两件事**，第一版差点按「托盘坏了」去修。实测下来两件都不是：

| 现象 | 实测结论 | 证据 |
|---|---|---|
| 托盘里没看到图标 | 图标**在**，是 Win11 把它收进溢出区 | 见下方三条证据 |
| 点关闭就直接关了 | 窗口**没关**，是 `hide()`；进程仍在 | `WishfulClaw.Worker`/`wishful-work.exe` PID 19860 存活；主窗 `IsWindowVisible=False` |

### 证据（都跑过，不是推理）

1. **托盘消息窗口存在**：`EnumWindows` 枚举到 PID 19860 的顶层窗口 `256248916 | False | tray_icon_app`。类名 `tray_icon_app` 是 tray-icon crate 的窗口类，`IsWindowVisible=False` 是消息窗口的正常状态（它不显示，只收消息）。
2. **系统托盘注册表项存在**：

   ```
   HKCU\Control Panel\NotifyIconSettings\3807779943381898460
     ExecutablePath = D:\claw\wishful-work\src\tauri\target\debug\wishful-work.exe
     InitialTooltip = Wishful Work
     IconSnapshot   = System.Byte[]     ← 图标字节被系统收走了，说明位图有效
   ```
   **注意没有 `IsPromoted`** —— 这个值缺失正是「被收在溢出区」的标志（用户手动「固定到任务栏」后系统才会写它）。
3. **任务栏可见区截图**：截 `Shell_TrayWnd` 右侧 400×72，里面只有微信、网络、音量、电池、时钟，**没有本壳**。

### 真正的 bug 不在托盘，在二次启动

用户找不到托盘图标，唯一能想到的动作是**再双击一次 exe**。而原来的 `acquire_instance_lock` 在锁失败时直接弹：

> 数据目录 … 已被另一个壳实例占用。请先关掉另一个再启动。

然后 `exit(1)`。于是完整观感是「我点了关闭，软件没了，而且再也打不开」。

**根因判定**：托盘图标落溢出区是 **Windows 的行为，改不了也不该改**；能把用户害成这样的，是我们没做「二次启动交接」。所以修这里，不修托盘。

### 实现（`single_instance.rs`，约 190 行含测试）

用 Windows 命名事件做交接，不引 `tauri-plugin-single-instance`（本机 cargo 缓存里没有它，本仓要能离线编）：

| 步骤 | API | 说明 |
|---|---|---|
| 第一个实例建事件 | `CreateEventW(…, b_manual_reset=0, b_initial_state=0, name)` | **自动重置**：一次 `SetEvent` 只放行一次 `Wait`。连点三次图标只需醒一次 |
| 第一个实例等信号 | `WaitForSingleObject(h, INFINITE)` 在独立线程 | 不设退出条件 —— 进程没了句柄自然释放，比手工维护停止标志更难写错 |
| 第二个实例敲门 | `OpenEventW(EVENT_MODIFY_STATE)` + `SetEvent` | 失败返回 `false`，由调用方回落原错误框 |

事件名 = `Local\WishfulWork.Reveal.<目录哈希>`，三个约束各有原因：

- **`Local\` 前缀**：不跨会话。多用户登录时 A 用户的壳不能去敲 B 用户的门。
- **目录哈希**：dev 与 prod 数据目录不同 ⇒ 事件名不同 ⇒ **dev 壳不会把正式版叫醒**。这条和 `shell.lock` 是同一个身份边界，两处必须一致，否则会出现「锁说被占用、事件却敲到别人门上」——表现就是双击后毫无反应。
- **哈希用 `DefaultHasher`**（SipHash，key 固定 0/0）：同一输入在**不同进程**里结果一致，这才是跨进程约定的前提。换成 `RandomState` 就是每进程一个种子，第二次启动永远敲不中。

锁失败分支现在的判定顺序：

```
锁失败
 ├─ signal_existing(事件名) == true  ⇒ 已有实例在跑，已叫它亮窗口，本进程 exit(0)  ← 新增
 └─ == false                        ⇒ 锁是崩溃残留，弹原错误框，exit(1)          ← 保留
```

判据用的是**「事件在不在」而不是「锁文件在不在」** —— 后者正好是被怀疑的对象。

### 唤醒语义（`reveal_main_window`）

`show → unminimize → set_focus` 三步缺一不可，对齐主仓 `main-window-visibility.ts` 的 `revealMainWindow`：

- 只 `show()` 不 `set_focus()`：窗口出现在任务栏但**不在最前**，用户以为双击没反应。
- 只 `unminimize()` 不 `show()`：窗口确实从最小化恢复，但如果是被 `hide()` 藏起来的（点 X 走的就是这条），**仍然是空的** —— 这是两个独立状态。

### 测试（3 条，全过）

| 用例 | 判据 |
|---|---|
| `event_name_differs_per_directory` | dev / prod 目录必须得到不同事件名 |
| `event_name_has_session_local_prefix` | 必须 `Local\` 开头，且哈希固定 16 位十六进制 |
| `event_name_normalizes_dotdot` | 含 `..` 的同一目录必须得到同一事件名 |

### 反向验证：第一版判据是假的，被自己抓出来

**第一版**测的是「同一目录带不带尾分隔符」，去掉 `canonicalize` 后**测试照样绿** —— 因为 `Path` 的 `Hash` 实现自己就会忽略尾分隔符和 `.`，那条判据根本没有鉴别力。

换成 `..`（`Path` 的 `Hash` **不会**折叠它）后重跑反向验证，才真正变红：

```
assertion `left == right` failed: 含 `..` 的同一目录必须得到同一事件名
  left: "Local\\WishfulWork.Reveal.b2d6d7e8bb58fac0"
 right: "Local\\WishfulWork.Reveal.181ef3b0a74837a7"
```

**教训（固化）**：反向验证不是「改一下看有没有红」，是「改一下确认**这条判据**红」。判据选在被测代码自己会顺手归一化的性质上，等于没测 —— 绿得毫无意义。

### 端到端真机验证（2026-11-05 18:53，第四次启动的壳 PID 8508）

`npm run dev:tauri` 起壳 → CDP `window:close`（真实 X 按钮走的通道）→ 手工起第二个实例（显式喂 dev 数据目录，**不碰正式库**）。三步读数：

| 步骤 | 读数 | 说明 |
|---|---|---|
| 点 X 之后 | 主窗 `visible=False`，进程 8508 存活 | 是 `hide()` 不是退出 |
| 第二个实例 stdout | `检测到已有实例，已请求其显示窗口（Local\WishfulWork.Reveal.0e214b21f7224f17），本进程退出` | 退出码 **0**，走唤醒分支 |
| 第一个实例 | 主窗 `visible=True minimized=False isForeground=True` | 三步全生效，**抢到了前台** |

日志同时留痕两条：`收到二次启动唤醒请求`、`主窗口已恢复到前台`。

**`isForeground=True` 这条最关键** —— 它区分了「窗口出现了但压在别人后面」和「真的跳到最前」。只 `show()` 不 `set_focus()` 时前者成立，用户会以为双击没反应。

### 补测的两条判据（推翻「逻辑层够了」这个想法）

第一版只测了事件名三条纯函数，后来意识到**唤醒这件事的核心风险根本不在哈希，在「敲得到吗 / 收到吗」**。补两条，都做实了的：

| 用例 | 判的是什么 |
|---|---|
| `signal_returns_false_when_nobody_listens` | 事件不存在时必须返回 `false`。若返回 `true`，崩溃残留的锁会让进程**静默退出、连错误框都没有**，比原来更糟 |
| `listener_receives_signal` | 装了监听器后敲门必须**真的收到**（用 mpsc 等实际回调，5s 超时）。只测「调用没报错」查不出事件名拼错 / `b_manual_reset` 用反 / 线程没起来 —— 这三种都是「成功返回但永远收不到」 |

第二条用**重试敲门**（50 次 × 20ms）而不是固定 sleep：监听线程刚 spawn，事件可能还没建出来，固定 sleep 是赌运气。

**反向验证**：把 `signal_existing` 的 `is_null` 分支改成 `return true`，`signal_returns_false_when_nobody_listens` 立刻变红（`事件不存在时必须返回 false，否则崩溃残留锁会让进程静默退出`），恢复后全量 **210 passed / 0 failed / 0 warning**。

### 没做到的（如实记）

- **托盘落溢出区没解决**（也不该由代码解决）。已手工给 `IsPromoted=1` 试过（并发了 `SHChangeNotify`），注册表写进去了，但**系统是否立即采纳未验证** —— 下次启动若仍看不见，需要兄弟在「任务栏设置 → 其他系统托盘图标」里手动打开一次，之后系统会记住。
- **`exit(0)` 那条分支没测反向**（没法测：要让 `signal_existing` 在真有实例时返回 false，只能改代码制造假象，那测的是假象不是实现）。

---

## T-087【P0】聊天里本地图片/视频全部加载失败：`oc-media://` 协议壳侧从未注册

### 现象

历史会话里的截图全是空白 / 破图。不是偶发，是**所有**本地图片和视频。

### 根因（三层，逐层实测确认）

**第一层：协议只存在于 Electron 侧。**

渲染端 `local-media-url.ts:15` 一直在生成 `oc-media://local/<encoded>`，而注册端只有 `src/main/lib/local-media-protocol.ts`（Electron）。全壳搜 `register_uri_scheme_protocol` / `oc-media` —— **零命中**。

为什么一直没暴露：图片块带内联 base64 时走不到这条分支。**S-224 之后落库只存 `filePath`**，显示侧只能靠协议读盘，缺口才变成「历史截图全白」。

**第二层：Windows 上直接写 `oc-media://` 连拦截器都进不去。**

读 wry 0.57.1 源码确认（`webview2/mod.rs:1023-1025` + `custom_protocol_workaround.rs`）：WebView2 只认 http/https/file 这些标准 scheme，自定义协议被伪装成 `http://<scheme>.localhost/...`，过滤器按 **http 前缀**装配：

```rust
let work_around_uri = custom_protocol_workaround::work_around_uri_prefix(http_or_https, name);
let filter = HSTRING::from(format!("{work_around_uri}*"));  // "http://oc-media.*"
```

所以页面里直接写 `oc-media://` 的资源请求**根本匹配不上过滤器**。这就解释了为什么「注册了协议」还不够 —— 渲染端必须换发 http 形态。

**第三层：wry 还原后的地址形态与 Electron 不同。**

wry 交给 handler 之前会 `revert_uri_work_around` 把前缀换回去，于是同一个路径有三种写法：

| 阶段 | 形态 |
|---|---|
| 渲染端发 | `http://oc-media.localhost/local/<encoded>` |
| wry 还原后（handler 实际收到） | `oc-media://localhost/local/<encoded>` |
| Electron 是 | `oc-media://local/<encoded>` |

注意还原后 **host 变成 `localhost`、路径多一段 `/local`**。只按 Electron 那一种写，协议能注册成功但**每张图都是 400**。

### 修复

| 文件 | 改动 |
|---|---|
| `src/tauri/src/media.rs`（新建） | 协议实现：解析 / 白名单 / 大小上限 / CORS |
| `src/tauri/src/main.rs` | `mod media;` + builder 阶段 `register_uri_scheme_protocol` |
| `src/renderer/src/lib/local-media-url.ts` | Tauri 下生成 http 形态；新增 `isLocalMediaUrl()` 判据 |
| `src/renderer/src/components/chat/use-image-display-src.ts` | `isHttpUrl()` 排掉本地媒体地址 |
| `src/renderer/src/components/chat/ImagePreview.tsx` | 复制 / 下载走 `fetch` 取字节，不走 worker 的远程通道 |
| `src/renderer/src/lib/image-attachments.ts` | `startsWith('oc-media://')` 换成 `isLocalMediaUrl()` |

### 三个不修就会静默出错的地方（都是实测/推演抓出来的）

**① 新地址带 `http://` 前缀 ⇒ 被当成远程图片，撞回内存暴涨那条路。**

`use-image-display-src.ts` 的 `isHttpUrl` 会把 `http://oc-media.localhost/...` 判成远程图，于是走 `fetchImageBase64` 把整张图读成 base64 塞进 state —— 那正是「反复读图 2-4G」的路径。**本地图不该再走一遍**。修法是在 `isHttpUrl` 里先排掉 `isLocalMediaUrl`。

**② `startsWith('oc-media://')` 判据漏判 ⇒ 编辑重发整块丢图。**

`image-attachments.ts:138` 靠这个前缀决定要不要把图读回 base64。Tauri 下地址变了，判据不匹配 ⇒ 图片被当成「已就绪」直接送去构建请求 ⇒ **用户只看到图没了，没有任何报错**。判据统一收进 `isLocalMediaUrl()`，两种形态都认。

**③ 跨源 ⇒ `fetch` 拿不到字节（`<img>` 却正常）。**

实测对比（同一张图）：

```
origin: http://127.0.0.1:5273
img:            { ok: true, w: 1, h: 1 }        ← 成功
fetch:          fail: Failed to fetch           ← 失败
mode:'no-cors': ok type=opaque                  ← 只拿到 opaque
```

`<img>` 不受同源策略约束所以能显示，但复制/下载/转 base64 都要 `fetch` 字节。修法是回 `Access-Control-Allow-Origin`。

**不给 `*`**：回 `*` 等于让内置浏览器里任何第三方站点都能按路径读本机媒体文件（白名单只挡扩展名，挡不住路径枚举）。只对自家 origin 放行 —— dev 的本地回环（任意端口，因为端口会变）+ 打包后的 `tauri.localhost`。

### 实测验证（2026-11-05，CDP 9334，四轮启停）

**第一轮（修复前，壳 PID 8508）**：两种形态全失败，坐实缺口。

```
viaMedia:      { ok: false, err: 'onerror' }
viaWorkaround: { ok: false, err: 'onerror' }
fetchErr:      TypeError: Failed to fetch
```

**第二轮（加上协议注册后）**：workaround 成功，裸 scheme 仍失败 —— 印证 wry 的拦截规则。

```
bare:       { ok: false, err: 'onerror' }   ← 没进拦截器
workaround: { ok: true, w: 1, h: 1 }        ← 通了
```

**第三轮（加 CORS）**：`img` 与 `fetch` 同时成功，`status 200`、读到 70 字节。

**第四轮（错误响应也带 CORS 头后）**：五种状态码全部正确暴露，不再一律 `fetch-fail`。

| 请求 | 状态码 | 含义 |
|---|---|---|
| `secret.txt` | **403** | 扩展名不在白名单 |
| `nope.png`（不存在） | **404** | 读不到 |
| `a.png`（相对路径） | **400** | 地址不合法 |
| `C:\a\..\b.png` | **400** | 穿目录 |
| `probe.png` | **200** | 正常 |

壳日志同步留痕四条拒绝原因（`扩展名不在白名单` / `读不到 ... os error 2` / `地址不合法`）。

### 单测与反向验证

`cargo test`：**219 passed / 0 failed / 0 warning**（原 210 + 新增 9）。

新增判据里最重要的两条：

| 用例 | 判的是什么 |
|---|---|
| `wry_workaround_form_parses_to_same_path` | Electron 形态与 wry 还原形态必须解析出**同一条路径** |
| `cors_rejects_foreign_origins` | 陌生 origin 一个都不能放（含 `http://127.0.0.1.evil.com` 这类前缀伪装） |

**反向验证两次，都真变红**：

1. 把 wry 形态分支改成 `return None`（只认 Electron 形态）→ `wry_workaround_form_parses_to_same_path` 与 `unrewritten_http_form_parses_too` 双双变红，`left: None / right: Some("C:\\dir\\a.png")`。
2. 把 CORS 改成无条件放行 → `cors_rejects_foreign_origins` 变红，报 `https://evil.com 不该被放行`。

**渲染端判据同步钉进 `tests/local-media-url`**（49 项断言）：`isLocalMediaUrl` 认两种形态、不认外部 URL；并**明确断言 Electron 主进程解析器不放宽 host 校验** —— 兼容只放在壳侧 `media.rs`，不为了 Tauri 把 Electron 的安全判据拆掉。

### 没做到的（如实记）

- **没有流式读取 / Range 支持**。当前是整读进内存，上限 64 MB（对齐 Electron 兜底路径）。大视频会 413。要支持得改成异步 responder 分块写，属于后续项。
- **只在 dev 壳验证过**，release 包未验证（`tauri.localhost` 那条 origin 分支有单测覆盖，但没有真机跑过）。
- **`oc-media://` 裸形态在 Windows 上永远不会工作**，这是 wry/WebView2 的限制，不是 bug。渲染端已统一改发 http 形态；Electron 壳不受影响（它自己的 `protocol.handle` 支持裸 scheme）。

---

## T-088【P0】`session-follow-up:*` 七条通道壳侧零实现

### 现象与影响面

渲染层 `session-follow-up-runtime.ts` 用七条通道：

`create` / `reschedule` / `complete` / `fail` / `cancel` / `mark-notified` / `renderer-ready`

壳侧 `Select-String src\tauri\src\*.rs "session-follow-up"` 原本只有两处命中，**都不是实现**：
`bridge.rs:140` 一条转发映射、`events.rs:68` 一个事件名。

七条全落进 `guess_worker_method` 兜底，被猜成 `session-follow-up/create` —— worker 注册的是
**`db/session-follow-ups-create`**，名字差两层，必失败。

后果不是「少个提示」：`project-send-message.ts:136` 在派发到目标会话**之前**先建跟进，
建不上整条派发返回失败 ⇒ **「发消息给另一个会话并等结果」这个能力直接不可用**。
而且渲染层三层 `catch` 写得很干净，界面上看不出是壳没实现。

### 为什么必须先纠正一个错误判断

我第一轮核查时把 worker 目录写成了 `src\worker`，于是 `session-follow-ups` **零命中**，
差点得出「worker 也没有，是无处可转的死通道」的结论。真实位置是
`src\runtime\WishfulClaw.Infrastructure\Db\DbModule.cs:109-117`，**九个方法整整齐齐**：

| worker 方法 | 壳通道 |
|---|---|
| `db/session-follow-ups-list-schedulable` | 调度轮询（新增，渲染层无对应通道） |
| `db/session-follow-ups-claim` | 调度轮询（新增） |
| `db/session-follow-ups-create` | `session-follow-up:create` |
| `db/session-follow-ups-reschedule` | `session-follow-up:reschedule` |
| `db/session-follow-ups-complete` | `session-follow-up:complete` |
| `db/session-follow-ups-fail` | `session-follow-up:fail` |
| `db/session-follow-ups-cancel` | `session-follow-up:cancel` |
| `db/session-follow-ups-mark-notified` | `session-follow-up:mark-notified` |
| —（立即扫一轮） | `session-follow-up:renderer-ready` |

**固化**：判定「worker 有没有这个方法」不能靠猜目录，必须按 `context.Register("...")`
在 `src\runtime` **全树**搜。

### 设计：数据库是唯一事实来源，不做内存定时器

Electron 主仓 `session-follow-up-scheduler.ts` 是「内存 `setTimeout` 为主、数据库为备」：
`timers` / `recoveryTimers` 两张 Map + `restored` / `restorePromise` 两个标志位 +
`CLAIM_RECOVERY_MS` 5 分钟兜底。两套状态各有各的边界 bug（`restore(force)` 与并发
调用互相干扰、定时器跨 `MAX_TIMEOUT_MS` 要自我重排）。

**壳反过来做**：`session_follow_ups` 表是唯一事实来源，后台每 10 秒轮询一次
「哪些到期了」。代价是最多 10 秒延迟（提醒类功能无精度要求）；换来的是：

- 进程被强杀 / 断电 / 用户关机再开，**到期的行第一轮就被扫出来** —— 不需要任何「恢复状态」代码；
- 不存在「内存里记着但表里已改」的分叉；
- `renderer-ready` 不再承担「重建定时器」职责，只是让首屏更快对上时间。

**claim 租约不自己维护**：worker 的 `list-schedulable` 进门第一件事就是把
「`triggered` 且 `claimed_at` 超 5 分钟」的行改回 `waiting`（`DbSessionFollowUpTools.cs:26-30`）。
壳再写一份只会造出第二个阈值，两边迟早不一致。

### 一条不能省的自查：`list-schedulable` 不按时间过滤

worker 的 SQL 是 `WHERE status = 'waiting' ORDER BY follow_up_at` —— **没有 `follow_up_at <= now`**。
也就是说**未来还没到的行也一起返回**。「此刻该不该触发」只能壳自己判。

漏掉这道闸的后果极严重且不报错：应用一启动就把未来所有提醒**一次性全部烧光**，
现象是「刚打开弹一堆提示，之后再也不提醒」。故抽成纯函数 `due_rows` 并单测钉死。

### 实现要点

`src\tauri\src\follow_up.rs`（384 行）：

- `due_rows(rows, now)`：三道过滤 —— 必须有 `id`（没有就 claim 不了，留着每轮白打一次 RPC）、
  必须有时间戳（缺失时**宁可不动**，不要当成已到期立刻烧掉）、`follow_up_at <= now`。
- `row_follow_up_at`：同时认 `follow_up_at` 与 `followUpAt`。worker 用
  `[JsonPropertyName]` 钉死 snake_case，但中间任何一层改写命名策略都会让整条调度**静默停摆**。
- `new_claim_token()`：时间纳秒 + 进程号 + 进程内自增。用途只有「证明调用方就是当初 claim 的那方」
  （`WHERE claim_token = @claimToken`），**不需要密码学强度**，也就零新增依赖。
- **推送失败必须重排**：渲染层没起来时若让行停在 `triggered`，只有 worker 的 5 分钟租约能救回来
  —— 用户白等 5 分钟。改为显式排 30 秒后重试，对齐主仓 `rescheduleAfterDeliveryFailure`。
- 前缀守卫在 `handle` 第一行（T-014 的教训：多模块串联 dispatch 里漏守卫会把后续全变死代码）。

`bridge.rs`：

- 删掉 `session-follow-up:renderer-ready` → `session-follow-up/renderer-ready` 那条必失败的映射；
- 删掉 `fs:stat-path` → `fs/stat-path`（`fs.rs:114` 早已本地实现且排在转发之前，**纯死代码**）；
- 删掉 `agent-runtime:sync` → `agent-runtime/sync`（worker 零注册，且 Electron 侧
  **也没有接收方** —— 主仓 `src/main` 全树 `ipcMain.on` 命中数为 0，它是 fire-and-forget，
  发出去就没人接。**不要当回归去救**）；
- dispatch 里 `follow_up::handle` 排在 `cron` 之后、`web:fetch` 之前，**必须早于 `THIN_FORWARDERS`**。

### 验证

**单测** 210 → **227 passed / 0 failed / 0 warning**（新增 8 条）。

**反向验证**（改回错误实现必须变红）：把 `due_rows` 的时间闸改成 `|_at| true`
→ `due_rows_skips_future_rows` **FAILED**（`只该取 follow_up_at <= now 的行`），其余 226 条绿。已恢复。

**真机端到端**（dev 壳，CDP 9334，隔离库 `.wishful-claw-tauri-dev`）：

| 步骤 | 结果 |
|---|---|
| 启动日志 | `[follow-up] 调度器已安装: pollMs=10000` |
| CDP 调 `session-follow-up:renderer-ready` | `{"success":true}` |
| 插一条已到期行 + 一条 +1h 行 | 15 秒内：已到期 → `triggered` / attempt=1；**+1h 仍 `waiting` / attempt=0** |
| 日志 | `已触发跟进 t088-e2e-past` / `到期 1 / 领取 1 / 送达 1 / 待重试 0` |
| **关掉应用**，在**关闭状态下**插一条已到期行，再启动 | 启动 0.05 秒内 `已触发跟进 t088-restart-probe`，attempt=1 |

最后一条是**本需求最关键的判据**：提醒持久化在数据库里，
**关掉软件再打开、哪怕关机期间早就到点了，继续等、继续触发**。
第二行（+1h）全程未被烧掉，证明时间闸真的生效。

验证数据已清理（`t088-*` 三条全删）。

### 没做到 / 未验证

- **没有真机验证「渲染层真的收到 `session-follow-up:fire` 并跑了后续 AI 调用」**。
  已验证的是壳侧：claim 成功、事件 emit 无错、库里状态推进。渲染层 `handleFire` 之后
  要做「读三个会话的消息 → 组 prompt → 跑一轮」—— 这条链路依赖真实 Todo 与模型额度，
  本轮没跑。**不宣称端到端业务闭环可用。**
- **没验证并发 claim**。`scan_once` 可能被 `renderer-ready` 与后台 tick 同时调用，
  依赖 worker 的 `UPDATE ... WHERE status='waiting'` 天然互斥；这条只有推理，没有并发压测。
- 轮询周期 10 秒是拍板值，没有按「CPU 占用」实测调过。一次
  `SELECT ... WHERE status='waiting'` 在本地 SQLite 上是微秒级，判断不值得优化。

---

## T-090【P0 功能】`db/messages-list-locator` 对所有会话恒返回 0 行

### 现象

聊天窗右侧的「回复刻度栏」（`AssistantReplyRail`）**从来没有过任何刻度**。不报错、不提示，表现就像「这个会话消息少」。

实测（`locator-verify.mjs`，dev 壳，修复前）：12 个会话全部 `rows=0`、载荷 0.00 MB。

### 根因：一次「只查 7 列，却用全列映射」

```csharp
// 修复前 DbMessageToolsQueries.cs:64
var entities = db.Query(
    "SELECT id, session_id, role, content, created_at, updated_at, sort_order FROM messages ...",
    EntityMappers.MapMessage,   // ← 这个 mapper 按列名读 meta 和 usage
    ...);
```

`EntityMappers.MapMessage`（`EntityMappers.cs:56-67`）逐列读 9 个字段，其中包括 `meta` 和 `usage`。而 SQL 只 SELECT 了 7 列 —— `DbReaderExtensions.GetNullableString` 的第一步是 `r.GetOrdinal("meta")`，列不存在直接抛 `IndexOutOfRangeException`。

真正致命的是下面这个：

```csharp
catch
{
    return WorkerResponse.Json(new List<MessageRow>(), ...);  // 静默返回空数组
}
```

**异常被吞得干干净净**：没有日志、没有错误码，前端拿到的就是一个合法的空列表。所以这不是「偶尔失败」，是**永久性、静默的功能缺失**。

### 第二个坑：SQLite 三值逻辑（第一版修复栽在这）

第一版改成显式构造行 + `instr(meta, '"compactSummary"') > 0`。仍然 0 行。

原因：本仓 dev 库 1275 行消息里 **582 行的 `meta` 是 NULL**（纯文本消息不写 meta）。SQLite 的 `instr(NULL, x)` 返回 `NULL`，`NULL > 0` **仍然是 NULL** —— `GetInt64` 读到 NULL 抛「Data is Null」。

修法是 `COALESCE(instr(meta, '...'), 0) > 0`。

**固化**：SQLite 里任何 `instr` / `LIKE` / 比较都可能吐 NULL。取标量的列必须 `COALESCE`，否则列的 NULL 语义会一路穿到 C# 的强类型读取器上炸掉。

### 为什么不能简单「把 meta 列补进 SELECT」

这是本次最关键的量级判断，实测数据：

| 列 | 合计 |
|---|---|
| `messages.content`（1275 行） | **1.18 MB** |
| `messages.meta`（1275 行） | **99.8 MB** |

S-285 之前块结构（`segments` / `toolCalls`）内嵌在 meta 里，所以老会话的 meta 极大。这条通道的 useEffect 依赖 `[activeSessionId, activeSessionMessageCount]` —— **每次切会话、每次消息数变化都要跑一遍**。原样搬 meta 就是单次几十 MB 的载荷，等于把 T-089 要治的病再加重一层。

右侧栏真正需要的只有三个布尔位，来自 `locator-utils.ts:70-97` 的 `shouldShowAssistantRailMarker` 与 `estimateLocatorRowHeight`：

- `compactSummary` → 摘要卡（显示 + 高度 112）
- `compactBoundary` → 边界（不显示）
- `compressionStatus` → 压缩中（不显示 + 高度 64）

所以改成 SQL 里用 `instr` 判存在性，命中才拼一个**只含三个键**的精简 meta。

### 验证（修复后，同一脚本）

| session | rows | KB |
|---|---|---|
| 9yXnLPAM00ea | 153 | 311.4 |
| dEXos_JB0IEf | 205 | 256.3 |
| 7-agqNb6NkCf | 96 | 95.0 |
| … | … | … |
| **合计** | **594** | **0.72 MB** |

样本 meta 实测输出 `{"compactBoundary":true}` —— 精简格式正确，标记位能认出来。

### 改动

`src/runtime/WishfulClaw.Infrastructure/Db/DbMessageToolsQueries.cs`

1. SELECT 补三个 `COALESCE(instr(...), 0) > 0 AS is_*`
2. 用显式 lambda 构造 `MessageRow`，不再复用全列 `MapMessage`
3. `Meta` 由 `BuildLocatorMeta` 生成精简 JSON
4. `catch` 从空块改成 `WorkerLog.Error` + `WorkerResponse.Error` —— **静默失败必须变成可见失败**

### 同时暴露的主仓问题

主仓 `D:\claw\wishful-claw\src\runtime\...\DbMessageToolsQueries.cs:55-75` **是同源同 bug**，连行号都对得上。也就是说正式版的右侧刻度栏也是空的。本仓先修，要不要回主仓由兄弟定。

---

## T-091【P0 工作流】`dev:tauri` 构建 Debug，壳却优先加载 Release —— 开发期 C# 改动从未生效

### 这是怎么被发现的

修完 T-090 第一版、重启壳、再验证 —— 仍然 0 行。第一反应是「修错了」，但代码逻辑是对的。于是去查产物时间戳：

```
=== Release 输出 ===
WishfulClaw.Infrastructure.dll   2026/11/5 9:55:22    ← 旧的
=== Debug 输出 ===
WishfulClaw.Infrastructure.dll   2026/11/5 21:56:39   ← 刚构建的
=== 源码 ===
DbMessageToolsQueries.cs         2026/11/5 21:56:32
```

而壳日志写的是：

```
[shell][worker] spawning worker: ...\WishfulClaw.Worker\bin\Release\net11.0\WishfulClaw.Worker.exe
```

### 两处各自都「对」，合起来就是错的

| 位置 | 行为 |
|---|---|
| `scripts/dev-tauri.mjs:139` | `dotnet build <sln> -v quiet --nologo` —— 不带 `-c`，**默认 Debug** |
| `worker.rs:500` | `for config in ["Release", "Debug"]` —— **Release 优先**（T-031 为绕开 Debug 的 LOH 碎片问题所加） |

只要 `bin/Release` 里存在任何一份历史产物，壳就永远加载它。Debug 里天天是最新代码，Release 里停在几个月前。

### 影响面（必须记住）

**本仓自 T-031 起，所有 C# 侧的改动在 dev 运行中都没生效过。** 包括但不限于：

- T-080 `SessionConversationManager.cs`（会话淘汰决策）—— 写的判据从未在运行时执行过
- T-090 的前两轮验证（本轮）—— 白验
- 此前所有围绕 `db/*`、`agent/*` 的 worker 侧结论

Rust 侧（`src/tauri/src/*.rs`）不受影响 —— `cargo run` 每次都真编。所以 T-087 / T-088 这些壳实现的验证是有效的，**只有 C# 侧存疑**。

### 修法

`scripts/dev-tauri.mjs`：

1. 新增 `WORKER_CONFIG`（默认 `Release`，`WISHFUL_CLAW_WORKER_CONFIG` 可覆盖）—— 与壳的优先级对齐
2. `dotnet build` 带上 `-c ${WORKER_CONFIG}`
3. 构建后**校验 exe 存在**，不存在就明确报错（不再让壳去猜）
4. 通过 `WISHFUL_CLAW_WORKER_PATH` 把绝对路径显式传给壳 —— 彻底不依赖 `resolve_worker_path` 的探测顺序
5. 构建失败时补一句人话：MSB3021/MSB3027 通常是**上一轮 worker 还占着 exe**（Windows 文件锁），先关实例

**为什么不改成「壳优先 Debug」**：T-031 的 Release 优先是有实测支撑的（Debug 是 JIT 托管进程，截图那类 670KB~7MB 的 base64 直接进 LOH，LOH 回收不压缩，实测 `frag=767.4MB`、5 分钟涨到 2GB）。把壳拉回 Debug 等于复活那个问题。**正确做法是让构建跟着壳走，而不是让壳跟着构建走。**

### 固化

> 任何「启动脚本 + 运行时探测路径」的组合，两边必须指向同一份产物。
> 验证 C# 改动是否真的在跑，**不要看源码时间，要看壳日志里 `spawning worker:` 那行的路径**，再去比对该路径下 dll 的时间戳。

---

## T-089【P0 内存】切换会话导致 renderer 内存线性增长 —— 根因是 React 19 dev 构建的 performance timeline 无界累积

### 这是怎么被找到的

前一轮（§5.12.13）已经把**所有计数器账户**判了无罪：V8 used / backingStorage / embedderHeap / DOM 节点 / 监听器 / LayoutObjects / detached DOM / 样式表 / IPC（含 48.7 MB 载荷）/ 线程句柄 GDI / 容器几何，全部同相位精确循环。剩下的唯一事实是：Private 每切一次 +1.3 MB，200 次不衰减（R²=0.999）。

这一轮换了两台仪器，一台排除、一台点名：

| 实验 | 结论 |
|---|---|
| 纯手工 DOM 装卸 40 轮（绕开 React） | **零增长，R²=0.00** ⇒ 不是 Blink 的 DOM 分配固定成本 |
| 原生资源成对计数（Observer/Image/URL/Worker/canvas） | 全部成对释放，ResizeObserver 只差 1 |
| `HeapProfiler.takeHeapSnapshot` 前后 diff | **`PerformanceMeasure` +16,313 个**，其他构造器≈0 |
| 包装 `Performance.prototype.measure` 抓栈 | `logComponentRender` 102 次 / `logComponentTrigger` 18 次 |

### 根因

React 19 的 **development 构建**为了 DevTools 的 "Component Render" 轨道，每次渲染都调 `performance.measure()`（名字带 U+200B 零宽前缀），**且从不清理**。我们的组件树里 Radix 包装层很多（`HoverCard` → `Popper` → `Primitive.div` → `Primitive.div.Slot`），实测**每切一次会话产生 765~1088 条**。

当前实例累积到 **499,372 条**：

```
performance.getEntriesByType('measure') 按 name 聚合（前 5）
  31312  ​PopperProvider
  24972  ​Popper
  24972  ​ForwardRef(PopperAnchor)
  23280  ​MenuProvider
  19015  ​Primitive.div
```

**为什么前面所有计数器都没抓到**：每条 `PerformanceMeasure` 的 V8 `self_size` 只有 ~128 B（15 次切换才 +1.99 MB），真正的成本是 Blink 侧为每条 entry 分配的 native 结构；而 WebView2 上的 `Memory.getSamplingProfile` 只回一个 `<V8 Heap>` 桶（712 MB 进程里只覆盖 56 MB），也照不到。

生产包核对：`react-dom-client.production.js` 里 `logComponentRender` / `logComponentTrigger` / `performance.measure` **全部不存在** ⇒ 这是 dev-only 泄漏。

### 决定性消融

| 动作 | Private |
|---|---|
| 基线（499,667 条 measure） | 783.5 MB |
| `clearMeasures()` + GC + 静置 1.5 s | **365.4 MB** |
| 清空后再切 20 次 | +0.471 MB/次（R²=0.23，噪声） |

**一次释放 418.1 MB，斜率同时消失。** 这是整条链上第一个「消掉它、斜率就没了」的因果证据。

### 修复

新增 `src/renderer/src/lib/perf-timeline-guard.ts`，在 `main.tsx` 紧随 error logger 安装：

- 只在 `import.meta.env.DEV` 生效，生产构建直接 return
- `requestIdleCallback` 轮询，最快每 3 s 采一次 `performance.getEntries().length`
- 超过 **20,000 条** 就 `clearMarks()` + `clearMeasures()`
- 暴露 `window.__perfTimelineGuard` 供 CDP 验证

**为什么清空是安全的**：全仓只有这个守卫调 `clearMeasures`；`streaming-perf.ts` 用自己的有界采样（`MAX_SAMPLES=800`），不依赖浏览器时间线。

### 验证

| 口径 | 修复前 | 修复后 |
|---|---|---|
| 切 20 次 | +34.4 MB | — |
| 切 60 次 + GC | — | **+1.4 MB** |
| 静置 60 s | 只回落 8% | **回到 444.6 MB（基线 445.2，净 −0.6）** |
| 120 次长序列 | 1.307 MB/次，R²=**0.999**，末段/首段 1.06 | 1.351 MB/次但 R²=**0.472**，末半段 **−1.746**（有界锯齿） |
| 守卫 | — | `{"cap":20000,"trims":12}` |

页面重载健康检查：标题 `Wishful Work`、正文 6433 字符、4 会话、0 条控制台错误。

### 没做到

- 锯齿振幅仍在（20k entry ≈ 十余 MB native 结构），只是**有上界**。
- 兄弟反馈的「反复截图/读图冲到 2–4 GB」是另一条链路（图片解码位图），**本轮未处理**。
- 生产包本来就没这条泄漏，**不需要也不该**为它加任何东西。

**固化**：判「计数器干净但内存涨」时，先把框架/库的 dev-only 埋点证伪，再查业务代码。`HeapProfiler.takeHeapSnapshot` diff 是这类问题唯一能点名的仪器。

---

## T-092【P1 内存】模块级缓存审计：`aggregatedChangeContentCache` 无界持有完整文件内容

### 做法

T-089 修完后，把 renderer 全部 `^(const|let) X = new (Map|Set|WeakMap)` 过了一遍（90 余处），分类：`WeakMap` 安全、常量集合跳过、有上限的跳过、有 `finally/delete` 的核对。

结果只有 **2 处只写不删**：

| 位置 | 内容 | 判定 |
|---|---|---|
| `components/chat/change-summary-utils.ts:40` | `Promise<LoadedChangeContent>`，含 `beforeText`/`afterText` **完整文件前后内容** | **真风险，已修** |
| `stores/chat-store/compression-status-registry.ts:3` | `CompressionStatusMeta`，几个短字符串 | 低风险，记录不动 |

`aggregatedChangeContentCache` 全仓只有 3 处引用（声明 / get / set），**没有任何 delete 或 clear**。改一个 5 MB 源文件就是两条 5 MB 字符串被强引用到进程退出。

**上一轮误判它无罪的理由要纠正**：「同相位 DOM 计数精确回到原值」只证明 DOM 没涨，**推不出模块级 Map 没涨**。

### 修法与安全性前提

加 `AGGREGATED_CHANGE_CACHE_LIMIT = 64` 的 LRU：写入走 `rememberAggregatedChangeContent()` 淘汰最旧，命中时 `delete + set` 刷新顺序。

**改之前先确认淘汰无害**：`useAggregatedChangeSummaries` 拿到结果后只在 state 里留 `{added, deleted}` 两个数字，全量文本用完即弃；`pending` 已按 `token` 过滤，同一改动只请求一次。所以淘汰的唯一代价是「同一改动隔很久再出现」多一次 `agent/changes/diff-content` IPC。

### 验证

| 项 | 结果 |
|---|---|
| `npx tsc --noEmit -p tsconfig.web.json` | exit 0，**0 error** |
| 页面重载 | 正常渲染（6433 字符 / 4 会话 / 11 消息节点） |
| 控制台错误 | **0 条** |
| T-089 守卫 | 仍在生效（`cap=20000`） |

**没做到**：这条缓存的增长依赖「会话里改过多少文件」，没法用切换脚本复现，本轮只有静态审计 + 编译/运行健康验证，**不宣称实测斜率**。要量化得构造反复改大文件的 agent 会话。

---

## T-093【调查·否证】「反复截图读图冲到 2–4 GB」—— 图片解码位图**不是**元凶

### 为什么查这条

兄弟原话：「2-4G 几分钟就能上去，之前是放反复截图和读图，然后就暴涨了。」
T-089 修的是 `performance.measure`，理论上截图密集的会话会**放大**它（渲染次数多 → measure 多），但图片本身还有一条独立的怀疑链：**Blink 的解码位图不在 V8 堆里**，前面所有 JS 账户（used / backing / embedder / DOM counters）全都照不到它，只能看进程 Private。

### 实验设计（`image-cache-test.mjs`）

一张 1600×1200 噪声 JPEG，**370 KB 压缩 → 7.32 MB 解码位图**。用同一份字节造 30 个**独立图片资源**：

- **A 组**：30 个独立 Blob → 30 个独立 `blob:` URL
- **B 组**：同一份 base64 + 不同 `#fragment` → 30 个不同 `data:` URL（解码内容相同，缓存键不同）

每组都是「插入 DOM → 等全部 `decode()` → 移除 → 等 1.5 s → 强制 GC → 量 Private」。

**判据**：若解码位图被无界缓存，30 张应留 `30 × 7.32 = 220 MB`。

### 结果

| 组 | decode 成功 | Private 净增 | 占「全留」比例 |
|---|---|---|---|
| A `blob:` | 30/30 | **+3.0 MB** | 1.4% |
| B `data:` | 30/30 | **+20.3 MB** | 9.2% |

（同期 WS 从 375 → 563 MB，但那部分是**可分页**的映射，Private 几乎不动 —— 又一次印证「RSS 虚高不等于占用」。）

**结论：Blink 对解码位图有预算内淘汰，不会按「见过多少张图」无限累积。** 这条链路被否证。

### 补一道：离屏消息的位图为什么不会留

图片还挂在 DOM 上时位图**必须**留着，这是正常占用不是泄漏。所以关键在「离屏行会不会卸载」——
`MessageList/VirtualListContent.tsx` 用的是 TanStack Virtual 的 `rowVirtualizer.getVirtualItems()`，**只渲染可视行**，滚出视口的行整块卸载，`<img>` 没了位图随之释放。全仓没有 `content-visibility` 那种「留在 DOM 里但跳过绘制」的用法（那会留住位图）。

### 那 2–4 GB 是谁

- **主因是 T-089**：截图密集 → 渲染次数暴涨 → `performance.measure` 条数暴涨。实测每切一次会话就有 765~1088 条，单实例累积到 499,372 条时占 **418 MB**；流式输出时一秒几十次重渲染，量级还要再乘。这条已修，且固定上界 2 万条。
- **次要且正常**：活跃会话尾部若同时挂着多张大图，位图本来就该占（7.32 MB/张 × 可见张数）。这是「用内存换体验」，不是泄漏。

**没做到**：没有在真机上复现「几分钟 2–4 GB」的完整过程（需要真去跑一轮几十张截图的 agent 会话），以上是分项排除 + 单点定量，不是端到端归因。

### 踩坑

**PowerShell 正则改写 UTF-8 源文件会把中文变成乱码。** `Get-Content -Raw` 在 PS 5.1 下按 ANSI 读，正则没匹配上也照样`Set-Content` 回写，整份文件中文全毁。改代码一律用编辑器工具，不在 shell 里做文本手术。

---

## T-094【工具链】内存回归闸门 `npm run mem:check` —— 把 T-089 的判据固化成脚本

### 为什么必须做成脚本

T-089 那条泄漏的特征是：**不报错、不崩、界面完全正常**，只是每切一次会话涨 1.3 MB。
这种问题只有量斜率才看得见，而「记得去量」等于没有防护。兄弟的原话是
「不能老是认错又犯错，我需要是直接通过脚本或者其它去限制，而不是你自主的行为」——
所以判据落成脚本，退出码说话。

### 脚本做了什么

`scripts/memory-regression.mjs`：

1. 连 CDP → 认页面 → **认数据目录**（硬闸，见下）
2. 从监听 CDP 端口的 WebView2 browser 进程向下普查进程树（`scripts/memory-probe.ps1`），
   只算本壳这一棵，不按进程名抓 `msedgewebview2`（那会混进 Edge / 微信 / 正式版）
3. 预热一整轮（甩掉首次全量 restore / 字体回退 / 首帧合成）
4. 切 N 次会话，每次 `HeapProfiler.collectGarbage` + settle 后采样
5. 取**后半段**算斜率与 R²，四项判据全过才 PASS

| 判据 | 阈值 | 为什么是这个 |
|---|---|---|
| renderer Private 斜率 | +0.25 MB/次，**且 R² ≥ 0.9** | 单独看斜率会被锯齿骗 |
| renderer Private 全程 Δ | +20 MB | 真泄漏 36 次就 +47 MB，这条最不容易冤枉人 |
| JS 堆斜率 | +0.5 MB/次，且 R² ≥ 0.9 | 业务对象/缓存量 |
| `performance` 条目峰值 | < 30000 | T-089 守卫还活着没有 |

### 三条防「假红 / 假绿」的规则（都是实测踩出来的）

1. **只判正斜率。** 第一版写成 `Math.abs(slope) <= limit`，结果一次实测里内存**降了 13 MB**
   被判成失败 —— 把「回收成功」当成了泄漏。
2. **要求 R² ≥ 0.9 才判泄漏。** 20k 上限那版跑出 `+0.969 MB/次, R²=0.691`：这是守卫修剪的
   **锯齿**，不是趋势。T-089 真泄漏当年是 **R²=0.999、200 次不衰减**。0.5 的阈值会把锯齿判红。
3. **后半段不足 5 个点直接报错退出。** 第一次用 `--switches 4` 得出 `+1.750 MB/次, R²=0.383`，
   纯噪声。样本不够时判红判绿都没意义，宁可拒绝运行。

### 硬闸：不许在正式库上跑

这个脚本会**真的去点侧栏切会话**，在正式实例上跑就是替用户动他的工作会话。
所以查到数据目录标识不含 `dev / test / temp / staging` 就拒绝运行
（`--allow-prod` 显式覆盖）。这不靠自觉 —— 之前已经在正式库上验证过好几轮了。

⚠️ 顺带一个坑：`window.api.projectDirName` 是**函数**。第一版写
`(() => window.api?.projectDirName?.() ?? "")?.toString?.()`，外层那个箭头函数**从来没被调用**，
打印出来的是函数源码，硬闸等于没生效。改成显式 `typeof v === 'function' ? v() : v`。

### 配套改动：守卫上限 20000 → 8000

闸门第一次跑 24 次得 `+0.969 MB/次, R²=0.691`，看着像泄漏。算一下就明白：
条目从 10,190 一路涨到 20,255（约 +420/次），按每条约 0.84 KB 折算 ≈ +8.5 MB，
占了涨幅的七成 —— **是锯齿，不是泄漏**。

问题在于 20k 上限让锯齿幅度达到 ~17 MB，任何斜率型闸门都会被它判红。收紧到 **8000**
后幅度降到 ~6.7 MB（约每 19 次切换修剪一次），闸门才稳定。

### 实测

```
npm run mem:check -- --switches 36
  renderer Private  0.384 MB/次   R²=0.464   全程 Δ+8.3 MB
  JS 堆            0.041 MB/次   R²=0.024
  时间线条目峰值    9067
  守卫状态          {"cap":8000,"trims":6}
  ✓ 内存回归通过
```

红路径也实测过（改成负斜率判据前后各触发过一次），`exit 1` + 列出具体哪条判据没过。

### 没做到

- 没有接进 `npm test` / pre-commit —— 它需要壳在跑（约 4 分钟），塞进单测会拖慢日常提交。
  要不要进 CI 由兄弟定。
- 只覆盖「切换会话」这一条路径。截图/读图、长流式输出、插件视图窗口都还没进闸门。

---

## T-095【P1 功能】技能面板六条通道全缺 —— 补转发，并当场否证了一个「看着很对」的初始化调用

### 缺口从哪来

重跑 IPC 覆盖扫描（`ipc-gap-scan.mjs`）：有真实调用方却零实现的通道里，**有六条是 `skills:*`**：

| channel | 渲染层调用点 |
|---|---|
| `skills:read` | `skills-store.ts` |
| `skills:list-files` | 同上 |
| `skills:save` | 同上 |
| `skills:delete` | 同上 |
| `skills:set-enabled` | 同上 |
| `skills:add-from-folder` | 同上 |

症状是「技能面板一片空白，而且不报错」—— 通道落到 `guess_worker_method` 兜底，
猜成 `skills/list_files` 之类，worker 里没有，静默失败。

### 改动

`bridge.rs` 的 `THIN_FORWARDERS` 补六行，逐条对齐 `src/main/ipc/skill-handlers.ts:75-108`，
并逐个核对 worker 注册表 `Modules/Skills/SkillModule.cs:27-33` 确有同名方法。

三条**有 worker 实现但零调用方**的没补：`skills:load`、`skills:scan`、`skills:cleanup-temp`
（`skills/scan` 只在主进程内部用）。补了就是死代码。

### 顺手否证：`skills/ensure-builtins` 在主仓也是空转

一开始我按「Electron 注册 handler 时会打一发 ensure-builtins，壳漏了」加了启动调用。**核实后撤掉**，证据链：

```
SkillCatalog.EnsureBuiltinsCore   :292-298   第一步就要 bundledDirCandidates，拿不到直接 return
skill-handlers.ts:60             nativeSkillsRequest('skills/ensure-builtins')   ← 传的是 {}
extension-native-bridge.ts:30    全仓唯一传 bundledDirCandidates 的地方，是给「扩展」用的
electron-builder.yml             extraResources 里没有 skills/；仓库里也没有 resources/skills
SkillCatalog.cs:449              技能目录其实是用户全局的 ~/.agents/skills
```

也就是说：**内置技能不来自打包目录，来自用户全局目录**（本机 41 个），
`skills/list` 自己就会读。主仓那发 `ensure-builtins` 是彻底的空操作。

加一个「看起来在初始化」的空调用，比不加更坏 —— 下一个人会以为这里有初始化逻辑。
所以撤掉，并把证据写进 `skills.rs` 顶部注释，防止有人再补一遍。

**固化**：照抄主仓调用前，先确认那个调用在**主仓自己**是不是真的有效果。
「主仓有这行」不等于「主仓这行有用」。

### 验证（dev 壳，CDP 9334，隔离库）

`scripts/probes/skills-channel-check.mjs`（只读通道，不碰会改用户数据的四条）：

```
skills:list                        → 41 条
  前 5: create-extension, creative-production-ads-explorer, …
skills:read(create-extension)      → { content: 3042 字符 }
skills:list-files(create-extension)→ 3 个: SKILL.md, references/extension-v1.md, scripts/create_extension.py
```

技能目录是**用户全局共用**的（`~/.agents/skills`），正式版也在用同一份 ——
所以验证脚本只做只读，不碰 `delete` / `save` / `set-enabled` / `add-from-folder`。

### 加了表级守卫（单测）

`bridge/tests.rs` 两条：

1. `thin_forwarders_have_no_duplicate_channels` —— 分发是 `iter().find()`，**先命中的赢**。
   同一 channel 写两遍，后一条永远走不到且不报错。
2. `skills_channels_map_to_registered_worker_methods` —— 七条技能通道的方法名逐个断言，
   挡「漏加」和「猜名字」两种错法。

单测 227 → **229 passed / 0 failed / 0 warning**。

---

## T-096【P0 功能】`web:fetch-rendered` 缺失 —— 百度 / GitHub 两个引擎的搜索永远 0 结果

### 现象与影响面

`browser-search/search.ts:23-33`：`renderMode === 'rendered'` 的引擎走 `web:fetch-rendered`。
壳侧零实现 ⇒ 直接抛错 ⇒ 该引擎每次搜索都是 error。

而 `engines.ts` 里两个引擎就是这个模式：

- **百度** `:19-27`（`renderWaitMs: 3000`）
- **GitHub** `:72-80`（`renderWaitMs: 4000`）

默认启用集是 `[...BUILTIN_ENGINE_IDS]` —— 百度对中文用户基本是默认主力，这条不补等于搜索瘸一条腿。

### 判断过程（结论被自己推翻过一次，如实记）

主仓用隐藏 BrowserWindow 载页再取 `document.documentElement.outerHTML`
（`web-fetch-handlers.ts:67-112`）。壳要等价实现，得从 WebView2 拿 `ExecuteScriptAsync` 的回调，
要管 COM 手柄 + 线程编组 + 一个常驻 guest 进程。

先做实验：两家结果页到底要不要 JS？

| 引擎 | 纯 HTTP + Chrome UA 实测（PowerShell） | 结论 |
|---|---|---|
| 百度 | 200，1,010,198 字节，`c-container` ×98 | 看起来服务端直出 |
| GitHub | 200，222,510 字节，结果块 ×21 | 服务端直出 |

于是实现成 **worker `web/fetch` 转发**（worker 出网本来就是「桌面 Chrome UA + zh-CN」，
`search.ts:35-37` 的注释也是这么写的），把 `{results:[{content}]}` 摊平成 `{content}`。

**真机验证把这个结论推翻了一半**：

```
baidu   FAIL  len=1438     c-container=0      666ms
github  PASS  len=222509   search-title=11    1146ms
```

那 1438 字节是 **「百度安全验证」页**（`<title>百度安全验证</title>`，正文「网络不给力，请稍后重试」）。
换三个不同查询再试，全是 1438。**百度对纯 HTTP 访问有风控，且是间歇性的**
（同一 URL 第一次探到过 1 MB 的完整结果页，之后连续被挡）—— 这说明「能过」靠运气，不是稳定行为。

### 最终做法

保留 worker 转发，**并把差异和证据写进代码注释**（`bridge.rs` 的 `fetch_rendered`）：

- GitHub 这类：完全够用，实测 222 KB 完整 HTML、11 个结果块。
- 百度：可能拿到安全验证页 ⇒ 渲染层按「0 条」处理。**不静默编造结果，也不在这里嗅探百度** ——
  引擎特定的解析属于 `browser-search/extract`，塞进壳就是把分层搞乱。
- 真要做「跑 JS」的等价物，只有 WebView2 `ExecuteScriptAsync` 一条路，**本轮不做**，理由：
  为一条「多数情况跑不跑 JS 结果一样」的通道引入 COM 手柄管理和一个常驻 guest，
  跟内存主线直接冲突。

### URL 闸门（安全对等，必须有）

主仓 `isRenderableHttpUrl`（`web-fetch-handlers.ts:42-52`）拒绝 `file://` / `javascript:` / 自定义 scheme。
壳侧新增 `is_renderable_http_url`：只放行带主机名的 http/https，大小写不敏感，容忍前后空白、拒绝内部空白。

两条单测覆盖：`renderable_url_rejects_non_http_schemes`（8 种坏输入）、
`renderable_url_accepts_real_search_urls`（5 种边界）。

CDP 实测：`file:///C:/Windows/win.ini` → `{"error":"Only http(s) URLs can be fetched"}`。

### 验证

单测 229 → **231 passed / 0 failed / 0 warning**；
`scripts/probes/render-fetch-check.mjs` 判据不是「没报错」，而是**返回的 HTML 里有没有结果块**
（拿不到结果块的 200 页面算失败）。

### 遗留（等兄弟定）

百度要不要真渲染？三条路，各有代价：

| 方案 | 代价 |
|---|---|
| 现状（worker 转发） | 百度间歇失败，GitHub 完全可用 |
| WebView2 `ExecuteScriptAsync` | 要引 `webview2-com` 并与 wry 的版本严格对齐，多一个常驻 guest 进程 |
| 默认关掉百度引擎 | 一行配置，但中文检索质量下降 |

---

## T-070【P1 功能】登录自启 —— 通道通了，同时发现「审计分母」本身漏了一整类通道

### 起因：一条从没被统计过的通道

从 `docs/archive/tauri-analysis/tauri-shell-gap-analysis.md` 的登记表里捡起 T-070（P1，当初排的第三顺位）。

`RuntimePanel.tsx:33` / `:48` 一直在调 `app:get-login-item-settings` / `app:set-login-item-settings`，
壳侧零实现 ⇒ 落进兜底猜测 ⇒ 设置页那个「开机自启」开关点了没有任何效果，也不报错。

**但更值得记的是它为什么一直没被审计发现。**

### 口径错误：`window.api.invoke` 会给任意通道拼 `:msgpack`

权威分母一直是 `MESSAGEPACK_INVOKE_CHANNELS`（376 条）。可渲染层真实调用链是：

```
window.api.invoke(ch, args)
  → preload.invokeMessagePackBinary
  → toMessagePackChannel(ch)          // src/shared/messagepack/binary-ipc.ts:118
  → 直接拼 `${ch}:msgpack` → 发送     // 不查任何表
```

名单管的是「payload 用什么编码」，不管「哪些通道会被调用」。壳侧也不靠它分派
（`bridge_invoke` 先剥 `:msgpack` 再按裸名匹配）。所以「不在表里 ⇒ 没人调」这条推理链
从头就是断的，而每一轮报告都在用它。

**补扫之后**（`ipc-gap-scan.mjs` 第 5 段，扫 `.invoke('…')` 字面量）：

```
分母外 invoke 通道   40 条
其中壳侧未处理       37 条
  launcher:*        20   ← T-072 多窗口
  clipboard:*        8   ← T-072
  file-search:*      5   ← T-072
  main-window:*      2   ← T-073（--hidden 语义也卡在这）
  app:*login-item*   2   ← 本次补掉
```

⇒ 之前那句「除了已裁断的宠物三条，渲染层会真正调用的通道已经补齐」**是错的**，
少算了 37 条，只是这 37 条里 35 条属于还没做的窗口体系。

### 实现（`login_item.rs` + `tauri-plugin-autostart`）

Windows 上落 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，
值名取 productName `Wishful Work` —— T-053 改名顺带把两个仓的开机项隔离开了
（正式版 `WishfulClaw` 那条互不影响）。不手写 `RegSetValueExW`：那是没法单测的 unsafe，
而插件把「写 / 删 / 查」都做完了。

三个形状不能想当然：

| 点 | 正确做法 | 写错的后果 |
|---|---|---|
| `get` 的返回 | **裸布尔** | 返回 `{enabled}` ⇒ 开关永远显示为开 |
| `set` 的返回 | **应用后回读**的真实状态 | 返回入参 ⇒ 写失败时开关还在撒谎 |
| 入参非布尔 | 忽略 + 回读 + 记日志 | 回 `Err` ⇒ msgpack 线编码成 `{error}` 值，渲染端拿到 `undefined` |

第三条是实测出来的，不是推的：先写 `Err` 后跑 CDP，`window.api.invoke` 拿到的确实是
`undefined`（`bridge_invoke` 的 `(MessagePack, Err)` 分支回 `Ok(encode_mp(&error_value(..)))`），
而 `RuntimePanel` 用 `osEnabled !== checked` 比较，开关会落到一个假值上。

### 启动自愈（③）真验了，不是「代码里写了就算」

注册表那条是**一条写死的命令行快照**，不是对我们配置的引用。所以 exe 换路径
（T-053 把 exe 改成 `wishful-work.exe`，老条目现在指向不存在的文件）或条目建于该功能之前，
都只能靠每次启动重写纠正 —— 否则用户开机什么也得不到，而开关显示「开」。

判据刻意做成两段（中间必须真重启）：

```
arm     : CDP 打开自启 → reg add 把值改成 C:\definitely-not-here\wishful-work.exe
重启壳
verify  : reg query 确认值已改回 D:\...\target\debug\wishful-work.exe → 关回自启 → 值消失
```

两段都 PASS。只在**已开启**时重写，不替用户创建他没要求的自启项。

### 没做到（明确挂起，不算完成）

**`--hidden` 没写进条目。** 主仓 `applyLoginItem(openAtLogin, hideWindow)` 会把
`--hidden` 拼进注册表命令行（`main-window-config.ts:137`），实现「开机自启但不弹窗」。
本仓卡在两处：① `hideWindowOnLaunch` 存在 `main-window-config.json`，读它的
`main-window:*` 整组通道还没迁（T-073 那批）；② 壳没有 `--hidden` 启动语义。
且 `tauri-plugin-autostart` 的命令行参数在 `init` 时定死、改不了 —— 等 `main-window:*`
落地时必须换成能带参数的写入口。现在的实际行为是：自启会正常弹窗。

### 判据（可复跑）

```powershell
node scripts/probes/login-item-check.mjs                     # 7/7 PASS
node scripts/probes/login-item-reconcile-check.mjs arm       # 篡改条目
# 重启 dev 壳
node scripts/probes/login-item-reconcile-check.mjs verify    # 自愈 + 收尾
```

`login-item-check.mjs` 七项：裸布尔 / 与注册表一致 / `set(true)` 回读 true /
注册表出现值 / `set(false)` 回读 false / 值删除 / 非布尔回读真实状态。
**末尾一定关回并回读确认** —— 不能让开发机开机自启一个 debug 壳。

`cargo test`：**233 passed / 0 failed**，新增 `parse_bool_accepts_wire_shapes`、
`parse_bool_reads_wrapped_object`（裸 bool / 整数 1,0 / `{enabled}` / 无关键不被误读）。

### 踩坑

- `execFileSync('reg', …)` 不吞 `stderr` 时，值不存在那一下的「系统找不到指定的注册表项」
  会被 PowerShell 当成 `NativeCommandError` —— 脚本两项全 PASS 却以 `1` 退出。
- 我先把需求写成 **T-097**，写文档时才发现 **T-070 就是这个需求**。
  见下节「编号纠错记录」的第二条。

---

## T-037【P1 功能】桌面能力：截图 / 点击 / 输入 —— 用 GDI + SendInput 替掉 desktopCapturer + robotjs

### 起因

`reverse.rs` 里那三分支从第一版就只剩一行「Tauri 侧尚未实现」，于是 `DesktopScreenshot` /
`DesktopClick` / `DesktopType` / `DesktopScroll` 在壳上一个都跑不了 —— 「反复截图暴涨」这种
场景连复现的入口都没有。Electron 的两个依赖（`desktopCapturer`、`@jitsi/robotjs`）在 Tauri
都没有对等物，但 Windows 有：**GDI 截屏、`SendInput` 注入**。这条路还少一个原生依赖。

### 先把三侧契约读全，再动手

这类「照着另一个壳重写」的活，最容易出的不是技术问题而是**字段名/语义漂移**：模型拿到的
报文少一个 `originX`，它就会拿窗口内坐标当屏幕坐标去点，点歪了还理直气壮。所以先把三侧
的契约逐条抄下来：

| 侧 | 文件 | 抄到的关键点 |
| --- | --- | --- |
| 主进程 | `ipc/desktop-screenshot.ts` | 返回 `width/height/originX/originY/scaleFactor/imageScale/gridApplied/windowRect/displays[]`；`lastCaptureFrame` 的算法 |
| 主进程 | `ipc/desktop-control.ts` | `button`/`action` 白名单；`resolveCoordinatePair` 先于边界校验；滚轮按「格」 |
| 主进程 | `lib/desktop-coordinate.ts` | 相对坐标判据：**两个值都 0~1 且至少一个不是整数** |
| 主进程 | `lib/desktop-screen.ts` | 物理像素与 DIP 的换算、`intersectRects` 的 `right <= x` 判空 |
| 主进程 | `lib/screenshot-grid.ts` | 网格 200px 一格、45% 灰、5×7 点阵刻度 |
| worker | `AgentRuntimeDesktopExecutor.cs:159/290/346/420` | 它读的是 `success` / `error` / `x` / `y` / `relative` / `mode` / `textLength` / `scrollX` … |

最后一行尤其重要：**worker 认的是 `response.success`，不是「有没有回错误」**。所以桌面这条路
在壳侧**永远返回 `Ok`**，失败包成 `{success:false, error}` 的结果 —— 走错误通道反而让
`InvokeMainAsync` 少一层上下文。

### 实现

新增 `src/tauri/src/desktop/`（`mod` 分派 + 几何、`capture`、`input`、`grid`、`tests`），
`reverse.rs` 里那三个分支换成真分派。

**① 必须丢到阻塞线程池。** 4K 全屏 `BitBlt` + PNG 编码是几百毫秒量级，`window:capture-self`
的 `delayMs` 还能再等 5 秒（`clamp(0, 5000)`）。反向请求的 sink 跑在 worker 的事件线程上，
就地做完会把后续事件全堵住 —— 用 `spawn_blocking`，做完再回执。

**② 坐标系照 S-272 那套，不自己发明。** `resolve_coordinate_pair` 是逐行搬的，包括那个
最反直觉的判据：`{x: 0, y: 0.5}` 是「左边缘中点」（`x` 是整数也照样按相对解释），而
`{x:0,y:0}` / `{x:1,y:1}` 是绝对像素。这条如果按「整数就绝对」实现，模型写「左边中点」
就会点去屏幕左上角 —— 而且它不会报错，只会一直点不中。

**③ `imageScale` 恒为 1，并且这是有意的。** Electron 那边要用它兜 `desktopCapturer` 在
4K 上把缩略图压到 `thumbnailSize` 上限的情况；`BitBlt` 出来本来就是物理像素。字段保留是
为了报文形状一致，值不许造假。

**④ 一处有意放宽。** Electron 的 `windowRect` 先与**主屏**求交，窗口在副屏上直接报错
（原文案：「only covers the primary display for now」）。壳侧与**桌面并集**求交 —— 少一个
失败面。报错文案里那句限制不再成立，所以没抄。

**⑤ 落盘按内容哈希**：`{dataRoot}/screenshots/{yyyy-MM}/{sha256 前 16 位}.png`，与
`screenshot-dir.ts` 同规则。同一帧重复捕获落同一个文件，不涨盘；月初月末按**本地**时间分
目录（用 UTC 会分错月）。落盘失败**不算失败** —— base64 还在报文里，模型照样看得见图，
只是历史里回读不到那个文件，所以降级成 `filePath: null` + 一行日志。

**⑥ 网格是移植，不是「画几条线」**：45% 灰混合 + 5×7 点阵数字刻度（深色底 + 亮字，亮背景
上也读得出来）。`gridApplied` 只有在真画上去时才 true。

### 判据

`cargo test` **261 passed / 0 failed / 1 ignored**（新增 28 条）。其中两条是**真跑 GDI**，不是走查：

- `screenshot_round_trip_writes_a_real_png`：截全屏 → PNG 头里的尺寸 **必须等于**回执里的
  `width/height` → **把落盘文件解码回来断言「不是一片黑」**。后半句是关键：`BitBlt` 少了
  `CAPTUREBLT` 会截出一片黑，而 PNG 头、文件大小、`success:true` 全都正常。
- `screenshot_honours_target_path_and_grid`：`panel` → `panel.png`（沿用 `plan_path` 的
  扩展名规则）、`gridApplied: true`。

为了让这两条能跑，把截图主体拆成 `capture::screen_with_dir(&Path, &args)` —— `AppHandle`
在单测里造不出来，而 `BitBlt` / `GetDIBits` / BGRA→RGBA / PNG 编码这一串恰恰最该被真跑。

**输入侧拆成两层**：能在副作用之前挡住的一律默认跑 —— `click_outside_desktop_is_refused_before_injection`
（越界坐标必须报越界）、`click_needs_both_coordinates`、`type_rejects_unsupported_key_without_sending`、
`scroll_rejects_half_an_anchor`、`query_elements_returns_a_directive_error`。这几条的共同点是
**在 `SendInput` 之前返回**，而「参数错却动了用户的鼠标」这种失败在日志里根本看不出来。

真注入那条固化成可脚本化入口：`send_input_is_accepted_by_the_os` 标 `#[ignore]`，跑法
`cargo test -- --ignored send_input`。它只把光标挪到**它现在所在的位置**，不点击不按键 ——
要证的是「系统接受这批事件」（UIPI / 锁屏 / 安全桌面会静默少返回事件数），不是点击逻辑。
本机实测 PASS。

人眼复核：实测截出 1680×1120，颜色通道正确（BGRA→RGBA 换错会整屏红蓝颠倒，肉眼一眼能
看出来，断言里查不到）。

### 没做的（明确挂起）

`desktop:query:elements` 只回 `success:false` + 替代路径，**不返回空表**。Electron 是挂 CDP
拿 Accessibility 树；壳侧要等价实现得走 WebView2 的 CDP 或在页面里跑一段 DOM 遍历再把结果
回传，两条都还没做。返回空表会让模型以为「窗口里根本没有那个按钮」，然后去截屏数像素 ——
比报错糟得多。

### 教训

- **「照着另一个壳重写」的活，先把三侧契约列成表再写代码。** 这次抄出来的字段名，一个都
  没在实现阶段返工；真正花了时间的是 `windows` crate 的 API 形状（`GetLocalTime` 无参返回、
  `PrintWindow` 藏在 `Win32_Storage_Xps`、`PW_RENDERFULLCONTENT` 没导出）。
- **能真跑的判据不要退化成走查。** 「截出来一片黑」这种 bug 只有解码回来才看得见。

---

## T-038【P1 结案】`db:messages:*:msgpack` 四条通道：老结论失效，全部穿得过去

### 原判据

`docs/PROGRESS.md` 里 T-038 一直开着 ⬜，写的是：`bridge.rs:87` 只映射了不带 `:msgpack`
后缀的版本，`invoke` 返回 `byteLength: 1`（空载荷）。这个判断**在当时是对的** ——
那时确实没有剥后缀。

### 复测（`scripts/probes/db-msgpack-route-check.mjs`，4/4 PASS）

| 通道 | 结果 | 消费方 |
| --- | --- | --- |
| `db:messages:list-locator:msgpack` | **18 行 / 17016 字节** | `useMessageListData.ts:294`（活的，侧栏回合索引） |
| `db:messages:list-page:msgpack` | **18 行 / 82106 字节** | 渲染层零调用方，但壳的猜名路径通 |
| `db:messages:request-context:msgpack` | `error: Unsupported method: db/messages-request-context` | 两侧都没有 |
| `db:messages:window-around:msgpack` | `error: Unsupported method: db/messages-window-around` | 两侧都没有 |

原因很简单：后来 `bridge_invoke` 补了 `strip_suffix(":msgpack")`，`guess_worker_method`
又有 `db:实体:动作 → db/实体-动作-…` 的兜底。两条加起来，四条通道全部落到真实的 worker 方法上。

后两条**报错是对的**：worker 侧确实没注册 `db/messages-request-context` /
`db/messages-window-around`，全仓也没有调用方。明确报错 > 空载荷假成功，**不需要补实现**。

### 复测时踩的两个坑（都写进了脚本注释）

1. **`:msgpack` 通道返回的是字节，不是解析后的对象。** 消费方必须自己 `decode`
   （`invokeMessagePackBinary` / `decodeMessagePackPayload`）。第一版判据直接对返回值
   `.length` ⇒ 数出 0，**差点把一条活通道判成死的**。第二版改成「base64 带回 Node →
   `@msgpack/msgpack` 解码 → 数行」才看清里面真有 18 行。
   **固化判据：判 `db:*:msgpack` 通不通，必须解码后看内容，不能看返回值形状。**
2. **`ParamShape::Wrap("sessionId")` 的入参是那个标量本身**，照抄 electron 的
   `ipcMain.handle(..., (e, sessionId))`。传 `{ sessionId }` 会被再包一层，worker 报
   `Missing required field: sessionId` —— 报文形状对不上时，报错长得像「通道没实现」。

### 教训

**文档里留一条过期的失败判据，比没有判据更糟。** 这条通道 2026-10 就修好了，
登记表却一直写着「返回空载荷」，中间几轮审计都绕开它走。今后凡「某通道返回空/失败」
的结论，结案前必须带一条可复跑的脚本，脚本里写清跑起来是什么样。

---

## T-097【P1】桌面能力只有反向入口：拉一次截图才发现的半截实现

### 怎么发现的

给 T-032 写「反复截图会不会涨内存」的判据时，脚本第一件事就是
`window.api.invoke('desktop:screenshot:capture', {})` —— 20 次全部失败，错误是
`Unsupported method: desktop/screenshot-capture`。

这个错误文案极具误导性：它出自**壳的兜底猜名**（`guess_worker_method` 把
`desktop:screenshot:capture` 猜成 `desktop/screenshot-capture` 再问 worker），所以
看着像 worker 缺方法，实际是**壳少一个正向分支**。

### 事实

- 四条通道登记在 `MESSAGEPACK_INVOKE_CHANNELS`（`messagepack-channel-routing.ts:127-130`）：
  `desktop:screenshot:capture`、`desktop:input:{click,type,scroll}`。
- T-037 接的只有 `reverse.rs` 那条 —— worker 反向请求。Electron 侧这两条是同一个
  `ipcMain.handle`，两个方向都通。
- 渲染层当前**没有**调用方（全树 grep 只有 `channels.ts` 的常量声明）。所以这不是
  「在用功能坏了」，是**契约缺口**：声明了 invoke 面，实际调不通。

### 改法

- `desktop::handle_json(app, method, &JsonValue)` 抽成唯一分派；
  `handle_reverse` 变成「`mp_to_json` 之后调它」。两个入口共一份行为，避免再出现
  「反向改了、正向没改」。
- `bridge.rs` 的 `dispatch` 在 `local_channel` **之前**加 `is_desktop_method` 分支，
  并丢给 `spawn_blocking`：4K `BitBlt` + PNG 编码几百毫秒，`type` 还能带按键间隔，
  就地做完会把这条 IPC 的 async 执行器占住。
- `cargo test` **261 passed / 0 failed / 1 ignored**。

### 教训

**「声明了」和「接上了」是两件事，中间那层兜底猜名会把前者伪装成后者。**
兜底猜名返回的 `Unsupported method: <猜出来的名字>` 是最容易看错的错误：它指向的是
worker，而问题在壳。以后看到 `Unsupported method` 里带横线的名字，先去
`guess_worker_method` 里对一眼是不是猜出来的。

---

## T-032【结案】截图 base64 的多份副本：worker 半边早已收口，壳半边实测不涨

### worker 侧（记录里那 4–5 份的来源）现状

逐条对过代码，现在只剩**一次**深拷贝，而且是必须的：

| 原记录里的副本 | 现状 |
| --- | --- |
| `AgentRuntimeReverseRequests.cs:97` `result.Clone()` | **仍在，且必须** —— 入参的 `JsonDocument` 在原请求返回后就被 `using` 释放，不 clone 拿到的是悬空 `JsonElement` |
| `AgentRuntimeDesktopExecutor.cs:205` `GetString` | 只剩**一次**，`:213-215` 的注释把「二次取字符串」写成禁止项 |
| `Encoding.cs:54` 写进 `ArrayBufferWriter` | 改成 `Utf8JsonWriter` **直写**，不再产中间 JSON 字符串 |
| `Encoding.cs:68` `RootElement.Clone()` | 仍在（同 `JsonDocument` 生命周期约束），但源文档是刚写的 buffer，不是大报文 |
| — | 新增 `RequestLohCompaction()`（`.Encoding.cs:254`）：交出 content 后给「下次 GC 可压缩 LOH」的许可 |

### 壳侧实测（`scripts/probes/screenshot-churn-check.mjs`）

连拍 20 张 1680×1120 全屏，单张 base64 **993 KB**，累计 **19 MB**：

| 指标 | 基线 | 20 次后 | 后半段斜率 |
| --- | --- | --- | --- |
| 壳进程 `PrivateMemorySize64` | 22 MB | **22 MB** | 0.000 MB/次 |
| renderer JS 堆（`Runtime.getHeapUsage` + 强制 GC） | 43 MB | **43 MB** | 0.000 MB/次 |
| 落盘 | — | **0 新增**（内容哈希去重生效） | — |

**结论**：这条链现在是「分配即释放」，没有堆积。反复截图把机器推到 2–4 G 的主因已由
T-089（React dev `performance.measure` 无界累积）+ T-093（图片缓存否证）解释，不在这里。

### 判据写错两次（都钉进脚本注释了）

1. **`performance.memory` 在 WebView2 里是 `undefined`** —— 第一版量出来恒为 null，
   脚本还照样打印「堆 超 15MB」。换 `Runtime.getHeapUsage`（CDP 自己的口径）才拿得到数。
2. **按 `--remote-debugging-port=9334` 认壳进程永远是 null** —— 那个参数是壳传给
   **WebView2** 的（启动日志里 `WebView2 额外参数: … --remote-debugging-port=9334`），
   壳自己的命令行里没有。改按 `target\debug\wishful-work.exe` 匹配。

两个错都会让判据**静默失效却打印结论**，这类比报错更危险：指标是 null 时脚本必须
`FAIL`，不能因为「两次都是 null，差值是 0」就判通过。

---

## 编号纠错记录

`clipboard.rs` 初版写的 `T-070` 是错的 —— **T-070 已被「登录自启」占用**。全仓编号 T-001 ~ T-073 已占满，本轮实际用的是 **T-074**。

**固化**：写需求编号前必须跑一遍去重排序确认最大值，不能顺手写。

**2026-11-06 又犯了一次**：登录自启我先写成 T-097，写文档时才发现 **T-070 就是这条需求**
（`docs/PROGRESS.md` 里一直开着 ⬜）。教训不是「再仔细点」，而是：**动手前先查登记表，
查的是「这件事有没有已经被登记过」，不是「最大编号是多少」** —— 只查最大值必然重复立项。

```powershell
# 先按关键词查有没有已登记的同类需求
Select-String -Path docs\PROGRESS.md,docs\tauri-shell-gap-analysis.md -Pattern "登录自启|login-item"
# 再确认新编号不撞车
Select-String -Path docs\*.md,docs\progress\*.md,src\tauri\src\*.rs -Pattern "T-(\d{3})" -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { [int]$_.Groups[1].Value } | Sort-Object -Unique
```

---

## 评估过但不做的

| 通道 | 结论 |
|---|---|
| ~~`memory-organization:settings-changed`~~ | **⚠️ 已被 T-082 推翻**：原结论是「只补这一个 channel 没意义，要做得整块迁」。整块迁的判断是对的（主仓落点是 7.2 KB 的完整调度器），但「静默失败无害」错了 —— 它不只是设置变更通知，**整套定时触发都没了**，记忆整理永远不会自动跑。T-082 已整块实现，见上方章节 |
| `plugin-view:open` | 属多窗口体系（T-072 已单独立项），壳只建 `main` 一个窗口 |

---

## T-026【P1 首屏】首屏静态闭包 5.388 → 5.050 MB：只掉 6%，但把「量法」和守卫一起立住了

**原来的判断对了一半。** 「`SettingsPage` 是静态 import 却与主界面互斥渲染」是真的，
但**只改一处没用**，而且**入口 chunk 字节数根本不是判据**。

### 走过的弯路（两次量错）

1. 只把 `App.tsx` 的 `import { SettingsPage }` 改成 `React.lazy`。
   构建结果：入口 `5,371.76 → 5,372.02 kB`（反而多了 0.26 kB），文件数、总体积一模一样。
   **差点当成「改了没用」放弃。** 真相是 `components/layout/MainLayout.tsx:22` 还静态引着它，
   而 `MainLayout` 是首屏组件。
2. 顺手确认了另一件事：Rollup **本来就会**把这个模块提到独立 chunk（既被静态引用又有别的
   动态入口时），静态 import 只是把它**拉进启动路径**。所以「入口 chunk 大小」看不出这类改动，
   真正的口径是**静态闭包**（从入口沿静态 `import`/`from` 走到的全部 chunk 字节；
   `import("./x.js")` 这种动态的不算）。

写了个 20 行的量具：`scripts/probes/static-closure.mjs`（另有 `closure-detail.mjs`
打印闭包内 chunk 明细 + 追踪某个 chunk 的引用方）。

### 改法

`components/settings/settings-page-lazy.tsx` 导出**一个** `LazySettingsPage`，两个入口共用：

- `App.tsx` 的 `view === 'settings'` 分支（含 `<Suspense fallback={null}>`）
- `MainLayout` 内 `settingsPageOpen` 覆盖层

**为什么共用一个 lazy 实例**：两处各写一份 `React.lazy` 虽然指向同一个 chunk，但 React 会当成
两个组件类型，从「主界面内联打开设置」切到「顶层 settings 视图」时整块重新挂载 ——
设置页里的滚动位置、已填表单全丢。

### 数字

| 口径 | 改前 | 改后 |
|---|---|---|
| 入口 chunk | 5,280.4 kB | 4,934.0 kB |
| 首屏静态闭包 | **5.388 MB**（8 chunk） | **5.050 MB**（8 chunk，−338 kB / −6.3%） |
| 新增懒加载 chunk | — | `SettingsPage-*.js` 349.1 kB |

### 固化成构建期断言（`scripts/build-frontend-tauri.mjs` 第 4 段）

```
首屏静态闭包 5.050 MB / 8 个 chunk（设置页已按需加载）
```

**两条判据必须同时成立**：

1. `SettingsPage-*` **不许**出现在启动路径；
2. `SettingsPage-*` **必须存在**。

只查 1 会被「改回静态 import」骗过去 —— 那时 Rollup 把模块折进入口 chunk，
`SettingsPage-*.js` 根本不会生成，判据 1 永远不会成立。第 2 条才是这条守卫的牙齿。

**验证过它会红**：把 `MainLayout` 的 import 改回静态、重新构建，产物里确实没有
`SettingsPage-*` chunk，`scripts/probes/t026-guard-selftest.mjs` 对这个产物判「守卫失败」。
（踩坑记录：用 PowerShell `-replace` 改 `MainLayout.tsx` 时 `Set-Content -Encoding utf8`
加了 BOM（`EF BB BF`）—— 又犯一次，已用 node 去掉 BOM，以后改源码只用 Edit 工具。）

### 真机验证

dev 壳（`npm run dev:tauri`，CDP 9334）里点侧栏「设置」：`#root` 96,564 → 208,147 字符、
设置页 20 个分区全部渲染、`window.__wishfulErrors` 为 0。`npm test` 128/128 通过。

### 还没动的（不是这条需求的范围）

剩余 5.05 MB 的大头在首屏本身：`components/chat` 1.77 MB 源码、`stores` 0.98 MB、
`lucide-react` 1.19 MB、`gpt-tokenizer` 1.06 MB。**互斥页这一层已经清完**，
再往下要拆聊天窗内部（虚拟化/分片渲染），风险与收益都不是一个量级，另立需求。

## T-098【P0 崩溃】小图组包直接抛 `ArgumentException` —— 被规模掩盖的越界

**症状**：`npm test` 里 `Goal` 一条红，`System.ArgumentException: Destination is too short.
(Parameter 'destination')` at `ProviderContentHelpers.WriteDataUrlUtf8`。

**根因**（T-045 引入的零分配路径）：

```csharp
Span<byte> prefix = stackalloc byte[128];   // 长度 128
...
var total = prefixLen + data.Length;        // 前缀 + base64
Span<byte> buffer = total > 4096 ? rented.AsSpan(0, total) : stackalloc byte[total];
prefix.CopyTo(buffer);                      // ← 整块 128 字节拷进只有 total 的目标
```

`Span.CopyTo` 要求目标长度 ≥ 源长度。base64 + 前缀一旦 **< 128 字节**（1×1 PNG、图标、
缩略图），立刻抛异常 —— 整个请求组包失败，不是降级是崩。

**为什么线上没炸**：真实截图 1.2 MB，`total` 远大于 128，错误被规模掩盖。只有小图才炸。

**修**：`prefix[..prefixLen].CopyTo(buffer)`。

**教训**：这条 bug 只在小样本上显形 —— 回归套件里那张 1×1 PNG 是唯一能抓到它的输入。
「大图跑得通」不能证明缓冲逻辑对。

## T-099【P1 工具链】换个入口跑测试，93 个套件全假红

`node scripts/run-tests.mjs` 直跑时，93 个 TS 套件全报
`'esbuild' is not recognized as an internal or external command`。

**假红，跟代码无关**：套件脚本里直接调 `esbuild`，走 `npm run` 时 npm 会把
`node_modules/.bin` 塞进 PATH，直接 `node` 跑不会。

**修**：`sanitizedTestEnv()` 里显式把 `node_modules/.bin` 前置进 PATH，
覆盖前先按**大小写不敏感**删掉宿主的 `Path`/`PATH`（Windows 下两份键并存会互相覆盖，
行为取决于遍历顺序）。

修后 `node scripts/run-tests.mjs` = **128/128 通过，EXIT=0**。

**教训**：这类「换个入口就全红」的问题只能靠代码堵，不能靠记得用哪个入口 ——
和 T-051（测试进程一律不许碰生产库）是同一个思路。

---

## T-100【P1 事件方向】扫完没有断点，但扫出「守卫没人跑」和「两种订阅契约」

**要求**：一类缺陷，写错了不报错、不崩溃、日志干净，只表现为「点了没反应」。
所以先把全树对账做一遍，再把判据钉进测试。

### 扫出来的正面结论

| 方向 | 数字 | 结论 |
| --- | --- | --- |
| 渲染层 `on(...)` 订阅 | 31 个订阅点 / 去重 28 个事件名 | **全部**在 `MESSAGEPACK_EVENT_CHANNELS` 内 |
| 壳侧 worker 转发 | `main.rs` sink | `to_renderer_event` 加后缀、`is_messagepack_event` 选编码，自洽 |
| 名单一致（TS ↔ Rust） | 58 个 | 一致 |

反方向（名单内 30 个事件渲染层无人订阅）**不是缺陷**：多数属主进程/其它窗口口径，
壳里没有消费者。

### 问题 ①：`check-msgpack-events.mjs` 存在但没人调用

它挡的是「两边名单跑偏」，跑偏后的症状同样是静默的。全树搜引用只有一个自身命中 ——
`npm test`、`ci:checks`、`build-frontend-tauri` 都没调它。**写了守卫却不接进流程，等于没有。**

### 问题 ②：`ipcClient.on` 与 `window.api.on` 契约不同

| 入口 | Electron | Tauri shim |
| --- | --- | --- |
| `ipcClient.on('x')` | 名单内 → 订阅 `x:msgpack` 并解码 | 同（同一份 TS，无分歧） |
| `window.api.on('x')` | preload `onMessagePackEvent` → `x:msgpack` 并解码 | 原生 `listen('x')` **裸名、不解码** |

名单内 5 个事件落在第二条上：

- `window:maximized` —— 壳侧就按裸 JSON 发 bool（`main.rs:843`），与 shim 裸收闭环。
  **但这是唯一一处「名单内却按裸发」的偏离**：谁把它改成 `ipcClient.on`，或把壳侧改成
  `:msgpack` 发，两边同时断，且不报错。
- `update:available` / `download-progress` / `downloaded` / `error` —— T-016 只做状态机外壳，
  壳侧不产出这些事件，订阅空转无害；真做更新时必须同时定编码口径。

**为什么不给 shim 补 MessagePack 解码**：shim 只有一个 13 KB 的 `api-shim.js`，
补一套私有二进制实现的风险远大于收益。选择把偏离**显式登记**。

### 落点：`scripts/check-event-direction.mjs`（五条判据）

1. 名单一致（内部调 `check-msgpack-events.mjs`，顺手把它救活）；
2. Rust 侧字面 `.emit("…")`：名单内必须带 `:msgpack`，名单外不许带
   （例外 `agent:stream:msgpack`：stream 走原始字节独立分支，故意不在名单）；
3. `ipcClient.on(IPC.X)` 的常量必须能在 `channels.ts` 解析；
4. `window.api.on(name)` 的名单内事件必须在 `API_ON_ALLOW` 里逐条写理由（当前 5 条）；
5. 渲染层不许自己写 `:msgpack` —— `ipcClient.on` 已经加过一层，两层就是死订阅。

接进 `scripts/run-tests.mjs` 的「静态守卫」段，`--filter` 也不跳（0.4 s）。

### 守卫自检（证明它会红）

塞一个临时探针 `src/renderer/src/__guard-probe.ts`：

```ts
export const a = () => window.api.on('cron:run-progress', () => {})
export const b = () => ipcClient.on('goal:updated:msgpack', () => {})
```

```
✗ ⑤ …__guard-probe.ts:3 自己写了 `goal:updated:msgpack` …
✗ ④ …__guard-probe.ts:2 `window.api.on('cron:run-progress')` —— 它在 msgpack 名单内 …
EXIT=1
```

删掉后：`守卫:事件方向 ok 0.4s`，`npm test -- --ts-only` **94/94 通过**（93 套件 + 这道守卫）。

---

## T-101【P2 磁盘】spill 落盘只写不删 —— 213 MB 没有任何回收路径

### 事实

`SpillStore.SaveText`（`src/runtime/WishfulClaw.Agent/Spill/SpillStore.cs:24`）每遇到一次超过内联上限的
工具输出，就在 `spill/session-<sha256>/` 下 `CreateNew` 一个文件。全仓搜 `spill`，只有三种命中：
写（`SaveText`）、读回提示（`BuildRetrievalHint`）、测试。**没有删除、没有保留期、没有体积上限。**

实测数据目录（1.75 GB）：

| 子目录 | 体积 | 说明 |
|---|---|---|
| `index.db` | 925 MB | 会话库，含 base64 图片 |
| `spill/` | **213 MB** | **只增不减**，占整库 12% |
| `logs/` | 5.4 MB | 35 个文件 |

### 修法

- 新增 `SpillStore.Prune(TimeSpan retention)`，对外只暴露 `SpillMaintenance.Prune`——
  落盘路径的口径（会话目录、独占创建、权限收紧）不该被外部绕开。
- **按 mtime 老化，不按体积淘汰**：体积淘汰会误删活跃会话刚写下的取回目标，
  模型下一次 `Read(file_path:)` 直接落空，比不清理更糟。
- 只扫 `spill/session-*`；删空的会话目录一并回收；单文件失败只计入 `Failures`，
  枚举失败直接返回空结果——清理永远不该让启动失败。
- 接在 worker 启动（`Program.cs`，`RunAsync` 之前）：保留期 30 天，`IsEmpty` 不打日志，异常只 WARN。

### 验证

```
PASS: a spill file older than the retention window is removed
PASS: a spill file inside the retention window is kept
PASS: the prune result reports the deleted file and its bytes
PASS: a session dir that still holds fresh files is not removed
PASS: prune never touches entries outside session-* dirs
PASS: a session dir emptied by prune is removed
PASS: the prune result reports the removed session dir
PASS: a negative retention is rejected instead of deleting everything
Goal regression tests passed: 343        EXIT=0
```

worker 编译：`dotnet build … -p:BaseOutputPath=…\.wishful-claw\build-check\workerbin\` → **0 错误**
（运行中的 worker 锁着默认输出目录，不杀它，换输出路径）。

---

## T-102【P0 功能】`<webview>` 在 Tauri 壳里是空白 —— 三个真 bug 叠在一起

### 现象

内置浏览器（`components/layout/BrowserPanel.tsx:510`）与免费对话
（`components/free-chat/FreeChatPage.tsx:197`）都以 `<webview>` 承载页面。
CDP 实测（dev 壳）：`customElements.get('webview') === undefined`、
`document.createElement('webview')` 只是个普通 `HTMLElement`、`webviewEls: 0` ⇒ **两个页面全白**。
WebView2 没有 Electron 的 `webviewTag` 对应物，必须自己补一层「JS 元素 → 原生子 WebView」。

### 修法（`src/tauri/src/pane.rs` + `src/tauri/shim/api-shim.js`）

Rust 侧 `Panes`（`HashMap<String, tauri::Webview>`，放 `AppState` 而不是 static）
+ `pane:*` 通道分派；JS 侧定义同名语义的元素，把几何/可见性/导航命令翻译成 IPC，
原生面用 `Window::add_child`（Windows 上是独立子 HWND，天然浮在页面之上）。

| channel | 作用 |
|---|---|
| `pane:create` | `add_child` 建子 WebView（同 id 重复调用 = 复用并改几何） |
| `pane:set-bounds` / `pane:set-visible` | 几何与显隐同步 |
| `pane:navigate` / `reload` / `stop` / `focus` / `zoom` / `devtools` / `close` / `state` | 命令面 |
| `pane:go-back` / `go-forward` / `nav-state` | 走 `with_webview` + `CoreWebView2`（wry 没暴露） |
| `pane:eval-async` | `eval_with_callback` → 事件回执，配对 `requestId` |

事件统一 `pane:event`（`did-start-loading` / `did-finish-load` / `did-navigate` /
`page-title-updated` / `new-window` / `eval-result`…），名字沿用 Electron 语义，
渲染层代码一行不用改。

**为什么不 iframe**：DeepSeek / ChatGLM 带 `X-Frame-Options`，iframe 直接白屏；
且跨域拿不到 DOM，内置浏览器的元素树 / 抓 HTML / 点元素全废。

### 三个真 bug（都是实跑才暴露的）

1. **`webview` 不是合法自定义元素名。** 自定义元素名必须含 `-`，
   `customElements.define('webview', …)` 抛
   `SyntaxError: "webview" is not a valid custom element name` —— 而它在 shim 中段，
   **从这里往后整段失效**（连标题栏拖动都没装上）。编译、`cargo test` 全绿，只有真跑才看得见。
   修法：注册成 `wishful-webview`，再把 `Document.prototype.createElement` /
   `ShadowRoot.prototype.createElement` 拦成别名（`document.createElement('webview')` → 我们的元素）。
   已确认渲染层不依赖 `tagName`（无 `webview` CSS 选择器、无 tagName 判断，连接判据是 `isConnected`）。
2. **`pane:set-bounds` 抢在 `pane:create` 前面。** `__createPane` 乐观置 `__created=true` 就发 create；
   30ms 后几何变了就发 set-bounds，此时 Rust 侧还没插表 ⇒ 回 `pane 不存在: wv-N`，
   被 `.catch(() => {})` 吞掉；而 `__bounds` 已乐观更新 ⇒ **正确几何永不重发**。
   实测表现：面板要 383px 宽，原生窗口停在创建瞬间的 **72px**（Win32 `GetWindowRect` 对照）。
   修法：每个面板的 IPC 串一条 promise 链（`__send` 严格按序），
   且 `set-bounds` / `set-visible` 失败时作废本地缓存，下一帧自动重试。
3. **`__closed` 一旦置真就无法复活。** React 换 key 重建 / 断开再连上时，
   原生 WebView 已关，元素却还记得「我关了」。修法：`connectedCallback` 重置 `__created` / `__closed` / `__bounds`。

### 验证（dev 壳 + CDP，脚本在 `.wishful-claw/notes/`）

```
# pane-verify.js —— 打开面板、建面板、比对几何与内容
{"pass":true,"created":true,
 "elRect":{"x":1057,"y":116,"width":383,"height":824},
 "paneInner":{"w":384,"h":824},
 "page":{"title":"Example Domain","ready":"complete"}}

# pane-visibility.js —— 收起面板 = 隐藏（keep-alive），不是销毁
{"pass":true,"whenClosed":{"visible":false,"connected":true},
 "whenOpen":{"visible":true,"connected":true},"paneCount":1}
```

Win32 对照（`EnumChildWindows` 主窗口）：`WRY_WEBVIEW` 子窗口矩形与元素
`getBoundingClientRect()` 一致，**1:1 无 DPR 换算**（`LogicalPosition` 就是 CSS 像素，
本机 DPR=1.5 也成立 —— 显式 `set-bounds(300,200,500,400)` → 客户区 (300,200) 500×400，
面板 `innerWidth/innerHeight` 同步为 500/400）。`diagnostics:memory` 新增 `paneCount` 作为泄漏判据。

### 已知边界

- `pane:stop` 用 `window.stop()` 顶（wry 没暴露 `ICoreWebView2::Stop`）。
- `getWebContentsId()` 返回负数哈希：只当不透明句柄传，负数一眼看出「不是真的 webContents」。
- 子 WebView 是**独立 HWND**，永远盖在 DOM 之上：被弹窗/浮层盖住时必须主动隐藏
  （`__isVisible` 用 `elementFromPoint` 打点判断遮挡，30ms 节流）。

---

## T-036【P1 内存/载荷】右侧上下文面板回退查询：从「整段会话 SELECT *」改成「只取最新一张摘要卡」

### 问题

`SessionSummaryPanel`（右侧上下文面板的摘要段）在**已加载的轮次窗口里找不到摘要**时，会回退去库里翻：

```ts
// 改之前
const rows = await dbLoadMessages(sessionId)   // → worker: db/messages-list
```

`db/messages-list` 是 `SELECT * FROM messages WHERE session_id = ?` —— **没有 LIMIT**。
为了拿其中一张卡，把整段会话搬进渲染层：`content`（正文 + 内嵌 base64 图片）+ `meta`
（`toolCalls` / `segments` 双份存储，见 T-035）+ `usage`。上一轮实测最老的会话单次 **6.3 MB**。

触发条件不是「这个会话没摘要」——**有摘要的会话照样会触发**，只要

```
max_turn - last_summary_turn > 5
```

也就是「压缩过，然后又聊了 5 轮以上」。全库 124 会话里 18 个有摘要，其中 13 个摘要还落在最近
5 轮内（走内存路径），**5 个**踩全量回退。所以这条**不是 2–4 GB 的主因**（上一轮已降级），
但它是个明确的「为了 1 行搬 N 兆」的浪费，而且会话越聊越长、代价线性上涨。

### 改动

**判据下沉到 SQL**（worker 侧新通道，`DbMessageToolsQueries.cs`）：

```sql
SELECT * FROM messages
 WHERE session_id = @sid
   AND role = 'user'
   AND (meta LIKE '%"compactSummary"%'
        OR content LIKE '[Context Memory Compressed Summary%')
 ORDER BY sort_order DESC, created_at DESC
 LIMIT 1
```

三个细节：

1. **判据与渲染层同口径**。`isCompactSummaryLikeMessage` 认两样东西：新格式的
   `meta.compactSummary`，和老格式的正文前缀（`LEGACY_SUMMARY_PREFIXES` 三个变体）。
2. **老格式只用一个短前缀**，不是三个 `OR`。SQLite 的 `LIKE` 里只有 `%` 和 `_` 是通配符，
   `[` 是字面量 —— 短前缀 `[Context Memory Compressed Summary%` 同时覆盖
   `…Summary]`、`…Summary] `、`…Summary`（不带 `]`）三种老写法，少两次全表扫描。
3. **`LIMIT 1` + 排序**取「最新」而不是「最早」：面板要显示的是当前生效的那张卡。

前端：`db-helpers.ts` 新增 `dbLoadLatestSummary(sessionId)`（返回形状与 `dbLoadMessages`
一致，0 或 1 行，复用同一套 `reconcileLoadedMessages`），`SessionSummaryPanel` 改调它。
`dbLoadMessages` 保留 —— 它是通用的全量加载入口，只是不该出现在这个面板里。

### 判据（`tests/WishfulClaw.GoalRegressionTests/Program.LatestSummary.cs`）

走**真实 handler** 再读协议 JSON（`{"id":null,"result":[…]}`），不是直接跑 SQL ——
SQL 将来改写法时这几条仍然有效。

| 判据 | 钉的是什么 |
|---|---|
| 只返回 1 行 | 这条通道**不能**退化成全量查询 |
| 返回 `msg-summary-new` 而不是最新的真实用户消息 | `ORDER BY` 取的是最新**摘要**，不是最新行 |
| 老前缀（`meta` 为 NULL）仍命中 | 老库没有结构化字段，只靠正文前缀 |
| 全是同字眼的真实消息 → 空数组 | 面板要回落到「无摘要」，不是把用户消息当摘要显示 |
| assistant 行带前缀不算 | `role='user'` 守卫 |
| 跨会话不串号 | `session_id` 过滤 |

`dotnet run --project tests\WishfulClaw.GoalRegressionTests -c Release` → **350 passed / EXIT=0**
（新增 7 条）。`npm run typecheck:web` 0 错误；`dotnet build WishfulClaw.Infrastructure -c Release` 0 错误。

### 遗留

- 这条通道**只解决「读」**。会话在 worker 侧的内存缓存仍然不随空闲释放（兄弟已知，
  只要压缩时按会话重置就不至于失控）—— 那是另一条线，没在这次动。
- 全量 `db/messages-list` 的**其它调用方**没审：本次只改了 `SessionSummaryPanel` 这一处
  已确认的触发点。

---

## 遗留


- **T-070 的 `--hidden` 一段挂起**：等 `main-window:*` 通道 + `--hidden` 启动语义落地后，
  `login_item.rs` 要换成能带参数的写入入口（插件参数定死，改不了）。现在自启会正常弹窗。
- **分母外 35 条**（`launcher:*` 20 / `clipboard:*` 8 / `file-search:*` 5 / `main-window:*` 2）
  跟着 T-072 / T-073 走，不是本次遗留。
- **事件方向**：T-100 已扫并固化（`scripts/check-event-direction.mjs`）；
  `reverse.rs` 的 worker method 名仍无机器化对账。
- `clipboard:*` 其余 6 条（`get-history` / `get-config` / `copy` / `delete` / `toggle-pin` / `clear` / `update-config` / `hide`）**属于剪贴板窗口**，随 T-072 多窗口一起做 —— 窗口都没有，补了没有消费方。
- `decode_rgba` 零尺寸守卫无覆盖（见上）。
- **T-037 的两条遗留**：① `desktop:query:elements` 仍明确失败（元素树要么走 WebView2 CDP，
  要么在页面里跑 DOM 遍历再回传）；② 桌面输入（`SendInput`）有「系统接受这批事件」的判据
  （`cargo test -- --ignored send_input`，本机 PASS），但**没有真正点中一个控件的端到端判据**：
  那必须真的抢焦点、真的点用户的界面，自动化里跑就是干扰用户。另外**反向链路的端到端也没验**
  —— `worker → 壳 → 桌面` 这一跳要么起一次真实 agent 工具调用，要么造一个假 worker
  （壳自己 spawn worker，割不开）。目前证据到「分派表被判据钉死 + 真跑 GDI + 真跑 SendInput」，
  中间那层 socket 与 `respond_result` 是既有代码，不在本次改动面内。
- `docs/PROGRESS.md` 已登记 T-074。

---

## T-103【P1 内存】切走不释放消息窗口：逛一圈侧边栏就是 N 份常驻数组

### 现象与定位

「用久了只涨不降」到 T-102 时已经堵掉两处（React 19 dev 的 `performance.measure` 无界累积、
时间线条目守卫），剩下的主力嫌疑在渲染层自己的会话缓存：`Session.messages` 是**每会话一份
常驻数组**，切走不清、切回也不重建 —— `loadRecentSessionMessages` 开头就是

```ts
if (session.messagesLoaded && session.messages.length > 0) return
```

所以**单会话内部有界**（`maxResidentTurns` 默认 15，超出收缩），但**会话数完全无界**：
点过多少个会话，堆上就留多少份窗口。而这些窗口里躺的是完整消息对象，包含 base64 图片 ——
单会话几 MB 量级，几十个会话就是几百 MB，且只要不重启就永不归还。

### 修复

新增 `src/renderer/src/stores/chat-store/message-window-eviction.ts`，两个纯函数：

- `nextRecentlyViewed(queue, id, keep)` —— MRU 队列置顶去重 + 封顶。
- `releaseStaleMessageWindows(sessions, set, activeId)` —— 按 MRU 判定，把落在保留窗口之外的
  会话窗口清空（`messages` / `messagesLoaded` / `loadedTurnRange`）。

`session-slice.ts` 的 `setActiveSession` 里，`set({ activeSessionId })` 之后依次
`rememberViewedSession(id)` → `releaseStaleMessageWindows(...)` → `ui.syncSessionScopedState(...)`。
顺序不能反：先记 MRU 再回收，否则当前会话会被自己算进淘汰候选。

**保留上限 3 个会话窗口**（含当前）。**三条豁免**：

| 豁免 | 原因 |
|---|---|
| 当前会话 | 切回来立刻要显示 |
| `isRuntimeResident` | 标记后消息只存在于内存（流式追加），清掉不会自愈 |
| 本来就空的会话 | 清了也是空的，白触发一次 re-render |

**连带改动**：`duplicateSession` 由同步改异步。被回收过的会话 `messages` 是空的，
若不先 `dbLoadMessages` 取全量，复制出来的就是空壳 —— 这类「清理换来的隐性坏行为」必须
在同一处堵掉，否则过几天才炸。

### 判据

1. `npm run test:message-window-eviction` —— 8 条纯函数判据，重点全在**谁不能回收**：
   MRU 置顶去重封顶、`keep` 非法兜到 1、窗口内不回收、切第 4 个回收最久未访问、当前会话不在
   队列也不回收、`isRuntimeResident` 永不回收、本来就为空的不动。
2. **CDP 现场**（`scripts/probes/session-switch-probe.mjs`）：4 个会话轮切一遍，
   每次数渲染出来的 `[data-message-id]`，最后回到第一个 —— 它此时必然已被回收。
   实测：中间打出 3 次 `[chat-store] released message windows: <id>`，切回后仍渲染 10 条
   （`已加载 5/9 轮`），即回收后走的是正常重载路径，不是空白页。
3. `mem:check`（24 次切换）：JS 堆 ~70 MB 全程持平（斜率 −0.019 MB/次，R²=0.002），
   renderer Private 220→234 MB 锯齿、后半段 Δ+4.3 MB，时间线条目未顶上限（5 次 trim）→ 通过。
4. `npm run typecheck:web` 0 错误。

### 留档

淘汰是静默的，出问题唯一能对上的线索是日志，所以在回收处留了一行
`console.debug('[chat-store] released message windows:', ...)`。上面第 2 条判据就是靠它证明
「代码确实生效了」，而不是靠猜。

### 没做的事（写清楚，别当成已完成）

- **不回收 `fetchOlderMessages` 加载的老轮次**：同一会话往上翻更多轮仍会长，但那是用户显式
  要求的，且 `maxResidentTurns` 已经在收缩。要不要给窗口总量加硬上限是另一个决策。
- **后端会话缓存空闲释放**（`db/messages-list` 缓存在后端、2 小时不用仍占着）没动 ——
  这是兄弟已知的另一条线，按「只在压缩时重置单会话」的现有设计，量级不失控。
- 淘汰阈值 3 是保守取值（切 4 个会话才开始还钱），没有做成可配置项：等真有大工作流的会话数
  压力再说，先不上配置。


---

## T-035【P1 载荷】meta 重复存储：四条方案实测三条否决，收窄为实现约束

### 结论先行

**不做批量迁移。** T-035 从「清掉 175 MB 重复数据」降级为「**把去重做成写入侧约束 +
一次性降级判据**」。原因：三条看似可行的迁移方案在真实数据上全部不可行，逐条实测如下。

### 存量事实（dev 库 2026-11-06 实测）

| 分类 | 行数 | meta 字节 |
|---|---:|---:|
| 只有 `segments` | 148 | 0.60 MB |
| `segments` + `toolCalls` 两份都在 | 354 | 98.40 MB |
| 只有 `toolCalls` | 0 | — |
| 有 parts 行**且** meta 仍带块结构 | **0** | — |

全库 `messages` 1275 行、meta 合计 99.86 MB、content 仅 1.18 MB。最大单条 meta **14.8 MB**。

> **关键事实：全部 502 行带块结构的老消息，`message_parts` 里一行都没有。**
> 这一条直接否决了后面两个方案 —— 它们都假设「读侧会用 parts 重建」。

逐字段对比 354 行里全部 4553 个工具调用：`id / name / input / status / output / error /
completedAt` 全等；唯一差异是 16 处「`segments` 有 `startedAt`、`toolCalls` 缺」——
**`segments` 是严格超集**。

### 方案一：只删 meta 里的 `toolCalls`（留 segments） ❌ 实测否决

看起来最省事，实际会**静默丢数据**：

`ReadRows` / `LatestSummary` / `SessionRestoreTools` 走 `ToRowsWithParts` →
`MergePartsIntoMeta(meta, parts)`，而 `MergePartsIntoMeta` 在 **`parts.Count == 0` 时直接
`return metaJson`**。老行没有 parts 行 ⇒ toolCalls 不会被重建 ⇒ 渲染层与 wire 侧都拿不到。

实测（迁移后读路径等价性）：**354/354 行 toolCalls 条数 4→0、3→0、1→0**，全部归零。

`SessionRestoreTools.Wire.cs:102/189` 就是靠 `meta.toolCalls` 合成 `tool_result` 的，
删掉等于让历史会话的每次工具调用都变成「无结果」，压缩恢复时会重复执行工具。

### 方案二：把老行真正迁进 `message_parts` ❌ 实测否决

`SplitMeta` 造 seq、`WriteParts` 落库、读侧 `MergePartsIntoMeta` 重建 —— 理论上完整。
但 `EncodeSeq` 的编码前提在真实数据上不成立：

```
seq = iteration * 1000 + kindOrder * 100 + ordinal
```

它假设**同一轮内 thinking / text 各最多一个段、tool_use 只追加**。真实数据里
**一轮内可以有多个 text 段与 tool_use 交错**（LLM 边说话边调工具，再说话再调工具）。
kindOrder 把 text 全排在 tool_use 前面，于是按 seq 排序就重排了原文。

实测（513 行带 segments 的消息）：**128 行顺序被打乱**。样例：

```
原始    [1] tool_use/iter1  →  seq 排序后  [1] text/iter1
        [3] text/iter1     →              [3] tool_use/iter1
```

同轮 tool_use 最大 15 个、缺 iteration 的段为 0，所以 **clamp 不是问题，阶次才是**。
要修就得改 seq 编码为「数组下标」或「同 kind 内单调全局序号」，那是
`DbMessageParts.EncodeSeq` 与渲染侧 `stream-segments.ts` 的共同契约，牵动面远超本仓范围。

### 方案三：扩大 clamp 到 799 让 tool_use 占满区间 ❌ 不解决根本问题

clamp 99 只在「单轮 >99 个 tool_use」时吞段，实测最大 15，**不是当前风险**。
真正的错序来自 kindOrder 把同类段聚拢，与 clamp 无关。

### 落地方案（本轮实际做的）

1. **写入侧去重约束**（`DbMessageParts.SplitMeta` 已有行为，补注释与回归）：
   新写入一律只保留 `segments`，`toolCalls` 不落 meta。这是 S-285 已实现的，本轮只把它
   从「顺带效果」提升为**明确契约**，防止将来有人为兼容老读侧又把 toolCalls 写回去。
2. **不碰存量**。老行保持「meta 内嵌两份」的形态，读写路径逐字节不变。
3. **把上两条写进判据**：新增回归钉住「写入侧只产出 segments 一种块结构」，
   以及「`MergePartsIntoMeta` 在 parts 为空时原样返回 meta」——后者是方案一否决的依据，
   一旦有人改成「无条件重建」就会静默丢老行数据。

### 为什么接受这个结果

- 那 175 MB 是**磁盘**，不是内存。T-035 最初挂在内存专项下，但 meta 大小只影响
  DB 读放大与 IPC 载荷，而 T-036（摘要卡）、T-049（`request_debug` 截断）、
  T-101（spill 清理）已经把真正吃内存的三条路堵了。
- 收益（省磁盘）与风险（丢历史工具输出）**不在一个量级**。354 行里 4553 次工具调用，
  错一条就是一次历史执行的证据没了。
- 真正的长期解在 seq 编码重构，那属于主仓 S-285 的下一次迭代，需要渲染侧同步改
  `stream-segments.ts`，不该在本仓单边推进。

### 遗留

- `EncodeSeq` 的 kindOrder 聚拢问题**登记为已知缺陷**，不改代码。若将来重做
  message_parts 迁移，第一步必须先证明「一轮内多 text 段交错」能被无损编码。
- 迁移需 `PRAGMA user_version` 做一次性门（本仓目前全库没有这个机制，
  review-13 的 R7 就是指这个），本轮已试通写法但未落地 —— 留给真正需要迁移的那次。

## T-137【P1 验证】最小化→恢复：205 条消息的真实会话上，滚动位置精确保住

登记 2026-11-07。兄弟现场反馈「我刚刚滚动了下滚动条」，要求确认 T-061/T-085 的
结论在当前代码上是否仍然成立。**这一条不改代码，只做判据级验证** ——
T-085 自己写过「若复现则说明是另一条路径，不要回头再改 T-061」，
所以先取证，再说要不要动。

### 为什么要重验

T-085 当时的判据是对的，但有个前提没满足：**它验证时的会话只有 1 个消息轮次**，
消息区内容高 333、容器高 690，`maxScrollTop = 0` —— 根本不可滚。
那种情况下「滚动位置保住了」是**恒真的假阳性**：没位置可丢。

真正能证伪的场景必须有足够长的会话。本轮从 dev 库里挑出消息最多的会话
（`dEXos_JB0IEfUbzhPIZCR`，205 条消息），`maxScrollTop = 6775`，才有意义。

### 判据设计（沿用 T-085，它是对的）

| 判据 | 为什么这么设 |
|---|---|
| `window.__probeMark` 全局变量 | 页面重载 ⇒ `undefined`，不可伪造 |
| `scrollTop` 设在 **3000**（中间值） | **不能设在底部** —— 设在底部的话「重载后拉到底」和「位置保住了」读数完全一样。这是前几轮验证失效的真实原因 |
| `innerWidth/Height` | 出现 144×18 就是占位视口漏进来了（T-056 那套） |
| `ResizeObserver` 事件 + 时间戳 | 有非初始时间戳的 `el:resize` ⇒ 真发生过重排 |

### 实测（两条路径都走）

| 路径 | mark | scrollTop | 视口 | resize 事件 |
|---|---|---|---|---|
| `SW_MINIMIZE` → `SW_RESTORE` | `planted-1794050642186` 存活 | **3000** | 1440×940 | 1（`t=19ms`，订阅时的初始回调） |
| `window:minimize` 通道 → `SW_RESTORE` | `m2-1794050665728` 存活 | **3000** | 1440×940 | 1（同上） |

第二条必须单独测，理由同 T-085：**标题栏的最小化按钮走的是 `window:minimize` 通道，
不是系统 `SC_MINIMIZE`**。只验系统路径等于没验用户真实操作。

### 结论

**当前代码上复现不出来。** T-061（拦 `WM_SIZE`，在 tao 转发 wry 之前吃掉尺寸变化）
仍然有效，页面在整个最小化过程中**一次 resize 都没收到**。

兄弟现场看到的异常，若再出现，按 T-085 的边界处理：**是另一条路径**
（DPI 切换、显示器插拔、WebView2 进程重启），需按现象重新取证，
**不要回头改 T-061**。

### 顺带确认的两件事

1. **`sessionCount` 在切会话时不动**（实测切到 205 条消息的老会话后仍是 8）。
   这不是 bug —— 会话前后端分离，纯切换走 DB 懒加载、不建后端条目。
   与 2026-11-05 确认的设计一致。
2. **打开大会话后的内存读数**：`managed=14.6 MB` / `loh=14.1 MB` / `frag=6.9 MB`，
   3 轮强制 GC 后 `jsHeap` 累计 0 MB、DOM 1604 节点 Δ+0。
   大会话本身不构成泄漏，与 T-125 的判据一致。

### 留档

判据脚本（一次性，未入 `scripts/probes/`）：
`.wishful-claw/notes/plant-mark.js`、`check-mark.js`、`scroll-state.js`、`scroll-chain.js`。

**找滚动容器的方法值得记下来**：不要拿 class 名 `overflow-y-auto` 去 match
`getComputedStyle().overflowY`（值是 `auto`，判据写错就永远找不到）。
用 `document.elementFromPoint(视口中心)` 从鼠标位置往上走祖先链，
打印每层的 `clientHeight` / `scrollHeight` / `overflowY` —— 一次就能定位。
真实容器是 `div.absolute.inset-0.overflow-y-auto`。
