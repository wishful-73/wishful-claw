# Tauri 壳可用性验收实测

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> 2026-11-09 18:00 首轮 · 18:30 补 T-185 / T-040 · 19:30 补四条真链路
> 本仓 `wishful-work`
> 量具：`scripts/probes/` 下 11 个探针，全部走 CDP 真实调用（不是静态扫描）
> 目标对齐：兄弟原话「我本质上是希望我电脑能用当前项目打包的版本」

## 0. 一句话结论

**主链路可以用了。** 发消息 → 建会话 → 模型调用 → 回复落库，端到端跑通；
skills / 插件 / 渠道 / SSH / 终端 / 剪贴板 / 快捷启动 / 文件搜索 / 定时任务 / MCP 全部有真实响应。

**不只是「通道在」。四个面板跑了完整闭环**：定时任务建→改→删、终端真起 PTY 看到回显、
MCP 配置加→查→删、内置浏览器原生子 WebView **从页面里读回写进去的标记**，
全部通过且自清理干净（§3.6 / §3.7）。

**两条挂在「等时间」名下的老账已经结了**：T-185 堆损坏 6 次启动零崩（越界读就是根因）、
T-040 闲置淘汰实测触发且 `reason=idle` 有日志（见 §6.1 / §6.2）。

**还差的是「真凭证」**：8 个渠道全 `stopped`、SSH 0 条连接 ——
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
| 12 | 剪贴板增强 | `clipboard-panel-runtime.mjs` | **5/5** | 26 条历史，开合真实生效 |
| 13 | 面板只读面 | `panels-runtime.mjs` | **8/8** | cron / MCP / 终端 / 内置浏览器 |
| 14 | **cron 写闭环** | `cron-roundtrip.mjs` | **11/11** | 建 → 查 → 改 → 删，规则对象未双重编码 |
| 15 | **终端写闭环** | `terminal-roundtrip.mjs` | **5/5** | 真起 PTY，回显命中 `__probe_ok__*` |
| 16 | **MCP 配置闭环** | `mcp-roundtrip.mjs` | **9/9** | 加 → 查 → 重复拒 → 删，args 数组原样往返 |
| 17 | **内置浏览器** | `pane-roundtrip.mjs` | **10/10** | 原生子 WebView 建 → 导航 → **读回 DOM 标记** → 关 |

**合计 94 项探测，0 个真异常。**（3 项「预期失败」是探针故意喂无效路径 / 已知零调用方通道，见 §3.4 / §3.6.4）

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

### 3.6 三条真写链路闭环（只读探针证明不了的部分）

只读通道返回「数组 0」有两种可能：真的是空，或者根本写不进去。所以这三个面板
各跑了一圈**建 → 查 → 改 → 删**，而且每条都在结尾复查「条数回到起点」。

#### 3.6.1 定时任务 `cron-roundtrip.mjs` — 11/11

| 环节 | 结果 |
|---|---|
| `cron:add` | 返回 `{jobId, name, schedule, success}` |
| `cron:list` 条数 | 0 → 1 → 0 |
| `schedule` 类型 | **对象**，`kind=every every=3600000` |
| `name` 往返 | 原样读回，中文没乱码 |
| `cron:toggle` | `enabled=false` 生效 |
| `cron:delete` | 成功，默认列表回到 0 条 |
| 软删墓碑 | `includeDeleted:true` 下仍可查回 |

**`schedule` 是对象这条最值得记**：`cron.rs` 头部注释专门写了双重编码的坑 ——
写入时若把 `schedule` 自己 `to_string()` 再交给 worker，库里存成
`"{\"kind\":...}"`，渲染层 `schedule.kind` 永远 `undefined`，
**自动化页会静默显示不出规则**。这次实测确认没踩。

**两个探针自身的坑（记在脚本注释里了）**：
① `cron:add` 返回字段是 `jobId` 不是 `id`，第一版按 `id` 取值拿到空 → 建了却没删；
② `cron:delete` 是**软删除**，用 `includeDeleted:true` 复查条数会得出「删了没生效」的假结论。

**顺带发现**：dev 库里已经攒了 **7 条 `deleted` 墓碑**。`cron:delete` 不做物理清理，
`includeDeleted:true` 一律能捞到。不影响功能（默认列表是干净的），但库会一直长。

#### 3.6.2 终端 `terminal-roundtrip.mjs` — 5/5

| 环节 | 结果 |
|---|---|
| `terminal:create` | 返回 `term-c80b0dbf-…` |
| `terminal:get` | 能取回会话快照 |
| 回显 | **`__probe_ok_*` 真出现在 buffer 里** |
| `terminal:kill` | `{success:true}` |
| 活动会话数 | 0 → 0，无残留 |

这条比其它都重要：终端整块转发 sidecar（`terminal.rs`），
**sidecar 起不来也只会表现为 `terminal:list` 回空数组**，看着跟「没有终端」一模一样。
真起一个 PTY 看到回显，才算证明 `node-pty` 在纯 Node 下能加载。

#### 3.6.3 MCP 配置 `mcp-roundtrip.mjs` — 9/9

| 环节 | 结果 |
|---|---|
| `mcp:add` | `{success:true}`，`id/name/command/args/enabled` 全落盘 |
| 读回保真 | `command="node"`、`args=["-e","process.exit(0)"]` 数组没被压成字符串 |
| 重复 id | **被拒**：`Server with this ID already exists` |
| `mcp:remove` | 成功，列表 0 → 0 |

只验**配置层**。`mcp:connect` 一类要真起子进程连 server，没有真 server 可连时验不出东西，
反而会留一个活着的 stdio 子进程 —— 所以故意不碰。

#### 3.6.4 一条「看着像缺口，其实不是」

`panels-runtime.mjs` 里 `cron:runs` 回 `运行历史读取尚未实现`。
**这不是功能缺失**：渲染层自动化页读运行历史走的是
`window.api.workerRequest('db/cron-runs-list')`（`AutomationPage.tsx:60`），
**绕过壳通道直连 worker**。`cron:runs` 在本仓零调用点，`cron.rs:57` 里明确列为已知范围。
探针用 `expectFail` 标成 `·`（不计失败），同时**真的去调了 `db/cron-runs-list`** —— 那条通，回数组。

同一类情况还有 `commands:load`：主仓 `src/main/index.ts:384` 的 `commands:list` 就是
`async () => []`，`commands:load` 主仓压根没注册。**壳与主仓一致**，不是我们的锅，不补。

### 3.7 内置浏览器：原生子 WebView 真能渲染（`pane-roundtrip.mjs` — 10/10）

这是**整个 Tauri 迁移里最容易假通过**的一块。

渲染层的「内置浏览器」和「免费对话」都是 `<webview>` 自定义元素，
而 WebView2 没有对应物 —— `document.createElement('webview')` 只会得到个空 `HTMLElement`。
`pane.rs:7-9` 记着第一次实跑的结论：`customElements.get('webview') === undefined` ⇒ **两个页面全是空白**。

撑起这块的是 `pane:*` 通道 + `Window::add_child`（真建一个子 HWND）。用临时 `file://` 页面验：

| 判据 | 实测 |
|---|---|
| polyfill 元素注册 | `customElements.get('wishful-webview') === 'function'` |
| `createElement('webview')` 别名 | `tagName === 'WISHFUL-WEBVIEW'` |
| 元素能力 | `executeJavaScript` 是函数 |
| `pane:create` | `{created:true,id:'probe-pane-1'}`，`paneCount` 0 → 1 |
| 子 WebView 自报 url | `file:///…/__pane_probe_*.html` |
| **从子 WebView 读回标记** | `{"title":"__probe_pane_mw94orgw","h1":"__probe_pane_mw94orgw"}` |
| `pane:set-visible` | false / true 都回显正确 |
| `pane:close` | `{closed:true}`，`paneCount` 回到 0 |

**为什么「读回标记」这条是硬判据**：前八条全过但读不回 DOM，就说明子 WebView
建出来了却加载不了内容（或者 eval 打到了宿主页面）。只有从子 WebView 自己的
`document` 里读到我写进去的 `h1.textContent`，才算真渲染。

#### 三个 API 细节（写错就假失败）

1. **`pane:eval` 是 fire-and-forget**，只回 `{id}`。要拿返回值必须 `pane:eval-async`，
   结果通过 `pane:event` 的 `eval-result` 送回，靠 `requestId` 配对。
   第一版探针用 `pane:eval` 读 `v.result`，拿到的是 `undefined`。
2. **`customElements.get('webview')` 永远是 `undefined`** —— `webview` 是**非法自定义元素名**
   （必须含 `-`），直接 define 抛 `SyntaxError` 且整个 shim 从这里往后失效。
   shim 注册的是 `wishful-webview` + `Document.prototype.createElement` 别名（`api-shim.js:1027-1068`）。
3. **`data:` URL 会被拒**：`data URLs are not supported without the 'webview-data-url' feature`。
   真实用途走 http/file，所以不影响功能 —— 但**别拿 data: 验面板**。
   渲染层全仓也没有把 `data:` 当 webview src 的地方（只有图片预览用 `data:image/…`）。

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
| MCP server 连接 | 配置层已验（§3.6.3），连接要有真 server | 你配一个 MCP server |
| SSH 真实连接 | 0 条连接记录 | 你加一条真主机 |
| 内置浏览器真实站点 | ~~子 WebView 能力已验（§3.7），但只用了本地 file://~~ → **2026-11-11 已验**：能加载真实站点（`Example Domain` / `readyState=complete` / `body.innerText` 917 字符）。但暴露了 **T-245**：每次导航后第一次 `pane:eval-async` 必超时 | 打开一个真网址 |
| LOH 长时间堆积 | 短测看不到（本轮 LOH 全程 0.5 MB） | 挂机数小时 |
| T-190 自动更新 | 发布源还没定 | 决策 |
| T-195 渠道出站媒体 | 功能增强，依赖真实渠道 | 同第 1 行 |
| 打包版（非 dev）全量验收 | 本轮全在 dev 壳上跑 | 出一版安装包后复跑 §7 |

~~T-185 `STATUS_HEAP_CORRUPTION`~~ → **已定性，见 §6.1**
~~T-040 闲置淘汰（2 小时 + 上限 8 条）~~ → **已实测触发，见 §6.2**
~~终端 PTY 交互~~ → **已真跑命令看回显，见 §3.6.2**
~~内置浏览器渲染~~ → **已从子 WebView 读回 DOM，见 §3.7**

**剩下的没有一项是「代码没写」。** 前 3 项缺凭证，中间两项缺时间，最后一项缺一次打包验证。

> **2026-11-11 更正**：上面这句不再完全成立。补验「内置浏览器真实站点」时撞出 **T-245**
> —— `pane:eval-async` 在每次导航后第一次必超时，是**真代码缺陷**，不是缺凭证/缺时间。
> 详见 `plans/t3-iter-3/requirements/T-245.md`。教训：这张表的「原因」列是**当轮**的判断，
> 不是永久结论；一项项去验的时候，结论本身也要重估。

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
node scripts/probes/clipboard-panel-runtime.mjs      # 剪贴板增强
node scripts/probes/panels-runtime.mjs               # cron / MCP / 终端 / 浏览器（只读）
node scripts/probes/cron-roundtrip.mjs               # 定时任务写闭环（自清理）
node scripts/probes/terminal-roundtrip.mjs           # 终端真跑命令（自清理）
node scripts/probes/mcp-roundtrip.mjs                # MCP 配置写闭环（自清理）
node scripts/probes/pane-roundtrip.mjs               # 内置浏览器原生子 WebView（自清理）
node scripts/probes/mem-under-load.mjs 9334          # 发一条消息 + 内存采样（会真调模型）
```

**只有 `mem-under-load.mjs` 会产生副作用**（真发消息、真调模型）。
四个 `*-roundtrip` 会写库/建窗口，但结尾无条件清理并复查归零，名字统一带 `__probe__` 前缀 ——
万一中途崩了，列表里一眼认得出，脚本下次启动也会先清残留。
其余 7 个只读，或只在无效输入下探存在性。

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
