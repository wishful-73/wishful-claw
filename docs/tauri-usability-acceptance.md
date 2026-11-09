# Tauri 壳可用性验收实测

> 2026-11-09 18:00 · 本仓 `wishful-work` · dev 壳 PID 21140（数据目录 `.wishful-work-dev`，CDP 9334）
> 量具：`scripts/probes/` 下 5 个探针，全部走 CDP 真实调用（不是静态扫描）
> 目标对齐：兄弟原话「我本质上是希望我电脑能用当前项目打包的版本」

## 0. 一句话结论

**主链路可以用了。** 发消息 → 建会话 → 模型调用 → 回复落库，端到端跑通；
skills / 插件 / 渠道 / SSH / 终端 / 剪贴板 / 快捷启动 / 文件搜索 全部有真实响应。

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

**合计 53 项探测，0 个真异常。**（2 项「预期失败」是探针故意喂无效路径，见 §4）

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
| T-185 `STATUS_HEAP_CORRUPTION` | **偶发**：17:23 那次 +138 秒崩了；本轮 17:57 起的壳跑满 5 分钟正常 | 需要更长的挂机样本 |
| LOH 长时间堆积 | 短测看不到（本轮 LOH 全程 0.5 MB） | 挂机数小时 |
| T-040 闲置淘汰（2 小时 + 上限 8 条） | 需要空闲 2 小时才会触发 | 挂机 |
| T-190 自动更新 | 发布源还没定 | 决策 |
| T-195 渠道出站媒体 | 功能增强，依赖真实渠道 | 同第 1 行 |

**这 9 项没有一项是「代码没写」。** 前 4 项缺数据，后 5 项缺时间或决策。

---

## 6. 内存现状（顺带实测）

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
