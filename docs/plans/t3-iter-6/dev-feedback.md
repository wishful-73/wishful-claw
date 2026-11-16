# t3-iter-6 dev 实例实测反馈

> 状态：**📋 已提交 · 待处置**（2026-11-12 17:38 初版 / **2026-11-16 14:36 补测**）
> 提交方：**dev 实例**（被观测对象，非主仓开发者）
> 环境：初版 `HEAD 79b78c3`；**补测时 `HEAD 67928f3`**（11-16 14:21）· 版本 `2.0.0`
> 关联：T-304 / T-305 / T-306 / T-309 / T-311；补测新增终端中文乱码（§九）
> 性质：**只观测，不改代码。** 两轮均未修改仓库任何代码文件。
>
> **补测变更摘要**：新增 §九「终端中文乱码」；§四 的两处缺陷已被主仓修复，原判定作废（见该节开头注记）。

---

## 一、这份文档是什么

t3-iter-6 登记了 T-300 ~ T-311 共 12 张单，多数状态是「已实施 · 待真机验收」。dev 实例是唯一能把这些改动**真跑一遍**的位置，所以按各单自己的 §7 验收判据逐条执行，把结果原样交回。

**只测能在实例内执行的。** 需要人手、需要安装包、需要真实 SSH 远端的，一律列进 §九，不猜、不代判。

## 二、环境基线

| 项 | 值 |
|---|---|
| 分支 / HEAD | `dev/t3-iter-6` / `79b78c3`（2026-11-12 16:07:12） |
| 工作区 | **41 项未提交改动**（16:29~17:0x 那批 T-304/306/309/311 的代码） |
| 版本 | `package.json` 与 `src/tauri/tauri.conf.json` 均 `2.0.0` |
| dev 壳 | `src\tauri\target\debug\wishful-work.exe`，pid 29904，**17:32:01 启动** |
| dev worker | `src\runtime\WishfulClaw.Worker\bin\Release\net11.0\wishful-work-worker.exe`，pid 22460，17:32:02 |
| 另一实例 | `D:\tools\WishfulWork\wishful-work.exe`，pid 22512，13:57:05（**2.0.0 安装版，与本次无关**） |
| CDP | `:9334`（`WISHFUL_CLAW_CDP_PORT`） |

> **为什么先对时间**：dev 壳 17:32 启动，晚于 16:50~17:0x 的改动落盘时间 ⇒ 下面所有「未生效」的结论都**不是「代码没加载」**，是代码本身如此。

## 三、结论总表

| 单 | 标题 | dev 判定 |
|---|---|---|
| **T-304** | `terminal:start` 把 shell 存活当命令状态 | ❌ **修复未生效**，两处缺陷（§四） |
| **T-305** | 文件工具缺 revision / CAS | ✅ **通过，可关单**（§五） |
| **T-306** | 29 个空壳工具清仓 | ⚠️ 主体通过，**§7.3 判据 9/10 与裁定自相矛盾**（§六） |
| **T-309** | 分隔线命中区 4–6px | ✅ **静态 + 主窗口实测均通过**（§七） |
| **T-311** | 免费对话页 UA 洗成普通 Chrome | ⏳ 变换正确，**最终判据（弹窗消失）未验**（§八） |

> **本表是 11-12 的判定，已过时。** 终端相关结论见 §十三（根因订正）与 **§十四（修复后复测）**。

---

## 四、T-304 常驻终端：❌ 修复未生效（**11-12 结论，已作废**）

> ⚠️ **2026-11-16 复读代码：本节两处缺陷均已被主仓修复，下述判定不再成立。**
>
> - 缺陷 ① 首跑没包哨兵 → **已修**：`terminal-handlers.ts:578-580` 现在先 `wrapWithSentinel` 再写入，并置 `session.commandRunning`
> - 缺陷 ② `running` 判据 → **已修**：`terminal-reverse-handler.ts:115` 改为 `record.commandRunning === true`，`:138` 的 `idle` 分支因此可达
>
> 原文保留，是为了留下「当时为什么错」的记录。**这两条需按 §7 判据重新复测**，本实例本轮未复测，不代判。

### 4.1 实测（`Terminal` 工具，本机）

| # | 判据 | 操作 | 结果 |
|---|---|---|---|
| 1 | §7.1-1 | `start` → `echo wc-a-1` | ✅ `term-8170a2e4…`，`tail` 为提示符 + 回显命令 |
| 1b | §7.1-1 | `read` 同上 | ✅ 输出 `wc-a-1` |
| **2** | **§7.1-2** | **再 `start` → `echo wc-a-1`** | ❌ `reused: true`、`tail: ""`、`note: "Attached to the terminal already running this command in this session."`；再 `read` 仍 `""` |
| **4** | **§7.1-4** | `start` → `echo wc-b-1` | ❌ **新开** `term-a69a39d8…`，未复用同一 shell |
| 5 | §7.2-5 | `start` → `ping 127.0.0.1 -t` | ✅ `term-2ea3225f…` |
| 6 | §7.2-6 | 再 `start` 同一条 | ✅ 正确 attach：`tail` 是**新增 ping 回包**，未往 stdin 塞字符串 |
| 7 | §7.2-7 | `stop` | ✅ 停掉 |
| 8 | §7.3-8 | 检查 `tail` / `read` 文本 | ⚠️ 无 `__WC_DONE_` —— 但属**假通过**：根本没包哨兵 |
| **10** | **§7.4-10** | `start` → `cmd /c exit 3` | ❌ 返回体**没有 `exitCode` 字段**（`term-316db6cf…`） |

**判据 2 是原缺陷现场，原样复现。** 判据 6 反而通过 —— 说明 attach 分支对长驻命令是**对的**，不能按方案 B 直接删。

### 4.2 两处缺陷，缺一不可

**① 首跑没包哨兵**

```
src/host/terminal/terminal-handlers.ts:576
  session.pty.write(`${command}\r`)        ← createTerminalSession 里写的是裸命令
```

`wrapWithSentinel` 只在 `submitTerminalCommand`（`:685`）里被调用，`createTerminalSession` 这条路径**完全没走**。
⇒ 第一次跑的命令 `commandRunning` 恒为 `undefined`，哨兵永远不出现，`appendSessionOutput`（`:393`）的检测分支永远不触发。

**② `running` 判据没按 §4.1 改**

```
src/host/terminal/terminal-reverse-handler.ts:112
  const running = sameCommand.find((record) => !record.interrupted)   ← 旧判据
:135
  const idle = sameCommand.find((record) => record.interrupted || record.commandRunning === false)
```

`:112` 排在 `:135` **前面**。命令正常跑完时 `interrupted === false`、`exitCode === undefined` ⇒ `running` **必定先命中并 return** ⇒ **`idle` 分支永远不可达**。

§4.1 写的是「`start` 的复用判据改为 `record.commandRunning === true`」，这一行没动。

### 4.3 为什么必须一起改

| 只改 ① | 只改 ② | 两处都改 |
|---|---|---|
| 哨兵能把 `commandRunning` 置 `false`，但 `running`（`:112`）仍先命中 ⇒ 依旧 attach 空回 | `commandRunning` 恒 `undefined` ⇒ `idle` 永不匹配 ⇒ 依旧 attach 空回 | 首跑有哨兵、复用判据认 `commandRunning === true` ⇒ 跑完的命令走 `idle` 重新键入 |

⇒ 单改任一处，判据 2 **都不会变绿**。

### 4.4 附带影响

判据 4（一个常驻 shell）不成立是**同一病灶的另一个面**：`sameCommand` 只按「命令字符串相同」匹配，换了命令就落到 `:156` 新建 pty。裁定 §4.5-1 要「一个常驻 shell」，这条现在做不到。

---

## 五、T-305 文件工具 CAS：✅ 通过，可关单

单据状态写「已裁定 · 待实施」，但**工作区代码已实现**（未提交）。端到端四条：

| 场景 | 实际返回 |
|---|---|
| `Read` | 正文尾部 `[revision: 4fdbc441…]`（全文字节 SHA-256） |
| `Edit` 传**错** revision | `REVISION_CONFLICT` + `expectedRevision` + 实际 `revision`；**磁盘未改**（再读 revision 不变） |
| `Edit` 传**对** revision | `success`，返回 `revisionBefore` 与新 `revision` |
| `Write` 传**错** revision | `REVISION_CONFLICT`，文案「changed or disappeared since you read it. Nothing was written.」 |
| `Edit` **不传** revision | `success` + `warning: "WARNING_NO_REVISION"` |

实现位置：`FileReadTool.cs:159`（计算）、`:196`（回显）、`FileEditTool.cs:66-78`（校验）、`FileWriteTool.cs:34-37`（选填语义）。

**建议**：单据状态改为「✅ 已实施 · dev 已验」，并把 §7 的判据 1~4 标为通过。

---

## 六、T-306 空壳工具清仓：⚠️ 主体通过，判据需订正

### 6.1 通过的

| 判据 | 实测 |
|---|---|
| §7.3-8 搜 `migrated to .NET Native Worker` | **0 命中**（扫 1,383 个 `src/**/*.ts,tsx,cs`） |
| 9 个目标文件 | 全部清空：`fs-tool` 21 行 / `search-tool` 16 / `memory-tool` 16 / `cron-tool` 17 / `todo-tool` 17 / `goal-tool` 17 / `code-compatible-tool` 20 / `bash-tool` 19 / `notify-tool` 16 |
| §7.3-11 `toolRegistry.get` | **恰好 1**（`skill-management-bridge.ts:24`）✅ |
| §7.3-11 `toolRegistry.has` | **恰好 2**（`sub-agents/builtin/index.ts:48,51`）✅ |
| §7.3-12 六个零调用方法 | 全部仍在，调用数 0 ✅ |
| §7.2-4 `list_installed_skills` | ✅ 列出 **41 个**技能 |
| §7.2-6 浏览器反向调用 | ✅ `BrowserNavigate` → example.com 通 |

### 6.2 不成立的

| 判据 | 要求 | 实测 |
|---|---|---|
| §7.3-9 搜 `nativeOnly*` | 0 命中 | **5 命中**：`mcp-tools.ts:24,88,124`、`ask-user-tool.ts:249,436` |
| §7.3-10 `toolRegistry.register` | 恰好 1 | **11 命中** |

那 11 处：`index.ts:14,55` · `mcp-tools.ts:92,128` · `tool.ts:82` · `ask-user-tool.ts:441` · `browser-tool.ts:284` · `plan-tool.ts:49,50` · `widget-tool.ts:55` · `skill-management-tool.ts:64`。

### 6.3 这是**单据自相矛盾**，不是实施漏做

- §2.2 明写：mcp / ask-user 那 4 处「**本单未计入 29（待核）**」
- §4.3 明写：`ask-user` / `browser` / `plan` / `widget` 四文件「只删 `definition` + 空壳 `execute`，**文件本体保留**」
- §7.3 判据 9/10 却要求 `nativeOnly*` 0 命中、`register` 恰好 1

⇒ **按 §4.3 做，结果必然是 11 处；按判据 10 验，永远不及格。**

**建议二选一**（我不代选）：
1. **改判据** —— 判据 9/10 收窄为「9 个目标文件内 0 命中 / `register` 在 9 个文件内 0 命中」，与 §4.3 对齐；
2. **扩范围** —— 若确实要清那 4 处，另立单（它们所在文件住着活桥接逻辑，按 §4.3 的理由不该合进本单）。

---

## 七、T-309 分隔线命中区：✅ 通过

### 7.1 静态

`components/layout/PaneResizeHandle.tsx` 三条规矩都对：12px 命中区（`w-3` / `h-3`）、`-translate-x-1/2` **骑线居中**（两侧各 6px）、1px 常显线、hover 只变色不加宽。

接入 4 处：`PreviewPanel.tsx:279` · `RightPanel.tsx:319` · `workspace-sidebar-nav.tsx:40` · `BottomTerminalDock.tsx:232`。

### 7.2 主窗口实测（CDP `:9334`，读 `getBoundingClientRect`）

| 位置 | x / y | 尺寸 |
|---|---|---|
| 左栏 | x=285 | **12 × 1072** ✅ |
| 右面板 | x=1291 | **12 × 1032** ✅ |
| 底部终端 | y=846 | **1004 × 12** ✅ |
| 预览面板 | — | 未打开，未测 |

12px 坐实，不是「代码写了 12px」。

**未验**：手感（跟手、有无跳变、两侧是否都能抓住）—— 只能人摸，我不代判。

---

## 八、T-311 免费对话页 UA：⏳ 变换正确，最终判据未验

### 8.1 变换正确（拿真实 UA 跑的）

主窗口实测 `navigator.userAgent`：

```
Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0
```

经 `toPlainChromeUserAgent`（`src/shared/browser-plugin.ts`）后：

```
Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36
```

残留 `Edg/` = **false**，残留 `wishful` = **false**。`FreeChatPage.tsx:49` 确实用了它（`:8` import、`:107` 传给 pane）。

### 8.2 候选检测面实测（§1.2 那张表）

> ⚠️ **测的是 agent 浏览器面板，不是免费对话页**（免费对话页未打开）。同一 WebView2 引擎，但**不能直接当免费对话页的结论**。

| 候选 | 实测值 | 判定 |
|---|---|---|
| 1 `navigator.webdriver` | `false` | 排除 |
| 3 `window.chrome` | `object` | 排除 |
| 4 `navigator.plugins.length` | `5` | 大概率排除（不是 0） |
| 5 屏幕 / 窗口尺寸 | `innerWidth 384 × 956`、`screen 1680×1120`、`dpr 1.5` | **可疑** —— 面板很窄，可能被当成异常环境 |
| 2 CDP 痕迹 | 未测 | 仍未知 |
| 7 `Sec-CH-UA` 与 TLS/HTTP2 指纹不一致 | 未测 | 仍未知（单据 §1.2 最怀疑这条） |

### 8.3 未验的是唯一最终判据

**「弹窗消失」没验。** 需要人在真机上打开免费对话页看一眼 —— 这是本单 §7.3 写的最终判据，dev 代替不了。

---

## 九、终端中文乱码：❌ 复现（**本节的根因判定已作废，见 §十三**）

> ⚠️ **2026-11-16 15:0x 更新：§9.2 的根因结论（`isTTY === undefined`）已被对照实验证伪。**
> 现象观察（§9.1 的分层实测、§9.3 的两个反证、§9.4 的 `;` 语法错误）**全部成立且有价值**，
> 但「所以是 isTTY / ConPTY 句柄继承」这个推论跳过了真正的变量。
> 真根因是 **`wrapWithSentinel` 的 `(...)` 包裹**，详见 §十三。
> 下面原文保留，作为「观测对、推论错」的样本。

> 触发：正式安装包上常驻终端输出中文全乱，回到 dev 实例复测 —— **同样乱**。
> 性质：**新增实测**，不属 t3-iter-6 原 12 单的验收项，单独记一节。

### 9.1 分层实测

| 层 | 命令 | 结果 |
|---|---|---|
| PowerShell cmdlet | `echo 中文测试-第一层` | ✅ 正常 |
| cmd 内建 | `cmd /c echo 中文测试-cmd-GBK层` | ✅ 正常 |
| **node** | `node -e "console.log('中文测试-node')"` | ❌ `涓枃娴嬭瘯-node` |
| **git** | `git log -1 --format=%s` | ❌ 提交标题中文全成 GBK 错码（`fix(T-333):` 之后那段，复现见 §9.7） |
| PowerShell 自身报错 | 语法错误提示 | ✅ 正常（`表达式中缺少右")"`） |

规律：**PowerShell 自己产出的中文都对，node / git 产出的中文全错。**

### 9.2 根因：`process.stdout.isTTY === undefined`

```
isTTY= undefined   chcp= 锟筋动锟斤拷锟斤拷页: 936
```

`chcp` 那句自己也被解成 `锟斤拷` —— 这是「UTF-8 字节被 GBK 解码」的典型产物，反过来说明 **PTY 读取端按 GBK(936) 解码**。

链条：

```
node 发现 stdout 不是 TTY（isTTY 为 undefined）
  → 不走 WriteConsoleW（宽字符 API），改走 WriteFile 写 UTF-8 字节
    → PTY 读取端按 GBK(936) 解释这批 UTF-8 字节
      → 乱码
```

PowerShell 用 `WriteConsoleW`，宽字符不经过代码页转换 ⇒ 怎么都对。**这解释了为什么连它的报错信息中文都是好的。**

### 9.3 两个决定性反证

| 尝试 | 结果 | 说明 |
|---|---|---|
| `[Console]::OutputEncoding = UTF8`（实测生效：`WebName: utf-8`）后跑 node | ❌ 仍乱 | 不是 PowerShell 侧编码没设 |
| `cmd /c 'chcp 65001>nul & node …'` | ❌ 仍乱 | **ConPTY 的输出代码页不跟随子进程 `chcp`** |

⇒ 问题不是「少设了一个编码」，而是 **node-pty 的 ConPTY 没给子进程正确分配控制台句柄**，`isTTY` 丢失。这一层要主仓查 `node-pty@^1.1.0` 的 Windows 句柄继承，或试降/升版本。

### 9.4 附带发现：`(...)` 包裹会让含 `;` 的命令直接语法错误

`wrapWithSentinel`（`terminal-handlers.ts:335`）用 `(${trimmed}) ; ${echo}` 包裹。**PowerShell 的 `(...)` 是分组运算符，里面只能放单个管道，不能有 `;` 分隔的多条语句。**

实测：

```
([Console]::OutputEncoding = [System.Text.Encoding]::UTF8; node -e "…") ; $wcok = $?; …
→ 表达式中缺少右")"。  + 表达式或语句中包含意外的标记")"。
```

命令**压根没执行**。`a; b`、`chcp 65001 > $null; node …` 这类全废 —— 这也解释了为什么「先设编码再跑」测了好几轮都测不出东西。

`:302` 的注释只考虑了 `&` / `|` 收尾，**漏了 `;`**。修法：含 `;` 时改用 `$( … )`（子表达式，允许多语句），或改走 `cmd /c` / `|` 传递。

### 9.5 一处**不是**缺陷：回显里的 `__WC_DONE_` 不该被剥

我最初把「回显命令里带 `__WC_DONE_<token>__:$wcres`」记成「哨兵泄漏」，**这是误判**。

`stripSentinel` 的规则是 `/__WC_DONE_([0-9a-f]{16})__:(-?\d+)/` —— 要求冒号后是**数字**。回显文本里冒号后是 `$wcres`（变量名），不匹配 ⇒ 正确地没剥。`readTerminalOutput`（`:657`）确实调了 `stripSentinel`。

残留的只是**噪音**（agent 能看到自己命令被包裹成什么样），不是错误。是否处理，交给主仓判断。

### 9.6 修法方向（不代选）

| 优先级 | 动作 |
|---|---|
| 高 | 查 node-pty ConPTY 的 stdout 句柄继承，让 `isTTY === true`（根因） |
| 高 | 修 `wrapWithSentinel`：含 `;` 的命令改用 `$( … )` 或退化为不包 |
| 中 | 视需要压低回显噪音（§9.5） |
| 兜底 | sidecar 侧对 PTY 输出做编码探测转码 —— **会误伤 PowerShell**，不建议单独用 |

### 9.7 复测命令（可复制）

```powershell
# 分层：PowerShell / cmd / node / git 各一条，看哪层乱
echo 中文测试-第一层
cmd /c echo 中文测试-cmd-GBK层
node -e "console.log('中文测试-node')"
git log -1 --format=%s

# 关键：isTTY 与代码页一条看完
node -e "console.log('isTTY=', process.stdout.isTTY, 'chcp=', require('child_process').execSync('chcp').toString().trim())"
```

**判据**：`isTTY` 只要不是 `true`，就是本节根因，不用再往下查编码。

---

## 十、未测清单与原因

| 单 | 为什么没测 |
|---|---|
| T-302 / T-303 | SSH 执行类。`index.db` 的 `ssh_connections` 里 **13 条全是空记录**（`name`/`host`/`username` 为空串，`created_at` 均在 10 月），没有可连远端 |
| T-300 | 版本号，`2.0.0` 已在两处配置文件生效，无需运行验证 |
| T-301 / T-310 | 安装向导流程 / 安装器视觉，必须打包跑安装器 |
| T-307 | 浮层窗口圆角，要人眼看 |
| T-308 | `Alt+Space` 全局热键，要人手按键 |
| T-306 §7.2-5 | Task 子代理 dispatch —— 会打扰当前会话，需要时再补 |
| T-306 §7.2-7 | ask_user 交互 —— 会阻塞等人 |

## 十一、复测方法（可复制）

```powershell
# T-309 命中区实测（主窗口，读真实 boundingRect）
node scripts/probes/cdp-eval.mjs --port 9334 --expr "(() => { const els=[...document.querySelectorAll('.cursor-col-resize,.cursor-row-resize')]; return JSON.stringify(els.map(e=>{const r=e.getBoundingClientRect();return {cls:String(e.className).slice(0,60),x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}})) })()"

# T-311 输入侧：主窗口真实 UA
node scripts/probes/cdp-eval.mjs --port 9334 --expr "navigator.userAgent"

# T-306 死代码判据 8/9
Select-String -Path (Get-ChildItem src -Recurse -Include *.ts,*.tsx,*.cs -File).FullName -Pattern 'migrated to \.NET Native Worker'
Select-String -Path (Get-ChildItem src -Recurse -Include *.ts,*.tsx -File).FullName -Pattern 'nativeOnlyResult|nativeOnlyMcpResult|nativeOnlyAskUserResult|encodeNativeOnlyCodeCompatibleResult'
```

T-304 用 `Terminal` 工具按 §7.1 重跑：`start` → `echo wc-a-1` → `read` → **再 `start` 同一条** → `read`。第二次必须出新的 `wc-a-1`。

## 十二、边界声明

- **未改仓库任何文件**：初版时 `git status` 仍是开工前那 41 项，一项没多、一项没少。
- **11-16 补测同样未改代码**：补测前后 `git status` 均为 6 项未提交改动（全为主仓自己的），本实例只跑探针、只写本文档。
- **测试产物已清理**：`.wishful-work-dev/notes/t305-cas-probe.txt`、`.wishful-work-dev/image/probe-appwindow-1112.png` 均删除。
- **未做**：未装包、未改依赖、未重启/杀进程、未操作桌面输入（`DesktopClick` / `DesktopType` 一律没碰）。
- **本轮的结论只覆盖上表四条单**，其余单的「待真机验收」状态**不因本文档而改变**。

---

## 十三、§九 根因订正：真凶是 `(...)` 包裹，不是 isTTY

> 追加于 2026-11-16 15:2x。**本节推翻 §9.2 的推论**，保留 §九 的观测。

### 13.1 决定性对照

同一台机器、同一个 `node-pty`、同一条 `node -e`，**只改命令的包裹形式**：

| 写法 | `onData` 拿到的码点 | 判定 |
|---|---|---|
| `node -e "…"` （裸命令） | `U+4E2D U+6587` | ✅ 正确 |
| `(node -e "…") ; $wcok = $?; …` | `U+6D93 U+E15F U+6783` | ❌ 乱码 |

差异只有一个 `(...)`。加就乱，去掉就对。

### 13.2 机理

`(...)` 是 PowerShell 的**分组运算符**。分组里的 stdout 要参与后续运算，
PowerShell 因此**捕获**它、转成字符串，用的是 `[Console]::OutputEncoding`
（本机实测 `gb2312`）。而 node / git 写的是 **UTF-8 字节**，被按 GBK 解一次 ⇒ 乱码。

### 13.3 §九 各条观测的重新解释

| §九 的观测 | 用真根因解释 |
|---|---|
| `isTTY === undefined` | 被 `(...)` 捕获后 stdout 是**管道**不是控制台 ⇒ 拿不到 TTY。**是结果，不是原因** |
| `chcp` 输出也乱 | `chcp` 同样是被捕获的外部程序 |
| `[Console]::OutputEncoding = UTF8` 后仍乱 | 在同组内改，只影响后续命令；被捕获那一刻已按 gb2312 解完 |
| `chcp 65001` 仍乱 | 同理，改代码页不影响「分组捕获」这个动作 |
| PowerShell 自产中文正常 | 走 `WriteConsoleW` 宽字符路径，不经过捕获 |
| node / git 输出乱 | 都是被捕获的外部程序 |

**§9.3 说「问题不是少设了一个编码」是对的**，但由此推出「所以是 isTTY」是跳步。

### 13.4 已排除（不必再查）

node 输出编码 · node-pty 的 ConPTY 解码 · `CREATE_NO_WINDOW` 启动标志 ·
sidecar → 壳 的传输 · xterm 渲染与字体。
逐条证据见 `requirements/T-332.md` §三之二。

---

## 十四、修复后复测：中文 4/4 通过，退出码仍断在 .NET 层

> 追加于 2026-11-16 15:0x。dev 实例已按主仓要求**重启**后再测。
> 环境：`dev/t3-iter-6` · HEAD `9ed2559`（`docs(T-332): 回填真机验收结果`）· 修复提交 `05043fb`（14:57）。
> 性质：只跑探针，未改代码。
>
> ⚠️ **本节的 14.4（退出码不回传）与 14.5（不复用 shell）两条已被 `fd01625` 修掉**，
> 实测见 **§十五**。14.4 的诊断（病灶在 .NET 投影层）是对的，修法也正是照它补的。

### 14.1 中文分层：4/4 通过

| 层 | 修复前（§9.1） | 修复后实测 | 判定 |
|---|---|---|---|
| PowerShell cmdlet | ✅ | ✅ `中文测试-第一层-PowerShell` | ✅ |
| cmd 内建 | ✅ | ✅ `中文测试-第二层-cmd` | ✅ |
| **node** | ❌ `涓枃娴嬭瘯` | ✅ `中文测试-第三层-node` | **✅ 已修** |
| **git** | ❌ 提交标题中文成 GBK 错码（见 §9.1） | ✅ `fix(T-332): 常驻终端中文乱码 —— PowerShell 不再用 (...) 包裹命令` | **✅ 已修** |

正式安装包上「常驻终端中文全乱」的现象，在 dev 实例上已无法复现。

### 14.2 `isTTY` 同步变真 —— 反向坐实 §十三 的因果方向

```
修复前：isTTY= undefined
修复后：isTTY= true   enc= undefined
```

去括号后子进程直接继承控制台句柄 ⇒ 拿得到 TTY。
**§13.3 说「isTTY 是结果不是原因」，这次是双向验证：根因一去掉，结果自己就恢复了。**
（`enc= undefined` 属正常：`process.stdout.encoding` 只在 `setEncoding()` 后才有值，与乱码无关。）

### 14.3 多语句 `;`：✅ 从语法错误变为可执行

`echo 多语句A; echo 多语句B` → 输出 `多语句A` / `多语句B` 两行。
修复前这一条报「表达式中缺少右")"」，命令压根不执行（§9.4）。

### 14.4 T-304 判据 10（命令退出码）：❌ 仍不回传，**但病灶已换层**

判据：`start` → `cmd /c exit 3` 应带回命令退出码。
实测：agent 拿到的回传体仍只有 `terminalId` / `status` / `text`，**没有退出码字段**。

**但 host 侧已经是对的**，断点在 .NET 投影：

| 层 | 位置 | 状态 |
|---|---|---|
| host 产出 | `terminal-handlers.ts:688-690` | ✅ 已产出 `commandExitCode` |
| host 转发 | `terminal-reverse-handler.ts:85` | ✅ 已转发 |
| **.NET 投影** | `AgentRuntimeTerminalExecutor.cs:156-168`（start）· `:209-216`（read） | ❌ **只写 `terminalId`/`status`/`exitCode`/`command`\|`text`/`note`，丢了 `commandExitCode` 与 `commandRunning`** |

⇒ **host 说得出，.NET 侧没往下传。** 后果是 agent 既看不见「上一条命令返回 3」，也看不见「还在跑」——
T-304 把这两个字段做成「可判定的事实」的努力，在最后一跳被抹掉了。

修法（两行级，本实例不改）：`start` 与 `read` 的 `EncodeJsonObject` 各补
`commandExitCode`（`>= 0` 时写）与 `commandRunning`（非 null 时写）。

### 14.5 T-304 判据 2 / 4：输出有了，但没复用同一个 shell

| 判据 | 修复前 | 修复后 |
|---|---|---|
| 2 二次 `start` 同命令要有输出 | ❌ `reused:true` + `tail:""` | **✅** 首次 `term-2d3d0fa4…` 出 `wc-rerun-1`；二次 `term-787a25b2…` 也出 `wc-rerun-1` |
| 4 复用同一个常驻 shell | ❌ 新开 pty | ❌ **两次 `terminalId` 不同，仍是新开 pty** |

判据 2 转绿说明哨兵链路（包哨兵 → 收哨兵 → 置 `commandRunning=false`）已经通了。

判据 4 不成立的可能原因（**推测，未取到实值**）：
`terminal-reverse-handler.ts:107-110` 的 `sameCommand` 要求 `record.sessionId === sessionId`；
若每次 `start` 带的 `sessionId` 不同，`sameCommand` 恒空 ⇒ `idle` 分支（`:138`）永不命中 ⇒ 落到 `:156` 新开 pty。
需主仓加一行日志打印 `sessionId` 与 `sameCommand.length` 即可定位，我不代判。

### 14.6 复测命令（可复制）

```powershell
# 14.1 四层中文
echo 中文测试-第一层-PowerShell
cmd /c echo 中文测试-第二层-cmd
node -e "console.log('中文测试-第三层-node')"
git log -1 --format=%s

# 14.2 因果验证：应为 true
node -e "console.log('isTTY=', process.stdout.isTTY)"

# 14.3 多语句（修复前报语法错误）
echo 多语句A; echo 多语句B

# 14.4 退出码：看回传体里有没有 commandExitCode
cmd /c exit 3
```

### 14.7 边界

- **未改代码**：本节只跑 `Terminal` 探针与只读代码，`git status` 前后一致（仍是主仓那 6 项 `experiments/tauri-shell/`）。
- **只测终端面**：T-305 / T-306 / T-309 / T-311 的判定不因本节而改变。
- **14.5 判据 4 的原因是推测**，已标明；未据此下结论。

---

## 十五、上手实测最新三刀：T-304 收口、T-334/T-335 全过、一处哨兵泄漏

> 追加于 2026-11-16 16:21。测的是本迭代最新的三个代码提交：
> `fd01625`（15:33 T-304 退出码 + shell 复用）、`88a3c9c`（15:57 T-334）、`ebd35a0`（16:11 T-335）。
> 环境：`dev/t3-iter-6` · HEAD `ebd35a0` · worker 二进制 16:15:24（源码 16:08，比源码新，是活的）。
> 打法：**全部用手上的真实工具调**（`Terminal` / `Edit` / `Read`），没跑主仓的回归工程。

### 15.1 T-304 常驻终端：6 条过、1 条漏

| 判据 | 操作 | 结果 |
|---|---|---|
| 2 二次 `start` 同命令要有输出 | `echo wc-reuse-A` → 再 `start` 同一条 | ✅ 回了 `wc-reuse-A` |
| **4 复用同一个 shell** | 同上 | ✅ **同一个 `term-ff2c244a…`**，`reused`，note 为「The command had finished in this terminal, so it was typed into the existing shell again.」 |
| 5 长驻命令首跑 | `node -e "setTimeout(()=>{},60000)"` | ✅ `commandRunning: true` |
| 6 长驻命令二次 attach | 再 `start` 同一条 | ✅ 同一个 `term-f92e41e1…`，**attach 未重打**，`commandRunning` 仍 `true` |
| **10 命令退出码** | `cmd /c exit 3` | ✅ **`commandExitCode: 3`**、`commandRunning: false` |
| 8/9 输出不含 `__WC_DONE_` | 看 `tail` / `text` | ⚠️ **首跑干净，re-type 路径泄漏**（见 15.2） |

§14.4 说的「host 说得出、.NET 没往下传」已闭合：`start` 与 `read` 都带 `commandExitCode` / `commandRunning` 了。
§14.5 的推测也结案：真因确实是 `toSessionRecord()` 没投影 `commandRunning`，不是 `sessionId` 不一致。

### 15.2 唯一新缺陷：re-type 路径的哨兵会漏给模型

**只在「同一条命令第二次 `start`（复用同一个 shell）」这一帧出现。** 首次 `start` 干净。

复现两次，第三次仍复现。泄漏长这样（`echo wc-reuse-A` 的 `tail`）：

```
PS D:\claw\wishful-work>$> echo wc-reuse-A ; $wcok = $?; $wccode = $LASTEXITCODE; …
echo wc-reuse-A ; $wcok = $?; … Write-Output ("__WC_DONE_6b0c3e2e9f6c6458__:$wcre> echo wc-reuse-A
wc-reuse-A
```

**机理**：包装后的命令约 180 字符，远超 80 列宽。PSReadLine 把它**折行重绘**，
渲染后的回显被切成两段、末尾的 `__:$wcres")` 被下一行重绘覆盖成 `__:$wcre>`。
`ECHO_WRAPPER_PATTERN` 要求字面量 `Write-Output ("__WC_DONE_<16hex>__:\$wcres")` 完整出现，
此刻已残缺 ⇒ 匹配不上 ⇒ token 原样漏出。

三条补充观测：

1. **不是缓冲残留**：紧接着 `read` 回空，泄漏只在这一帧的 `tail` 里（已被 agent 看到一次）。
2. **不是正则写错**：`terminal-sentinel.ts:45-46` 的正则与 `wrapWithSentinel` 的产出是对得上的；
   坏的是「被终端折行重绘后的文本」不再是那条字符串。
3. **首跑为什么干净**：`createTerminalSession` 写完后先 `waitForInitialOutput` 再读，
   缓冲已安定；而 idle 重打路径是写完立刻 `readTerminalOutput`（`terminal-reverse-handler.ts:145`），
   撞在重绘中间。**所以它是时序相关的，可能时灵时不灵。**

**影响**：模型会看到一串哨兵实现细节，`tail` 可读性变差；判据 8/9 的「输出里不含 `__WC_DONE_`」在这条路径上不成立。

**修法方向（不代选）**：

| 方向 | 说明 |
|---|---|
| A 收窄正则依赖 | 剥除改为「按 token 前缀整段切」而不是匹配完整字面量 —— token 是 16 位 hex，`__WC_DONE_<token>__` 已足够唯一 |
| B 回显本身不带包装 | 用 `SendKeys` 式输入（先打命令、回车后再单独提交哨兵），回显里就只有用户命令 |
| C 等缓冲安定再读 | idle 路径读前加一次短 delay —— 治时序，但会拖慢每次复用 |

### 15.3 T-334 行尾等价 + 行号寻址：9 条全过

探针文件在 `.wishful-work-dev/notes/t334-probe/`（测完已删），逐条：

| 判据 | 操作 | 结果 |
|---|---|---|
| 1 CRLF 文件 + LF 的 `oldText` 跨 3 行 | `crlf.cs` 改 line3-5 | ✅ 成功；56 字节不变，8 个 CRLF、0 个裸 LF |
| 2 连续两次用返回的 revision | 多轮连续改 | ✅ 全程无冲突 |
| 4 `newText` 自带 `\n` | 同上 | ✅ 落盘是 CRLF，**无 `\r\r\n`** |
| 6 `startLine=2, endLine=4` | 行号寻址 | ✅ 第 2/3/4 行替换，第 1/5-8 行原样 |
| 7 `endLine` 越界 | `endLine=99` | ✅ 报「past the end of the file, which has 8 line(s)」 |
| 8 行号寻址不给 revision | 省略 `expectedRevision` | ✅ **直接拒**，文案说明行号会漂 |
| 9 `newText=""` 删末行 | `startLine=endLine=8` | ✅ 末尾 HEX 是 `…0D 0A`，**不留空行**，7 个 CRLF |
| 10 `startLine>endLine` / `startLine=0` | 两次 | ✅ 各自报错，零副作用 |
| 11 两种寻址同时给 | `startLine` + `old_string` | ✅ 报「cannot be combined … Use one form per call」 |
| 12 混合行尾 | `mixed.cs`（1-4 CRLF / 5-8 LF）改 3-4 行 | ✅ **28 字节不变**，4 CRLF + 4 裸 LF 一个没动 |

**体感**：以前每跨行改一次就要写 Python 脚本，这轮全部一次过，`oldText` 直接写 `\n` 就行。

### 15.4 T-335 剥行号前缀：6 条全过

| 判据 | 操作 | 结果 |
|---|---|---|
| 1 每行带 `     3\t` 前缀 | `oldText` 抄 `Read` 输出 | ✅ 成功 + `strippedLineNumbers: true`，**前缀没落盘** |
| 2 剥了行号留 `\t` | `oldText` 以 Tab 开头、两行 | ✅ 成功 + `strippedLineNumbers: true` |
| 4 只有部分行带前缀 | 一行带、一行不带 | ✅ **不剥**，报 not found，零副作用 |
| 5 磁盘真有 `123\tbeta` 正文 | 原样传 `123\tbeta` | ✅ 原样命中，**回执不带** `strippedLineNumbers` |
| 6 剥完仍找不到 | 全带前缀 + 不存在的内容 | ✅ 文案含「even after removing the leading line numbers」与「Do not include the leading line number or the tab」 |
| 8 `replace_all` + 剥前缀 | 单行 `     1\talpha`，文件里两处 `alpha` | ✅ 两处都换成 `ALPHA`，前缀没落盘 |

判据 3（正常调用零行为变化）在多轮普通 `Edit` 里顺带验到：回执里没有 `strippedLineNumbers`。

### 15.5 顺带验的：行号寻址改中文不坏编码

`zh.cs`（三行中文，CRLF、UTF-8 无 BOM），`startLine=endLine=2` 换成另一句中文：

- 落盘 **51 字节不变**、3 个 CRLF、无 BOM、无 `\r\r\n`；
- `Read` 回来是正确中文，首字节 `E7 AC AC`（「第」的 UTF-8），**没有乱码**。

### 15.6 一处**我自己**踩的坑（不是工具缺陷）

第一轮测判据 1 时，我把 `new_string` 也照抄成了带 `     6\t` 前缀的样子，
于是前缀被原样写进文件 —— 那是 `newText` 的「原样插入」语义在正常工作，**是我的用例写错了**。
重做（`oldText` 带前缀、`newText` 干净）后落盘正确。记在这里，免得被误读成「剥前缀把前缀写回去了」。

### 15.7 未测

| 项 | 为什么没测 |
|---|---|
| T-334 判据 13 / T-335 判据 10（`npm run ci:checks`） | 主仓已跑过（84/84）；dev 实例跑它属重复劳动，不占本轮 |
| T-334 判据 3 的独立用例 | 已在多轮普通编辑里顺带体现，未单独立用例 |
| T-334 / T-335 的人眼项（真机让 agent 改 CRLF 的 `.ts`、看 `git diff` 只显示目标行） | 本轮全部探针都在 `.wishful-work-dev/notes/` 下，**没碰仓库源码**，`git diff` 无从验 |

### 15.8 边界

- **未改仓库任何代码**：只跑探针、只写本文档。探针文件 `crlf.cs` / `mixed.cs` / `numtext.cs` / `rep.cs` / `zh.cs` 全在 `.wishful-work-dev/notes/t334-probe/`，测完已删。
- **未跑主仓回归工程**：`dotnet run --project tests/WishfulClaw.FileRevisionRegressionTests` 跑过一次（125 条全绿），但那属主仓的活，本实例不该代劳 —— 本节结论全部来自手上工具的真实调用。
- **15.2 的修法方向是选项，不是裁定**；时序相关这一点已标明。
