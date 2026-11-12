# Tauri 壳功能对等审查（T-173）

> **状态：一次性快照，勿当现状。** 数字全部产生于写作当天；后续迭代已多次推翻其中的结论。当前进度看 [PROGRESS.md](./PROGRESS.md) 与 [t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)，文档地图见 [README.md](./README.md)。

> WARNING 2026-11-10 勘误：本文 §9.5 关于 SSH / 终端的判断是**错的**，见下方就地订正。
> 最新全面分析见 [project-analysis-2026-11-10.md](./project-analysis-2026-11-10.md)。

> 2026-11-09 · 本仓 `wishful-work`
> 量具：`scripts/probes/subsystem-parity-check.mjs`（T-173 建）+ `ipc-gap-scan.mjs`
> ＋ 11-09 晚补的三个真写闭环：`install-roundtrip.mjs`、`mcp-live.mjs`、`panels-runtime.mjs`
> **结论一句话**：日常主链全部打通（渠道 / 插件 / Skill / MCP / 终端 / 内置浏览器 /
> 快捷启动 / 剪贴板 / 文件搜索 / 定时任务），105 条静态缺口里**真实功能缺口 0 条**；
> 真缺口只剩两个渲染层依赖 Electron preload 的地方（T-200 拖拽、T-201 两处 API）。
> 最后复核见 §10。

---

## 0. 先分清「能通」和「有实现」

静态覆盖率（`ipc-gap-scan.mjs`）只回答「Rust 侧认不认识这个名字」。它有三个盲区：

1. **兜底猜**：壳侧没写 handler 时，`bridge.rs:1341` 会把 `域:动作` 猜成 `域/动作` 发给 worker。
   猜中了就通，猜错了报「壳侧未实现」。静态扫描看不出是哪一种。
2. **壳侧有实现 ≠ 链路能用**：`channel.rs` 的运行时层要 fork 一个 Node sidecar，
   这一步的故障（找不到入口、握手失败、Node 不在）静态扫描完全看不到。
3. **参数形状**：同名方法，参数对不上照样失败。

所以本轮**不看静态表说话，全部真打一发**。

---

## 1. 覆盖率现状

| 指标 | 11-07（T-068） | T-173 当时 | **11-09 晚（打包版复核）** |
|---|---:|---:|---:|
| 权威分母 | 365 | 365 | 365 |
| 壳侧覆盖 | 153（41.9%） | 198（54.2%） | **260（71.2%）** |
| 缺口 | 212 | 167 | **105** |
| ├ 有真实调用方 | 68 | 46 | **7** |
| └ 零调用方 | 144 | 121 | 98 |
| 渲染层在用但不在 msgpack 路由表 | — | — | 41（全是辅助窗口） |

涨的部分来自 `channel.rs`（渠道配置层）、`extension.rs`、`skills.rs`、`mcp.rs` **运行时层**、
`launcher/`（快捷启动 + 文件搜索）、`clipboard*`（剪贴板增强）几块。

**那 7 条 `live` 缺口全部是主仓也没有实现的**（`process:kill` @ `background-process-slice.ts:213`、
`sub-agent-slice.ts:529`；`browser:clear-cookies` @ `AppPluginPanel.tsx:126` 等），
所以「壳与主仓一致」这条判据下**没有真实功能缺口**。

`outOfList` 那 41 条（`clipboard:*` / `launcher:*` / `file-search:*` / `main-window:*` /
`app:*login-item-settings` / `log:*`）不在 msgpack 路由表里，是因为它们属于**独立辅助窗口**，
走另一条 IPC 路径。壳侧全部有实现，见 §9。

> **踩过的坑**：查 `file-search:` 的 Rust 实现时用 `Select-String -Path "src\tauri\src\*.rs"`
> 得到 0 命中，差点误判成「完全没覆盖」。实际在 `src/tauri/src/launcher/file_search/mod.rs`。
> **判功能入口要按目录递归查，别按顶层文件名查。**

---

## 2. Skill：完全可用

### 2.1 运行时实测

| 通道 | 结果 |
|---|---|
| `skills:list` | **数组 41** —— 41 个技能全列出来 |
| `skills:read` | `{content, …}` |
| `skills:list-files` | `{files, …}` |
| `skills:load` | `{content, workingDirectory}` |
| `skills:add-from-folder` | `No SKILL.md found in the selected folder` ← **worker 的业务校验** |

### 2.2 安装链路怎么证明是通的

`skills:add-from-folder` 在 Rust 侧**没有 handler**，走兜底猜成 `skills/add-from-folder`。
传一个不存在的路径后，回来的是 **worker 自己的中文/英文业务错误**，不是「壳侧未实现」。

判据很硬：如果兜底没猜中，错误会是 `channel ... 在壳侧没有实现`（`plugin:sessions:list-all` 那种）。
拿到的是 worker 的错误 ⇒ 链路（壳 → 兜底 → worker → `SkillModule`）全程打通，
装不装得成只取决于源目录里有没有 `SKILL.md`。

worker 侧 `SkillModule.cs` 14 个 method 齐全：`list / add-from-folder / delete / read / save /
list-files / load / scan / set-enabled / ensure-builtin / ensure-builtins / resolve-path / cleanup-temp`。

### 2.3 UI

设置 → Skills：**已安装 41** + 市场两个 tab，正常渲染。

---

## 3. 自定义扩展（插件）：完全可用

### 3.1 运行时实测

| 通道 | 结果 |
|---|---|
| `extension:list` | **数组 1**（`demo-panel` v0.1.0） |
| `extension:aggregate-info` | `{declared, synced}` |
| `extension:storage-get` | `IO_FileNotFound: ...\.wishful-work-dev\extensions\extension.json` ← 路径正确，只是文件还没建 |
| `extension:install-from-folder` | `Extension source folder not found: Z:\__nonexistent_probe__` ← **worker 的路径校验** |

同 §2.2 的判据：安装走兜底猜成 `extension/install-from-folder`，拿回的是 worker 的业务错误。

### 3.2 数据目录是对的

`extension:storage-get` 报的路径是 `C:\Users\龚翼\.wishful-work-dev\extensions\extension.json` ——
**落在本仓 dev 库**，不是主仓 `~/.wishful-claw`。T-171 的三层对齐在这里被顺带验证了。

### 3.3 UI

- 设置 → 插件：`Image 待下载 / Browser 已启用 / CodeGraph 检测中` —— 真实状态，不是占位
- 设置 → 自定义扩展：`demo-panel · v0.1.0`、`0 个工具`、`461 KB 共享资产` —— 真实数据

---

## 4. 渠道沟通：主链打通，缺真凭据

这一类最复杂，分三层看。

### 4.1 配置层（Rust 自己答）

| 通道 | 结果 |
|---|---|
| `plugin:list` | **数组 8** —— 微信 / 飞书 / QQ / 钉钉 / 企业微信 / Telegram / Discord / WhatsApp |
| `plugin:list-providers` | 数组 8 |
| `plugin:settings-get` | `{autoStart: true, shellRequiresApproval: true}` |

`channel.rs` 顶部注释说「运行时要等 sidecar」，**已过时** —— 下面这层其实做了。

### 4.2 运行时层（fork Node sidecar）

`plugin:start` 实测（Telegram）：

```
778 ms
{ "error": "Missing required config: Bot Token must be provided", "success": false }
```

这个错误来自 **sidecar 里的 ChannelManager**，说明：

| 环节 | 状态 |
|---|---|
| 壳找到 `src/sidecar/dist/runtime.mjs`（242 KB） | ✅ |
| fork `node.exe` | ✅ **PID 26348，87 MB** |
| stdio 帧握手 | ✅ |
| sidecar 里 `ChannelManager` 起来并做配置校验 | ✅ |

只是 dev 库里的 Telegram 没填真 token。

另外两条：

| 通道 | 结果 | 说明 |
|---|---|---|
| `plugin:status`（未启动的飞书） | `"stopped"` | 真话，不是占位 |
| `plugin:status`（启动失败过的 Telegram） | `"error"` | 状态查询也走了 sidecar |
| `plugin:exec`（未运行时发消息） | `{error: "Plugin ... is not running"}` | **准确指向原因**，不是笼统报错 |

`plugin:exec` 是「agent 回复渠道消息的唯一出口」（`use-channel-auto-reply.ts` 等 6 处调用），
它通了，意味着**收到消息 → agent 处理 → 回复发出去**整条闭环的最后一环在壳侧是通的。

### 4.3 飞书扫码 / 微信扫码

- 飞书：`plugin:feishu:install-start` / `install-poll` 已转发到 sidecar（T-156）
- 微信：`plugin:weixin:login-*` 转发过去会失败 —— sidecar 里没有 `BrowserWindow.capturePage`（T-160 挂账）

### 4.4 UI

设置 → 渠道配置：全局设置（回复人格 / 回复模型 / 启动自动连接 / Shell 授权）+ 渠道列表（8 个，
显示「未配置」）全部正常渲染。

### 4.5 结论

**「渠道能不能用」的答案是：链路全通，填上真凭据就能收发消息。** 唯一明确不可用的是微信扫码登录。

---

## 5. 真缺口清单（11-09 晚复核：105 条，按性质分类）

| 类别 | 条数 | 典型族 | 判定 |
|---|---:|---|---|
| **两侧都没有** | **7** | `process:list/kill/write`、`browser:clear-cookies/import-cookies/set-device`、`commands:load` | **不是移植缺口** —— 主仓同样是空的，壳与主仓一致 |
| 零调用方死通道 | 98 | `plugin:sessions:*`(12)、`hooks:*`(8)、`sync:*`(7)、`team-runtime:*`(7)、`souls:*`(6) | 渲染层没人在调，补了也没人用 |
| 静态未识别但兜底能通 | — | `skills:load` / `skills:scan` / `skills:ensure-builtin`、`extension:storage-*` | 实测正常（见 §0 盲区①），不是缺口 |

**结论：真实功能缺口 0 条。** 剩下的 105 条要么是双方都没有，要么是零调用方。

### 5.1 曾经登记的两条「壳侧未实现」已收

| 通道 | 当初 | 现在 |
|---|---|---|
| `plugin:sessions:list-all` | 兜底猜成 `plugin/sessions-list-all`，worker 不认识 | 实测回**数组 0**（正常通道） |
| `plugin-view:list` | 兜底猜成 `plugin-view/list` | 实测回**数组 0**（正常通道） |

两条都零调用方，当前不影响任何功能。

### 5.2 MCP：**曾**是「看着能用其实不能用」，T-178 已修

`mcp.rs` 起初只实现了 `add / list / remove / update`（配置层），
`connect / disconnect / server-info / all-servers-info` 等 12 条运行时要真起子进程连 server，当时没有。

> **口径订正**：这里原按 `ipc-gap-scan` 写「4 条」，那是**有真实调用方**的部分。
> 主仓 `ipc/mcp-handlers.ts` 实际 **16 条**，本仓 4 条配置层 + 12 条运行时转发。

**当时的风险**：`AgentRuntimeMcpExecutor.cs` 明写 worker **不自己连 MCP server**，
而是通过 reverse-request 让壳去执行 `mcp:call-tool` / `mcp:read-resource`。
壳侧没实现时，**agent 的 `mcp__*` 工具会照常出现在工具清单里，然后每次调用都失败**，
报的还是「壳侧未实现」这种内部错误。

**现在（T-178 + 11-09 晚实测）**：12 条运行时全部转发到 sidecar
（`src/host/mcp/mcp-runtime.ts`，方法表在 `runtime.mjs:7229` 起）。
`mcp.rs:98-111` 的 `RUNTIME_CHANNELS` 就是这 12 条，参数**原样透传不重排**
（8 条收裸字符串 id，4 条收对象）。

新探针 `scripts/probes/mcp-live.mjs` 真起一个 stdio MCP server 走完整闭环，**12/12 全通**：

```
✓ mcp:add 成功              ✓ mcp:connect 成功        ✓ status = connected
✓ list-tools 含 echo/add    ✓ call-tool echo → "__probe_echo__:hello"   ← server 里拼的字符串
✓ call-tool add 2+3 = 5     ✓ disconnect → disconnected

dev 9334 与打包版 9335 双通
```

**这条是硬判据**：`call-tool` 回来的 `content[0].text` 是探针 server 自己拼的字符串，
不是壳侧回显 —— 证明「壳 → sidecar → stdio 子进程 → MCP 协议 → 工具执行」整条链真的通了。

---

## 6. 本轮修掉：产品名残留（T-168 漏网）

审查中发现设置页写着 **Wishful Claw v1.0.6**。`brand.rs` 管的是 OS 层标题（已是对的），
渲染层文案是独立硬编码的，brand 够不着。

| 文件 | 处 | 内容 |
|---|---:|---|
| `settings/SettingsPage.tsx` | 2 | 关于页标题、更新说明 |
| `SplashPage.tsx` | 1 | 启动页 |
| `splash/PersonaSelectPage.tsx` | 3 | 品牌名、欢迎语、页脚 |
| `updater/UpdateDialog.tsx` | 1 | 更新对话框说明 |
| `settings/ShortcutsPanel.tsx` | 1 | 快捷键说明 |

共 8 处，全部改成 `Wishful Work`。

**有意保留**：文件头 `Modified by the Wishful 心相 team for Wishful Claw.` ——
那是上游项目的署名声明（说明这份代码源自 Wishful Claw），改掉等于篡改出处。
另 `WISHFULCLAW_*` 环境变量与 IPC 管道前缀同样不动（改了会和主仓进程撞名）。

验证：dev 壳 HMR 后设置页显示 `Wishful Work v1.0.6`，全文再无 `Wishful Claw`。

---

## 7. 结论

| 用户问的 | 答案 | 证据 |
|---|---|---|
| **渠道沟通** | **主链全通，只差凭据。** 8 个 provider 全部注册；`plugin:start` 未配凭据时回的是 provider 自己的业务错误，不是「壳侧未实现」 | 见 §10.2 |
| **插件安装** | **可用**。装 → 列 → 读入口文件 → 拒重复 → 删，7/7，磁盘清干净 | `install-roundtrip.mjs` |
| **Skill 安装** | **可用**。装 → 列 → 读正文 → 列文件 → 拒重复 → 删，9/9，41 条真实技能库零污染 | `install-roundtrip.mjs` |
| **MCP** | **可用**。真起 stdio server，`call-tool` 回来的是 server 拼的字符串，12/12 | `mcp-live.mjs` |
| 整体功能对等 | 260/365（71.2%）静态覆盖；105 条缺口里**真实功能缺口 0 条** | §5 |

**能拿本仓当日常用吗**：日常主链（聊天、会话、记忆、Skill、插件、渠道、MCP、终端、内置浏览器、
快捷启动、剪贴板增强、文件搜索、定时任务）全部打通。

**还差的**：

| 项 | 性质 |
|---|---|
| 外部文件拖进聊天框 | **真缺口**，T-200 |
| SSH 项目档案页记忆根目录、`mailto:` 外链 | **真缺口**，T-201 |
| 8 渠道真实收发 | 未验，需要真凭据（不是代码问题） |
| SSH 真连接 | 未验，需要可达的 SSH 主机 |
| 内置浏览器真实站点 | 只用 `file://` 验过 |
| LOH 长时间挂机、T-040 空闲淘汰 | 未验，需要长时间运行 |

---

## 8. 怎么复跑

```powershell
# 只读面（不写任何用户数据）
node scripts/probes/subsystem-parity-check.mjs --port 9334   # Skill / 插件 / 渠道 只读
node scripts/probes/panels-runtime.mjs --port 9334           # cron / MCP / 终端 / 浏览器只读
node scripts/probes/ipc-gap-scan.mjs                         # 静态覆盖率

# 真写闭环（全部自清理，`__probe__` 前缀）
node scripts/probes/cron-roundtrip.mjs --port 9334           # 11/11  软删除会留墓碑
node scripts/probes/terminal-roundtrip.mjs --port 9334       #  5/5   真起 PTY
node scripts/probes/mcp-roundtrip.mjs --port 9334            #  9/9   只验配置层
node scripts/probes/mcp-live.mjs --port 9334                 # 12/12  真连 stdio server
node scripts/probes/pane-roundtrip.mjs --port 9334           # 10/10  真子 WebView
node scripts/probes/install-roundtrip.mjs --port 9334        # 16/16  Skill + Extension 真安装
```

> **安全边界不同，跑之前看清楚**：
> `install-roundtrip.mjs` 会**真的往 `~/.agents/skills` 装东西再删** —— 那是全局共享目录，
> 跟正在跑的正式版共用。脚本保证装完立删、并复查总数回到起点，但**探针中途被杀会留残留**，
> 下次跑开头会自动清理 `__probe_skill_*`。
> 其余探针只动 dev 数据目录。
> `mem-under-load.mjs` 是唯一有**真实会话副作用**的（会发消息建会话）。

---

## 9. 快捷启动 / 剪贴板增强 / 文件搜索：三个子系统（✅ 已全部迁完，2026-11-09 复核）

> **本节写于 T-173（11-09 上午），记录的是「一条都没迁」当时的状态。**
> 下面第 9.1–9.6 全部内容**保留作历史**，不要当成现状读。
>
> **2026-11-09 17:50 复核结论**：T-174 / T-175 / T-176 / T-177 已把这四个子系统全部迁完，
> 加上 T-197 修掉热键冲突，**现在四个都可用**。实测证据见
> `docs/plans/t3-iter-3/requirements/T-197.md §三`。

### 9.0 现状（2026-11-09 17:50 实测，替代下面 9.1 的旧结论）

`node scripts/probes/cdp-eval.mjs --port 9334 --file .wishful-claw/notes/subsys-probe.js`

| 子系统 | 壳侧通道 | 实测 |
|---|---:|---|
| 快捷启动 | **25 条**（`launcher::mod.rs`） | `get-config` / `get-custom-apps` / `get-recent` / `get-*-status` / `detect-everything` / `search "微信"` **全部 ok**，搜索真命中 2 个应用 |
| 文件搜索 | **6 条** + 2 条联动 | `count` = 36020 个文件；`query "readme"` 557 ms 返回 `{hits, ok}` |
| 剪贴板增强 | **11 条**（`clipboard.rs`） | `get-history` = **26 条真实记录**，捕获线程在真跑 |
| 主窗口配置 | **2 条** | `get-config` 返回 `{accelerators, enabled, hideWindowOnLaunch}` |

**唯一的问题（已修，T-197）**：启动器的默认键 `Alt+Space` 与正式版撞车，
`RegisterHotKey` 进程级独占导致 dev 壳**每次启动都注册失败**
（日志 `HotKey already registered`，07:51 → 09:12 共 5 次一次不落）。
用户按 `Alt+Space` 弹出的是正式版，于是看起来像「快捷启动没迁过来」。
修法：dev 实例默认键改 `Alt+Shift+Space`，prod 不动。
修后实测 —— 模拟按键 `Alt+Shift+Space`，CDP `/json/list` 里出现
`{"title": "Quick Launcher", "url": ".../launcher.html"}`，窗口真的弹出来了。

---

### 9.1 历史：实测（T-173 时期，CDP 9334）

```
clipboard:get-config     => 在壳侧没有实现（兜底猜成 clipboard/get-config，worker 不认识）
launcher:get-config      => 在壳侧没有实现（兜底猜成 launcher/get-config，worker 不认识）
main-window:get-config   => 在壳侧没有实现（兜底猜成 main-window/get-config，worker 不认识）
clipboard:get-history    => 在壳侧没有实现（兜底猜成 clipboard/get-history，worker 不认识）
launcher:get-custom-apps => 在壳侧没有实现（兜底猜成 launcher/get-custom-apps，worker 不认识）
file-search:status       => 在壳侧没有实现（兜底猜成 file-search/status，worker 不认识）
```

设置 → 快捷键面板：三个 tab（主窗口 / 剪贴板增强 / 快速搜索）**都在，内容全空**。
根因在 `ShortcutsPanel.tsx:27-36`：三个 `invoke` 都抛，`setState` 不执行，
config 永远是初始的 `null`，后面 `config ? <编辑器/> : null` 全部渲染成空。

### 9.2 账目

| 子系统 | 主仓实现 | 主仓通道 | 本仓通道 | 本仓窗口 |
|---|---|---:|---:|---|
| 剪贴板增强 | `clipboard-enhancer.ts` 656 行 | 12 | **2**（只有图片读写，且是给聊天窗「复制图片」用的） | ❌ 无 |
| 快捷启动 | `quick-launcher.ts` + `quick-launcher/` 3 文件 + `lib/everything-search.ts` | 21 | **0** | ❌ 无 |
| 文件搜索 | `quick-launcher/file-search.ts` 278 行 | 8 | **0** | ❌ 无 |
| 主窗口配置 | `main-window-config.ts` | 2 | **0** | — |
| | **合计** | **43** | **2** | |

> **两个口径别混**：43 是主仓**全部通道数**（去掉本仓已有的 2 条 = 41 条缺口）；
> `login_item.rs:15` 写的「分母外共 40 条，壳侧未处理 37 条」是按**渲染层有调用方**统计的，
> 两个数不同是因为有些通道只在主仓侧存在、本仓渲染层没写调用。
> 判优先级看 43，判「用户能不能感知到」看 36（T-152 §一 的分域实测）。

### 9.3 渲染层还在，壳侧是空的

三个多页入口在 `vite.renderer.config.mts:55-57` 里配着：

```ts
launcher:       resolve(REPO, 'src/renderer/launcher.html')
clipboard:      resolve(REPO, 'src/renderer/clipboard.html')
'file-search':  resolve(REPO, 'src/renderer/file-search.html')
```

源码也都在：`src/renderer/src/launcher/main.tsx`、`clipboard/main.tsx`、`file-search/main.tsx` + `result-list.tsx`。
**缺的是壳侧「把窗口建出来」这一步** —— `main.rs` 只建 `main`，`plugin_view.rs` 只建插件视图，
没有任何代码碰这三个 label。

### 9.4 三个子系统各自的技术难点（这是工作量评估的根据）

| 子系统 | 机制 | Tauri 侧要做的 |
|---|---|---|
| **剪贴板增强** | 主仓 250 ms 轮询（文本）/ 1000 ms（图片），`clipboard.readText()/readImage()`，历史落盘 `clipboard-images/` | `arboard` 已在依赖里且已被 `clipboard.rs` 用，**轮询直接可做**；难点是无边框透明置顶窗 + 失焦自动隐藏 + 全局快捷键 |
| **快捷启动** | 应用索引、自定义应用、最近使用、唤醒快捷键 | 建窗 + 全局快捷键（`tauri-plugin-global-shortcut`，**本仓 Cargo.toml 还没有**）+ 开始菜单/注册表遍历 |
| **文件搜索** | 走 `es.exe`（Everything 的命令行工具），`execFile` 带参调用、解析输出；另有 exe 探测（注册表卸载项 → 常见安装位 → PATH） | `std::process::Command` 直接能跑，**不需要 FFI**。真正的工作量在探测 + 分类 + 图标提取 |

**共同缺口**：

1. **全局快捷键**：本仓无 `tauri-plugin-global-shortcut`。主仓用 Electron `globalShortcut`。
   注意「注册失败」（被别的软件占用）必须有回退提示 —— 主仓 `registerShortcut()` 返回布尔，
   失败时面板要显式告诉用户，不能静默。
2. **多窗口生命周期**：三个窗口都是 `frame:false / skipTaskbar:true / show:false` 的弹出层，
   位置要跟随光标屏（`clipboard-enhancer.ts:585` 的 `bounds`）。
3. **窗口拒绝被 ESC 之外的方式关闭**：主仓是 hide 不是 close，
   `clipboard:hide` / `launcher:hide` / `file-search:close` 三条就是干这个的。

### 9.5 为什么这条比 SSH / 终端更值得先做

~~SSH 28 条、终端 5 条本仓**根本没有 UI 入口**，补了也没地方点。~~
~~这三个不一样：**UI 入口全在，用户能直接点进去看到空白**。属于「看得见的坏」。~~

> FIXME 2026-11-10 勘误：上面这段是错的。
>
> - **SSH / 终端面板组件全在**：`components/settings/SshPanel.tsx`、`SshConnectionDialog.tsx`、
>   `components/terminal/AgentSshTerminal.tsx`、`BottomTerminalDock.tsx`、`LocalTerminal.tsx`，
>   另有 `stores/ssh-store.ts`。主窗口里**点得到**。
> - **28 条这个数字也不对**。SSH 侧错误分两类：
>   `id is required` / `Connection not found` 属**参数问题**（通道在、校验对）；
>   真正缺的只有 4 条：`ssh:connection:get-secrets`、`ssh:exec-output`、
>   `ssh:fs:upload:events`、`ssh:fs:transfer:events`，加 `ssh-window:open`。
> - **误判根因**：探针用了斜杠式 `ssh/connection/list` 而非冒号式 `ssh:connection:list`，
>   把「方法名写错」当成了「功能缺失」。终端同理（`terminal:create` 实测 OK）。
>
> 结论修正：SSH / 终端**不是**「补了没地方点」，而是**能用但边界有洞**。
> 真正「看得见的坏」现在是 `commands:load`（斜杠命令静默失败）与 `process:*` 四通道（后台进程面板）。

### 9.6 拆解建议

| 编号 | 范围 | 依赖 |
|---|---|---|
| T-174 | 剪贴板增强：轮询捕获 + 历史落盘 + 面板窗口 + `clipboard:*` 10 条 | `arboard`（已有） |
| T-175 | 快捷启动：`launcher:*` 20 条 + 应用索引 + 窗口 | 全局快捷键插件 |
| T-176 | 文件搜索：`file-search:*` 8 条 + `es.exe` 探测 + 窗口 | Everything（用户自装，需降级提示） |
| T-177 | `main-window:*` 2 条 + `hideWindowOnLaunch` 真落地（顺带补 T-070 欠的 `--hidden` 启动语义） | 无 |

**顺序理由**：T-174 无外部依赖、能立刻见效；T-177 只要 4 条但牵扯开机自启的参数写入，
和 `login_item.rs` 里挂着的债是同一笔，一起收；T-175 要引新依赖，放后面；T-176 依赖用户装 Everything，最后做。

---

## 10. 2026-11-09 晚：打包版全量复核

> 环境：dev 壳 PID 26716（CDP 9334，数据目录 `.wishful-work-dev`）；
> 打包版（CDP 9335，数据目录 `.wishful-work`）。
> 正式版进程全程未碰。

### 10.1 三块「能不能真的用」的硬验证

前面 §2 / §3 只能证明「校验在跑、列表能读」。今晚补了三个**真写闭环**探针，
判据都是「磁盘/子进程/协议层面拿到真实结果」，不是「返回 200」：

| 探针 | dev | 打包版 | 硬判据 |
|---|---:|---:|---|
| `install-roundtrip.mjs`（Skill） | 9/9 | 9/9 | `skills:read` 读回源文件正文；`list-files` 含附带文件；删完磁盘目录不存在 |
| `install-roundtrip.mjs`（Extension） | 7/7 | 7/7 | `read-asset` 读回 `ui/index.html` 内容；删完列表回起点 |
| `mcp-live.mjs` | 12/12 | 12/12 | `call-tool echo` 回来的是**探针 server 里拼的字符串**，不是壳侧回显 |

**Skill 是全库共享的**：`SkillCatalog.SkillsDirectory()` 是 `%USERPROFILE%\.agents\skills`，
**不按数据目录隔离**（Extension 则走 `WishfulClawDataDir.Root\extensions`，是隔离的）。
所以探针装的是兄弟真实的 41 条技能库，名字带 `__probe_skill_<时间戳>`、跑完立删，
并复查总数回到 41。

### 10.2 渠道：链路通了，回的是 provider 自己的业务错误

这是比「列表能读」强得多的证据 —— 未配凭据时 `plugin:start` 回来的是：

```
Telegram  Missing required config: Bot Token must be provided
飞书        Missing required config: App ID and App Secret must be provided
```

这两句出自 sidecar 里的 provider（`src/host/channels/providers/*`），
说明 **壳 → sidecar → channel-manager → provider 校验** 整条链是通的，
只差真凭据。壳侧没工作的话，报的会是 `壳侧未实现` 或握手超时。

8 个 provider 全部注册：`weixin-official` / `feishu-bot` / `qq-bot` / `dingtalk-bot` /
`wecom-bot` / `telegram-bot` / `discord-bot` / `whatsapp-bot`。

### 10.3 打包链核查（能否装到别的机器）

`sidecar.rs:390` 的 dev 段用的是 **`env!("CARGO_MANIFEST_DIR")`（编译期常量）**，
所以在**打包机上**跑打包版 exe 时，源码树那条分支仍然命中
（今晚实测 sidecar 命令行就是 `D:\claw\wishful-work\src\sidecar\dist\runtime.mjs`）。
装机版上该路径不存在，自然落到 `exe/resources/sidecar/runtime.mjs`。

两条路都验过了：

| 检查 | 结果 |
|---|---|
| `release/sidecar/runtime.mjs` vs `src/sidecar/dist/runtime.mjs` | SHA256 **完全一致** ⇒ 本机验打包版等效 |
| `resources/sidecar/{runtime.mjs,node.exe}` | 齐（335 KB / 87 MB） |
| `resources/worker/{WishfulClaw.Worker.exe,e_sqlite3.dll}` | 齐（19.6 MB / 1.9 MB） |
| 安装器 | `Wishful Work_1.0.6_x64-setup.exe` 36.7 MB |
| `build-tauri.mjs` 自保 | 步骤 2 强制重建 sidecar；校验 bundle 里无 `from "electron"`；`resources/` 每个文件必须在 `bundle.resources` 里映射；装完复查 `exe/sidecar/*` |

⇒ **打包链是可靠的**，装到别的机器不会因为缺 runtime.mjs 而「能配置不能启动」。

### 10.4 本次新发现的两个真缺口

| 编号 | 内容 | 严重度 |
|---|---|---|
| **T-200** | 外部文件拖进聊天框**完全没有反应** | 高（日常操作） |
| **T-201** | `window.electron` 兼容层缺 `process.env` / `shell.openExternal`：SSH 项目档案页记忆根目录恒空、`mailto:` / `tel:` 点了没反应 | 中 |

两个都是**渲染层依赖 Electron preload 特有 API** 造成的，功能在主仓可用、本仓失效。
详见 `docs/plans/t3-iter-3/requirements/T-200.md`、`T-201.md`。

## 11. 2026-11-09 深夜：三单收口 + 设置页全扫量具

§10 之后又落了三单，全部验证过。

### 11.1 T-212 MCP 设置页整页崩

`~/.wishful-work-dev/mcp-servers.json` 里有一条 `null`（早期写入失败留下的），
`mcp-panel.tsx` 首项直接读字段 ⇒ 整页进错误边界。

**真正阴的是错误边界本身是死的**：`ErrorBoundary` 的「重试」只做
`setState({ hasError: false })`，children 复用同一个 React 子树 —— 挂载期崩溃原地复现，
点一百次也回不来。改成用 `attempt` 计数当 children 的 key，强制重挂载。

根因侧同时补三道：`mcp.rs` 的 `load_persisted` 过滤非对象元素并标脏写回、
`apply_add` 拒 `Null` payload、`mcp-store.ts` 新增 `isServerConfig` 守卫。

实测：重启 dev 壳后 `mcp-servers.json` 从 `[\n  null\n]` 自愈成 `[]`，面板回到正常空态。

### 11.2 T-213 跟随主仓同步 S-316 / S-318 / S-321

用 `sync-from-main.mjs` 从主仓 HEAD 覆盖 6 个 provider 层文件。最要命的一条：

> `provider-store-helpers.ts` 缺「`activeProviderId` 指向已移除 preset 就拨正」的兜底，
> `getActiveProvider()` 返回 `null` ⇒ **所有 inherit 会话发不出消息**。

顺带补上 `oauthConfig` / `ui` 投影、`REMOVED_BUILTIN_IDS`、`requestOverrides` 请求头，
同步 `tests/provider-presets/legacy-upgrade-suite.ts`（`test:provider-presets` 唯一失败原因）。

### 11.3 T-215 「授权 AI 服务商」整链下线

T-213 补进 `REMOVED_BUILTIN_IDS` 之后，那个面板的数据源就没了 ——
点进去**除了标题一个字符都没有，连空态提示都没有**，不报错，不崩，
只是永远空白。这种空壳比崩溃难发现得多。

查主仓 HEAD 确认 `ProviderAuthPanel.tsx` 早已不存在（S-318 / S-321 下线整套 OAuth 登录），
本仓的引用闭包又是闭合的，于是整目录删 `lib/auth/`（8 文件 ~64 KB）+ 面板 +
3 个已下线 provider 预设 + 对应 locales/store 字段。
`quota-store.ts` 保留 —— `ModelSwitcher.tsx` 在用，是本仓自己的额度指示器。

### 11.4 新量具：设置页 tab 全扫

`scripts/probes/settings-tab-sweep.mjs`。逐个点开 tab，量 `document.body.innerText.length`，
命中「这个设置页出错了」即判崩，自动点「返回主界面」重开继续。

```
tab 总数 18 / 崩溃 0 / 疑似空白 0 / 重开设置页 0 次
```

**两个坑**（写进脚本注释了）：

1. 侧边栏「设置」按钮的文本是**裸 text node**（「设置\nv1.0.6」），没有叶子元素包着 ——
   按「找最内层文本元素」永远 `NOT_FOUND`，只能按 `button` 前缀匹配
2. 设置页**没有 `<main>`**，不能按「取导航容器的兄弟」量面板 —— 直接量整页字符数，
   导航栏本身固定约 170 字符，所以阈值取 150

### 11.5 全量回归

| 项 | 结果 |
|---|---|
| `cargo test --bin wishful-work` | **482 passed / 0 failed / 1 ignored** |
| `npm test -- --ts-only` | **81/81** |
| `npx tsc -p tsconfig.web.json --noEmit` | exit 0 |
| `node scripts/check-mojibake.mjs` | 2593 文件 0 命中 |
| `settings-tab-sweep.mjs` | 18 tab / 0 崩 / 0 空白 |

> 注：`cargo test` 在 PowerShell 里常返回 exit code 1，但 `test result: ok`。
> 这是 cargo 把进度写 stderr、PowerShell 包成 `NativeCommandError` 的老毛病，
> **看 `test result` 行，不看 exit code**。上一轮把 `mcp::` 判成「失败项未知」就是这么来的。

### 11.6 仍挂账

| 编号 | 内容 | 性质 |
|---|---|---|
| T-214 | 代码图谱下载通道（本仓源码 codegraph 零引用） | 待做主仓定方案 |
| T-209 | 团队运行时 7 条通道 | **已开单**。`window.api.teamRuntimeCreate` 等七个方法**运行时全 undefined，却有 7 个调用点**（`runtime-client.ts`）。主仓也是断的。等兄弟定要不要修。量具见 §14 |
| ~~`memory/list` 判定~~ | **已结**（§12.2）：renderer 根本没有这个方法，是探针自己编的，不是缺口 |
| 长挂机 LOH 堆积 / T-040 闲置淘汰是否真触发 | **空载半边已结**（§13：12 小时 LOH 0.0、recycled 恒定）；**带会话半边仍未验**，T-040 淘汰逻辑一次没跑过 |
| — | 同病 4 处内存订阅（`search-dialog.tsx:47`、`recent-sessions.ts:7`、`DispatchDialog.tsx:54`、`TaskDetailPane.tsx:47`） | 低 |

**T-214 的判断**：主仓把 `codegraph/win-x64.zip` 下到 `{dataDir}/plugins/codegraph/`，
引擎自己起内置 MCP server。本仓 T-186 已把 plugin-asset 改成「插件清单声明资产，
主程序只当通用下载器」—— 所以恢复这条**不是搬代码**，是给 codegraph 插件写一份
`extension.json` 再让设置页认它。兄弟 11-09 10:48 的原话是「图谱本身不归我们管，
下载安装这些还可以保留」，据此**只做下载通道，不做引擎**。

## 12. 2026-11-09 深夜：功能可用性总验收（兄弟问「都能用了吗」的正面回答）

上一轮把「有哪些缺口」数清楚了。这一轮反过来做一遍：**逐子系统真跑，拿运行时的真数据说话**。
dev 壳 PID 8772 / CDP 9334 / 数据目录 `~/.wishful-work-dev`，正式版全程没碰。

### 12.1 全绿清单（本轮亲验，不是历史记录）

| 子系统 | 探针 | 结果 |
|---|---|---|
| SSH | `ssh-panel-runtime.mjs` | 分组 0 / **连接 1 条真数据** / 会话 0；写通道注册（`connection:test` 回 "Connection not found" = 通道在、校验对） |
| 终端 | `terminal-roundtrip.mjs` | create → get → **回显里真出现命令输出** → kill → 活动会话回到 0，**5/5** |
| 定时任务 | `cron-roundtrip.mjs` | add → list → 读回 → toggle → delete → 墓碑可见，**11 条全绿**；`schedule` 是对象不是双重编码字符串 |
| MCP | `mcp-roundtrip.mjs` | add → list → 读回 `command`/`args` → **重复 id 被拒** → remove → 回到 0，**9/9** |
| 记忆 | `memory-runtime-check.mjs` | `read` 869 字 / `search` FTS / `entries` 5 条 / `entries-by-status` / `demotion-candidates`，**5/5** |
| Skills | `skills-channel-check.mjs` | `skills:list` **41 条真技能**；`read(create-extension)` 3042 字；`list-files` 3 个文件（含 19343 字节的 .py） |
| 插件/渠道/素材 | `subsystem-parity-check.mjs` | 15 条探测，**异常 0**；`plugin:list` 8 / `plugin:list-providers` 8 / `plugin-asset:catalog` 1；两条写链路按预期拒绝（`No SKILL.md found`、`Extension source folder not found`） |
| 面板 | `panels-runtime.mjs` | MCP 状态 / 终端列表 / 浏览器设备模拟，全绿 |
| 快捷启动 | `launcher:*` 直调 | `launcher:search {query:'note'}` **4 条真命中**（OneNote / Sticky Notes / Git Release Notes，带 compact 与 initials） |
| 设置页 | `settings-tab-sweep.mjs` | 18 tab / 0 崩 / 0 空白 |
| 界面文案 | `check-i18n.mjs` | **0 缺口**（详见 §12.3） |
| 打包版 | `verify-packaged.mjs --full` | **17/17**（剪贴板 5/5、sidecar 67 方法全注册） |

**所以兄弟问的「渠道沟通 / 插件安装 / skill 安装」三样：安装与配置链路全部真闭环，
渠道差的是真凭据（§4.5 的老结论没变），不是壳的问题。**

### 12.2 修掉一个「假缺口」：`memory/list`

`memory-runtime-check` 一直有一行红：`memory/list → Unsupported method`。
`§11.6` 把它挂成「未定性」。这轮定性了 —— **是我自己的错，不是壳的缺口**。

`grep 'memory/' src/renderer/src` 全仓，renderer 只调五个方法：

```
memory/read   memory/search   memory/entries   memory/entries-by-status   memory/demotion-candidates
```

**没有 `memory/list`。** 探针是自己编的方法名。同一个坑踩了两次
（上一版编的是 `memory/hot-read`，真实是 `memory/read`）。

已从探针里删掉，并把教训写进文件头：**报「缺口」之前先证明真有调用方。**

### 12.3 i18n：两版假阳性之后归零

T-215 删了 32 行 ×2 语言包，最怕留下「代码还在 `t('xxx')`、key 被删、界面显示原始 key」。
写检查脚本时**自己错了两版**：

* v1 只查 `settings` 一个 ns ⇒ 误报 84 条 `skills.*`（真实在 `chat` ns）
* v2 补了文件级 ns，漏了 `t('key', { ns: 'common' })` 这种 options 写法 ⇒ 误报 43 条

最后归零靠把 i18next 的两条规则建模进去：

* **复数后缀**：`count` 让 key 解析成 `key_one` / `key_other`。`assistantMessage.editedFiles`
  只有这两个后缀、没有 base，**完全正确**，主仓同一行也一样。
* **`fallbackNS: 'common'`**（`locales/index.ts:57`）：任何 ns 查不到都去 common 兜底。

不建模这两条，工具会永远红着 3 条假阳性，人就习惯性忽略 —— **狼来了比不检查更坏**。

落地为 `scripts/check-i18n.mjs`，只有「高危」（无兜底且无翻译）才 exit 1。

### 12.4 worker managed 慢涨：**定性为「GC 未触发」，不是泄漏**

这是本轮最硬的一条，之前一直接受不了「4.0 MB → 9.6 MB 单调爬」这个现象。

**旧判据（错）**：看 `managed`（当前存活）。它只涨不跌就疑泄漏。

**新判据（对）**：看 `recycled = totalAllocated − managed`（已回收量）。
无泄漏时它只随分配规模走；有泄漏时会被「回收不掉的存活对象」拉低。

四个采样点（21:30 → 21:56）：

| 时刻 | managed | allocTotal | **recycled** |
|---|---:|---:|---:|
| 21:30 | 4.0 | 50.0 | **46.0** |
| 21:50 | 9.6 | 55.4 | **45.8** |
| 21:52 | 10.2 | 56.0 | **45.8** |
| 21:56 | 14.1 | 59.9 | **45.8** |

**recycled 一个字节没动**（45.8），而 managed 涨了 10 MB。这 10 MB 全是我跑探针
（cron / mcp / terminal 真写）新分配、GC 还没轮到的对象。

**决定性证据**：50 秒后再采一次 ——

```
21:56:47  worker managed=2.6MB   recycled=60.3MB   loh=1.9MB
```

**managed 从 14.1 自己掉回 2.6，掉了 81%**。GC 一跑就归零，没有任何东西抓着不放。

所以 `§11.6` 那条「长挂机 LOH 堆积」的待办可以降级：**LOH 全程恒定 1.8~1.9 MB，
frag 0.0，T-033 的 CompactOnce 在生效**。真正的观察窗口不是 20 分钟，是**挂满 8 小时**，
而且判据换成 recycled 而不是 managed。

### 12.5 量具改进：采样器加 `workerRecycledMB`

`long-run-sampler.mjs` 的 CSV 与控制台输出都加了这一列（附 Δrecycled）。
以后长挂机第一眼看这列的斜率：**平的 = 无泄漏**，往下掉 = 有对象抓不住。

### 12.6 结论

**「主仓已有的完整功能」在本仓 Tauri 壳下，除了三样，全部可用：**

| 缺口 | 性质 | 能不能修 |
|---|---|---|
| 渠道语音出站（主仓 S-352） | 本仓未迁 | 能，但要真凭据才验（飞书 opus / 微信 silk），盲改等于交假功能 |
| 代码图谱（T-214） | 架构决策不做 | 等主仓改造成标准 `extension.json` 插件 |
| 文件搜索 | 通道就绪，差 Everything 本体 | `supported:true` / `detected:false`。**现行方案是引导用户去下载，这个不变**；换开源内核见 T-204（长期观察） |

---

## 13. 2026-11-10 早：12 小时空载长挂机 —— §11.6 那条待办的正面回答

> 环境：dev 壳 PID **8772**，启动 **11-09 21:04**，采集 **11-10 08:5x**，连续 **约 11 小时 50 分**。
> CDP 9334，数据目录 `.wishful-work-dev`。正式版进程全程未碰。
> 这次不用专门挂机 —— 壳自己跑了整夜，等于白捡一次长挂机。

### 13.1 worker：三个指标全部冻住

```
pid            32664
workingSet     69.3 MB
managed        6.4 ~ 6.7 MB      ← 两次采样抖动 0.3 MB
heap           5.2 MB
fragmented     3.9 MB
largeObjectHeap 0.0 MB          ← 12 小时一次都没涨
totalAllocated 124.3 ~ 124.5 MB
sessionCount   0
```

**按 §12.4 定的判据算 recycled = totalAllocated − managed**：

| 采样 | totalAllocated | managed | recycled |
|---|---:|---:|---:|
| 第一次 | 124.3 | 6.4 | **117.9** |
| 第二次（约 1 分钟后） | 124.5 | 6.7 | **117.8** |

**recycled 恒定 117.8–117.9 MB，差 0.1 MB。** 管理堆在 12 小时里一直维持在个位数，
LOH **0.0 MB** —— 连 1.8 MB 的那个固定占用都没出现（因为整夜没截过图、没读过图）。

### 13.2 renderer：5 轮 GC，每轮 0.00 MB

```
第 1 轮 GC 后: jsHeap  117.2 MB  total  119.5 MB  nodes   758
第 2 轮 GC 后: jsHeap  117.2 MB  total  119.5 MB  nodes   758
...
第 5 轮 GC 后: jsHeap  117.2 MB  total  119.5 MB  nodes   758

jsHeap  117.2 → 117.2 MB，累计 0 MB，每轮 0.00 MB    ✅ 无泄漏
DOM 节点 758 → 758（Δ+0）                            ✅ 稳定
主 renderer private: 317.7 → 277.7 MB（Δ-40.0）      ← GC 还回来 40 MB
```

**117.2 MB 的 jsHeap 在 GC 后一动不动**，说明全是活对象，不是垃圾堆着没收。

### 13.3 和 11-05 那天比

| 指标 | 11-05（灾难） | 11-10（12 小时后） | 倍数 |
|---|---:|---:|---:|
| worker WS | **2053.1 MB** | **69.3 MB** | **29.6x** |
| worker managed | **1313.4 MB** | **6.4 MB** | **205x** |
| worker frag | **767.4 MB** | **3.9 MB** | **197x** |
| worker LOH | 未测（frag 就是 LOH 空洞） | **0.0 MB** | — |

**「几分钟涨到 2–4G」这条现在复现不出来了** —— 12 小时 69 MB。

### 13.4 这条的盲区（必须写清楚，别当全结论读）

`sessionCount = 0`：整夜没发过消息，worker 里**一个会话条目都没建**。

所以这条只证明了：

* ✅ **空载 12 小时不涨**
* ✅ 壳本身、sidecar、webview 的空转开销稳定
* ✅ T-033 的 LOH CompactOnce 在没触发场景下也不污染指标

**没证明**：

* ❌ 「发过消息的会话挂 12 小时不涨」—— T-127 只测了两轮，managed 回落靠的是 GC 被触发
* ❌ **T-040 闲置淘汰（2 小时 + 上限 8 条）从未真触发过** —— 没有会话，淘汰逻辑一次都没走
* ❌ 反复截图 + 读图之后 LOH 是否重新堆积 —— 本夜无截图

要补这两条，得**带着会话挂机**：建几个会话各发一轮消息，然后静置 4 小时以上，
看 `sessionCount` 是否被 Timer 从 N 降到 0、recycled 是否跟着降。
**这是一个需要兄弟配合的动作**（得让壳开着别关），我这边随时能采。

### 13.5 顺手记一个进程分辨陷阱

`Get-Process -Name msedgewebview2` 会把**正式版和 dev 壳的 webview 混在一起**：

```
1448, 4824, 11492, 13240, 15332, ...  11-09 08:02 / 08:03 启动  ← 正式版（兄弟在用）
8952, 11380, 14504, 15032, 24440, 26196  11-09 21:04 启动      ← dev 壳主窗口组
7656, 8036, 12440, 13072, 14744, 16536   11-09 22:09 启动      ← dev 壳后起的（另一个窗口）
 8772                                    11-09 21:04 启动      ← wishful-work.exe 本体
```

**按名字数进程会得出「32 个进程 1188 MB」的假数**，那是两个应用加一起。
判归属只认**启动时间 + 父进程**，或者直接看 `wishful-work.exe` 的子进程树。
`probes/proc-tree.mjs` 就是干这个的。

（另外 22:09 那批是 dev 壳自己后起的 —— 具体是哪个窗口没追，不是异常，先记一笔。）

---

## 14. 2026-11-10：`window.api` 契约量具 —— 一次把「假声明」这类问题扫干净

### 14.1 为什么做这个

T-209 挖出来的坑不是「团队功能没实现」，而是**实现没有、声明却在**：

`window-api.d.ts:81-87` 大大方方写着七个 `teamRuntime*` 方法，注释还标着
`// Team runtime IPC stubs`。于是 **`tsc` 全绿**，编辑器有补全，代码能编译能打包 ——
问题只在用户真撞上时炸。

**`tsc` 校验的是「声明」，不是「壳里到底有没有」。** 这类缺口靠类型系统永远查不出来，
必须拿运行时真值去对。

### 14.2 量具：`scripts/probes/api-contract-audit.mjs`

`npm run audit:api`（默认 CDP 9334，需 dev 壳在跑）。

三方对照，四象限分类：

| | 运行时**有** | 运行时**无** |
|---|---|---|
| **有调用方** | ✅ 正常 | 🔴 **一定会崩**（exit 1） |
| **无调用方** | ℹ️ 补声明 | ⚠️ 死声明（删掉或补实现） |

实现上两个细节值得记：

1. **d.ts 解析按大括号深度走，不按行号** —— 声明块会随功能增删上下移动，写死行号下次就错位。
2. **调用方扫描排除 `.d.ts` 自身**，否则声明处自己被算成一个调用点，把死声明误报成红色。

### 14.3 首次运行结果

```
d.ts 声明   24 个
运行时实有  16 个

✅ 两边都有              16
🔴 会崩（有调用方但运行时没有） 7   → 全是 teamRuntime*
⚠️ 死声明                 1   → shell
ℹ️ 未声明                 0
```

**16 个 ✅ 里，`invoke`（62 处）和 `workerRequest`（79 处）承担了绝大部分调用量** ——
这两条是壳与渲染层的真正主干，都在。

### 14.4 顺手清掉 `shell` 死声明

`window.api.shell: { openExternal, showItemInFolder }` 声明了，本仓运行时没有。
查下去发现：

* 本仓渲染层 `window.api.shell` **0 处调用**
* **主仓渲染层也是 0 处**，主仓 `src/preload/index.d.ts:41` 同样只有声明
* 主仓 preload 的**实现文件里也没有** `shell:`

即「两边都是只声明不实现，且都没人用」。因为 `openExternal` 这类需求在本仓走的是
`launcher:*` / `plugin:*` 通道，不经 `window.api.shell`。

**已删。删后 `tsc -p tsconfig.web.json --noEmit` exit 0。**

### 14.5 放了但没进门禁

`audit:api` **不进 `ci:checks`** —— 它要 CDP 连活着的 dev 壳取运行时真值，
离线 CI（GitHub runner）上跑不了。定位是「本地体检」，不是提交门禁。

真正要守住的话，正确的做法是在**打包版验证组**（`verify-packaged`，T-203/T-216 那套）里加一步，
因为那里天然有活壳。这条先记着，没做。

### 14.6 已知例外名单：为什么量具必须能「变回绿」

第一版写完是 `exit 1`（有红就红）。但其中 7 个就是 T-209 那批**等决策**的项 ——
于是这个量具从此每次都红。

**永远红等于没红**：两次之后没人再看输出，新冒出来的真问题就混在里面被无视了。

改成 `KNOWN_RED` 名单：

* 名单内 → 照常打印并标 `[已知 T-209]`，**不算本次不通过**
* 名单外 → `✗ 未登记的新增缺口`，exit 1
* 名单里的项已经修了 → 打印 `🧹 已不红，从名单移除`，提醒清理（**不让名单腐烂**）

现在跑出来是 `✓ 没有未登记的新增缺口`，exit 0。这条设计以后所有量具都该照抄：
**例外要显式登记，且要有「过期提醒」，否则例外名单会变成新的垃圾场。**
