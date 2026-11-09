# Tauri 壳可用性验收实测

> 2026-11-09 18:00 首轮 · 18:30 补 T-185 / T-040 · 本仓 `wishful-work`
> 量具：`scripts/probes/` 下 6 个探针，全部走 CDP 真实调用（不是静态扫描）
> 目标对齐：兄弟原话「我本质上是希望我电脑能用当前项目打包的版本」

## 0. 一句话结论

**主链路可以用了。** 发消息 → 建会话 → 模型调用 → 回复落库，端到端跑通；
skills / 插件 / 渠道 / SSH / 终端 / 剪贴板 / 快捷启动 / 文件搜索 全部有真实响应。

**两条挂在「等时间」名下的老账已经结了**：T-185 堆损坏 6 次启动零崩（越界读就是根因）、
T-040 闲置淘汰实测触发且 `reason=idle` 有日志（见 §6.1 / §6.2）。

**还差的是「真凭证」**：8 个渠道全 `stopped`、MCP 0 个 server、SSH 0 条连接 ——
不是功能没做，是库里没数据可连。这些只能等你配了 key 才能验。

---

## 1. 实测总表

| # | 子系统 | 探针 | 结果 | 备注 |
|---|---|---|---|---|
| 1 | IPC 覆盖 | `ipc-gap-scan.mjs` | **260 / 365 = 71.2%** | 「该搬的 45 条」归零 → T-158 结项 |
| 2 | skills | `subsystem-parity-check.mjs` | **5/5** | 41 个技能，读 / 列 / 加载全通 |
| 3 | 插件扩展 | 同上 | **5/5** | 1 个已装（`demo-panel`） |
| 4 | 渠道 | 同上 | **6/6** | 8 个渠道插件可见，状态可查 |
| 5 | 六主链 | `six-chains-runtime.mjs` | **26/26** | 聊天 / 记忆 / Skill / 插件 / 渠道 / 设置 |
| 6 | SSH | `ssh-panel-runtime.mjs` | **5/5** | 首屏三条 list 通，写通道已注册 |
| 7 | 辅助窗口 | `aux-window-runtime.mjs` | **11/11** | 启动器 / 文件搜索 / 剪贴板 / 主窗口 |
| 8 | 端到端对话 | `mem-under-load.mjs` | **通** | assistant 真回了「收到」 |
| 9 | 内存 | 同上 | 正常 | managed 8.6 → 8.8 MB，LOH 0.5 MB |
| 10 | T-185 崩溃 | `.wishful-claw/notes/t185-crashrate.ps1` | **6/6 存活** | 对照历史 3/7 崩 |
| 11 | T-040 闲置淘汰 | `session-evict-probe.mjs` | **三条判据全中** | `reason=idle` 有日志 |

**合计 61 项探测，0 个真异常。**（2 项「预期失败」是探针故意喂无效路径，见 §4）

---

## 2. 核心链路：发消息真的跑通了

这是整个验收里唯一不能靠「通道返回 200」证明的事，所以单独查了库里落了什么。

**动作**：往输入框打字「内存负载验证：请只回复"收到"两个字，不要调用任何工具。」→ 回车

**探针采样（每 8 秒一次，共 9 次）**：

```
      ws    managed    loh   frag  sessions
 8s   92.0      5.1     0.5    3.1     1     ← 会话建起来了
16s   85.4      5.4     0.5    3.1     1
...
72s   84.9      8.8     0.5    3.1     1
```

**落库证据**（`db/messages-list` 取该会话最后 3 条）：

```json
[
  { "role": "user",      "content": "内存负载验证：请只回复\"收到\"两个字，不要调用任何工具。" },
  { "role": "assistant", "content": "收到" }
]
```

`user` 与 `assistant` 两条**时间戳相同**（`1794218389900`），说明是同一轮请求的成对写入，
不是历史残留。

**这条链路经过的每一环都活了**：渲染层输入框 → IPC → Rust 壳 → worker（建会话 + 落库）
→ sidecar/agent 运行时 → 模型 API → 流式回包 → worker 落库 → 渲染层渲染。

---

## 3. 各子系统明细

### 3.1 六主链（26/26）

| 链 | 通道 | 返回 |
|---|---|---|
| 聊天 / 会话 | `db/projects-list` | 数组 6 |
| | `db/sessions-list` | 数组 62 |
| | `agents:list` | 数组 0（没配自定义 agent） |
| | `worker/ping` | `{ok, pid}` |
| 记忆 | `memory/read` / `memory/entries` / `memory/search` | 全部有响应 |
| Skill | `skills:list` / `read` / `list-files` | 41 个技能 |
| 插件 | `extension:list` / `aggregate-info` / `plugin:list` / `plugin:list-providers` / `plugin-asset:catalog` | 全通 |
| 渠道 | `plugin:status` / `plugin:settings-get` / `channel/config-list` / `channel/config-get` | 8 个渠道 |
| MCP | `mcp:list` | 数组 0 —— **没配 server，运行时无法验** |
| 设置 | `settings:get` / `app:system-info` / `app:is-development` / `log:read` | 全通 |

> `worker:memory/list` 是**已知死方法**（worker 里根本没有），探针显式跳过并标注，
> 不算异常 —— 这类「主仓也没有」的通道之前已经定性过（T-188 / T-189）。

### 3.2 辅助窗口（11/11）

| 窗口 | 通道 | 返回 |
|---|---|---|
| 快捷启动 | `launcher:get-config` | 8 个键，`accelerators` 已迁成 `Alt+Shift+Space`（T-197） |
| | `get-custom-apps` / `get-recent` | 空（本仓新库） |
| | `launcher:search` | 数组 4 —— 应用索引可用 |
| | `get-everything-status` | `{detected, exePath, ready, source, supported}` |
| 文件搜索 | `file-search:count` | `{total: 36020}` —— Everything 索引在线 |
| | `take-initial-keyword` / `redetect` | 正常 |
| 剪贴板 | `clipboard:get-config` | 5 个键 |
| | `clipboard:get-history` | **数组 26 —— 真实历史条目** |
| 主窗口 | `main-window:get-config` | `{accelerators, enabled, hideWindowOnLaunch}` |

### 3.3 SSH 面板（5/5）

首屏 `loadAll` 三条：`ssh:group:list` / `ssh:connection:list` / `ssh:session:list` 全返回数组 0
（本仓新库没有连接）。写通道由 `ssh:connection:test` 证明已注册（回 `Connection not found`）。

> **踩坑记录（探针已修）**：`ssh-panel-runtime.mjs` 原本拿
> `ssh:connection:create` 探存在性，传 `{__probeOnly:true}`。
> 但这个后端**零字段校验** —— `ssh-handlers.ts:88` 只补一个 `id` 就落库，
> 于是真的建了一条 `name="" host=""` 的空记录。
>
> 已用 `ssh:connection:delete` 清掉，并把这个探测换成 `ssh:connection:test`
> （不写库，回「找不到」正好证明通道在）。复查 `ssh:connection:list` = **0 条**。
>
> **后端不校验本身不修**：主仓同源，真实调用方 `connections-slice.ts` 走表单 required，
> 在壳里加一套校验属于自创语义。但这个教训写进探针注释了 —— 下次谁想「探一下」先看那句话。

### 3.4 内部错误路径（2/2 正确拒绝）

| 通道 | 喂的输入 | 结果 |
|---|---|---|
| `skills:add-from-folder` | `Z:\__nonexistent_probe__` | `No SKILL.md found in the selected folder` |
| `extension:install-from-folder` | `Z:\__nonexistent_probe__` | `Extension source folder not found: ...` |

**错误信息可读、能定位**，不是 `renderer error` 那种。这两条是安全的写链路验证方式：
喂不存在路径，既证明通道存在，又不会往全局 `~/.agents/skills` 写东西。

### 3.5 剪贴板增强（5/5，只读面 + 开合）

`clipboard-panel-runtime.mjs`：

| 通道 | 结果 |
|---|---|
| `clipboard:get-config` | 5 个字段：`accelerators, enabled, hideOnBlur, maxDays, maxItems` |
| `clipboard:get-history` | **26 条**，条目字段 `id, preview, text, timestamp` |
| `clipboard:read-image` | 跳过 —— 历史里没有图片条目 |
| `clipboard:show` | `{visible:true}`，CDP 目标里真的出现了 `Clipboard History` 窗口 |
| `clipboard:hide` | 收起成功（验证完立刻关掉，不留残窗） |

**关于「条目没有 `type` 字段」**：这不是缺陷。`Entry.kind` 是
`skip_serializing_if = "Option::is_none"` —— 文本条目不输出 `type`（渲染层按 `'text'` 兜底），
只有图片条目才输出 `"type":"image"`。单测 `image_entry_serializes_type_and_file` 钉着这条。

**故意没碰的三条**（会动用户状态）：
`clipboard:copy` 写系统剪贴板、`clipboard:clear` 清空历史、`clipboard:delete` 删条目。

**已知功能差距（对等性）**：主仓 `clipboard:copy` 之后会模拟 `Ctrl+V` 直接打进原应用，
壳侧只写剪贴板、要用户自己按 —— 因为缺 `previousForegroundWindow` 追踪
（`clipboard_window.rs:20-25` 有说明）。要补得先记「面板显示前的那个窗口」，见 §5 后续项。

---

## 4. 本轮修掉的两个「量具自己有病」

### 4.1 `extension:storage-get` 参数名写错（假缺口）

探针传 `{ id, key }`，worker 侧读的是 `extensionId`（`ExtensionManifestStore.cs:255`）。
参数对不上 → `NormalizeId("")` → 拼出 `extensions\extension.json`（不存在）→ 报
`IO_FileNotFound_FileName`。

**看起来像「插件存储坏了」，其实是探针传错参数。** 与 T-196（`terminal:kill` 的 `terminalId` vs `id`）
是同一类坑。修正后返回 `null`（= 该键没存过，正确语义）。

### 4.2 「预期失败」混进异常统计

原来的汇总把「故意喂无效路径」的两条也算成异常，于是每次跑都是「异常 3 条」，
其中 2 条是设计如此 —— **真问题只剩 1 条反而看不出来**。

现在 `probe(channel, args, note, expectFail = true)` 四参形式：
预期失败标 `√`，不计入异常；若预期失败却成功了，反而报警（说明缺校验）。

---

## 5. 还没验的（诚实清单）

| 项 | 原因 | 谁能让它动 |
|---|---|---|
| 8 个渠道真实收发 | 全部 `stopped`，库里没有真凭证 | 你配一个渠道的 token |
| MCP server 连接 | `mcp:list` 0 条，没有可连的 server | 你配一个 MCP server |
| SSH 真实连接 | 0 条连接记录 | 你加一条真主机 |
| 终端 PTY 交互 | 本轮只验到通道存在 | 点开底栏终端敲一条命令 |
| LOH 长时间堆积 | 短测看不到（本轮 LOH 全程 0.5 MB） | 挂机数小时 |
| T-190 自动更新 | 发布源还没定 | 决策 |
| T-195 渠道出站媒体 | 功能增强，依赖真实渠道 | 同第 1 行 |

~~T-185 `STATUS_HEAP_CORRUPTION`~~ → **已定性，见 §6.1**
~~T-040 闲置淘汰（2 小时 + 上限 8 条）~~ → **已实测触发，见 §6.2**

**剩下的没有一项是「代码没写」。** 前 4 项缺数据，后 2 项缺时间或决策。

---

## 6. 内存与两条久未验证的闸

### 6.1 T-185 堆损坏：6 次启动全活，越界读就是根因

`GetClassNameW` 在缓冲区不够时返回**所需长度**（可大于 `CAP`），
`main.rs:822` 早先直接 `&buf[..n]` 切片 —— 越界读，越界到堆上会写坏相邻块。
改成 `(n as usize).min(CAP)` 之后跑崩率实验：

| 组 | 样本 | 结果 |
|---|---:|---|
| 修复前（历史记录） | 7 次 | **3 次崩**（+70s / +80s / +138s，均 `0xc0000374`） |
| 修复后（2026-11-09 18:06-18:26） | **6 次 × 180 秒** | **0 次崩** |

若崩率仍是 43%，6 次全活的概率是 `0.57^6 = 3.4%`。**修复有效，可以结案。**

复现脚本：`.wishful-claw/notes/t185-crashrate.ps1`（每轮都走 `npm run dev:tauri`，
不绕 T-052 消毒层）。原始日志在 `.wishful-claw/notes/t185/`。

### 6.2 T-040 闲置淘汰：真触发了，`reason=idle` 有日志

这条从上线至今**零次命中**，因为验它得让 worker 连续活 2 小时。T-138 早就留了
env 覆盖口（`WISHFUL_CLAW_SESSION_IDLE_MS`），本轮就是吃那个口子：

```powershell
$env:WISHFUL_CLAW_SESSION_IDLE_MS = '10000'   # 10 秒
npm run dev:tauri -- --no-build
node scripts/probes/session-evict-probe.mjs 9334
```

三条判据全中：

| 判据 | 实测 |
|---|---|
| ① 会话条目真建起来 | `sessionCount` 0 → **1**，key `e1x33F90CEo-jgC6nmZk5`（5 条消息） |
| ② 闲置后真被淘汰 | `sessionCount` 1 → **0** |
| ③ 日志给出正确 reason | `18:27:49.057 session conversation evicted key=e1x... resident=0 **reason=idle** (T-040)` |

时间线：`18:27:42.509 agent run finalized` → `18:27:49.057 evicted`，间隔 **6.5 秒**
（阈值 10 秒 + 清扫周期 `min(10min, 阈值/4)=2.5s`，量级吻合）。

**这条不用再等 2 小时了。** 生产默认阈值仍是 2 小时，行为未变 —— 本轮只是证明了闸能开。

### 6.3 内存现状

| 指标 | 基线 | agent 跑完后 | 判据 |
|---|---:|---:|---|
| worker `ws` | 66.9 MB | 83.7 MB | 涨 17 MB，是 agent 运行期的正常占用 |
| worker `managed` | 8.6 MB | 8.8 MB | **基本不动** —— 没有泄漏迹象 |
| worker `loh` | 0.0 MB | 0.5 MB | 可以忽略 |
| worker `frag` | — | 3.1 MB | 对比 11-05 那天的 `frag=767 MB`，量级完全不同 |
| renderer `heap` | 62.7 MB | 64.7 MB | DOM 节点 379 → 446，新增消息本身 |
| 壳进程 WS | — | 61.5 MB | 存活 299 秒 |

之前「反复截图推 2-4G」那条链路（T-041/T-042/T-045/T-049）在这个量级上已经看不到复现条件。


---

## 7. 怎么复现这套验收

```powershell
# 1. 起 dev 壳（必须走固定入口，T-052 的消毒层挂在这里）
npm run dev:tauri

# 2. 等 CDP 9334 就绪后逐项跑
node scripts/probes/ipc-gap-scan.mjs --json          # 静态覆盖
node scripts/probes/subsystem-parity-check.mjs       # skills / 插件 / 渠道
node scripts/probes/six-chains-runtime.mjs           # 六主链
node scripts/probes/ssh-panel-runtime.mjs            # SSH 面板
node scripts/probes/aux-window-runtime.mjs           # 辅助窗口
node scripts/probes/mem-under-load.mjs 9334          # 发一条消息 + 内存采样（会真调模型）
```

**只有 `mem-under-load.mjs` 会产生副作用**（真发消息、真调模型）。
其余 5 个只读，或只在无效输入下探存在性。

### 7.1 T-040 闲置淘汰（需要单独的壳）

```powershell
$env:WISHFUL_CLAW_SESSION_IDLE_MS = '10000'          # 压到 10 秒，别等 2 小时
npm run dev:tauri -- --no-build
node scripts/probes/session-evict-probe.mjs 9334     # 会真发一条消息
```

探针自带 dev 目录硬闸（`window.api.projectDirName` 不含 dev/test/temp/staging 就拒绝跑）。

### 7.2 T-185 崩率实验

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .wishful-claw\notes\t185-crashrate.ps1
```

默认 6 轮 × 180 秒 ≈ 19 分钟。每轮都 `npm run dev:tauri -- --no-build`，
只杀 `Path` 含 `src\tauri\target` 的 `wishful-work.exe`（**绝不按进程名批量杀**）。

> **写 PowerShell 脚本注意编码**：PS 5.1 按 ANSI 读 UTF-8 无 BOM 文件，
> 中文会变成乱码并引发语法错误。这个脚本因此写成纯 ASCII。

---

## 8. 与本轮其它文档的关系

| 文档 | 回答什么问题 |
|---|---|
| `docs/tauri-ipc-coverage.md` | 365 条通道覆盖了多少，为什么剩下的不该补 |
| `docs/tauri-parity-audit.md` | 与主仓逐功能对等性审计 |
| `docs/tauri-memory-report.md` | 内存专项全部实测数据 |
| `docs/project-full-audit-2026-11-09.md` | 代码级全面审查（架构 / 分层 / 死代码） |
| **本文** | **能不能用 —— 真实调用打到哪一层** |

前面三份是「有什么」，本文是「通不通」。
