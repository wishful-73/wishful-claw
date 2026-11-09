# 项目全面分析（2026-11-08）

> **T-168 后记**：本文正文写于 2026-11-08 白天，当时本仓数据目录还叫 `.wishful-claw-tauri` / `.wishful-claw-tauri-dev`。
> 当晚已改名 `~/.wishful-work`（封装版）/ `~/.wishful-work-dev`（dev），正文保留原样。

> **实测时间**：2026-11-08 10:15 ~ 11:20，工作树 `D:\claw\wishful-work`，
> 分支 `dev/t3-iter-1`，HEAD `dcb57b0`，**工作树干净**。
>
> **本文定位**：回答「这仓现在是什么状态、缺什么、接下来该动哪」。
> 上一份全景是 [`project-overview-2026-11-07.md`](./project-overview-2026-11-07.md)，
> 本文在它基础上**只写变化和新增结论**，不重复它已经说清的部分。
>
> **数字口径**：所有数字都是本次当场跑出来的，不抄旧文档。
> 行数/文件数是快照值，改代码就会变；IPC 覆盖率、进程树、内存值都是实测。

| 文档 | 定位 | 时点 |
|---|---|---|
| [`project-analysis.md`](../main-repo/project-analysis.md) | 架构通识 + 风险清单 R1~R10 | 11-04 |
| [`project-analysis-2026-11-05.md`](./project-analysis-2026-11-05.md) | 内存真凶定位（Worker 组包放大） | 11-05 |
| [`project-baseline-2026-11-06.md`](./project-baseline-2026-11-06.md) | 全貌收口 | 11-06 |
| [`project-overview-2026-11-07.md`](./project-overview-2026-11-07.md) | 上一份全景（IPC / 内存 / 工程债） | 11-07 |
| [`tauri-ipc-coverage.md`](../../tauri-ipc-coverage.md) | IPC 逐通道覆盖（数字以它为准） | 11-07 |
| [`tauri-memory-report.md`](../../tauri-memory-report.md) | 内存实测原始数据 | 11-07 |
| [`upstream-bugs-2026-11-06.md`](../main-repo/upstream-bugs-2026-11-06.md) | 主仓缺陷同步台账 | 11-06 |
| [`plans/t3-iter-1/`](../../plans/t3-iter-1) | 当前迭代的需求 / 计划 / 变更日志 | 11-05 ~ 11-08 |
| **本文** | **当前状态 + 距「可日常使用」还差什么** | 11-08 |

---

## 0. 一句话结论

**Rust 壳的主链路已经跑通，内存放大链路已修并复测，剩下的最大缺口不是内存、
也不是 IPC 条数，而是「渠道运行时整条缺失」—— 飞书/微信从登录到发回复在壳里一环都没有，
而这是兄弟的日常主力用法。这条不解决，打包版装上去只能看不能用。**

六个硬数字（2026-11-08 实测）：

| 指标 | 实测值 | 怎么得的 |
|---|---|---|
| IPC 覆盖率 | **153 / 365 = 41.9%** | `node scripts/probes/ipc-gap-scan.mjs` |
| 其中真有调用方的缺口 | **68 条**（另 144 条零调用方） | 同上 |
| dev 壳进程树 | **8 进程 / WS 638.9 MB / private 375.3 MB** | `scripts/probes/proc-tree.ps1` |
| worker managed 堆（空载） | **8.4 MB**（sessionCount 0） | `node scripts/probes/mem-snapshot.mjs 9334` |
| 需求登记 | **T-001 ~ T-150**，本仓 22 份需求文档 | `docs/plans/t3-iter-1/requirements/` |
| 超 500 行文件 | **58 个**，其中 **13 个无豁免标记** | 扫 `src/`（排除 target/bin/obj） |

---

## 1. 项目是什么

### 1.1 形态

桌面 AI Agent 应用，**同一份 React 前端，两套宿主**：

```
src/renderer/           React 前端（1015 文件 / 177,653 行 TS/TSX）
├─ Electron 壳          src/main/        主仓正式形态，完整可用
└─ Rust/Tauri 壳        src/tauri/       本仓主线，跑通中（52 文件 / 47,405 行 Rust）
         │
         └─ C# Worker   src/runtime/     业务后端（479 文件 / 68,785 行 C#）
```

**关键设计：业务逻辑全在 C# Worker**，两个壳都只是「宿主 + IPC 桥」。
所以换壳不用改业务，这也是本仓敢拿 Rust 重写宿主的前提。

### 1.2 三套代码的分工边界

| 层 | 语言 | 职责 | 不该干什么 |
|---|---|---|---|
| renderer | TypeScript | UI、状态、消息渲染 | 不直接碰数据库/文件系统 |
| 壳（Electron / Rust） | TS / Rust | 窗口、托盘、系统集成、IPC 桥、**渠道运行时** | 不实现业务规则 |
| worker | C# | Agent 循环、数据库、工具执行、压缩 | 不碰 UI，不维持渠道长连接 |

**这条边界是理解本项目所有缺口的关键。** 渠道运行时从来就在壳层（Node），
不在 worker —— 所以 Rust 壳重写时它不是「补几个通道」，而是「整块搬一个 Node 运行时」（见 §4）。

---

## 2. Tauri 壳进度（本仓主线）

### 2.1 已跑通的

| 能力 | 状态 | 证据 |
|---|---|---|
| 壳启动 + worker 拉起 | ✅ | `npm run dev:tauri`，端口 5273 / CDP 9334 |
| 数据目录隔离 | ✅ | T-052 三层防护，落 `~/.wishful-claw-tauri-dev` |
| 窗口 / 托盘 / 单实例 | ✅ | 点关闭进托盘，托盘才真退 |
| MessagePack / JSON 双线格式 | ✅ | `bridge.rs` 按 `:msgpack` 后缀分流 |
| `db:*`（140 方法） | ✅ | 走 `THIN_FORWARDERS` 直通 worker |
| `fs:*` / `shell:*` / `git:*` | ✅ | Rust 侧原生实现 |
| 内置浏览器 / 插件视图子 WebView | ✅ | `pane.rs` / `plugin_view.rs` |
| 内存采样面板 | ✅ | `memory.rs`，5 秒采 5 分钟落盘 |

### 2.2 IPC 缺口现状

```
node scripts/probes/ipc-gap-scan.mjs

权威分母 365（messagepack-channel-routing.ts）
壳侧已覆盖 153  (41.9%)
缺口 212  其中被真实调用 68、零调用方 144
```

**144 条零调用方的不值得做**（`commands:*`、`process:*` 这类死通道）。
真正要看的只有 68 条 —— 而其中**大部分集中在 4 个没做的辅助窗口**：
`launcher:*` / `file-search:*` / `clipboard:*` / `main-window:*`（分母外 41 条里 36 条未处理）。

### 2.3 缺口不会静默失败（这条很重要）

早期版本里，兜底猜错会返回一个 `{error: "..."}` 对象，渲染层 `catch` 不触发、`ok` 也不是 false ——
表现是「点了没反应、日志也没有」。现在 `bridge.rs:458` 已收紧成显式 `Err`：

```
plugin:exec                  → THROW  channel `plugin:exec` 在壳侧没有实现
                                      （兜底猜成 `plugin/exec`，worker 不认识）
channel/config-list          → OK     返回真实配置数组
```

**判据**：只看 worker 回的 `Unsupported method` 前缀，业务错误原样透传，不误伤。

---

## 3. 内存：当前定性

### 3.1 空载基线（2026-11-08 实测，静置后）

| 进程 | WS | private | 说明 |
|---|---:|---:|---|
| shell（wishful-work.exe） | 47.0 MB | 17.0 MB | Rust 壳本体，很轻 |
| worker | 63.2 MB | 26.3 MB | managed **8.4 MB**，sessionCount 0 |
| webview2-host | 140.9 MB | 52.7 MB | |
| renderer | 195.1 MB | 145.5 MB | 前端 |
| gpu | 122.5 MB | 107.7 MB | WebView2 默认，不可控 |
| utility × 2 + crashpad | 70.2 MB | 26.1 MB | |
| **合计（8 进程）** | **638.9 MB** | **375.3 MB** | |

### 3.2 已修的三条放大链路（都做过反向验证）

| 需求 | 问题 | 结果 |
|---|---|---|
| T-031 | Rust 壳找 worker 优先 Debug | 改 Release 优先，managed 212.7 → 177.1 MB |
| T-045 | 组包放大 5.13x（UTF-16 口径） | → **2.59x**，三层改造 |
| T-049 | `request_debug` 全量 body 推 renderer | 已截断 |

### 3.3 已证伪的假设（别再花时间）

1. **Server GC 能省内存** —— 假。默认就是 Workstation GC，设 `DOTNET_gcServer=0` 纹丝不动。
2. **换 AOT 能省那 212 MB** —— 假。AOT worker 的 `managed` 仍是 212.7 MB，一字不差。
3. **renderer 是主因** —— 假。静置 420 s 从 232.7 → 228.2 MB，能回落。
4. **反复截图推 2-4G 能复现** —— 当前代码下复现不出来。40 轮截图后 heap 69.0 → 68.9 MB，
   LOH 1.8 MB / frag 3.9 MB（对比 11-05 那天的 `frag=406.7 MB`）。

### 3.4 仍未验证的（如实说）

- **长挂机下 LOH 是否重新堆积**：没有 8 小时以上的连续采样。
- **T-040 闲置淘汰（2 小时 + 上限 8 条）是否真触发过**：代码在，没观察到真实淘汰日志。

---

## 4. 渠道：最大的能力缺口（T-150）

> 详见 [`plans/t3-iter-1/requirements/T-150.md`](../../plans/t3-iter-1/requirements/T-150.md)

### 4.1 缺的是整条链路

| 环节 | Electron | Rust 壳 |
|---|---|---|
| 飞书扫码安装 | `channel-feishu-handlers.ts:320/327` | **无** |
| 微信扫码登录 | `channel-plugin-handlers.ts:216/247` | **无** |
| 收发消息入口 `plugin:exec` | `channel-plugin-handlers.ts:490` | **无** |

worker 侧有 11 个 `channel/*` 方法，但**全是配置 CRUD**（`ChannelConfigModule.cs`）。

**真实状态**：配置能读（实测 `channel/config-list` 返回真实配置数组），
但「从配置到连接」这一段完全空白。

### 4.2 为什么不能 Rust 重写

`src/main/channels/` = 46 文件 / 7,378 行，外部依赖：

```
@larksuiteoapi/node-sdk   飞书官方 SDK
ws                        WebSocket（钉钉/QQ/Telegram/企微/WhatsApp）
dingtalk-stream           钉钉流式 SDK
crypto / http / https / fs / os / path
electron                  主进程 API
```

重写 = 重写 7378 行 + 重造 3 个 SDK + 永久放弃跟主仓同步。**不现实。**

### 4.3 sidecar 可行性的关键实测

全 `src/main/channels/` 只有 **1 处**导入 `electron`，只用两个 API：

```
plugin-command-handlers.ts:83   const isDev = !app.isPackaged
                          :85   path.join(app.getAppPath(), 'resources', 'agents', 'templates')
```

**两行适配层就能替掉。** 这条必须先测再拍板 —— 如果依赖深，sidecar 方案也得砍。

### 4.4 待兄弟拍板的三件事

1. **进程模型**：随壳常驻，还是首次用渠道才拉起？（影响内存 vs 启动延迟）
2. **打包形态**：Node 单文件，还是带 runtime 目录？（影响安装体积和杀软误报）
3. **崩溃策略**：sidecar 挂了要不要自动重启？重启期间消息丢失怎么算？

---

## 5. 工程质量体系

### 5.1 门禁（每次改动都要过）

```powershell
npm test              # 141/141 通过（TypeScript 98 + C# 39 + 静态守卫）
npm run typecheck     # node / web / test 三个配置，0 错
node scripts/probes/check-doc-ids.mjs   # 核对 152 个编号，缺失 0
```

**回归套件 137 个**（`tests/` 下独立工程）。

### 5.2 当前迭代（`t3-iter-1`）交付状态

22 份需求文档，**21 份已修/已交付，1 份待定**：

| 分组 | 需求 | 状态 |
|---|---|---|
| 刀 0-2 | T-064 / T-065 / T-066 | ✅ 已交付（清债 + 主仓观感同步） |
| 刀 3-9 | T-141 ~ T-148 | ✅ 已修（主仓 243 条反查清出的缺口） |
| 刀 10-11 | T-149（记忆指针化） | ✅ 已修（18/18） |
| 刀 12 | **T-150（渠道运行时）** | ⬜ **已查证，方案待定** |
| 其它 | T-129 ~ T-138 | ✅ 已交付（Tauri 壳专项） |

### 5.3 大文件豁免标记

58 个超 500 行文件，13 个无豁免标记：

```
src/tauri/src/bridge.rs        1291      ← 最大，IPC 分派总闸
src/tauri/src/main.rs           940
src/tauri/src/fs.rs             852
src/tauri/src/memory.rs         739
src/tauri/src/worker.rs         610
src/tauri/src/mcp.rs            564
src/tauri/src/desktop/capture.rs 529
```

**注意**：`bridge.rs` 1291 行有它的道理 —— 它是所有 IPC 的单一分派点，
拆开反而要靠模块间跳转才能读全。**不是所有大文件都该拆**，但该标豁免。

---

## 6. 版本与构建

### 6.1 版本号三处一致 ✅

```
package.json          1.0.6
src/tauri/Cargo.toml  1.0.6
src/tauri/tauri.conf.json  1.0.6
```

> 之前 memory 里记的「package.json 1.0.5 vs tauri.conf.json 1.0.6 不一致」
> **已经不成立**，本轮核实为三处统一。

### 6.2 构建命令（不要手敲个性化命令）

```powershell
npm run dev:tauri     # dev 壳，端口 5273，CDP 9334，数据目录 ~/.wishful-claw-tauri-dev
npm run build:tauri   # 打包
```

**流程上的硬规矩**：`dotnet build` 前必须停 dev 壳（worker 锁 `bin\Release`）。

---

## 7. 工程债清单（按「影响可用性」排序）

### 7.1 阻塞日常使用

| # | 问题 | 位置 | 状态 |
|---|---|---|---|
| 1 | **渠道运行时整条缺失** | §4 / T-150 | 待拍板 |
| 2 | `selectModel` 只写会话不写全局 | `ModelSwitcher/utils.ts:88` | 未登记 |
| 3 | `plugin-asset:*` 参数被 `{value}` 兜底吃掉 | **T-151 ✅ 已修** |

**第 2 条**：`selectModel` 在 `scopedSessionId` 为空时（新对话）才写全局，
有会话时只 `setSessionModelManual` 写这一个会话。实际表现是新开对话回落到默认服务商，
若该服务商 `authMode === 'apiKey'` 且没配 key，就报 `Provider requires apiKey`
（判据在 `provider-store.ts:388` 的 `isProviderAuthReady`）。

**第 3 条（两次写错，2026-11-08 已修，见 T-151）**：我先后写过两个错版本 ——
先说「`plugin-asset:*` 无实现」，后说「只需补 `THIN_FORWARDERS` 几行」。

真相：worker 侧 `PluginAssetModule.cs` 有全部 7 个方法，renderer 侧 `plugin-assets.ts`
有 6 处真实调用，**转发也在走**（`catalog` 一直返回 18 条目录）。
坏的是**参数**：`call_worker_mp` 把裸字符串兜成 `{ value }`，C# 的 `ReadId`
只认裸字符串 / `{id}` / `{assetId}`，于是 `verify` 静默返回 `id: ""`。

修法是给 `ParamShape` 加 `Bare` 变体（不包装）+ 7 条映射，**不是**简单加转发行。
详见 `docs/plans/t3-iter-1/requirements/T-151.md`。

### 7.2 影响体验但不阻塞

| # | 问题 | 位置 |
|---|---|---|
| 4 | 4 个辅助窗口未做（launcher / file-search / clipboard / main-window） | 分母外 36 条 |
| 5 | 13 个超 500 行文件无豁免标记 | §5.3 |
| 6 | 主窗口 556 MB 未定性（同病 4 处挂账） | `search-dialog.tsx:47`、`recent-sessions.ts:7`、`DispatchDialog.tsx:54`、`TaskDetailPane.tsx:47` |

### 7.3 已知但不做

- `plugin:*`(43) / `ssh:*`(48) 静态零调用方的通道 —— 死代码，不补。
- 渠道 Rust 重写 —— 不现实，见 §4.2。

---

## 8. 工具环境陷阱（实测踩过，省下重踩的时间）

| 陷阱 | 正确做法 |
|---|---|
| PowerShell here-string 里 `` ` `` 是转义符 | 写 Markdown 反引号用 Edit/Write 工具，**不要**用 PowerShell 生成 |
| `Set-Content` / `Out-File -Encoding utf8` 会带 BOM | 用 `[System.IO.File]::WriteAllText($p, $t, New-Object System.Text.UTF8Encoding($false))` |
| 内联 `node -e`、嵌套引号必炸 | 写成纯 ASCII `.ps1` 再 `powershell -File` |
| `src/tauri/shim/*.js` 是 `include_str!` 烧进 exe 的 | 改完必须 `(Get-Item <f>).LastWriteTime = Get-Date` 刷 mtime |
| 批量 `Stop-Process -Name` 会误杀正式版 | **只按 PID 停** |
| 统计行数把 `src/tauri/target/` 算进去 | 排除 `target\|bin\|obj\|node_modules` |

---

## 9. 距「可日常使用」还差什么

兄弟的目标原话：「我本质上是希望我电脑能用当前项目打包的版本」。

按**阻塞程度**排，三步：

### 第一步：渠道能通（阻塞级，需拍板）

飞书/微信是目前唯一的日常沟通入口。没有它，打包版装上去就是个本地聊天工具。
方案已定（sidecar），卡在三个决策点（§4.4）。

### 第二步：模型选择能持久化（小，可立即做）

`selectModel` 有会话时只写该会话（`setSessionModelManual`），不写全局
⇒ 每开一个新对话都要重新选模型，回落到默认服务商时若没配 key 就报
`Provider requires apiKey`（判据 `provider-store.ts:388`）。

改动很小：在 `selectModel` 的会话分支里同时更新全局选择，或者让新会话继承
最近一次手动选择。**天天碰到，性价比最高。**

顺带一个同性质的：`plugin-asset:*` 的 `ParamShape::Bare` 修法（T-151，已完成）。
**注意**：`extension:*` / `plugin-view:*` / `plugin-audio:*` 也有主进程侧参数归一化，
但核实后前两者走本地实现或整块未实现（显式报错），**不是同一个病**，别照搬。

### 第三步：长时间挂机不涨（已有基础，缺验证）

三条放大链路已修，但「挂 8 小时」没有实测数据。
如果实测没问题，这条就能收口。

---

## 10. 复现命令速查

```powershell
# 规模
Get-ChildItem src -Recurse -Include *.ts,*.tsx -File | Measure-Object

# IPC 覆盖率（权威数字，唯一口径）
node scripts/probes/ipc-gap-scan.mjs

# dev 壳内存（先起壳）
node scripts/probes/mem-snapshot.mjs 9334        # worker managed / LOH / sessionCount
powershell -File scripts/probes/proc-tree.ps1 -RootPid <壳PID>   # 整棵进程树

# 门禁
npm test; npm run typecheck; node scripts/probes/check-doc-ids.mjs

# 文档编号核对
node scripts/probes/check-doc-ids.mjs
```

**分母别搞错**：IPC 覆盖率的权威分母是 `messagepack-channel-routing.ts` 的
`MESSAGEPACK_INVOKE_CHANNELS` = **365**，不是 `channels.ts` 的 338（漏了一批）。
