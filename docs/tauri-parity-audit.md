# Tauri 壳功能对等审查（T-173）

> 2026-11-09 · 本仓 `wishful-work` · dev 壳 CDP 9334
> 量具：`scripts/probes/subsystem-parity-check.mjs`（本轮新建）+ `ipc-gap-scan.mjs`
> 结论一句话：**渠道、插件、Skill 三条主链全部打通，能走到底；缺口集中在 SSH / 终端 / 浏览器设备模拟，都是主仓侧就没有或需要重写子系统的部分。**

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

## 1. 覆盖率现状（比 11-07 那份涨了 12 个百分点）

| 指标 | 11-07（T-068） | 现在（T-173） |
|---|---:|---:|
| 权威分母 | 365 | 365 |
| 壳侧覆盖 | 153（41.9%） | **198（54.2%）** |
| 缺口 | 212 | **167** |
| ├ 有真实调用方 | 68 | **46** |
| └ 零调用方 | 144 | 121 |

涨的部分主要来自 `channel.rs`（渠道配置层）、`extension.rs`、`skills.rs`、`mcp.rs` 四个模块。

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

## 5. 真缺口清单（46 条，按能不能补分四类）

| 类别 | 条数 | 族 | 判定 |
|---|---:|---|---|
| 主仓有、Rust 侧没写 | ~28 | `ssh:*`（28） | 移植缺口，但本仓没有 SSH 面板入口 |
| 同上 | 12 | `mcp:*` 运行时层 | **能配置、能列工具，一用就断**（见 §5.2） |
| 两边都没有 | 4 | `process:list/kill/write`、`commands:load` | 渲染层单方面在调，不是移植缺口 |
| 协议不对等 | 3 | `browser:clear-cookies/import-cookies/set-device` | WebView2 的 `<webview>` 不支持这些 |
| 独立大工程 | 5 | `terminal:*` | 要引入 `portable-pty` 重写 PTY 会话层 |
| 零调用方 | 121 | — | 死通道，补了也没人用 |

### 5.1 本轮新发现的两条「壳侧未实现」

| 通道 | 实测 | 调用方 |
|---|---|---|
| `plugin:sessions:list-all` | 兜底猜成 `plugin/sessions-list-all`，worker 不认识 | **零** —— 只在 `channels.ts:172` 和路由表登记 |
| `plugin-view:list` | 兜底猜成 `plugin-view/list`，worker 不认识 | **零** —— 只在 `channels.ts:120` 和路由表登记 |

`plugin_view.rs` 只实现了 `plugin-view:open`，同族的 `list` / `close` / `status` 都没做。
因为渲染层没人调，**当前不影响任何功能**，但属于「登记了却没实现」的账，留给以后做多窗口时一起收。

### 5.2 MCP 是唯一「看着能用其实不能用」的地方

`mcp.rs` 实现了 `add / list / remove / update`（配置层），
但 `connect / disconnect / server-info / all-servers-info`（运行时层）没有。

> **口径订正**：这里原按 `ipc-gap-scan` 写「4 条」，那是**有真实调用方**的部分。
> 主仓 `ipc/mcp-handlers.ts` 实际 **16 条**，本仓有 4 条配置层，**缺 12 条运行时**。

**表现**：设置 → MCP 能打开、能加服务器配置，但**连不上、拿不到工具清单**。
这和渠道的差别在于：渠道运行时走了 sidecar，MCP 运行时没有等价实现。

**更严重的一层**（本节追加）：`AgentRuntimeMcpExecutor.cs` 明写 worker **不自己连 MCP server**，
而是通过 reverse-request 让壳去执行 `mcp:call-tool` / `mcp:read-resource`。
所以壳侧没实现不只是「设置页连不上」——
**agent 的 `mcp__*` 工具会照常出现在工具清单里，然后每次调用都失败**，报的还是「壳侧未实现」这种内部错误。

已立项为 t3-iter-2 的 **T-178**。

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

> **2026-11-09 17:50 订正**：下面这张表是 T-173 当时的口径，有效期到 T-177。
> T-182（终端 PTY，9 条通道真跑通）、T-178（MCP 运行时走 sidecar，sidecar 已注册
> `mcp/*` 12 条）、T-197（快捷启动热键冲突）都已结清。**末行「缺 SSH / 终端 / MCP」
> 已不再成立** —— SSH 与终端的运行时都在 sidecar 里注册好了（见启动日志的
> `已注册方法：ssh/*、terminal/*`）。覆盖率数字仍是旧值，等 `ipc-gap-scan` 重跑后再改。

| 用户问的 | 答案 |
|---|---|
| **渠道沟通** | 配置、启动、状态、发消息**全链路打通**；填真凭据即可用。微信扫码登录除外（T-160） |
| **插件安装** | **可用**。`install-from-folder` 走兜底到 worker，链路已验证 |
| **Skill 安装** | **可用**。同链路，41 个技能正常列出 |
| 整体功能对等 | 198/365（54.2%）静态覆盖；缺口集中在 SSH / 终端 / MCP 运行时 / 浏览器设备模拟 |

**能拿本仓当日常用吗**：聊天、会话、记忆、Skill、插件、渠道配置这些日常主链是通的。
缺的是 SSH 面板、终端面板、MCP 运行时 —— 这三块要么本仓没有入口，要么需要重写子系统。

---

## 8. 怎么复跑

```powershell
# 三族只读实测（全程不写用户数据）
node scripts/probes/subsystem-parity-check.mjs --port 9334

# 静态覆盖率
node scripts/probes/ipc-gap-scan.mjs
```

探针的安全边界写在文件头：`skills:delete` / `skills:save` / `extension:install-from-folder` 的真路径调用
一律不做 —— 技能目录是全局 `~/.agents/skills`，跟正在跑的正式版共用。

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

SSH 28 条、终端 5 条本仓**根本没有 UI 入口**，补了也没地方点。
这三个不一样：**UI 入口全在，用户能直接点进去看到空白**。属于「看得见的坏」。

### 9.6 拆解建议

| 编号 | 范围 | 依赖 |
|---|---|---|
| T-174 | 剪贴板增强：轮询捕获 + 历史落盘 + 面板窗口 + `clipboard:*` 10 条 | `arboard`（已有） |
| T-175 | 快捷启动：`launcher:*` 20 条 + 应用索引 + 窗口 | 全局快捷键插件 |
| T-176 | 文件搜索：`file-search:*` 8 条 + `es.exe` 探测 + 窗口 | Everything（用户自装，需降级提示） |
| T-177 | `main-window:*` 2 条 + `hideWindowOnLaunch` 真落地（顺带补 T-070 欠的 `--hidden` 启动语义） | 无 |

**顺序理由**：T-174 无外部依赖、能立刻见效；T-177 只要 4 条但牵扯开机自启的参数写入，
和 `login_item.rs` 里挂着的债是同一笔，一起收；T-175 要引新依赖，放后面；T-176 依赖用户装 Everything，最后做。
