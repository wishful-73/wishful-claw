# Wishful Work 全面分析

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> ⚠️ **本文部分结论已被推翻，先读 [project-analysis-2026-11-10.md](./project-analysis-2026-11-10.md)。**
>
> 2026-11-10 复核确认两处错误：
>
> 1. **「缺口 161 / 46 条有真实调用方」（§0）** —— 口径错。按渲染层实际声明 333 条重算，
>    真 invoke 缺口 72 条，其中**只有 11 条有调用方**，61 条是零调用方死名字。旧数字高估约 4 倍。
> 2. **「`ssh:*` 28 条无入口 / 没有 SSH 面板和终端面板」（§0、§4.2）** —— 事实错。
>    `SshPanel.tsx` / `SshConnectionDialog.tsx` / `AgentSshTerminal.tsx` / `BottomTerminalDock.tsx`
>    **组件全在**；SSH 通道的错误是「参数不对」（`id is required` / `Connection not found`），
>    不是「通道不存在」。SSH 真缺只有 **4 条**（3 条事件 + `ssh-window:open`）。
>
> 其余内容（架构分层、内存实测、量具、构建）仍然有效。

> 分析时间：**2026-11-09 13:10**｜分支 `dev/t3-iter-3`｜版本 `1.0.6`
> 全部数字为本机实测，标注了来源。**事实、推断、未验证**三种性质分开写，不混。
>
> 数据来源：`ipc-gap-scan.mjs`（项目权威静态扫描）、`subsystem-parity-check.mjs`（运行时探测）、
> `mem-snapshot.mjs`（CDP 内存采样）、`netstat` / `Get-CimInstance`（进程树实测）、源码逐行核对。

## 0. 结论先行

**主窗口已经能日常用了。** 聊天、会话、记忆、Skill、插件、渠道六条主链全通，
设置页、任务板、Codegraph 之外的功能区块基本可用。剩下的是**边缘功能的账**和**几条深水区的硬骨头**。

| 维度 | 现状 | 判定 |
|---|---|---|
| Electron 退场 | `package.json` 里 0 个 electron 依赖，渲染层 0 处 `import 'electron'` | ✅ 干净 |
| WebView 引擎 | WebView2（`webview2-com 0.39.1`），不是 Tauri 自带 wry 默认能力 | ✅ 按需选型 |
| IPC 覆盖率 | ~~**204 / 365 = 55.9%**，缺口 161（46 条有真实调用方）~~<br>🔁 **11-10 实测更正**：333 声明 / 193 响应 = 58.0%，真缺口 72 条，**11 条有调用方** | 🟡 见勘误 |
| 六大主链 | 全通（Skills 41 个、插件 1 个、渠道 8 个，实测有返回） | ✅ 可用 |
| 内存 | 空载全树 8 进程 **619.8 MB**（Private 379.5）；无 2–4 GB 暴涨（已治愈） | ✅ 无泄漏 |
| 三个辅助子系统 | 剪贴板 ✅ / 快捷启动 ✅ / 文件搜索 ✅（本迭代刚补齐） | ✅ 已迁 |
| 真正硬缺口 | ~~`ssh:*` 28 条（无入口）、`terminal:*` 5 条、`mcp:*` 4 条~~<br>🔁 **11-10 实测更正**：SSH 只缺 **4 条**；真硬缺口是 `commands:load`（P0）、`process:*` 4 条（P0/P1）、SSH 文件树写 5 条（P1） | 🔴 见勘误 |

**一句话**：换壳这件事已经成了，剩下的是把主仓的能力一条条接完。

## 1. 项目定位

本仓 `D:\claw\wishful-work` 是主仓 `wishful-73/wishful-claw` 的**实验分支**，目的只有两个：

1. **跑通 Tauri（Rust）壳**，替换掉 Electron 那层；
2. **解决内存问题**。

与主仓的关系：

| 项 | 主仓 | 本仓 |
|---|---|---|
| Electron 壳 | 在用 | **已完全移除** |
| 壳实现 | `src/main`（TypeScript） | `src/tauri`（Rust） |
| 产品名 | Wishful Claw | **Wishful Work** |
| 数据目录 | `~/.wishful-claw` | `~/.wishful-work`（dev 是 `~/.wishful-work-dev`） |
| 需求前缀 | `S-` | **`T-`**（三位补零） |
| 分支 | `dev/*` | `dev/t3-iter-N` |

改动默认是实验性质，**不自动往主仓搬**。

## 2. 技术架构

### 2.1 四层结构

```
┌─ Rust 壳（src/tauri）─────────────────────────────────┐
│  wishful-work.exe  64 个 .rs，27 537 行                │
│  ├ 窗口 / 托盘 / 单实例 / 快捷键                       │
│  ├ WebView2 宿主 + api-shim.js 注入 window.api         │
│  ├ IPC 路由：bridge.rs 的 THIN_FORWARDERS（62 条）      │
│  └ 反向请求：worker 请壳干活（reverse.rs）              │
└───────────────┬───────────────────────┬───────────────┘
                │ 命名管道（MessagePack） │ stdio（MessagePack 帧）
┌───────────────▼──────────┐  ┌──────────▼──────────────┐
│ .NET 11 Worker           │  │ Node sidecar            │
│ 78 090 行 C#              │  │ 1 509 行                │
│ 7 个项目                  │  │ 渠道长连接 + 自动回复    │
│ DB / Agent 循环 / 工具     │  │ WebSocket / 扫码绑定     │
└──────────────────────────┘  └─────────────────────────┘
                ▲
┌───────────────┴──────────────────────────────────────┐
│ React 19 渲染层（src/renderer）157 778 行 TS/TSX      │
│ 804 个文件，全量复用主仓，没为换壳改过业务逻辑           │
└──────────────────────────────────────────────────────┘
```

### 2.2 为什么分成三个后端进程

| 进程 | 职责 | 为什么不能合 |
|---|---|---|
| **Rust 壳** | OS 集成（窗口/托盘/剪贴板/截图/文件系统/WebView2 宿主） | 要和 OS 深度交互，Rust 的 Win32 绑定最直接 |
| **.NET Worker** | 数据与 Agent 运行时（SQLite、模型调用、工具执行） | 已经是独立 AOT 进程，跨进程调用链早就存在，不是这次拆的 |
| **Node sidecar** | 渠道长连接 | 渠道层是 TypeScript，且必须常驻 WebSocket；**懒启动** —— 只在真正要发消息时才 fork |

**sidecar 懒启动是个关键设计**：`plugin:status` 打开设置页就调，但**不会**替 sidecar 拉起进程，
否则「看一眼就常驻一个 Node 进程」。目前 sidecar 未运行时渠道状态如实回 `"stopped"`。

### 2.3 Electron 退场干净程度（实测）

```
package.json 依赖树里 electron|electron-builder|electron-vite|electron-to-chromium ：0 个
src/renderer/ 与 src/shared/ 里 import 'electron'                          ：0 处
```

`window.electron` 仍然存在，但**是 shim 注入的**（`api-shim.js:551`），运行时实测：

```json
{"hasElectron":"object","keys":["ipcRenderer","process"],"hasIpcRenderer":true,"platform":"win32"}
```

所以渲染层 7 处 `window.electron.*` 调用**不会崩**。
⚠️ `window-api.d.ts:11` 那句「Tauri 壳下该对象不存在，是潜在崩溃点」是**过期注释**，该改。

### 2.4 关键设计：壳只做转发

Rust 壳的一条硬规矩 —— **不解释业务语义**。三个例子：

| 通道 | 壳做什么 | 壳不做什么 |
|---|---|---|
| `plugin:exec` | 校验参数齐 → 拉起 sidecar → 原样带回 | 不解析 `action` 是什么 |
| `plugin:feishu:*` | 按前缀转发 | 不实现飞书 API |
| `plugin-asset:*` | 7 条全部透传给 worker | 不管下载怎么实现 |

好处是主仓往 `plugin:feishu:` 下加第 15 个工具时，壳侧**不用改代码**，
sidecar 的 `CHANNEL_SPECIFIC_METHODS` 补一个字符串就行。

## 3. 规模实测

| 层 | 文件 | 行数 | 备注 |
|---|---:|---:|---|
| Rust 壳 | 64 个 `.rs` | **27 537** | `bridge.rs` 1622 行 / 81.9 KB 最大 |
| 渲染层 | 804 个 TS/TSX | **157 778** | `components` 84 039 最大，`lib` 35 921，`stores` 32 438 |
| .NET Worker | 416 个 `.cs` | **78 090** | **7 个项目** |
| Node sidecar | 6 个文件 | **1 509** | `runtime.mjs` 加少量辅助 |
| 主进程 TS（Electron 遗留） | 63 个 `.ts` | **11 644** | `src/host`，只被 sidecar 复用，**不再有壳入口** |
| shared | 22 个 TS | **3 526** | 前后端共用的类型与常量 |
| 测试 | 117 个一级目录 | — | `npm test` 120 项 |

> 口径说明：以上全部排除 `target/node_modules/dist/bin/obj`。
> `src/tauri/src` 外的 1 个 `.rs` 是集成测试，合计 27 541 行。

**Rust 壳超 500 行的文件 16 个**（AGENTS.md 的硬线是 500）：

```
1622  bridge.rs        1228  channel.rs       1219  main.rs
1060  clipboard_history.rs   924  fs.rs        861  sidecar.rs
 813  memory.rs         806  image_generate.rs   770  launcher/index.rs
 740  reverse.rs        692  worker.rs        655  plugin_view.rs
 629  mcp.rs            586  desktop/capture.rs  525  pane.rs
 524  git.rs
```

这 16 个是**技术债，不是缺陷** —— 但它们会拖慢后续合并主仓改动时的冲突处理。
优先拆 `bridge.rs`（1622 行 / 81.9 KB，路由表 + 分发 + 转发三种职责混在一起）。

## 4. Tauri 壳迁移完成度

### 4.1 口径（重要，别再用错）

**权威分母是 `messagepack-channel-routing.ts` 的 `MESSAGEPACK_INVOKE_CHANNELS`**：

```
365 条 = 357 条字面量 + 8 条 HOOK_IPC_CHANNELS 展开
```

不是 `channels.ts` 的 338 —— 那个漏了一批。
（`ipc-gap-scan.mjs:4` 把这条写成硬判据，扫的时候配平方括号、跳过字符串与注释。）

### 4.2 实测数字

`node scripts/probes/ipc-gap-scan.mjs` 输出：

```
权威分母 365
壳侧已覆盖 204  (55.9%)
缺口 161  其中被真实调用 46、零调用方 115
```

**161 条缺口的构成**：

| 类别 | 条数 | 说明 |
|---|---:|---|
| 零调用方 | 115 | 渲染层根本没人调，补了也没人用。**先别动** |
| 主仓有痕迹、该搬 | 2 | `plugin:session-task-complete`、`plugin:weixin:login-wait` |
| 两边都没有 | 44 | 渲染层单方面在调，主仓 `src/main` / `src/runtime` 也没实现 |

**44 条「两边都没有」里，按调用点数量排**：

| 通道 | 调用点 | 位置 |
|---|---:|---|
| `ssh:fs:read-file-binary` | 7 | 音频预览器 |
| `ssh:fs:list-dir` | 5 | 协作文件树 |
| `ssh:fs:read-file` | 4 | 文件监听 |
| `ssh:fs:stat-path` / `ssh:fs:write-file` | 3 + 3 | 文件树操作 |
| `process:kill` / `ssh:connection:list` | 2 + 2 | 后台进程、项目归档 |
| `terminal:input` / `terminal:resize` | 2 + 2 | 本地终端 |
| 其余 14 条 | 各 1 | mcp / browser / commands / ssh 零散 |

⇒ ~~**这 44 条里 33 条是 `ssh:*`(28) + `terminal:*`(5)**，都因为本仓没有 SSH 面板和终端面板入口。~~
~~主窗口里点不到，所以它们不会主动报错，只在用户真去开 SSH / 终端时才炸。~~

> ⚠️ **11-10 勘误：上面这段判断是错的。**
>
> - **面板存在**：`components/settings/SshPanel.tsx`、`SshConnectionDialog.tsx`、
>   `components/terminal/AgentSshTerminal.tsx`、`BottomTerminalDock.tsx`、`LocalTerminal.tsx`，
>   另有 `stores/ssh-store.ts`。主窗口里**点得到**。
> - **SSH 的真实错误是参数问题，不是缺通道**：`ssh:connection:update` 回 `id is required`、
>   `ssh:fs:mkdir` 回 `Connection not found` —— 通道在、校验对，只是没给真连接。
> - **SSH 真缺只有 4 条**：`ssh:connection:get-secrets`、`ssh:exec-output`、
>   `ssh:fs:upload:events`、`ssh:fs:transfer:events`（前 3 条 sidecar 未实现方法 / 事件类），
>   加 `ssh-window:open`（壳侧无实现）。
> - **误判根因**：探针用了斜杠式 `ssh/connection/list` 而非冒号式 `ssh:connection:list`，
>   把「方法名写错」当成了「功能缺失」。

### 4.3 覆盖率不是越高越好

`115 条零调用方` 占了缺口的 71%。**补它们等于给空气写代码**。
正确做法是等主仓那边先做出功能，再一起搬。

### 4.4 分母本身的盲区（重要修正）

`ipc-gap-scan.mjs` 的分母来自 `MESSAGEPACK_INVOKE_CHANNELS`（358 条字面量 + 7 = 365）。
**但 `codegraph:*` 三条根本不在这张表里** —— 它们走普通 `ipcRenderer.invoke`
（`ipc-client.ts:40` 的 else 分支），不经 MessagePack 路由。实测确认：

```
MESSAGEPACK_INVOKE_CHANNELS 里搜 codegraph  →  0 条命中
渲染层却在调 codegraph:asset-status / download-assets / remove-assets  →  3 条
```

⇒ **365 这个分母只覆盖「走 MessagePack 的 invoke」，漏了直接 invoke 的那批。**
204/365 = 55.9% 算得没错，但它衡量的是**子集**，真实缺口 ≥ 161。

好消息：扫描器有 `outOfList` / `outUnhandled` 两个字段专门管这类漏网，
本轮实测 `outUnhandled = 0`。所以**目前 Codegraph 这三条是已知的唯一盲区**，
不是普遍现象。

这条修正的价值：别把 55.9% 理解成「还剩 44% 没做」，准确说法是
「**MessagePack 子集内还剩 44%，另有极少数直连通道未计入分母**」。

## 5. 功能对等：能用的与不能用的

### 5.1 六大主链 —— 全通（运行时实测）

`node scripts/probes/subsystem-parity-check.mjs`（2026-11-09 12:57，dev 壳 PID 35160）：

```
── skills ──────────────────────────────────────
· skills:list        数组 41        [技能列表]
· skills:read        对象 {content}  [读 create-extension]
· skills:list-files  对象 {files}    [列文件]
· skills:load        对象 {content,workingDirectory}

── extension（插件安装/管理）─────────────────────
· extension:list            数组 1      [已装插件]
· extension:aggregate-info  对象 {declared,synced}

── plugin（渠道）────────────────────────────────
· plugin:list            数组 8      [渠道插件列表]
· plugin:list-providers  数组 8      [provider 清单]
· plugin:status          字符串 stopped
· plugin:sessions:list-all  数组 0
· plugin-asset:catalog   数组 2      [素材目录]

── plugin-view ──────────────────────────────────
· plugin-view:list       数组 0

== 汇总 ==
探测 15 条，异常 3 条
```

3 条「异常」全部是**探针给了无效路径后，链路正确报错**，不是缺陷：

- `skills:add-from-folder` → `No SKILL.md found`（传的是空目录）
- `extension:storage-get` → `IO_FileNotFound`（存储文件还没建）
- `extension:install-from-folder` → `Source folder not found`（传的 `Z:\__nonexistent__`）

### 5.2 三个辅助子系统 —— 已迁（本迭代刚补完）

| 子系统 | Rust 侧 | 渲染层 | 状态 |
|---|---|---|---|
| **剪贴板增强** | `clipboard.rs` + `clipboard_history.rs` + `clipboard_window.rs` | `src/clipboard/` | ✅ T-174 交付，实测 23 条历史 |
| **快捷启动** | `launcher/`（config / index / window） | `src/launcher/` | ✅ T-175 交付，14/21 通道 |
| **文件搜索** | `launcher/file_search/`（含 `es/` 探测与查询） | `src/file-search/` | ✅ T-176 交付，实测 36 020 条命中 |

**文件搜索实测**（Everything 1.4.1.1032）：

```
file-search:count  keyword="package"  → total: 36020  (224 ms)
file-search:query                     → 3 条真实命中 (234 ms)
file-search:icons  notepad.exe        → PNG data URL
launcher:open-file-search             → 窗口标题「文件搜索」，input.value 正确回填
```

⚠️ 一个真坑：Everything **建索引期间同样回 `exit 8`**，
无条件 spawn 会拉起第二个实例。T-184 已修（先判进程再 spawn，递增重试 800/2000/5000 ms）。

### 5.3 真缺口 —— 46 条有调用方的，按能不能补分类

> 46 条 = 主仓有痕迹 2 条 + 主仓也缺 44 条（见 §4.2）。下表按前缀拆这 46 条。

| 类别 | 条数 | 族 | 判定 |
|---|---:|---|---|
| **该搬（主仓已有）** | **2** | `plugin:session-task-complete`、`plugin:weixin:login-wait` | 主仓实现齐全，只差 sidecar 注册。**最便宜** |
| **本仓无入口** | **28** | `ssh:*` | 本仓没有 SSH 面板，补了也没地方用。占 61% |
| **独立大工程** | **5** | `terminal:*` | 要引 `portable-pty` 重写 PTY 会话层 |
| **要建新链路** | **4** | `mcp:*` 运行时 | 见下方专项，**最容易被撞上** |
| **协议不对等** | **3** | `browser:clear-cookies/import-cookies/set-device` | WebView2 的 `<webview>` 不支持 |
| **小补** | **4** | `process:*` 3、`commands:*` 1 | 工作量小，可随手补 |

> `process:*` 实测同样报错：`process:list` / `process:kill` / `process:write`
> 三条都没有壳侧路由（`agent-store/slices/background-process-slice.ts` 在调）。
> 相关入口是会话的「后台进程」面板，属于用户真会点到的位置，**建议排进 T-178 同一批**。

#### MCP 是唯一「看着能用其实不能用」的地方 🔴

这是当前**最容易被用户撞上**的缺口。

- `mcp.rs` 实现了 `add / list / remove / update`（**配置层**，能加服务器）
- `connect / disconnect / server-info / all-servers-info`（**运行时层**）没有

后果比「设置页连不上」严重一层：`AgentRuntimeMcpExecutor.cs` 明写 worker
**不自己连 MCP server**，而是通过 reverse-request 让壳去执行 `mcp:call-tool`。

⇒ **agent 的 `mcp__*` 工具会照常出现在工具清单里，然后每次调用都失败**，
报的还是「壳侧未实现」这种用户看不懂的内部错误。

**CDP 实测坐实**（2026-11-09 13:2x）：

```
mcp:list              => OK   []            ← 配置层活着
mcp:connect           => ERR 在壳侧没有实现（兜底猜成 mcp/connect，worker 不认识）
mcp:disconnect        => ERR 同上
mcp:server-info       => ERR 同上
mcp:all-servers-info  => ERR 同上
mcp:call-tool         => ERR 同上          ← 这条才是要命的
```

注意 `mcp:list` 返回 `[]`：**配置层正常、运行时层全断**。`mcp:list-tools` 等
其余 11 条虽在分母里但不在缺口内（渲染层调用点集中在 `mcp-store.ts` 的四条）。

已立项 **T-178**。

#### 微信登录 —— 判据确认：确实做不到，不是没接线

登记时猜「大概率只是补路由」，**实测推翻了**：

```bash
# ① 拿二维码
GET https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3
→ {"qrcode":"aae3b6d1...","qrcode_img_content":"https://liteapp.weixin.qq.com/q/7GiQu1?..."}

# ② 打开那个地址
→ content-type: text/html，1354 字节
   <script type="module" src="//res.wxqcloud.qq.com.cn/.../qrcode-C4MN5rNa.js"></script>
```

**二维码是 JS 在浏览器里画出来的**，纯 Node 环境拿不到。
Electron 版靠 `qr-page-capture.ts` 开一个 `BrowserWindow` 截图 —— 那是 Chromium 能力。

⇒ `plugin:weixin:login-start` 需要壳侧配合：开一个隐藏 WebView2 加载页面、截 QR 元素。
**这是 T-160 里「sidecar 没有 capturePage 等价物」那条挂账的真身**，不是路由遗漏。

### 5.4 Codegraph —— 三条通道实测全报错，但工作量不大

**CDP 实测**（2026-11-09 13:2x，dev 壳 PID 35160）：

```
codegraph:asset-status   => ERR 在壳侧没有实现（兜底猜成 codegraph/asset-status，worker 不认识）
codegraph:download-assets=> ERR 同上
codegraph:remove-assets  => ERR 同上
plugin-asset:catalog     => OK  数组 2（含 codegraph/win-x64.zip，10 133 006 字节）
plugin-asset:status-of   => OK  [{id:"codegraph/win-x64.zip", state:"absent", size:10133006}]
```

**四条事实**：

| 事实 | 依据 |
|---|---|
| 下载能力**已经有了** | `PluginAssetManager.cs` 目录表里有 `codegraph/win-x64.zip`（10.1 MB + SHA256 + GitHub Release URL） |
| 通用下载通道**已经通了** | `plugin-asset:*` 7 条全在 `THIN_FORWARDERS`，实测 `catalog` / `status-of` 有真实返回 |
| 渲染层**两条都调** | `codegraph-asset-section.tsx:111` 调 `CODEGRAPH_DOWNLOAD_ASSETS`，`:135` 调 `CODEGRAPH_REMOVE_ASSETS`；字节进度则订阅通用 `plugin-asset:progress`（`:74`） |
| 壳侧**一条没登记** | `src/tauri` 全仓搜不到 `codegraph:asset-status` 等三条，只有 `events.rs:42-43` 登记了两条进度**事件** |

⇒ 工作量是「**补 3 条路由**」：状态查询 + 下载 + 移除。底层 worker 能力已在，
只是渲染层走的是专用通道名，壳没登记，落进兜底猜名分支（`codegraph/asset-status`）失败。

⚠️ **这条同时暴露了覆盖率口径的盲区** —— 见 §4.4。

## 6. 内存专项

### 6.1 现状实测（2026-11-09 12:56，dev 壳 PID 35160，空载）

| 进程 | WS | Private | 说明 |
|---|---:|---:|---|
| WebView2 `renderer` | 191.1 MB | 146.7 MB | 完整 React 应用一次性开销 |
| WebView2 `browser` | 142.6 MB | 53.6 MB | |
| WebView2 `gpu-process` | 102.4 MB | 107.3 MB | 不可控，WebView2 默认 |
| worker（C#） | 67.0 MB | 29.7 MB | `managed 8.5 MB`，`loh 0.0 / frag 0.0 / sessions 0` |
| `wishful-work.exe`（Rust 壳） | **48.1 MB** | 16.9 MB | |
| WebView2 `utility` | 39.6 MB | 14.1 MB | |
| WebView2 `utility` | 19.5 MB | 8.8 MB | |
| WebView2 `crashpad` | 9.6 MB | 2.5 MB | |
| **合计（8 进程）** | **619.8 MB** | **379.5 MB** | |

对比历史基线（前几轮实测的 2.4 GB → 831 MB 优化路径），**这已经是收敛后的稳态**。

### 6.2 那条「2–4 GB 几分钟暴涨」已经治好

曾经的真凶链，全在 `docs/tauri-memory-report.md`：

| 环 | 问题 | 修法 | 状态 |
|---|---|---|---|
| ① renderer 截图/读图反复分配 | 每次往返都留垃圾 | T-041 / T-042 | ✅ 已修 |
| ② worker 组包放大 **5.13x** | 图片 base64 进 UTF-16 中间串 | T-045：`WriteDataUrlUtf8` 直写 UTF-8 | ✅ 降到 **2.59x** |
| ③ `request_debug` 推全量 body | 大 payload 灌进 renderer | T-049 | ✅ 已修 |
| ④ LOH 不压缩 | `frag=767 MB` 的空洞 | T-033：截图后 `CompactOnce` | ✅ 已修 |
| ⑤ `SessionConversationManager` 无淘汰 | static 字典只进不出 | T-040：2 小时 + 上限 8 条 | ✅ 已修 |
| ⑥ React 19 dev 的 `performance.measure` 无界累积 | 50 万条累计 418 MB | T-089 | ✅ 已修 |

**复测证据**（T-128，40 轮真实截图往返）：

```
JS 堆 69.0 → 68.9 MB（净 −0.1）  DOM 节点恒 730
LOH 1.8 MB / frag 3.9 MB   对比 11-05 那天的 frag=406.7 MB
```

### 6.3 已证伪的猜测（别再重复查）

| 猜测 | 实测 |
|---|---|
| 换 Server GC 能省内存 | **默认就是 Workstation GC**。设 `DOTNET_gcServer=0` 纹丝不动 |
| 换 AOT 能省那 212 MB | **不能**。AOT worker 的 `managed` 仍是 212.7 MB，一字不差；只省 23 MB 工作集 |
| 工作集（WS）能判泄漏 | **不能**。要看 private 和 managed。本轮就是靠 `private > WS` 的倒挂才挖出 worker |
| renderer 是主因 | **不是**。它能回落 ⇒ 峰值不是泄漏 |
| 「切过的会话数」驱动增长 | **不是**。是**发过消息的会话数** |

### 6.4 尚未验证的部分（诚实标注）

- **长时间挂机下 LOH 是否重新堆积** —— 没跑过 12 小时以上的连续观测。
- **T-040 闲置淘汰有没有真触发过** —— 代码在（2 小时 + 上限 8 条 + 10 分钟 Timer），
  但没等到真实场景触发，`sessions` 全程是 0。

## 7. 已知风险

| # | 风险 | 影响 | 现状 |
|---|---|---|---|
| 1 | **堆损坏崩溃 `0xc0000374`** | 壳静默消失 | 🔧 T-185 部分修复。已修一个真越界读（`GetClassNameW` 返回所需长度而非写入长度），但**崩溃本身未复现未定位**。转储已配好 |
| 2 | **`window.electron` 的过期注释** | 误导后续排查 | 📝 注释说「Tauri 壳下不存在，潜在崩溃点」，实测可用。该改 |
| 3 | **16 个 Rust 文件超 500 行** | 与主仓合并时冲突面大 | 📝 技术债，优先拆 `bridge.rs` |
| 4 | **`ipc-main-coverage.mjs` 已失效** | 指向已删除的 `src/main`，跑就报 ENOENT | 📝 该删或改指向 `src/tauri` |
| 5 | **115 条零调用方缺口** | 数字看着吓人，实际是空账 | 📝 别急着补 |
| 6 | **sidecar 只有 6 个文件 1 509 行** | 渠道层全在 `src/host` 被 esbuild 打进来 | ✅ 设计如此，不是缺 |
| 7 | **`package.json` 版本 `1.0.6` 与 `tauri.conf.json` `1.0.6` 一致** | — | ✅ 已对齐（此前不一致过） |

## 8. 待办清单

### 优先级 1 —— 用户能直接看见

| 需求 | 内容 | 工作量 |
|---|---|---|
| **T-178** | `mcp:*` 运行时 4 条（`connect`/`disconnect`/`server-info`/`all-servers-info`）。**agent 的 MCP 工具现在全是坏的** | 中 |
| **T-183 ①** | `codegraph:asset-status` + 2 条按钮通道。设置页区块现在首屏报错 | 小 |
| **T-185** | 堆损坏崩溃，等复现拿转储 | 未知 |

### 优先级 2 —— 功能补全

| 需求 | 内容 |
|---|---|
| **T-182** | 会话底栏 terminal dock：`terminal:*` 5 条 + PTY 层 |
| **T-183 ②** | 微信扫码登录：需要壳侧隐藏 WebView2 + 截 QR 元素 |
| **T-180** | 零调用方导出函数清理（纯账目） |

> ~~T-179 `plugin-view:*` 补齐~~ —— **实测推翻，不需要做**。
> CDP 实测：`list` → `[]`、`status` → `null`、`close` → `{success:true}`，
> 加上 `open` 共 4 条全部正常，`plugin_view.rs` 里也都登记了。原登记单判断有误。

### 优先级 3 —— 技术债

- 拆 `bridge.rs`（1622 行 / 81.9 KB，三种职责混在一起）
- 删/修 `ipc-main-coverage.mjs`
- 改 `window-api.d.ts` 的过期注释
- 补 44 条「两边都没有」的通道 —— **但要等主仓先做**

## 9. 复现命令

```powershell
# 启动 dev 壳（务必走固定入口，T-052 的消毒层挂在这里）
npm run dev:tauri -- --no-build

# IPC 覆盖率（权威口径）
node scripts/probes/ipc-gap-scan.mjs
node scripts/probes/ipc-gap-scan.mjs --json     # 结构化输出

# 运行时功能探测（要壳在跑，CDP 9334 通）
node scripts/probes/subsystem-parity-check.mjs

# 内存快照
node scripts/probes/mem-snapshot.mjs 9334

# 进程树与内存（PowerShell）
Get-Process wishful-work | Select-Object Id,@{n='WS_MB';e={[math]::Round($_.WorkingSet64/1MB,1)}}
```

**口径提醒**（都是踩过的坑）：

- 分母用 `MESSAGEPACK_INVOKE_CHANNELS` 的 **365**，不是 `channels.ts` 的 338。
  但它**只覆盖走 MessagePack 的 invoke**，直连 `ipcRenderer.invoke` 的通道（如 `codegraph:*`）
  不在分母里 —— 见 §4.4。
- 内存看 **private 和 managed**，不看工作集。
- CDP 端口 `9334`，与主仓的 `9333` 分开。
- dev 数据目录 `.wishful-work-dev`，正式 `.wishful-work`。**别用正式库跑测试。**

## 10. 一页总结

```
换壳       ██████████ 100%   Electron 依赖 0，WebView2 接管
主窗口     ██████████ 100%   六条主链全通，日常能用
辅助窗口   ██████████ 100%   剪贴板 / 快捷启动 / 文件搜索 刚补齐
IPC 覆盖   █████░░░░░  56%   204/365；其中 115 条是空账
MCP        ░░░░░░░░░░   0%   配置能存，连不上 —— 最痛
终端       ░░░░░░░░░░   0%   要重写 PTY 层
内存       ██████████ 完成   619.8 MB 稳态，无 2-4G 暴涨
稳定性     ███████░░░  70%   堆损坏崩溃未定位
```

**下一步该干的**：T-178（MCP 运行时）→ T-183 ①（Codegraph 状态）→ T-185（崩溃复现）。

---

> 本文与下列文档的关系：
> - `docs/tauri-memory-report.md` —— 内存专项的全量实测细节（1076 行，本文只摘结论）
> - `docs/tauri-parity-audit.md` —— 功能对等审查（T-173，写于缺口还是 46 条时，**数字已过时**）
> - `docs/tauri-ipc-coverage.md` —— 覆盖率方法论
> - `docs/tauri-silent-failures.md` —— 静默失败清单
> - `docs/plans/t3-iter-3/` —— 当前迭代的需求单与 changelog
>
> 本文的价值是**把这些散落的结论合成一份、并把过时的数字订正到 2026-11-09 13:00**。
