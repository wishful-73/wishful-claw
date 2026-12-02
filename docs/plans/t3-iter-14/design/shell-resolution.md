# shell 解析：从五套各说各话，收成一份目录 + 一个解析

> 状态：**不做，留档**（2026-12-01）。老大 14:58 明确：诉求只是「枚举里选了、验证过已安装，就得生效」，不需要新架构。
> 实际修复在 `T-544.md`：把「验证到的那份解释器」直接写成 `defaultShell`，终端与 Agent 读同一个值（3 处小改，见 §十二）。
> 本文的价值只剩一件事：记下那五套解析各自在哪（§一），以后有人再改这块不必重新摸一遍。

## 一、先把事实摆平：现在有五套解析

改之前必须承认这件事 —— 「终端还用 5.1」不是一处 bug，是**同一件事被实现了五次**，每次只改其中一两次，剩下的就漂了。

| # | 位置 | 谁在用 | 它怎么判断 | 靠不靠 PATH |
|---|---|---|---|---|
| 1 | `src/renderer/src/stores/settings-store-types.ts:338` `resolveShellExecutable` | 设置页、终端建会话前 | 语义端点 → **裸名**（`'pwsh.exe'` / `'powershell.exe'` / `'cmd.exe'` / 自定义路径 / `undefined`） | 不查，只翻译 |
| 2 | `src/renderer/src/stores/terminal-store.ts:158-161` | 终端建会话 | 若名字是 pwsh，再查一次 `<数据目录>/runtime/pwsh/current.json` | 只认数据目录 |
| 3 | `src/host/terminal/terminal-handlers.ts:364` `getShellLaunchCandidates` | 终端（sidecar） | 候选链 `[preferred, powershell.exe, pwsh.exe, ComSpec]`，裸名交给 `spawn` | **是** |
| 4 | `src/tauri/src/pwsh_shell.rs:47` `translate_pwsh_shell` | Agent（真壳注入 `WISHFUL_SHELL`） | 若名字是 pwsh，查 `current.json`；否则原样返回 | 只认数据目录 |
| 5 | `src/runtime/.../ShellExecuteTool.ShellResolution.cs:18` `ResolveLaunch` | Agent 每次执行命令 | 自己的候选链 + `ShellExists()`（裸名去 PATH 逐个找） | **是** |

补两条必须知道的事实：

- **`native-worker.ts:211` 那处 `resolvePwshShell` 在打包后从不执行** —— `build-sidecar.mjs` 的 `nativeWorkerAlias` 把它整段换成 `native-worker-shim.mjs`。真壳里 Agent 的 shell 由 `worker.rs:310` 注入，走的是第 4 套。这行代码只活在开发态，是个陷阱。
- **我们自己的运行时永远不在 PATH**（`pwsh_fetch.rs:10` 的设计），所以第 3、5 两套对 pwsh 的判断**在结构上必然是错的**，不是概率问题。

于是同一台机器上会出现：设置页说「pwsh」、终端起 5.1、Agent 起 7.7 —— 三个答案，各自都对，各自都不知道另外两个。

## 二、设计原则

四条，后面所有取舍都从这里推。

1. **意图、事实、决定，是三件不同的事。**
   - 意图 = 用户选了什么（`pwsh` 这个语义，不是一个文件名）
   - 事实 = 这台机器上到底有哪些 shell、在哪、什么版本
   - 决定 = 这次启动用哪个绝对路径
   现在这三件事混在 5 个地方，混着做。

2. **事实只探测一次，且只在一个进程里。** 谁来探测由**启动时序**决定，不由喜好决定（见 §四）。

3. **消费方只读决定，不做判断。** 终端、Agent、per-call 参数、SSH，全部只接受「一个绝对路径 + 参数」，不再各自 existsSync、不再各自猜名字。

4. **失败必须可见。** 现在最坏的一档是「静默回落 5.1」，用户只能靠 `$PSVersionTable` 发现。新口径：**回落要记账，显式选择不回落**。

## 三、数据结构

### 3.1 意图（跨四层的唯一词汇）

```ts
type ShellIntent =
  | { kind: 'auto' }
  | { kind: 'family'; family: 'pwsh' | 'powershell' | 'cmd' | 'bash' | 'zsh' | 'sh' }
  | { kind: 'path'; path: string }        // 用户自填
```

设置里存的就是它。**裸名（`'pwsh.exe'`）不再是合法值** —— 那正是第 1、3、5 套互相误解的根源。磁盘上的旧值迁移：`'pwsh'`/`'pwsh.exe'` → `family:pwsh`，其余同名同理，`'custom'` → `path:<customShellExecutable>`。

### 3.2 事实（ShellCatalog，落盘一份）

```jsonc
// <数据目录>/runtime/shells.json
{
  "schema": 1,
  "generatedAt": "2026-12-01T06:20:00Z",
  "platform": "win32",
  "shells": [
    { "family": "pwsh",       "path": "C:\\Users\\x\\.wishful-work\\runtime\\pwsh\\7.7.0\\pwsh.exe",
      "source": "managed",    "version": "7.7.0" },
    { "family": "pwsh",       "path": "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "source": "system",     "version": "7" },
    { "family": "powershell", "path": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "source": "system",     "version": "5.1" },
    { "family": "cmd",        "path": "C:\\Windows\\System32\\cmd.exe",
      "source": "system",     "version": null }
  ],
  "rejected": []
}
```

探测来源是**固定枚举**，不是 PATH：

| 平台 | 枚举位置 |
|---|---|
| Windows · 托管 | `<数据目录>/runtime/pwsh/current.json` → `<版本>/pwsh.exe` |
| Windows · 系统 | `%ProgramFiles%\PowerShell\7\pwsh.exe`、`7-preview`、`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`、`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`、`%SystemRoot%\System32\cmd.exe` |
| macOS / Linux | `/bin/zsh`、`/bin/bash`、`/bin/sh`，以及 `$SHELL`（作为 `source: "user-env"`，不覆盖前三个） |

`version` 的取法分两档，别为它起进程：
- `managed`：目录名就是版本（我们写 `current.json` 时定的），白拿；
- `system`：只记**目录给出的主版本**（`PowerShell\7` → `"7"`），`powershell.exe` 记 `"5.1"`（Windows 内置唯一版本）。真要精确到 `7.7.0`，只在设置页点「重新检测」时跑一次 `pwsh -v`，结果写进 catalog 的 `probedVersion`，不进热路径。

**PATH 的角色只剩一个**：`intent.kind === 'path'` 而用户填的是裸名时，才按 PATH 找一次 —— 那是用户自己的选择，我们照办并记录 `source: "path"`。

### 3.3 决定（LaunchPlan）

```ts
interface ShellLaunchPlan {
  path: string            // 绝对路径，直接给 spawn / Process.Start
  family: ShellIntent['kind'] extends never ? never : 'pwsh' | 'powershell' | 'cmd' | 'bash' | 'zsh' | 'sh'
  args: string[]          // 交互式启动参数（-NoLogo / -i 之类）
  source: 'managed' | 'system' | 'user-env' | 'path' | 'fallback'
  version: string | null
  fellBack: boolean       // 从族外回落（如 auto 选不到 pwsh，用了 powershell）
  rejectedReason?: string // 显式选择却没找到时的原因，给 UI 和日志
}
```

`family` 决定命令包装方式（哨兵、退出码、`-lc` / `-Command`）——`isPowerShell()` 这类判断改成读 `plan.family`，不再从文件名字符串反推。

## 四、生成方：为什么是 Rust 壳，不是宿主

三个进程都要用同一份事实：Rust 壳（拉 worker 前要注入）、TS sidecar（终端）、C# worker（每次执行）。时序是这样的：

```
壳启动 ──┬─ 生成 catalog（读设置 + 固定枚举） ──> runtime/shells.json
         ├─ spawn sidecar ──> 读 shells.json
         └─ spawn worker  ──> 注入 WISHFUL_SHELL=plan.path；worker 读 shells.json
```

壳**必须**早于 worker 拿到答案，否则注入无从谈起。所以：

- **生成方唯一 = Rust 壳**（`src/tauri/src/shell_catalog.rs`），启动时一次，设置变更时重生成（命令 `shell:catalog` 返回最新内容）。
- TS、C# **只读**，不判断。C# 读到文件缺失/坏的场景有明确兜底（§七）。
- 版本探测（`pwsh -v`）只在用户点「重新检测」时跑，写完文件再广播。

**代价**：规则实现落在 Rust，编译慢、测试要走 `npm run test:rust`。**收益**：时序唯一，不会出现「两个进程各生成一份、内容不同」。

> 反过来的方案（TS 生成、Rust 读）也自洽，但壳启动早于 sidecar，Rust 仍得有一份兜底实现 —— 那样又变成两处。**生成方必须最早的那个**，这是这条选择的唯一理由。

## 五、四个消费方怎么改

| 消费方 | 现在 | 改成 |
|---|---|---|
| 终端（TS sidecar） | 渲染传裸名 → 候选链 + PATH | `terminal:create` 收 `ShellIntent`，宿主读 catalog → plan → `spawn(plan.path, 交互参数)`；回包带 plan（状态栏显示 `pwsh 7.7.0`） |
| Agent 默认（Rust 壳） | `translate_pwsh_shell` 只认数据目录 | 壳生成 catalog 时顺手解析 `auto`/设置项 → 注入 `WISHFUL_SHELL=plan.path`（值变了：从「名字」变「绝对路径」，C# 侧本来也当路径用，兼容） |
| Agent per-call（C#） | `shell` 参数**任意字符串**，直连文件系统 | **只接受族名**（`pwsh/powershell/cmd/bash/sh`）+ `auto`；路径由 catalog 解析。任意路径**拒绝并报错**（安全面也收紧：模型不该能指定任意可执行文件） |
| 设置页（渲染） | 自己翻译成裸名 | 只发 intent；另调 `shell:catalog` 展示「检测到 pwsh 7.7.0（本机托管）/ powershell 5.1」，显式选择不可用时直接说「未检测到，可在此安装」 |

SSH 面板只用到「默认 shell 是什么」的展示，跟着 catalog 走，不单独解析。

## 六、回落语义（这条要老大拍板，见 §九）

| 意图 | 找不到时 | 理由 |
|---|---|---|
| `auto` | 按 catalog 顺序回落，**`fellBack: true`** 并在状态栏/日志写明 | auto 本来就是「你替我挑」，回落天经地义，但必须留痕 |
| `family: pwsh` 等显式选择 | **不回落到别的族**，报错「未检测到 pwsh，可在设置页安装」 | 用户明确选了，换成 5.1 正是这次事故的本质；宁可失败也不冒充 |
| `path` | 报错「路径不存在」 | 同上 |

`auto` 的优先顺序是**产品决策**（我们要不要承诺「有托管运行时就用它」），见 §九 第 2 条。

## 七、失败与降级

- catalog 文件不存在 / schema 不认识 / JSON 坏：C# 与 TS 都按**固定枚举**各自探测一次（同一张表，规则极简：只 `File.Exists`），并在日志写「catalog 缺失，已按固定枚举兜底」。
  —— 这条兜底不可避免（文件可能被删、旧版本残留），但它只读**固定路径**，**不读 PATH、不猜版本**，与现在的五套解析不是一回事。
- 生成失败（磁盘只读等）：壳日志记一条，worker 不注入 `WISHFUL_SHELL`，C# 用兜底。

## 八、刀序与工作量

按「底座先于上层、能独立回滚的排前面」：

| 刀 | 内容 | 可回滚性 | 预估 |
|---|---|---|---|
| 1 | Rust `shell_catalog.rs`：固定枚举探测 + 写 `runtime/shells.json` + `shell:catalog` 命令 + 单测 | 纯新增，不接线 | 中 |
| 2 | C# 改写 `ResolveLaunch`：读 catalog；per-call 只收族名；`ShellExists` 降级为兜底 | 独立，Agent 侧先统一 | 中 |
| 3 | 终端改吃 intent + plan（撤掉 §九 里那三刀中的临时解析） | 独立，终端侧后统一 | 中 |
| 4 | 渲染层删本地解析，设置改成存 intent + 展示 catalog | 依赖 1/3 的接口 | 小 |
| 5 | 可见性收尾：状态栏版本、日志、验收矩阵 | 纯展示 | 小 |

刀 2 与刀 3 顺序可换；都不依赖对方。

## 九、要老大拍板的三件事

1. **catalog 生成方放 Rust 壳**（理由：壳早于 worker，注入点在那儿）。要不要接受「规则写在 Rust、TS/C# 只读」这个分工？
2. **`auto` 的顺序**：建议 `托管 pwsh → 系统 pwsh → powershell 5.1 → cmd`。理由是「我们装得进运行时」本身就是产品承诺；代价是没有 pwsh 的机器会多一次失败尝试（每次 spawn 前只是 `File.Exists`，成本可忽略）。
3. **per-call `shell` 参数收成族名枚举**：模型只能选 `pwsh`/`powershell`/`cmd`/`bash`/`sh`，不能再传任意路径。会失去「临时指定某个特殊解释器」的能力（现在也没人用），换取安全与一致。

## 十、已落地三刀的去留

| 已落地 | 在新方案里的位置 |
|---|---|
| `22ef5a7` 宿主认系统安装 | **保留**，直接成为刀 1 的探测表里那几行（`%ProgramFiles%\PowerShell\7` 等） |
| `f269c77` `windows-executable.ts` | **保留但降级**：只服务 `intent.kind === 'path'` 的裸名解析，不再参与 auto |
| `1e3aeeb` 状态栏显示 shell | **保留并升级**：加上 catalog 的版本与来源（`pwsh 7.7.0 · 本机托管`） |
| 新增 `tests/shell-resolution` | **保留**，断言改成对新解析器的（意图 → plan），数量会涨 |

也就是说三刀没有白做，但**它们现在是零件，不是答案**。答案要等 §八 的五刀。

## 十一、验收矩阵（每条都能照着做）

| 场景 | 机器形态 | 终端 | Agent | per-call `shell: pwsh` |
|---|---|---|---|---|
| A | 托管运行时（设置页装的） | `$PSVersionTable` = 7，状态栏 `pwsh 7.7.0 · 本机托管` | 7 | 7 |
| B | 系统装了 7 但不在 PATH | 7，来源 `system` | 7 | 7 |
| C | 完全没有 pwsh | 按 auto 顺序回落 5.1 + 状态栏标 `fellBack`；显式选 pwsh 则**报错并提示安装** | 同左 | 报错且原因可读 |
| D | 用户自填 `C:\tools\x.exe` | 用 x | —— | —— |
| E | catalog 文件被删 | 按固定枚举兜底，三处仍一致 | 同左 | 同左 |

外加：`npm run ci:checks` 全绿、`npm run test:rust` 全绿，新增断言覆盖 §六 那张回落表。
