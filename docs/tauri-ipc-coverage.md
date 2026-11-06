# Tauri 壳 IPC 覆盖报告（2026-11-05 重算）

> 需求编号：**T-068**
> 上文：`docs/tauri-missing-channels.md`（2026-11-04，T-005 / T-014 口径）
> 本文取代该文的口径部分，**但保留其历史记录**。数字以本文为准。

---

## 0. 一句话结论

壳能处理的 INVOKE 通道是 **160 / 368 = 43.5%**（显式 118 + 兜底猜中 42）。
真缺口 208 个，**其中渲染层真有调用方的只有 52 个**，剩下 156 个是零调用方的死通道。
再加 SEND 侧 3 个，**合计待补 55 个**。

其中 **41 个是主仓有实现、被 Tauri 漏迁**的；**14 个主仓自己也没有**，不是漏迁。
补完这 41 个，壳就追平了 —— **数量不是目标，调用方才是**。

---

## 1. 之前的数字为什么全错

三轮口径修正，每轮都错在一个具体的地方。记下来，防止再犯。

| 轮次 | 分母 | 算出的覆盖率 | 错在哪 |
|---|---|---|---|
| 2026-11-04 | `channels.ts` 的 338 | — | **漏了 76 个**：权威定义在 `messagepack-channel-routing.ts` |
| 2026-11-04 修正 | routing 的 403 | 44.4% | 分母把 INVOKE / SEND / EVENT **混成一锅** |
| 2026-11-05 第一次 | 429（并集） | 38.7% | 判定只认字面量，**漏掉全部兜底转发** |
| **2026-11-05 最终** | **INVOKE 368** | **43.5%** | 见下 §2 |

### 三个集合必须分开算

`src/renderer/src/lib/ipc/messagepack-channel-routing.ts` 里有**三个独立集合**，语义完全不同：

| 集合 | 数量 | 语义 | 判据 |
|---|---|---|---|
| `MESSAGEPACK_INVOKE_CHANNELS` | **368** | 渲染端 → 壳，**要返回值** | 必须有实现，否则功能直接坏 |
| `MESSAGEPACK_SEND_CHANNELS` | **7** | 渲染端 → 壳，**fire-and-forget** | 可以不实现，但要确认无害 |
| `MESSAGEPACK_EVENT_CHANNELS` | **58** | 壳 → 渲染端，**推送** | 只需 emit，不存在「实现」概念 |

合计 433，跨集合重复 4 个（`cron:run-finished` INVOKE+EVENT、`session-runtime:sync` / `session-control:sync` / `agent-runtime:sync` SEND+EVENT），去重 **429**。

**之前把 429 当分母、拿「有没有实现」去要求 EVENT 通道，本身就是错的。**

---

## 2. 判定标准：一个 channel 算「壳能处理」有四种落点

只认字面量会大幅低估，只认「不报错」会高估。真实判定要覆盖全部四种写法：

| # | 落点形式 | 示例 | 曾漏 |
|---|---|---|---|
| a | match 分支 | `"fs:read-file" => Ok(read_file(args, ""))` | — |
| b | or-pattern 分支 | `"settings:get" \| "config:get" => ...` | ✅ 曾漏，导致 `settings:get` 被误判缺口 |
| c | 转发表元组 | `("skills:list", "skills/list", ParamShape::AsIs)` | ✅ 曾漏，`THIN_FORWARDERS` 全部 91 条 |
| d | 等值 / 前缀守卫 | `if channel != "api:request"` / `starts_with("ssh:")` | ✅ 曾漏，`api:request` 被误判缺口 |

此外还有第五种：
| e | 兜底猜测命中 | `guess_worker_method` 猜出的方法名在 worker 里**真实注册** | — |

> `guess_worker_method` 规则（`bridge.rs:763`）：`db:实体:动作` → `db/实体-动作`；`域:动作` → `域/动作`；单段原样。
> 只有猜出来的方法在 worker 的 248 个 `Register("...")` 里存在，才算真能跑。

---

## 3. 当前真实覆盖

```
MESSAGEPACK_INVOKE_CHANNELS: 368
  壳显式实现（a/b/c/d）        118
  兜底猜中（worker 真有）       42
  ────────────────────────────────
  覆盖 160 / 368 = 43.5%
  缺口 208
    有真实调用方                 52   ← 该补的
    零调用方                    156   ← 不碰

MESSAGEPACK_SEND_CHANNELS: 7
  壳显式实现                     1
  覆盖 1 / 7 = 14.3%
  缺口 6
    有真实调用方                  3
    零调用方                      3
```

**合计待补：55 个**（INVOKE 52 + SEND 3）。

### 复算（2026-11-05 18:3x，T-075~T-084 落地之后）

上表是 T-068 立项时的基线，保留作为对照。用 `.wishful-claw/audit-coverage3.cjs` 复算的当前值：

```
覆盖 173 / 368 = 47.0%
  缺口 195
    有真实调用方 39 / 零调用方 156
```

比基线多出 13 个（T-074~T-084），**但 39 个 live 缺口里 38 个是重资产**：

| 域 | 个 | 卡在哪 |
|---|---|---|
| `plugin:*` | 10 | 渠道服务商体系 |
| `plugin-asset:*` | 6 | 下载器 |
| `terminal:*` | 5 | ConPTY |
| `browser:*` | 4 | WebView2 分区 API |
| `mcp:connect/disconnect/server-info/all-servers-info` | 4 | 真 MCP 客户端 |
| `ssh:*` | 2 | SSH 会话池 |
| `web:fetch-rendered` | 1 | 隐藏 WebView2 抓渲染 |
| `process:*` / `pet:*` / `commands:load` | 7 | 两仓共有残缺，非漏迁 |

⇒ **剩余缺口不是「抄漏了」，是「能力没造」。** 继续按通道数追覆盖率已经没有性价比，接下来的活应该按「用户能感知到坏」排序，而不是按通道数。

---

## 4. 55 个真缺口，按域分组

「主仓」= `D:\claw\wishful-claw\src\main`，用于判断这是「Tauri 漏迁」还是「本来就没人实现」。

### 4.1 主仓有实现 —— 属于漏迁，共 41 个

| 域 | 数量 | 通道 | 主仓落点 | 难度 |
|---|---|---|---|---|
| `plugin:*` | 10 | exec / list / list-providers / session-task-complete / settings-get / settings-set / start / status / stop / update | `ipc/channel-handlers/*` | 高（渠道服务商体系） |
| `mcp:*` | 7 | add / all-servers-info / connect / disconnect / remove / server-info / update | `mcp/*` | 高（MCP 客户端） |
| `mcp:*` | 1 | **list** | `ipc/mcp-handlers.ts:188`（主进程本地读） | ✅ **T-076 已补** |
| `plugin-asset:*` | 6 | cancel / catalog / download / remove / status-of / verify | `ipc/plugin-asset-*` | 中（下载器） |
| `terminal:*` | 5 | create / get / input / kill / resize | `ipc/terminal-*` | 中（PTY） |
| `browser:*` | 2 | clear-cache / set-device | `ipc/browser-*` | 中（需 WebView2 分区 API） |
| `extension:*` | 2 | aggregate-info / open-folder | `ipc/extension-*` | 低 |
| `ssh:*` | 2 | connect / disconnect | `ssh/*` | 高（SSH 会话池） |
| `clipboard:*` | 2 | read-image / write-image | `clipboard-enhancer.ts:426/444` | ✅ **T-074 已补** |
| `agent:changes:*` | 4 | list-session / diff-content / undo-file / undo-run | `ipc/agent-change-handlers.ts` | ✅ **T-075 已补** |
| `skills:*` | 1 | open-folder | `ipc/skill-handlers.ts:87` | **低** |
| `image:*` | 1 | persist-generated | `ipc/misc-handlers.ts` | 低 |
| `memory-organization:*` | 1 | settings-changed | `ipc/memory-organization-scheduler.ts` | ✅ **T-082 已补**（整块调度器，非单通道） |
| `plugin-view:*` | 1 | open | — | 低 |
| `web:*` | 1 | fetch-rendered | `ipc/web-fetch-handlers.ts:121` | **高**（需隐藏 WebView2） |

### 4.2 主仓也没有 —— **不是 Tauri 的锅**，共 14 个

| 通道 | 说明 |
|---|---|
| `app:system-info` | **⚠️ 原文判定「全仓只有声明，Electron 侧也是死通道」有错，2026-11-05 已纠正**：渲染层**有真实调用方**（`oauth-utils.ts:106` ← `oauth.ts:105` ← `provider-auth-accounts.ts:6` ← `ProviderAuthPanel.tsx:20` ← `SettingsPage.tsx:201`），用于拼 Kimi/Moonshot OAuth 设备指纹头。核实结论分两半：**「主仓也没实现」是对的**（`git log -S "app:system-info" -- src/main` 零命中，主仓从没写过这个 handler），**「死通道」是错的**。真实性质是「**两边都是半成品**」—— 主仓渲染层同样 catch 后只兜出 `{platform}`，三个请求头一起退化，只是服务端不校验所以没人发现。**故本项不算 Tauri 漏迁，补它是顺手修掉主仓也有的缺陷**。✅ **T-079 已补**（`sysinfo_channel.rs`）。⚠️ 同步判据：主仓 `e5e3dfa3`（S-318）已删除整个 `renderer/src/lib/auth`，本仓是删除前快照；若该目录消失，本模块要跟着删 |
| `browser:clear-cookies` / `browser:import-cookies` | 主仓无实现 |
| `commands:load` | 主仓无实现 |
| `fs:download-file-copy` | 主仓无实现 |
| `pet:exp-add` / `pet:tts-cancel` / `pet:tts-stream` | **主仓根本没有 `pet` 目录**，桌宠是本仓独有半成品 |
| `process:kill` / `process:list` / `process:write` | **⚠️ 原文「纯死 channel」有错，2026-11-05 已纠正**：渲染层**确实在调**（走常量 `IPC.PROCESS_*`，不是字面量，所以早先按字符串搜会漏）：`process:kill`/`process:write` 在 `components/chat/ToolCallCard/output-blocks/bash-output.tsx:194/203` 是**两个真实按钮**（发 Ctrl+C、停止进程）；`process:list` 在 `background-process-slice.ts:73`。**但结论仍是不补**，理由换了：① 主仓 `src/main` 全树 + 本仓 worker `src/runtime` 全树搜索 `BackgroundProcess` **双侧零注册**，说明这一整块（进程监管器 + `process:output` 事件源）**从未在任何一侧实现过**；② `initBackgroundProcessTracking`（唯一调用 `process:list` 的地方）**全仓无调用方**，只有类型声明和定义（主仓同样如此）。⇒ 这是**两仓共有的残缺功能**，不是 Tauri 漏迁；补它不是接线，而是要从零造一套进程监管器（spawn/注册表/PTY/输出事件泵），量级等同 T-072。**判定：不立项** |
| `agent:session-visibility` | 主仓无接收方（SEND 通道） |
| `session-runtime:sync` | 主仓无接收方（SEND 通道） |
| `sidecar:notify` | 主仓无接收方（SEND 通道） |

> ⚠️ 桌宠（pet）是本仓独有的功能线，主仓没有。想让它能跑，得**自己设计**一套壳侧实现，不是「补漏」。

---

## 5. 立刻可做的三项（低风险，收益明确）

按「改动量 / 影响面」排序，这三项当天就能收：

### 5.1 `skills:open-folder`

- 主仓语义（`skill-handlers.ts:87`）：先问 worker 要路径，再 `shell.openPath`，返回 `MutationResult`。
- **本仓 worker 已有 `skills/resolve-path`**（`SkillCatalog.ResolvePath`）。
- 壳里 `open_path` 已存在（`bridge.rs:396`），`fs.rs` 里的 `arg_path` / `err_value` 可复用。
- 工作量：约 15 行。

### 5.2 `clipboard:read-image` / `clipboard:write-image` —— ✅ **T-074 已补（2026-11-05）**

- 主仓语义（`clipboard-enhancer.ts:426/444`）：
  - read：只接受 `IMAGES_DIR` 下的**纯文件名**（`file !== basename(file)` 直接拒，挡路径穿越），读字节转 `data:image/png;base64,...`
  - write：容错接受整个 data URL（按 `,` 切），空数据报 `Missing image data`，解码失败报 `Unsupported image data`
- **落点**：`src/tauri/src/clipboard.rs`（210 行），`arboard 3.7.0` + `image 0.25`（解码 PNG/JPEG/BMP/GIF/WebP）。
- 两处实现要点（容易写错的地方）：
  1. **永远返回 `Ok` + `{ error }` 字段**。抛 `Err` 会让 msgpack 线上回一份「编码过的 error」，调用方 `result?.error` 拿到 `undefined`，错误被彻底吞掉 —— 主仓就是这么写的，照抄。
  2. **`set_image` 是阻塞调用**（Windows 要抢剪贴板锁），必须 `spawn_blocking`，否则堵消息泵。
- 覆盖情况：6 个单测；变异验证 3 项变红。**`decode_rgba` 的零尺寸守卫无覆盖**（`image` crate 解不出 0 尺寸图，构造不出样本），保留纯属防御，已在代码注释里标注。

### 5.3 `image:persist-generated`

- 渲染层在截图无显式目标时走它落盘（`browser-native-ui.ts:203`）。
- 依赖 `fs.rs` 的写文件能力（已有）。
- 工作量：约 30 行。

---

## 6. 不建议动的

| 项 | 原因 |
|---|---|
| 156 个零调用方 INVOKE 通道 | 全仓无任何调用点，补了也是死代码 |
| 14 个「主仓也没有」的通道 | 补了没有消费者，纯浪费 |
| `ssh:*`（40+）、`plugin:*`（43+）整族 | 主仓有实现但体系庞大（SSH 会话池 / 渠道服务商），不属于「跑通壳」范围 |

---

## 7. 审计脚本自身的五个坑（重要教训）

这轮真正的成本不在补通道，在于**信了错误的数字**。五个坑：

1. **正则 `[a-z0-9-]+` 匹配不到大写**——`shell:openExternal`、`window:isMaximized` 全被漏掉。
2. **注释剥离吃掉了 29KB 源码**——`fs.rs` 头部注释写了「worker 侧没有注册任何 \`fs/*\` 方法」，`/\*[\s\S]*?\*/` 把 `fs/*` 当成块注释开头，一路吃到文件尾。文件 30920 字符，剥完只剩 1498。
3. **只认 `"ch" =>` 一种写法**——or-pattern、元组表、守卫式全部漏掉。
4. **只认字面量调用**——渲染层大量用 `IPC.CLIPBOARD_WRITE_IMAGE` 常量间接引用。加上常量映射后，live 缺口从 **9 个暴涨到 52 个**。
5. **只查「表里有没有这条」，不查「转发目标对不对」** —— 这是最危险的一个。

### 坑 5 展开：映射存在 ≠ 能跑

`agent:changes:list-session` 在 `THIN_FORWARDERS` 里有元组，审计就把它算成**已覆盖**。但元组右侧写的是 `agent/changes-list-session`，而 worker 的真实方法是 `agent-changes/list-session-hydrated` —— **只差一个分隔符**（`agent/` vs `agent-changes/`），肉眼扫一遍绝对看不出来。

结果：`docs/tauri-ipc-coverage.md` 从头到尾**没有 `agent:changes` 这一行**，而实际上四条里三条压根没映射、唯一有映射的那条转发到空气。这种错比「明确没实现」更糟 —— 没实现会走兜底打 WARN，**写错名字的映射静默失败，日志干干净净**，用户只看到「diff 打不开」「撤销点了没反应」。

**新增判据（下次审计必须做）：`THIN_FORWARDERS` 里每一条的右侧方法名，都要拿去 worker 的注册表里逐个核一遍。** 核法：

```powershell
# worker 真实注册的方法（权威来源：各 Module 的 context.Register 调用）
Get-ChildItem -Recurse -Path src\runtime -Filter '*.cs' |
  Select-String -Pattern 'context\.Register\("([^"]+)"' -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value } |
  Sort-Object -Unique
```

然后拿这张表和 `THIN_FORWARDERS` 右侧做差集，差集里每一条都是「看着已实现、实际必失败」的假覆盖。

**教训：任何覆盖率脚本，先用 3~5 个已知答案的样本做反向验证，再信它的总数。**
本轮验证样本：`fs:write-file`（应命中）、`shell:openExternal`（应命中）、`settings:get`（应命中）、`api:request`（应命中）、`pet:exp-add`（应缺口）、**`agent:changes:list-session`（映射存在但目标名错 —— 必须判为缺口）**。

脚本：`.wishful-claw/audit-coverage3.cjs`（已被 `.gitignore` 忽略，仅本地用）。

---

## 8. 推进计划（w3-iter-2）

| 优先 | 内容 | 前置 | 状态 |
|---|---|---|---|
| P0 | `skills:open-folder` | 无 | ✅ T-068a |
| P0 | `clipboard:read-image` / `write-image` | 需定剪贴板依赖 | ✅ T-074 |
| P0 | `agent:changes:*`（4 条） | 无 | ✅ T-075 |
| P0 | `mcp:list` | 无 | ✅ T-076 |
| P1 | `image:persist-generated` | 无 | ✅ T-068b |
| P1 | `extension:aggregate-info` / `open-folder` | 无 | ✅ T-068c |
| P2 | `browser:clear-cache` / `set-device` | 需 WebView2 分区 API 调研 | ❌ 判定不可做（见 §6） |
| P1 | `app:system-info` | 无（`sysinfo` 已有依赖） | ✅ T-079 |
| P3 | `terminal:*`（5 个） | 需 PTY 方案（`portable-pty`？） | ⬜ worker 零注册 |
| P4 | `mcp:*` 其余 7 个 / `plugin-asset:*` / `plugin:*` / `ssh:*` | 体量大，单独立项 | ⬜ worker 零注册 |

---

## 8.1 `THIN_FORWARDERS` 全量核对结果（2026-11-05，T-075/T-076 之后）

按 §7 坑 5 的判据，把 47 条转发的右侧方法名逐个拿去 worker 注册表（248 个方法）核对：

```
worker 注册方法：248
THIN_FORWARDERS：47
转发目标在 worker 里不存在：3
```

| 通道 | 转发目标 | 判定 |
|---|---|---|
| `session-follow-up:renderer-ready` | `session-follow-up/renderer-ready` | **死通道** —— 两边都零命中，主仓也没有。无害但可删 |
| `fs:stat-path` | `fs/stat-path` | **实际无害** —— `fs::handle` 在 `THIN_FORWARDERS` 之前就命中（`fs.rs:114` 本机实现），这条永远走不到 |
| `agent-runtime:sync` | `agent-runtime/sync` | **SEND 通道**，`agent-runtime-sync.ts:67` 用 `ipcClient.send` 不等应答；主仓 `main/index.ts:4` 注释说明本来就不需要应答。低优先 |

**结论：假覆盖已清零。** 之前两处（`agent:changes:list-session`、`mcp:list`）都是「映射存在但目标名错」，已分别在 T-075 / T-076 修掉。

审计脚本：`.wishful-claw/notes/audit-forwarders.cjs`（带 5 条自检样本，任一不符直接非零退出）。

> ⚠️ **这个脚本的自检样本差点写错**：第一版把 `session/list` 当正向样本，自检立刻红 —— 因为 worker 根本没有 `session/list`，真实名是 `db/sessions-list`。**样本本身也必须先核实**，否则会用「以为存在」去校准「是否存在」，越校越偏。

---

## 9. 附：与 `docs/tauri-missing-channels.md` 的关系

- 该文的「403」是 2026-11-04 的并集口径，**数字已过时**。
- 该文 §11（T-014）记录的「`git::handle` 缺前缀守卫吃掉 dispatch 后半段五层」是**真实 P0 bug**，与本轮无关，仍然有效。
- 本文不覆盖该文的 channel 逐条清单，只给口径与优先级。

## 10. 2026-11-06 重扫（T-095 / T-096 之后）

### 数字

```
权威分母 376（MESSAGEPACK_INVOKE_CHANNELS）
壳侧已覆盖 147  (39.1%)
缺口 229   其中被真实调用 4、零调用方 225
```

分母从本文 §1 的 368 变成 376 —— 主仓在这期间加了 8 条通道（本文表格未逐条更新，
**以脚本输出为准**）。脚本：`.wishful-claw/notes/ipc-gap-scan.mjs`。

### 剩下的 4 条「有真实调用方」缺口

| 通道 | 调用点 | 处置 |
|---|---|---|
| `pet:exp-add` | `lib/pet/pet-exp.ts:38` | T-068 已裁断不迁（宠物窗口体系） |
| `pet:tts-cancel` | `lib/pet/pet-voice-audio.ts:37` | 同上 |
| `pet:tts-stream` | `lib/pet/pet-voice-audio.ts:246` | 同上 |
| ~~`web:fetch-rendered`~~ | `lib/tools/browser-search/search.ts:25` | **✅ T-096 已补** |

也就是说：**除了已裁断的宠物三条，渲染层会真正调用的通道已经补齐。**
剩下 225 条零调用方通道补了也没有消费方。

### 已关闭的缺口

- `skills:read` / `list-files` / `save` / `delete` / `set-enabled` / `add-from-folder` —— T-095，
  实测 `skills:list` 回 41 条、`skills:read` 回 3042 字符。
- `web:fetch-rendered` —— T-096，GitHub 实测 222,509 字节完整结果页。

### 新增的静态守卫

`bridge/tests.rs`：

- `thin_forwarders_have_no_duplicate_channels`：重复 channel 会被 `iter().find()` 静默遮蔽。
- `skills_channels_map_to_registered_worker_methods`：七条技能通道的目标方法名逐个断言 ——
  这就是 §7 坑 5「映射存在 ≠ 能跑」的机器化版本，专门挡这一族错误。

## 11. 分母本身是错的：`window.api.invoke` 给任意通道拼 `:msgpack`（2026-11-06）

**这不是漏了几条通道，是审计口径漏了一整类通道。**

`window.api.invoke(channel, args)` 的实现链是
`preload.invokeMessagePackBinary` → `toMessagePackChannel(channel)`（`src/shared/messagepack/binary-ipc.ts:118`）
→ 给**任意**通道名拼 `:msgpack` → 直接发。它**不查任何表**。

所以「权威分母 `MESSAGEPACK_INVOKE_CHANNELS`」只约束了「谁的 payload 用 msgpack 编码」，
**不约束「哪些通道会被调用」**。渲染层只要自己写了通道名，就绕过了整份名单。
壳侧本来也不依赖这张表分派（`bridge_invoke` 先剥 `:msgpack` 后缀再按裸名匹配），
于是「表里没有 ⇒ 没人调」这个推理链从一开始就是断的。

### 实例：开机自启坏了两个月，报告上零痕迹

`RuntimePanel.tsx:33` 调 `app:get-login-item-settings`、`:48` 调 `app:set-login-item-settings`。
这两条从来不在 376 里，于是每一轮「缺口里被真实调用 N 条」都把它们算成「零调用方」。
实际后果：设置页的开关点了没有任何效果，也不报错。**T-070 已补。**

### 重扫结果（`ipc-gap-scan.mjs` 第 5 段）

```
分母外 invoke 通道   40 条
其中壳侧未处理       37 条
```

按归属分：

| 组 | 条数 | 归属 |
|---|---|---|
| `launcher:*` | 20 | T-072 多窗口（窗口都没有，补了没消费方） |
| `clipboard:*` | 8 | T-072 多窗口 |
| `file-search:*` | 5 | T-072 多窗口 |
| `main-window:*` | 2 | T-073 全局快捷键（`--hidden` 语义也卡在这） |
| `app:*login-item*` | **2** | ✅ T-070 已补 |

**判据固化了**：脚本第 5 段会一直扫，任何新增的分母外调用都会出现在输出里，
不需要人记得「这次要不要查一下」。

### 仍然存在的同类盲区（未修）

- ~~事件方向没扫~~ —— **T-100 已扫并固化**，见下一节。
- 反向请求（worker → 主进程 method，`reverse.rs`）的 method 名来自 C# 侧字符串，
  与壳侧匹配表之间没有机器化对账（T-084 用过人工核，没固化成脚本）。

## 12. 事件方向对账（T-100，2026-11-06）

### 结论先说：主路径没有现存断点，但守卫是缺的

| 方向 | 判据 | 结果 |
| --- | --- | --- |
| 渲染层订阅 → 壳能发 | 31 个订阅点去重 28 个事件名，逐个查 `MESSAGEPACK_EVENT_CHANNELS` | **28/28 全在名单内** |
| 壳发 → 渲染层能收 | `main.rs` 的 sink 用 `to_renderer_event` 加 `:msgpack`、用 `is_messagepack_event` 选编码 | 口径自洽 |
| 名单一致 | `events.rs` ↔ `messagepack-event-channels` | 一致，但**校验脚本没人调用** |

也就是说：**这次没找到「订阅了却永远收不到」的现存断点**，但发现两处结构性隐患。

### 隐患 ① ：守卫脚本存在却没人跑

`scripts/check-msgpack-events.mjs` 早在名单建立时就写了，全树却找不到任何调用方
（`npm test` / `ci:checks` / 构建脚本都没有）。它挡的是「名单两边跑偏」——
那个症状同样是静默的：加了事件忘了同步另一侧，实时推送就悄悄不更新。
**T-100 已把它接进 `scripts/run-tests.mjs` 的「静态守卫」段。**

### 隐患 ②：两种订阅入口，契约不同

渲染层能订阅事件的地方有两条，编码规则不一样：

| 入口 | Electron 行为 | Tauri shim 行为 |
| --- | --- | --- |
| `ipcClient.on('x')` | 名单内 → 订阅 `x:msgpack` 并解 MessagePack | 同（同一个 TS 模块，没分歧） |
| `window.api.on('x')` | preload `onMessagePackEvent` → 订阅 `x:msgpack` 并解 MessagePack | 原生 `listen('x')` **裸名、不解码** |

名单内的 5 个事件正落在第二条上：

- `window:maximized`（`WindowControls.tsx:20`）—— 壳侧 `main.rs:843` 就是按**裸 JSON 发 bool** 的，
  与 shim 裸收正好闭环。**但这是唯一一处「名单内却按裸发」的偏离**：
  谁把这行改用 `ipcClient.on`，或者谁把壳侧改成 `:msgpack` 发，两边同时断，而且不报错。
- `update:available` / `update:download-progress` / `update:downloaded` / `update:error`
  （`use-app-updater.ts:77/94/110/125`）—— T-016 只做了状态机外壳，壳侧**不产出**这些事件，
  订阅空转无害。真做更新时，编码口径必须和订阅侧同时定。

shim 没有 MessagePack 解码器（就一个 13 KB 的 `api-shim.js`），所以**不给 `window.api.on` 补解码**，
而是把偏离显式登记 —— 加解码器等于凭空多一套私有的二进制实现，风险大于收益。

### 固化的判据（`scripts/check-event-direction.mjs`）

五条，全部机器化，`npm test` 首段就拦：

1. 名单一致（内部调用 `check-msgpack-events.mjs`）；
2. Rust 侧字面 `.emit("…")`：在名单内 ⇒ 必须带 `:msgpack`；不在名单内 ⇒ 不许带；
3. 渲染层 `ipcClient.on(IPC.X)`：常量必须能在 `channels.ts` 解析出来；
4. 渲染层 `window.api.on(name)`：`name` 在名单内 ⇒ 必须在 `API_ON_ALLOW` 里逐条写理由
   （当前 5 条）；
5. 渲染层不许自己拼 `:msgpack` 后缀 —— `ipcClient.on` 已经加了一层，写两层是死订阅。

**守卫自检过**：往 `src/renderer/src` 塞一个含
`window.api.on('cron:run-progress')` + `ipcClient.on('goal:updated:msgpack')` 的探针文件，
判据 ④ 和 ⑤ 同时报红；删掉后恢复 1 行绿字，`npm test -- --ts-only` **94/94**。

### 还没做的

- 上表 58 个名单事件里，**30 个渲染层无人订阅**（`cron:run-*`、`sync:*`、`api:quota-update` 等）。
  逐个核过的结论是：多数属于主进程/其它窗口口径，当前壳里没有消费者也不算缺陷；
  但「壳还在发、界面根本不听」的事件是纯浪费带宽，真要清理得连 worker 的 emit 一起删，
  属于另一个方向的需求。
- 反向 method 的机器化对账仍未做（见上一节）。

---

### 反向 method 的真源表（T-037 起）

`desktop` 那一组不再散在 `reverse.rs` 的 if 链里，而是 `desktop::METHODS`
（`src/tauri/src/desktop/mod.rs`）一张表 + 一个分派函数：

| method | 处理 | 备注 |
| --- | --- | --- |
| `desktop:screenshot:capture` / `desktop:screenshot` | `desktop::capture::screen` | 后缀不带 `:capture` 的是老调用面，两个名字都得认 |
| `window:capture-self` | `desktop::capture::window_self` | 只拍自家窗口，回 `bounds`(DIP) + `scaleFactor` |
| `desktop:input:click` / `type` / `scroll` | `desktop::input` | 绝对物理像素优先，0~1 小数走「上一张图的比例」 |
| `desktop:query:elements` | 明确失败 | 元素树未实现，见 PROGRESS T-037 |

单测 `every_advertised_method_is_dispatched_somewhere` 把「表里有、分派里没有」挡在
测试期 —— 这类漏项的运行时症状是模型拿到一句「未接」再自己瞎试，日志里看不出来。
**仍然缺的是机器化对账**：C# 侧 `AgentRuntimeDesktopExecutor` 里那串 method 字面量
与这张表之间还没有脚本比对，加新方法时靠人记得两边一起改。

---
