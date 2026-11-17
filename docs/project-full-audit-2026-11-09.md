# Wishful Work 全量审查报告

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> 审查时间：**2026-11-09 14:30 – 15:10**｜分支 `dev/t3-iter-3`｜版本 `1.0.6`
> 审查对象：`D:\claw\wishful-work`（主仓 `wishful-73/wishful-claw` 的 Tauri 壳实验仓）
> 方法：**代码级逐层核对 + 真机 CDP 实测 + 静态覆盖扫描**，三者交叉验证
>
> - 真机环境：dev 壳 `wishful-work.exe` PID 16728，CDP 9334，数据目录 `~/.wishful-work-dev`
> - 静态扫描：`scripts/probes/ipc-gap-scan.mjs`（权威分母 365）+ 本轮自建的常量解析器
> - 运行时探测：`subsystem-parity-check.mjs` + 本轮自建的 `audit-probe.mjs`（19 条只读通道真打）
>
> **性质标注**：文中的【实测】= 本机跑出来的；【代码】= 读源码确认的；【推断】= 有依据但没直接验证。

---

## 0. 结论先行

**回答你的问题：以前能用的功能，在 Tauri 壳下大部分能用，但有三块是「整块塌掉」的。**

| 功能域 | 判定 | 一句话 |
|---|---|---|
| 聊天 / 会话 / 记忆 / Agent 主循环 | ✅ **可用** | 全链路通，日常能干活 |
| **渠道沟通**（8 个渠道） | ⚠️ **链路已验证，真凭证未验** | 配置层 7 条全通；sidecar 起停 + 双向 IPC + 回执通道全部实测通过；只剩「真 token 收发」没跑，另有拉起后不回收（T-191） |
| **Skill 安装/管理**（41 个） | ✅ **可用** | 壳侧 + worker 侧 11/11 全覆盖，列表读到 41 个真 Skill |
| **插件（extension）安装/管理** | ✅ **可用** | 10/10 全覆盖，实测读到 1 个扩展 |
| **插件资产下载** | ✅ **可用** | 通用化改造已完成（T-186），目录读到 1 条 |
| **MCP** | 🔴 **不能用** | 配置能存，`connect/call-tool` 全断；**worker 侧连 MCP 模块都没有** |
| **SSH**（27 条） | 🔴 **不能用** | 设置页有 UI，点任何按钮都报「壳侧没有实现」 |
| **终端 dock**（5 条） | 🔴 **不能用** | 面板能开，无法创建会话 |
| **剪贴板增强** | ✅ **可用** | 13/13 全覆盖 |
| **快捷启动** | ✅ **可用** | 21/21 全覆盖 |
| **文件搜索** | ✅ **可用** | 8/8 全覆盖 |
| 内存 | ✅ **已收敛** | 空载 659.2 MB（7 进程），无 2–4 GB 暴涨 |

**一句话**：**主窗口能当日常工具用了，但「远程 / 外部集成」这一整类（MCP、SSH、终端）还是空的。**

缺口总数：**45 条**有真实调用方的通道三层全无实现，其中 **36 条（80%）集中在 SSH + 终端 + MCP 三处**。
> 15:25 更新：`plugin:session-task-complete` 已修（T-187）→ −1；
> `agent:session-visibility` 的调用方 `notifySessionVisibility` **本身零调用**（死代码）→ −1。
> **剩余 43 条真缺口。**
>
> 另有三条**统计上看不见**的缺口（假覆盖）：
> `update:*` 整套自动更新（T-190）、`commands:*`（T-189）、`process:*`（T-188）。
---

## 1. 项目定位与架构

### 1.1 这是什么

| 项 | 主仓 `wishful-claw` | 本仓 `wishful-work` |
|---|---|---|
| 壳 | Electron（`src/main`，TypeScript） | **Tauri / Rust**（`src/tauri`） |
| 产品名 | Wishful Claw | **Wishful Work** |
| identifier | — | `com.wishfulwork.desktop` |
| 数据目录 | `~/.wishful-claw` | `~/.wishful-work`（dev：`~/.wishful-work-dev`） |
| 需求前缀 | `S-` | **`T-`**（三位补零） |
| CDP 端口 | 9333 | **9334** |
| 版本 | — | `1.0.6`（package / tauri.conf / Cargo 三处一致）【实测】 |

Electron 已彻底退场：`package.json` 里 electron 相关依赖 **0 个**，`src/renderer` 里 `import 'electron'` **0 处**【实测】。
`window.electron` 仍存在，但由 `src/tauri/shim/api-shim.js` 注入，是兼容层不是依赖。

### 1.2 四层结构

```
Rust 壳 src/tauri（65 个 .rs / 27 638 行）
  ├ 窗口 / 托盘 / 单实例 / 全局快捷键 / 开机自启
  ├ WebView2 宿主（webview2-com 0.39.1）+ api-shim.js 注入 window.api
  ├ 正向 IPC：渲染层 → invoke → bridge.rs 分派 → 壳自实现 / worker / sidecar
  └ 反向 IPC：worker → agent/reverse-request → reverse.rs → 壳或渲染层 → 回执
        ↓ 命名管道（MessagePack）        ↓ stdio（MessagePack 帧）
   .NET 11 Worker                     Node sidecar
   （417 个 .cs / 78 370 行 / 7 项目）  （5 文件 / 1 388 行）
   DB · Agent 循环 · 工具执行           渠道长连接 · 扫码 · 自动回复
        ↑
   React 19 渲染层 src/renderer（803 文件 / 157 207 行）
   全量复用主仓，未为换壳改业务逻辑
```

### 1.3 Worker 模块清单【代码】

`WorkerModuleCatalog.cs` 注册 21 个模块：

```
System · Config · Provider · ProviderTest · AgentRuntime · Tool · Db · Persona
Memory · Git · MediaFile · AgentChange · OpenAIAudio · ChannelConfig
SeedanceVideo · XaiVideo · Extension · Skill · PluginAsset · WebFetch · Goal
```

**注意：没有 Mcp 模块，也没有 Ssh / Terminal 模块。** 这三个域的 IPC 在 Electron 版由**主进程**实现，
换壳后必须由 Rust 壳接管 —— 而这正是缺口所在。

---

## 2. 迁移完成度：精确口径

### 2.1 三层核对方法（本次审查的核心改进）

之前的统计只看「壳侧认不认识这个通道名」，会得出偏乐观的结论。本次改为**三层逐条核对**：

```
渲染层有调用方？ → Rust 壳有实现？ → worker 有实现？ → sidecar 有实现？
        ↓ 全 false 才算真缺口
```

关键修正：**排除常量定义文件**（`channels.ts` / `messagepack-channel-routing.ts`）。
上一版统计把它们也算成「调用点」，导致 `plugin:sessions:*` 等 13 条被误报成缺口 —— 实际它们**没有任何地方调用**，是纯死通道。

### 2.2 权威数字【实测】

```
权威分母（MESSAGEPACK_INVOKE_CHANNELS）
  365
壳侧已覆盖
  205  (56.2%)
缺口
  160
  ├ 零调用方        115  (71.9%)  ← 补了也没人用
  └ 有真实调用方     45  (28.1%)  ← 真实缺口
```

**本报告专注 45 条。** 其中 44 条由 `final-gap.mjs` 自动列出，第 45 条
`agent:session-visibility` 需要手工补 —— 它走的是 **`ipcClient.send` 而不是 `invoke`**
（`agent-stream-receiver.ts:94`），静态扫描脚本只匹配 `invoke`，会漏掉所有 `send` 型通道。
其余 `send` 型通道（都是单向事件通知）经抽查均有壳侧实现，这条是唯一漏网的。

### 2.3 45 条缺口按域分布【实测】

| 域 | 条数 | 占比 | 性质 |
|---|---:|---:|---|
| `ssh:*` | **27** | 60.0% | 独立子系统，本仓完全没有 |
| `terminal:*` | **5** | 11.1% | 需要 PTY 层 |
| `mcp:*` | **4** | 8.9% | 需要子进程连接管理 |
| `browser:*` | 3 | 6.7% | WebView2 协议不对等 |
| `process:*` | 3 | 6.7% | 后台进程面板 |
| `plugin:session-task-complete` | ~~1~~ ✅ | — | 渠道自动回复回执，**静默失败** —— **T-187 已修** |
| `agent:session-visibility` | ~~1~~ ❌ | — | 「缺口」但调用方 `notifySessionVisibility` 零调用 ⇒ **死代码，不算真缺口** |
| `commands:load` | 1 | 2.2% | 自定义命令加载（T-189，且 `commands:list` 是桩） |

**80% 集中在 SSH + 终端 + MCP。**

### 2.4 覆盖率盲区（必须知道）【实测】

静态扫描的分母来自 `MESSAGEPACK_INVOKE_CHANNELS`，只覆盖**走 MessagePack 路由**的 invoke。
本轮实测发现 **41 条通道压根不在分母里**（`outOfList`），全部是壳自实现的功能：

```
clipboard:*  8 条   log:*  3 条   launcher:*  18 条
file-search:* 7 条   app:get/set-login-item-settings  2 条
main-window:*  2 条
```

好消息：**`outUnhandled = 0`** —— 这 41 条壳侧全部有实现，没有漏网。
所以「56.2%」衡量的是子集，真实可用面比这个数字好看。

### 2.5 两个「假覆盖」盲点（本轮新发现，比缺口本身更重要）

前面所有统计都基于一个判据：**「壳侧认不认识这个通道名」**。
这个判据会把三种东西算成「已实现」，而它们其实都不能用：

#### 盲点一：硬编码桩

| 通道 | 真实行为 | 统计结果 |
|---|---|---|
| `commands:list` | `bridge.rs:740` 直接 `Ok(json!([]))` | ✅ 算覆盖 |
| `agents:list` | 同上 | ✅ 算覆盖 |
| `prompts:list` | 同上 | ✅ 算覆盖 |

返回空数组让界面安静，也让缺口隐身。

#### 盲点二：显式 not_implemented

| 通道 | 真实行为 | 统计结果 |
|---|---|---|
| `update:status` | `updater.rs:40` → `{ success: false, error: "…尚未实现" }` | ✅ 算覆盖 |
| `update:check` | 同上 | ✅ |
| `update:download` | 同上 | ✅ |
| `update:install` | 同上 | ✅ |

`updater.rs` 的设计本身**是对的**（宁可显式报错也不假装成功，注释写得很清楚），
但它只是把问题讲明白了，问题还在：**装机版永远收不到更新**。

#### 后果

⇒ 真实缺口比 45 条更多。**新增 T-190（自动更新整套缺失）**，
外加 T-189（commands 桩）、T-188（process 双重断链）。

#### 建议：给扫描脚本加两条判据

1. 返回值里出现 `not_implemented` 标记 ⇒ 不算覆盖
2. 壳侧实现对参数完全无依赖（如恒返回 `[]`）⇒ 标记为「疑似桩」，人工复核

**这两个盲点是本轮审查最有价值的产出之一** ——
它们说明「覆盖率 56.2%」这个数字本身偏乐观。

---

## 3. 功能域逐项判定

### 3.1 渠道沟通（你点名要查的）

**判定：配置层 ✅ 可用｜运行时 ⚠️ 未验证（从未跑通过）**

#### 配置层 7 条 —— 全部实现

| 通道 | 壳侧 | 实测返回 |
|---|---|---|
| `plugin:list-providers` | `channel.rs:634` | **数组 8** |
| `plugin:list` | `channel.rs:635` | **数组 8** |
| `plugin:add` | `channel.rs:636` | 未打（写操作，跳过） |
| `plugin:update` | `channel.rs:637` | 同上 |
| `plugin:remove` | `channel.rs:638` | 同上 |
| `plugin:settings-get` | `channel.rs:639` | — |
| `plugin:settings-set` | `channel.rs:640` | — |

**实测数据**（dev 库）【实测】：

```
8 个渠道实例全部在册：微信 / 飞书 / QQ机器人 / 钉钉 / 企业微信 / Telegram / Discord / WhatsApp
enabled 全部 false
```

#### 运行时层（sidecar）—— 实现完整，但没跑过

`src/sidecar/runtime.mjs` 里注册了 **17 条**渠道方法【代码】：

```
plugin:channel-event          plugin:incoming-message
plugin:start / status / stop  plugin:exec
plugin:feishu:send-file / send-image / send-mention / send-urgent
plugin:feishu:install-start / install-poll / list-members
plugin:feishu:bitable:list-apps / list-tables / list-fields
                       / get-records / create-records / update-records / delete-records
plugin:weixin:send-file / send-image
```

壳侧 `channel.rs:648-690` 对应接了 `plugin:status` / `stop` / `start` / `exec` 和飞书 4 条、微信 2 条。

**15:20 实测修正（原先的结论是猜的，现已证伪）**：`plugin:status` 返回 `"stopped"`
**不是**壳的短路占位，而是 **sidecar 的 `ChannelManager` 的真实答复**（渠道确实没在跑）。

判别实验（一锤定音）：`plugin:status` 传空参数 `{}` 得到 `{"success":false,"error":"缺 id"}`
—— 壳的短路分支只会回裸字符串 `"stopped"`，只有 sidecar 的 `plugin/status` handler
（`runtime.mjs:310` 的 `if (!id) return { success: false, error: '缺 id' }`）才会这样答。

**sidecar 链路实测已通**（假 id 探针，不需真凭证）：

| 环节 | 证据 |
|---|---|
| 进程能起 | `sidecar 已就绪（pid=32020）`，`sidecar:status` → `running: true` |
| 壳 → sidecar | `plugin:start` 假 id 得到 sidecar 的 `{error:"Plugin not found"}` |
| sidecar 注册了新方法 | 启动日志方法表含 `plugin/session-task-complete` |
| **T-187 端到端** | `[sidecar] [session-task-complete] taskId=probe-x 未命中活动任务` |
| 空 id 短路 | `plugin:session-task-complete` 空 taskId → `{success:false}` 不打 sidecar |

⇒ **剩下没验的只有「真凭证下的收发」**，那需要填一个真 token（Telegram bot 最省事）。

#### 新发现的缺陷：sidecar 拉起后不回收（**T-191 已修**）

`sidecar.rs:669` 的注释写着「决策 1：懒启动 + **空闲退出**」，但代码里只有
`INVOKE_TIMEOUT` / `FORWARD_TIMEOUT` / `READY_TIMEOUT` 三个**单次调用**超时，
**没有任何空闲回收逻辑** —— `Slot` 结构体只有 `current` 一个字段，没有时间戳，没有后台 timer。

后果实测：一次失败的 `plugin:start`（假 id）把 sidecar 拉起来后，
它**一直常驻**（pid 32020，**79.7 MB**，之后 3 分钟纹丝不动）。
这跟懒启动要解决的「别白给 40–60 MB」直接矛盾 —— 只要有一次失败的启动尝试，
那份内存就再也收不回来了。

**修法（T-191）**：`Slot` 加 `last_used` 时间戳 + `install_idle_reclaimer` 每 60s 检查，
10 分钟没「真正干活」就停掉；停之前先问 `sidecar/channels`，有 `running` 渠道则放弃
（长连接不能被杀）。`current()` 故意不刷新时间戳，否则界面轮询 `plugin:status`
会让回收永不触发。真机验证：假 id 拉起后 80s（临时阈值）进程自动退出。

#### 唯一确认的缺口：微信扫码登录

`plugin:weixin:login-start` 需要**壳侧开一个隐藏 WebView2 加载二维码页面并截图**。
Electron 版靠 `qr-page-capture.ts` 开 `BrowserWindow.capturePage()` —— 那是 Chromium 能力，
Tauri 侧要对等实现。T-183 第二部分已交付并真机验证（见需求单），此处登记为「已解决」。

---

### 3.2 Skill 安装与管理（你点名要查的）

**判定：✅ 可用，覆盖 100%**

| 通道 | 渲染层调用 | 壳侧 | worker |
|---|:---:|:---:|:---:|
| `skills:list` | 5 处 | ✅ | ✅ |
| `skills:read` | 3 处 | ✅ | ✅ |
| `skills:list-files` | 3 处 | ✅ | ✅ |
| `skills:save` | 3 处 | ✅ | ✅ |
| `skills:delete` | 3 处 | ✅ | ✅ |
| `skills:set-enabled` | 2 处 | ✅ | ✅ |
| `skills:add-from-folder` | 3 处 | ✅ | ✅ |
| `skills:open-folder` | 3 处 | ✅ | ✅ |
| `skills:load` | 2 处 | — | ✅（兜底命中） |
| `skills:scan` | 2 处 | — | ✅（兜底命中） |
| `skills:ensure-builtin` | 2 处 | — | ✅（兜底命中） |

**11 / 11 全覆盖，0 缺口。**

安装路径三条都在：`add-from-folder`（从目录装）、`save`（编辑器保存）、`ensure-builtin`（内置播种）。

真机实测【实测】：`skills:list` → **数组 41**，41 个 Skill 名称全部返回（`create-extension`、`docx`、`xlsx`、`pdf`、`product-design-*` 等）。

> 小提示：`skills:load` / `scan` / `ensure-builtin` 三条壳侧没有显式登记，靠 `guess_worker_method` 兜底
> 猜成 `skills/load` 等，而 worker 用斜杠命名，**正好猜中**。能用，但属于「运气好」，建议补进
> `THIN_FORWARDERS` 转正（低优先级）。

---

### 3.3 插件（extension）安装与管理

**判定：✅ 可用，覆盖 100%**

| 通道 | 渲染层 | 壳侧 | worker |
|---|:---:|:---:|:---:|
| `extension:list` | 3 | ✅ | ✅ |
| `extension:install-from-folder` | 3 | ✅ | ✅ |
| `extension:remove` | 3 | ✅ | ✅ |
| `extension:update` | 3 | ✅ | ✅ |
| `extension:read-asset` | 3 | ✅ | ✅ |
| `extension:aggregate-info` | 3 | ✅ | ✅ |
| `extension:open-folder` | 3 | ✅ | —（壳自实现） |
| `extension:storage-get` | 2 | — | ✅（兜底） |
| `extension:storage-set` | 2 | — | ✅（兜底） |
| `extension:storage-delete` | 2 | — | ✅（兜底） |

**10 / 10 全覆盖，0 缺口。**

真机实测【实测】：

```
extension:list            → 数组 1   [demo-panel「演示面板」enabled=true]
extension:aggregate-info  → 对象 {declared, synced}
extension:storage-get     → 正确报错「storage key must be 1-256 characters」（传了无效 key，链路正常）
extension:install-from-folder → 正确报错「Source folder not found」（传了 Z:\__nonexistent__）
```

后两条是**探针给了无效参数、链路正确报错**，不是缺陷 —— 说明校验逻辑在。

---

### 3.4 插件资产下载（T-186 通用化后）

**判定：✅ 可用**

| 通道 | 壳侧 |
|---|:---:|
| `plugin-asset:catalog` | ✅ 透传 worker |
| `plugin-asset:status` / `status-of` | ✅ |
| `plugin-asset:download` / `cancel` / `verify` / `remove` | ✅ |
| `plugin-asset:progress` | ✅ 事件 |

**7 条全部在 `THIN_FORWARDERS` 表里**，实测 `catalog` → 数组 1（`demo/logo.png`，472 158 字节）。

T-186 的改造已落地：资产目录不再是壳里的硬编码静态表，而是
`PluginAssetCatalog.Resolve()` 合并「内置表 ∪ 插件 `extension.json` 声明」，
`NativeExtensionAssetDefinition` 自描述 name/desc/kind/size/sha256/urls。
⇒ **外部插件可以自己声明要下载什么**，不用改壳代码。codegraph 的专属代码已从渲染层彻底移除。

---

### 3.5 MCP（🔴 最严重的一处）

**判定：🔴 不能用 —— 而且比「设置页连不上」严重一层**

#### 账目

| 层 | 通道 | 状态 |
|---|---|---|
| 配置层 | `mcp:list` / `add` / `update` / `remove` | ✅ 4 条（`mcp.rs`，496 行） |
| 运行时层 | `connect` / `disconnect` / `status` | ❌ |
| | `server-info` / `all-servers-info` | ❌ |
| | `list-tools` / `list-prompts` / `list-resources` | ❌ |
| | `call-tool` / `get-prompt` / `read-resource` | ❌ |
| | `refresh-capabilities` | ❌ |

**缺 12 条运行时通道。**

#### 为什么这条最要命

`AgentRuntimeMcpExecutor.cs:47-54` 写死了：

```csharp
var method = parsed.Value.IsResource ? "mcp:read-resource" : "mcp:call-tool";
var response = await AgentRuntimeReverseRequests.RequestAsync(context, method, request, ct);
```

**worker 不自己连 MCP server**，它通过反向请求让**壳**去执行。而 `reverse.rs` 的显式路由只有：

```
cron:*  ·  image:generate  ·  notify:desktop  ·  plugin:exec  ·  channel 工具族  ·  桌面控制  ·  渲染端方法表
```

**没有 `mcp:*`。** 请求落到 `reverse.rs:390` 的兜底：

```rust
&format!("Tauri 壳尚未实现该反向请求：{method}")
```

⇒ **不卡死**（有兜底回执，这点是对的），但 agent 每次调 `mcp__*` 工具都拿到失败。

而且 worker 侧**连 MCP 模块都没有** —— `WorkerModuleCatalog.cs` 21 个模块里没有 Mcp，
`src/runtime` 全仓只有一个 `AgentRuntimeMcpExecutor.cs`（executor），没有 client / manager。
所以 MCP 的**连接管理、协议握手、工具清单拉取全都要在 Rust 壳里从零实现**。

#### 真机实测【实测】

```
· mcp:list                13ms  array(0)            ← 配置层活着
X mcp:connect             9ms   ERR 壳侧没有实现（猜 mcp/connect，worker 不认识）
X mcp:disconnect          10ms  ERR 同上
X mcp:server-info         14ms  ERR 同上
X mcp:all-servers-info    11ms  ERR 同上
X mcp:list-tools          10ms  ERR 同上
X mcp:call-tool           11ms  ERR 同上   ← 这条才是要命的
X mcp:capability-list     8ms   ERR 同上
```

> 注意 `mcp:capability-list` 在 `reverse.rs:83` 的**渲染端方法表**里，是给渲染层用的**不同语义**
> （list/inspect 能力代理），跟 MCP server 连接无关。别混淆。

#### 影响面

- 设置 → MCP：能添加服务器、能保存、能删除，**但点「连接」就报错**
- agent：工具清单里会看到 `mcp__*`（清单来自配置层），**每次调用都失败**，报的是内部错误文案
- 已立项 **T-178**（12 条通道 + 子进程连接管理）

---

### 3.6 SSH（🔴 27 条全空 —— 占缺口 61%）

**判定：🔴 不能用，但用户感知不强烈（因为入口藏得深）**

#### 事实

| 项 | 状态 |
|---|---|
| 设置页有 SSH 面板？ | ✅ 有（`SshPanel.tsx` 12 235 B，`ssh` tab 在 `SettingsPage.tsx:265`） |
| 面板长啥样？ | 终端外壳选择 + SSH 连接列表 + 新增/测试/编辑/删除按钮 |
| 后端实现？ | **三层全无**（`src/tauri` 无 ssh 模块、`src/runtime` 无 SSH 实现、`src/sidecar` 无） |
| 点了会怎样？ | 每一条都返回 `ERR channel xxx 在壳侧没有实现` |

**根因**：Electron 版的 SSH 在 `src/main/ssh/`（ssh2 库），换壳后本该由 Rust 接管，
但一直没做。worker 只存连接配置（`db/ssh-connections-*` 5 条表操作），不做实际连接。

#### 27 条清单

| 分组 | 条数 | 通道 |
|---|---:|---|
| 连接 / 分组 CRUD | 8 | `connection:create/update/delete/test`、`group:create/update/delete/list` |
| 会话 | 3 | `ssh:connect`、`disconnect`、`session:list` |
| SFTP 连接 | 2 | `ssh:fs:connect`、`fs:disconnect` |
| 远程文件操作 | 10 | `fs:list-dir`、`read-file`、`read-file-binary`、`write-file`、`write-file-binary`、`stat-path`、`delete`、`move`、`mkdir`、`glob` |
| 传输 | 4 | `fs:upload:start/cancel`、`fs:transfer:start/cancel` |
| **合计** | **27** | |

#### 但有个「看着像会崩其实是好的」的点

`ssh:fs:read-file-binary` 有 **7 个调用点**，全在文件预览器里
（`audio-viewer` / `docx-viewer` / `font-viewer` / `image-viewer` / `pdf-viewer` / `spreadsheet-viewer` / `video-viewer`）。

**但这 7 处都是 `sshConnectionId ? SSH : FS` 的三元分支** —— 本地文件走 `fs:*`，不碰 SSH。
同理 `memory-files.ts:237`、`local-target.ts:60`、`selected-file-context.ts` 都是这个模式。

⇒ **平常预览本地文件完全正常，只有真的在 SSH 项目里预览远程文件才会炸。**
这是缺口「藏在深水区」的典型：不影响日常，只影响远程工作流。

#### agent 侧也断

`AgentRuntimeSshToolExecutor.cs:157` 走 `ssh:exec` 反向请求，`:220` 走 `ssh:connection:list`。
壳侧 `ssh:exec` 虽在分母里（`bridge.rs` 有登记），但 `reverse.rs` 没有反向路由 ⇒ **agent 的 SSH 工具全废**。

已立项 **T-181**。

---

### 3.7 终端 dock（🔴 5 条）

**判定：🔴 不能用**

| 通道 | 壳侧 | worker | 说明 |
|---|:---:|:---:|---|
| `terminal:create` | ❌ | ❌ | 建会话 |
| `terminal:input` | ❌ | ❌ | 写 stdin |
| `terminal:resize` | ❌ | ❌ | 改窗口大小 |
| `terminal:get` | ❌ | ❌ | 读缓冲 |
| `terminal:kill` | ❌ | ❌ | 杀会话 |

壳侧只有事件方向的三条：`terminal:created` / `terminal:output` / `terminal:exit`（能推，但没东西可推）。

**UI 是齐的**：`BottomTerminalDock.tsx` + `LocalTerminal.tsx` + `terminal-store.ts` 都在，
会话底栏有入口。点「新建终端」→ `terminal:create` → 报错。

**agent 侧也断**：`AgentRuntimeTerminalExecutor.cs:126` 走 `terminal:start` 反向请求，壳侧没接。

⇒ 需要一个 PTY 层（Rust 侧 `portable-pty` 之类）。已立项 **T-182**。

> 附带发现：worker 里注册了 `terminal:start` / `read` / `stop`（斜杠形式扫不到，但要分清），
> 那是**给 agent 工具用的名字**，跟渲染层的 `terminal:create/input/resize/get/kill` 是两套语义，别混。

---

### 3.8 剪贴板增强（你点名要查的）

**判定：✅ 可用，13/13 全覆盖**

| 通道 | 壳侧 |
|---|:---:|
| `clipboard:get-history` / `delete` / `clear` / `toggle-pin` | ✅ |
| `clipboard:get-config` / `update-config` | ✅ |
| `clipboard:copy` / `hide` / `show` | ✅ |
| `clipboard:read-image` / `write-image` | ✅ |
| `clipboard:history-updated` / `theme-refresh`（事件） | ✅ |

Rust 侧三个模块：`clipboard.rs`（339 行）+ `clipboard_history.rs`（821 行）+ `clipboard_window.rs`（255 行）。
渲染层在 `src/renderer/src/clipboard/`。
dev 数据目录实测 `clipboard-history.json` = 22 912 字节，**有真实历史记录**。
T-174 已交付。

---

### 3.9 快捷启动（你点名要查的）

**判定：✅ 可用，21/21 全覆盖**

壳侧 `launcher/` 目录 7 个文件（`index.rs` 604 行最大）：

```
launcher:get-config / update-config      launcher:search / get-recent / launch
launcher:get-custom-apps / add-custom-app / remove-custom-app / pick-exe
launcher:hide / reset / open-hit
launcher:get-es-status / detect-everything / set-es-exe / clear-es-exe / pick-everything-exe
launcher:get-everything-status / open-everything-download / open-file-search
```

**21 / 21 全部有壳侧实现，0 缺口。** dev 数据目录里有 `launcher-config.json`（319 字节）与 `uwp-apps.json`（37 718 字节，UWP 应用索引）。
T-175 已交付。

---

### 3.10 文件搜索

**判定：✅ 可用，8/8 全覆盖**

`launcher/file_search/`（5 个文件）+ `launcher/es/`（Everything 探测与查询 7 个文件）。
实测：`file-search:count` keyword="package" → **36 020 条命中 / 224 ms**；`file-search:query` → 3 条真结果。
T-176 交付，T-184 修了 `exit 8` 重复 spawn 的坑。

---

### 3.11 其他域速查

| 域 | 条数 | 调用点 | invoke 缺口 | 判定 |
|---|---:|---:|---:|---|
| `git:*` | 36 | 27 | 0 | ✅ |
| `fs:*` | 28 | 22 | 0 | ✅ |
| `cron:*` | 20 | 8 | 0 | ✅ |
| `image:*` | 10 | 1 | 0 | ✅ |
| `shell:*` | 8 | 7 | 0 | ✅ |
| `update:*` | 9 | 9 | 0 | ⚠️ 见下方「事件不推」 |
| `browser:*` | 7 | 5 | 3 | 🔴 见 §3.12 |
| `process:*` | 4 | 4 | 3 | 🔴 后台进程面板 |
| `commands:*` | 2 | 2 | 1 | 🔴 `commands:load` |
| `agent:*` | 9 | 7 | 1 | ⚠️ `agent:session-visibility`（`send` 型） |
| `memory-organization` | 2 | 2 | 0 | ✅ |
| `settings` / `global` / `web` / `diagnostics` / `sandbox` | — | — | 0 | ✅ |
| `plugin-view:*` | 4 | — | 0 | ✅（T-179 实测推翻原判断） |

#### 一条「事件不推」，不计入 45 条

`update:show-details` 在渲染层的用法是 **`window.api.on(...)` 监听**
（`App.tsx:140`），不是 `invoke` —— 它要的是**壳侧主动 emit**，不是实现通道。

Rust 侧没有任何地方 emit 这个事件 ⇒ **点「查看更新详情」没反应**。
性质与 invoke 缺口不同（不影响功能主体，只是弹窗打不开），故单列。

#### 一条静默失败，最容易漏 —— **T-187 已修**

`plugin:session-task-complete`（`use-channel-auto-reply.ts:439`）：

```ts
try {
  await ipcClient.invoke(IPC.PLUGIN_SESSION_TASK_COMPLETE, { taskId })
} catch (err) {
  console.error('[ChannelAutoReply] Failed to acknowledge channel task:', err)   // ← 只进控制台
}
```

这是**渠道自动回复收到消息、处理完、回执给服务端**的那个收尾动作。
三层全无实现 ⇒ **队列里的 `activeChannelTasks` 永远不清空** ⇒
`dispatchNextChannelEvent` 第一行 `if (activeChannelTasks.has(queueKey)) return` 直接退出。

用户看到的现象：**第一条消息能回，之后再发就不理了**，界面上没有任何报错。

**根因（排查中最容易走错的一步）**：排队状态是 `src/host/channels/auto-reply.ts`
的模块级 Map，而那份文件是在 **sidecar 进程**里被 import 的
（`runtime.mjs:36`，因为发起回复的 `handleChannelAutoReply` 就在那里）。
⇒ 只有 sidecar 知道答案，问壳和 worker 都只会得到「没这个任务」。

**修法**（`T-187`）：sidecar 补 `plugin/session-task-complete` 方法，壳加一条转发。
`auto-reply.ts` **一行未改**（它属主仓，改了就是将来的同步冲突点）。

### 3.12 两处「协议不对等」，值得单独说

**`browser:clear-cookies` / `import-cookies` / `set-device`（3 条）**

Electron 的 `<webview>` 有 `session.clearStorageData()` / `webContents.setUserAgent()` 这类 API。
WebView2 的对应能力**存在但形态不同**（`ICoreWebView2CookieManager`、`CallDevToolsProtocolMethod` 发
`Emulation.setUserAgentOverride`），需要重写而不是照搬。**不是做不到，是没做。**

**`process:list` / `kill` / `write`（3 条）**

会话里的「后台进程」面板在调用。Electron 版由主进程管子进程句柄；Tauri 侧要对等地维护一张进程表。
用户真会点到这里，建议和 T-178 同批处理。

---

## 4. 内存专项

### 4.1 当前实测【实测】

dev 壳进程树（2026-11-09 14:5x，空载，7 进程）：

| 进程 | 工作集 | 说明 |
|---|---:|---|
| WebView2 `renderer` | 253.7 MB | React 应用一次性开销 |
| WebView2 `browser` | 150.4 MB | |
| WebView2 `gpu-process` | 118.3 MB | 不可控，WebView2 默认 |
| `wishful-work.exe`（壳） | 61.1 MB | Rust 二进制 |
| WebView2 `utility` | 46.3 MB | |
| WebView2 `utility` | 19.7 MB | |
| `crashpad-handler` | 9.7 MB | |
| **合计** | **659.2 MB** | |

Worker 侧（`mem-snapshot.mjs`）：

```
managed 10.2 MB  ·  heap 5.8 MB  ·  LOH 1.6 MB  ·  frag 3.1 MB  ·  sessions 0
```

**判定：无泄漏。** LOH 1.6 MB / 碎片 3.1 MB，对比 11-05 那次 `frag=767 MB`，已经是两个量级。

### 4.2 那条「2–4 GB 几分钟暴涨」的账

曾被当成主因的六条链，全部已修【代码 + 历史实测】：

| 环 | 问题 | 修法 | 状态 |
|---|---|---|---|
| ① | renderer 反复截图 / 读图留垃圾 | T-041 / T-042 | ✅ |
| ② | worker 组包放大 **5.13x**（图片 base64 进 UTF-16 中间串） | T-045 `WriteDataUrlUtf8` 直写 UTF-8 | ✅ → **2.59x** |
| ③ | `request_debug` 推全量 body 给 renderer | T-049 | ✅ |
| ④ | LOH 不压缩（`frag=767 MB` 空洞） | T-033 截图后 `CompactOnce` | ✅ |
| ⑤ | `SessionConversationManager` 无淘汰（static 字典只进不出） | T-040：2 小时 + 上限 8 条 + 10 分钟 Timer | ✅ |
| ⑥ | React 19 dev 的 `performance.measure` 无界累积 | T-089 | ✅ |

复测证据（T-128，40 轮真实截图往返）：JS 堆 69.0 → 68.9 MB（净 −0.1），DOM 节点恒 730。

### 4.3 已证伪的猜测（别再重复查）

| 猜测 | 实测结论 |
|---|---|
| 换 Server GC 能省内存 | **默认就是 Workstation GC**，设 `DOTNET_gcServer=0` 纹丝不动 |
| 换 AOT 能省那 212 MB | **不能**，AOT worker 的 managed 仍是 212.7 MB，一字不差 |
| 工作集（WS）能判泄漏 | **不能**，要看 private 和 managed |
| renderer 是主因 | **不是**，它能回落 |
| 「切过的会话数」驱动增长 | **不是**，是**发过消息的会话数** |
| 内置浏览器吃大头 | 只有 ~64 MB |

### 4.4 尚未验证（诚实标注）

- **长时间挂机下 LOH 是否重新堆积** —— 没跑过 12 小时以上连续观测
- **T-040 闲置淘汰真触发过没有** —— 代码在，`sessions` 全程 0，没等到真实场景

---

## 5. 风险与债务

### 5.1 稳定性：堆损坏崩溃（T-185）

`STATUS_HEAP_CORRUPTION`（`0xc0000374`），dev 启动约 80 秒后偶发，重启不复现。

已修一处确定的越界读（`GetClassNameW` 返回所需长度而非写入长度）。
**崩溃本身未复现、未定位。** 转储已配好（`HKCU\...\LocalDumps\wishful-work.exe`，
`DumpFolder = D:\claw\wishful-work\.wishful-claw\crashdumps`，`DumpCount=3`，`DumpType=2`），但目录仍空。

已排除的方向：subclass id 不冲突（我们的 `0x060_061` = 24673，wry 的 1124 / 1126）。
**二分法（临时注掉 `SetWindowSubclass` 段）未执行。**

### 5.2 大文件（AGENTS.md 硬线 500 行）

**Rust 壳超线 15 个**（`>500`）：

```
1622 bridge.rs      1325 channel.rs     1219 main.rs
1060 clipboard_history.rs  924 fs.rs    861 sidecar.rs
 813 memory.rs       806 image_generate.rs  770 launcher/index.rs
 740 reverse.rs      692 worker.rs      655 plugin_view.rs
 629 mcp.rs          586 desktop/capture.rs  525 pane.rs
```

**渲染层超线 41 个**，最重的：`chat-store/index.ts` 2 506、`openrouter.ts` 1 226、
`session-slice.ts` 1 156、`use-chat-actions.ts` 1 107、`useMessageListScroll.ts` 1 017。

**Worker 超线 17 个。**

技术债，不是缺陷。但会拖慢主仓合并。优先拆 `bridge.rs`（路由表 + 分发 + 转发三种职责混在一起）。

### 5.3 命名与结构债

| # | 问题 | 影响 |
|---|---|---|
| 1 | `src/host`（63 个 TS / 11 657 行）是 Electron 主进程遗留 | 只被 sidecar 复用，无壳入口。属于「半退场」，容易误读 |
| 2 | ~~`experiments/` 下有 `avalonia-shell` / `tauri-shell`~~ | **已清理（2026-11-17，T-363）**：源码退役删除，实测数据与结论留在 `docs/archive/main-repo/S-306-tauri-shell.md` / `plans/iter-v3-5/requirements/S-295.md` |
| 3 | `scripts/probes/ipc-main-coverage.mjs` 指向已删的 `src/main` | 跑就 ENOENT |
| 4 | `window-api.d.ts:11` 注释说「Tauri 壳下 window.electron 不存在，是潜在崩溃点」 | **过期**，实测由 shim 注入可用 |
| 5 | `docs/` 下 14 个 md 有重叠，`tauri-parity-audit.md` 数字已过时 | 见本文 §7 |

### 5.4 依赖

`package.json` 95 个 scripts / 59 deps / 9 devDeps，electron 相关仅 `@tauri-apps/cli`。
`Cargo.toml` 32 个依赖，关键是 `webview2-com 0.39.1`（直接操作 WebView2，不走 wry 默认能力）+
`tauri 2` + `arboard`（剪贴板）+ `sysinfo`（进程采集）+ `windows`（Win32）。

> T-172 记录：`electron-to-chromium` 这个传递依赖删不掉，因为在 vite/browserslist 的依赖链里，
> 跟 Electron 运行时无关，只是版本映射表。

---

## 6. 构建与交付

### 6.1 构建链（已跑通）

```
npm run build:tauri          只出 exe（不打包）
npm run build:tauri:bundle   出 NSIS 安装包
```

前置三步（`scripts/build-tauri.mjs` 注释里逐条写了为什么）：

1. **AOT 编译 worker** → `resources/worker/WishfulClaw.Worker.exe`（自包含，约 19 MB）
   漏了这步，装出来的包启动后找不到 worker，界面能开但一发消息就废。
2. **编译前端** → `src/tauri/dist-renderer`（123 文件 / 16.35 MB / 0 map）
3. **`tauri build` 必须显式带 `--features custom-protocol`**
   ⚠️ tauri-cli 2.12 不会自动传。缺了它 `tauri::is_dev()` 恒为 true，release 二进制照样去连 `127.0.0.1:5273`，白屏。
   本仓在 `main.rs:175` 有 `compile_error!` 兜底，会直接编译失败 —— 这是好事。
4. **sidecar** → `resources/sidecar/{runtime.mjs, node.exe}`
   漏了这步渠道只能配置不能启动。`node.exe` **不能省** —— 目标机器没装 node 就起不来。

### 6.2 已有产物【实测】

```
.wishful-claw/build-check/release/wishful-work.exe                  10.9 MB  2026-11-08 22:00
.wishful-claw/build-check/release/bundle/nsis/
    Wishful Work_1.0.6_x64-setup.exe                                34.6 MB  2026-11-08
resources/worker       2 文件 / 20.38 MB
resources/sidecar      2 文件 / 87.42 MB
```

⇒ **安装包能做出来，也能装上。** 但要注意它是个 11-08 的快照，之后 T-184 / T-186 等改动不在里面。

### 6.3 距离「日常自用」还差什么

你的目标是「电脑上用当前项目打包的版本」。按重要性排：

1. **装一次真机跑一周** —— 现在只有 dev 壳在跑，安装版没做过长时间挂机验证（T-185 的崩溃就是 dev 壳上撞到的）
2. **T-185 崩溃得复现定位** —— 这是唯一会「静默消失」的问题，其他都只是功能缺失
3. **渠道运行时验一次** —— 代码全在，只差跑通，投入产出比最高
4. **MCP / SSH / 终端** —— 不做也不影响日常聊天写代码，但会一直挂着「点了报错」

---

## 7. 文档地图（现有 14 份的关系）

`docs/` 下现在有 14 份 md，容易看花。实际关系是这样：

| 文档 | 定位 | 时效 |
|---|---|---|
| **`project-analysis-2026-11-09.md`** | 上一版全景分析（314 行） | ⚠️ 数字部分被本文取代 |
| **`tauri-shell-and-memory-analysis.md`** | 壳 + 内存的深度分析（361 行） | ✅ 仍有效 |
| `tauri-memory-report.md` | 内存专项全量实测（955 行） | ✅ 权威，本文只摘结论 |
| `tauri-ipc-coverage.md` | 覆盖率方法论（分母怎么算） | ✅ 权威 |
| `tauri-parity-audit.md` | T-173 功能对等审查 | ❌ **数字已过时**（写于缺口 46 条时） || `tauri-build-guide.md` | 构建步骤（216 行） | ✅ 权威 |
| `tauri-silent-failures.md` | 静默失败清单 | ✅ 仍有效 |
| `project-structure.md` / `data-storage.md` / `design-system.md` | 结构 / 数据 / 设计 | ✅ |
| `dev-workflow.md` / `iteration-naming.md` / `prompt-authoring.md` | 流程规范 | ✅ |
| `PROGRESS.md` | 进度总账（216 行） | 滚动更新 |

**建议**：`tauri-parity-audit.md` 要么更新数字，要么并入本文后归档 —— 留着两份不同的缺口数只会误导。

---

## 8. 决策建议

按「投入产出比」排序，我的建议：

| 优先级 | 事项 | 理由 | 工作量 |
|---|---|---|---|
| ~~P0~~ | ~~`plugin:session-task-complete` 1 条~~ | **✅ 已完成（T-187）**，428 测试全绿，**15:20 真机端到端验证通过** | — |
| **P0** | 渠道运行时真凭证验一次 | 链路已全通（假 id 探针），只差填一个 Telegram bot token 发条真消息 | 小 |
| ~~P0~~ | ~~T-191 sidecar 空闲回收~~ | **✅ 已完成（T-191）**，434 测试全绿；真机验证 80s 后自动回收（pid 27592 → 退出） | — |
| **P0** | T-185 崩溃复现 + 转储分析 | 唯一会静默消失的问题 | 未知 |
| **P1** | **T-190 自动更新** | **装机版硬伤**：装完永远收不到更新，只能手动重装。需先定发布源 | 中 |
| **P1** | `update:show-details`（事件不推） | 依赖 T-190，单独修没意义 | 小 |
| **P2** | T-178 MCP 运行时 | 工作量最大（要从零写 MCP client），但影响 agent 能力 | **大** |
| **P2** | T-181 SSH（27 条） | 独立子系统，等同新建 | **大** |
| **P2** | T-182 终端 dock | 要 PTY 层 | 中 |
| **P3** | T-188 `process:*` 3 条 | **双重断链**：后端无实现 + 前端 `initBackgroundProcessTracking` 零调用点 ⇒ 用户根本走不到 | 中 |
| **P3** | T-189 `commands:*` | `commands:list` 是桩；本机无命令文件 ⇒ 做了也验证不了 | 小 |
| **P3** | `browser:*` 3 条 | WebView2 有等价能力，需重写 | 中 |
| **P3** | 拆 `bridge.rs` | 技术债，为后续合并主仓铺路 | 中 |

**我的判断**：**先把「日常自用」这条路走完（P0 + P1），再动 P2 的三块大工程。**
MCP / SSH / 终端任一都是「一个新子系统」，同时开三头容易全部半成品。

---

## 9. 复现方式

```powershell
# 1. 启动 dev 壳（务必走固定入口，T-052 的消毒层挂在这里）
npm run dev:tauri

# 2. IPC 覆盖率（权威口径 365）
node scripts/probes/ipc-gap-scan.mjs
node scripts/probes/ipc-gap-scan.mjs --json

# 3. 运行时功能探测（要壳在跑，CDP 9334 通）
node scripts/probes/subsystem-parity-check.mjs
node .wishful-claw/notes/audit-probe.mjs 9334        # 本轮新建的 19 条只读探针

# 4. 内存快照
node scripts/probes/mem-snapshot.mjs 9334
node .wishful-claw/notes/dev-tree.mjs                # 本轮新建：dev 壳进程树

# 5. 三层缺口核对（本轮新建，修正了「常量定义算调用点」的统计错误）
node .wishful-claw/notes/final-gap.mjs
```

**口径提醒**（都是踩过的坑）：

- 分母用 `MESSAGEPACK_INVOKE_CHANNELS` 的 **365**，不是 `channels.ts` 的 333
- 但它**只覆盖走 MessagePack 的 invoke**，另有 41 条壳自实现通道不在分母里
- 统计调用点**必须排除** `channels.ts` / `messagepack-channel-routing.ts` 这两个定义文件
- **返回值是 `not_implemented` 或硬编码空数组的，不算覆盖**（本轮新增判据，见 §2.5）
- **调用点本身零调用方的，也不算真缺口**（如 `notifySessionVisibility`）
- 内存看 **private 和 managed**，不看工作集
- CDP 端口 **9334**（主仓 9333），dev 数据目录 `.wishful-work-dev`，正式 `.wishful-work`
- **绝不批量杀 `wishful-work` 进程** —— 曾经误杀过正在跑的壳

---

## 10. 一页总结

```
换壳完成度   ██████████ 100%   Electron 依赖 0，WebView2 接管，构建链通
聊天主链     ██████████ 100%   会话 / 记忆 / Agent 循环 / 工具全通
Skill        ██████████ 100%   11/11，41 个真 Skill 可读
插件 extension ██████████ 100%  10/10，安装/管理/资产下载全通
剪贴板       ██████████ 100%   13/13
快捷启动     ██████████ 100%   21/21
文件搜索     ██████████ 100%   8/8
渠道配置     ██████████ 100%   7/7，8 个渠道在册
渠道运行时   ████░░░░░░  35%   代码全在 sidecar 但从未真跑；回执已修（T-187）
自动更新     ░░░░░░░░░░   0%   update:* 全 not_implemented（T-190）
MCP          ░░░░░░░░░░   0%   配置能存，connect/call-tool 全断
SSH          ░░░░░░░░░░   0%   27 条全空，UI 有但点了必报错
终端 dock    ░░░░░░░░░░   0%   5 条全空，要 PTY 层
内存         ██████████ 完成   659.2 MB 稳态，无 2-4 GB 暴涨
稳定性       ███████░░░  70%   堆损坏崩溃未定位
```

**一句话**：**壳换成了，日常能用了；「往外面够」的三条腿——MCP、SSH、终端——还都断着，
外加一条装机版必需的腿：自动更新。**

**第二句（本轮最重要）**：**覆盖率 56.2% 这个数字本身偏乐观** ——
`commands:list` 返回硬编码 `[]`、`update:*` 全部 `not_implemented`，
统计上都算「已覆盖」。加了两条判据后，**43 条真缺口 + 3 条假覆盖缺口**。

---

> 本文与 `docs/project-analysis-2026-11-09.md` 的关系：那份是同日早些时候的全景版，
> 本文在其基础上做了**三层代码级核对**，修正了两处统计口径错误（常量定义算调用点、
> `plugin:sessions:*` 误报缺口），并把「渠道 / Skill / 插件安装」这三个域从「一句话结论」
> 展开成逐通道账目。数字冲突时**以本文为准**。
