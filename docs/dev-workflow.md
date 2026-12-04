# 开发工作流（SOP）

> 纯工作流文档，定义 AI 执行任务的六阶段流程。
> 各阶段的具体规范标准请查阅对应的规范文档。

> **⚠️ 本仓（wishful-work）的编号规则不同**：迭代 `t3-iter-{M}`、需求 `T-{NNN}`（**固定三位补零，从 `T-001` 起**）。
> 本文所有 `v3-iter-{M}` / `S-{NNN}` / `dev/iter-{N}` 请按此替换，其余流程照用。权威见 `docs/iteration-naming.md`。
> 分支 **`dev/t3-iter-{M}`**、迭代目录 **`docs/plans/t3-iter-{M}/`**、进度 **`docs/progress/t3-iter-{M}.md`** —— 三处同名，只差一层 `dev/`（2026-11-09 定型）。
> 收尾 tag 用 **`work-{描述}-{YYYYMMDD}`**，不用主仓的 `v1.0.{N}`；发布流程照走（升版本号 → 出包归档 `release/` → 合并 + tag → 推送），**只是不往官网 / GitHub Release 发**（见 `AGENTS.md`「迭代收尾与发布（本仓）」）。

---

## Git 工作流总则

### 分支策略

| 分支 | 用途 | 规则 |
|------|------|------|
| `main` | 稳定主线 | 只接受 merge，禁止直接 push commit |
| `dev/iter-{N}` | 迭代开发分支 | 每个迭代开一条，从 main 切出 |
| `dev/iter-{N}/plan-{NNN}` | 计划分支（可选） | 复杂计划单独开分支，从 dev/iter-{N} 切出 |

> 单人项目分支不需要太重。简单迭代直接在 `dev/iter-{N}` 上提交；迭代内拆了多个 plan 且怕互相干扰时才开 plan 分支。

### 提交节奏

**核心原则：一个需求一个提交，迭代收尾再统一一次修复调整提交。**

**前置门：本节全部提交规则只在实施态内生效**（老大明确拍板方案、进入 dev-workflow 六阶段之后）。讨论态（老大说"先聊聊 / 先分析 / 讨论"，或**开工前**仅在聊天中补充口径、报问题）一律不改代码、不提交，见 agents.md「协作纪律（硬规则）」。

即 **迭代提交数 = 需求数 + 1**（老大明确要求把两个需求合成一刀时，按合并后的刀数算）。例：迭代 28 共 7 项需求（模型请求日志与统计面板、更新弹窗与悬浮窗、编辑器撤销选中态、R-1 补位模型、R-2 渠道设置全局化、R-3 工具可见性声明、R-4 使用指引与入口）→ 7 个需求提交 + 1 个收尾修复调整提交 = **8 个提交**。

- 每个需求提交的是它的**第一版完整实现**：该需求所有步骤的代码 + 该需求的文档改动（plan 勾选、验证记录）一起进这一个提交。
- **规划态、审查态、验证态本身不产生提交**。探索不提交；规划文档、审查报告、验证报告都并入所属需求的提交。
- 审查和验证阶段发现的问题**不逐条提交**，全部攒到收尾那一次修复调整提交。
- **测通即提交，由 agent 自判**：编译零错误 + 能启动 + 该需求核心流程跑得通 + 所有步骤 Mini 验证已过 → 直接 commit，**不逐需求停下等用户说 OK**。用户只在迭代收尾时裁定。

```
探索态（只读，不提交）
    ↓
规划态（写文档，不提交）
    ↓
需求 1 → 逐步实现 + 每步 Mini 验证 → 整体测通 → commit
需求 2 → 同上 → commit
  ...      ↘ 某步搞砸 → 工作区回退该步改动重来（需求内没有 commit 检查点）
需求 N → commit
    ↓
审查态 + 验证态 → 问题攒齐 → commit: "fix(迭代N): 审查与验证修复调整"
    ↓
用户确认 PASS → 打 tag → 合并 dev/iter-{N} → main → push main + tags
```

> 一个需求的提交要能独立编译通过、能看出这个需求做了什么。提交简述按需求写（`feat(usage): 模型请求日志与统计面板`），不按步骤写。

### 提交规范

```
<type>(<scope>): <简述>

<可选正文：为什么改、改了什么关键逻辑>
```

| type | 含义 | 示例 |
|------|------|------|
| `feat` | 新功能 | `feat(provider): 接入 OpenAI Provider 配置页面` |
| `fix` | 修 bug | `fix(loop): 修复流式输出截断问题` |
| `refactor` | 重构 | `refactor(runtime): 拆分 OpenAIChatRuntime` |
| `docs` | 文档 | `docs(plan): 迭代二规划文档` |
| `chore` | 构建/配置 | `chore: 配置 .editorconfig` |
| `test` | 测试 | `test(core): 记忆检索单元测试` |

### 防误操作规则

1. **需求开工前**：确保工作区干净（`git status` 无未提交改动）。上一需求已测通就先提交它，没测完就 `git stash` 存现场。
2. **需求内没有 commit 检查点**——这是粗粒度提交换来的代价。安全点是"上一个需求的提交"，所以需求内每完成一步都要立刻做 Mini 验证，不要把未验证的改动一路攒下去。
3. **风险大的需求允许内部临时多提交几刀**（大重构、跨层改动），但收尾进下一个需求前必须 `git reset --soft HEAD~K` 折叠回该需求的单个提交，别把中间提交留进历史。
4. **验证态失败**：`git reset --hard` 回到上一个需求提交，不要在失败的代码上继续打补丁。
5. **需求提交后不 push**：本地提交只防误操作，整个迭代可以不推。
6. **迭代收尾才 push**：老大确认收尾、合并 main + 打 tag 时，一次性推 main + tags（见「Push 规则」）。
7. **push 失败不阻塞**：网络问题 push 失败时，记录待推送状态，继续后续工作，不为此停下来问用户
8. **每天开工**：先 `git status` + `git log --oneline -10` 确认自己在哪。`git pull origin main` 只在**从 main 拆新分支之前**需要 —— 迭代内本地领先远程是正常的，别为了「同步」去推

### Push 规则

**原则：迭代内只 commit，一次都不 push；push 只发生在迭代收尾。**

```
需求测通 → commit（不 push）→ 下一个需求 → ... → 全部需求 + 收尾修复调整 commit
    → 用户确认收尾 → 打 tag → 合并 main → push main + tags
```

- **迭代内一律不 push**：提交是纯本地动作，整个迭代从开工到收尾之间**可以一次都不推送**（老大 2026-09-20 口径：提交和推送是两回事）
- **只在迭代收尾 push**：老大确认收尾、合并 `main` + 打 tag 时，一次性 `push main + tags`
- 规划/审查/验证文档：并入所属需求的提交，随迭代收尾一起 push，不单独提交不单独 push
- dev 迭代分支**不必推**（内容已随 merge 进 main）；`main` 只接受 merge，禁止直接 push commit
- push 失败（网络超时、连接重置等）：记录"待推送"，继续干活，不阻塞、不提问
- **直连优先，一次不通立即转代理**：直连失败会硬等 20s+，不要反复重试直连

**绝对不要问用户"要不要先 push"**——这是规则，不是选项。

### 用户介入点

**AI 助手只在这几个节点停下来等用户确认，其余自动执行：**

| 节点 | 必须停 | 原因 |
|------|--------|------|
| **讨论态 → 实施态切换** | ✅ | 老大明确拍板方案（"改吧 / 动手 / 按这个推进"）才开工；他补充口径、报问题不算拍板。见 agents.md「协作纪律（硬规则）」 |
| 规划验证通过后、执行前 | ✅ | 用户确认计划方向，避免白干 |
| 迭代收尾（合并 main） | ✅ | **用户唯一的裁定点**，且由他手动发起（"进行 xxx 迭代收尾"）。Agent 不得自行判定迭代完成，也不得提前催 |
| 步骤反复失败（同一步骤 3 次未过） | ✅ | 超出自动修复能力，需要用户决策 |
| 需要用户手动操作（如调整目录结构、填 API Key、真机装机、真实扫码） | ✅ | AI 无法替代 |

**不需要停的情况（仅限实施态内）：**
- Plan 内步骤完成后是否继续下一步 → 自动继续
- **需求测通后是否 commit** → 自动 commit，不逐需求等"OK"（测通标准见「提交节奏」）
- **Plan 验证结论出来后是否继续下一个需求** → 照实报告 PASS/FAIL/PARTIAL 与证据，**不停等裁定**，继续迭代内剩余需求；最终裁定留到收尾
- 迭代内是否 push → **不 push**（收尾才推，见「Push 规则」）
- push 失败后是否继续 → 自动继续
- 规划文档写完是否进入验证 → 自动进入验证

> 一句话：**工作流里有规则的事，按规则走，不要问。只有规则没覆盖、需要人类判断的事，才停下来问。**

### 会话边界

**会话开始时（AI 助手的第一件事）：**

1. `git status` — 检查工作区状态
2. `git stash list` — 上次会话可能把未完成的改动存在 stash 里（命名形如 `iter{N}-{需求名}-WIP`）。**不要裸 `git stash pop`**，多条 stash 时会弹错；按 list 里的消息找到对应序号，再 `git stash pop stash@{N}`
3. `git log --oneline -10` — 看最近提交，定位进度
4. 未推送的 commit **不用管**：迭代内本地提交是常态，push 只在迭代收尾做（见「Push 规则」）
5. 读 `docs/PROGRESS.md` — 确认当前迭代和步骤
6. 读对应 plan.md — 确认从哪个步骤继续
7. 报告进度摘要，然后继续执行

**会话即将结束时（上下文快满或用户要离开）：**

1. 当前**需求**整体测通 → commit；只是某个步骤做完 → 不 commit
2. 更新 `docs/PROGRESS.md` — 标记当前进度和下次继续的步骤
3. 需求没做完 → 把未提交改动连同 PROGRESS.md 一起存现场：`git stash push -u -m "iter{N}-{需求名}-WIP"`。**不要用 WIP 提交占位**，那等于回到碎片化提交
4. 输出简要总结：完成了什么、下次从哪继续、现场存在哪个 stash 里

> **本流程不含任何推送动作。** 提交是纯本地动作，迭代内 push 只在收尾发生（见「Push 规则」）；已提交内容留在本地就好，「远程是否最新」不是会话该管的事。

**不要在会话结束时问用户"要不要继续"**——直接按上面流程收工，把状态留在 Git 和 PROGRESS.md 里，下次会话自动恢复。

### 应急回滚

```bash
# 查看提交历史，找到要回滚的点
git log --oneline -20

# 回滚到指定 commit，丢弃之后所有改动（危险！确认后再用）
git reset --hard <commit-hash>

# 只回退某个文件到指定版本
git checkout <commit-hash> -- <file-path>

# 不确定要不要丢？先带名字存现场
git stash push -u -m "{迭代}-{需求}-{描述}"
# 后悔了按 list 里的序号恢复，不要裸 pop
git stash pop stash@{N}
```

---

## 执行分工（子 agent 优先）

**原则：能丢给子 agent 闭环的活，一律丢出去；主会话只留「非它不可」的部分。**

主会话的上下文是最贵的资源 —— 它装着老大的口径、跨需求的判断和全局状态。凡**可自包含、不依赖对话上下文、有明确判定标准**的任务，一律派子 agent 去做，主会话只收结论。老大口径（2026-10-09 13:47）：「**我希望能通过子 agent 去做的就通过子 agent，尽可能保障主会话的消息够少**」。

### 判据

| 派子 agent（默认） | 主 agent 亲自做（例外） |
|---|---|
| 阶段一探索、阶段三规划验证、阶段五审查 —— 本就规定独立 subagent | **与老大交互**：汇报、提问、等口径 |
| 只读勘测：定位代码链路、穷举调用点、核对行号 | **口径判断**：方案取舍、边界划归、要不要多做 |
| 范围明确的多文件机械改动、独立模块实现 | **git 提交**：`add` / `commit` / `reset` 一律主 agent 做 |
| 报告撰写与落盘（compliance / review / verification / 需求正文回填） | **阶段串联**：决定下一步干什么、刀序调整 |
| 长输出的消化：全仓搜索、日志排查、编译报错归因 | **汇总给老大**：裁定前的结论与建议 |
| 门禁执行（编译 + 全量测试），只要结论与尾部证据 | 需要现场反复试错的调参与排障 |

### 改动类任务的红线

子 agent 可以改代码，但：

- **prompt 里写死改动范围**（具体文件、具体位置、最低改动量），并要求「只改这些，别顺手重构」
- 子 agent **不得 commit / push / reset**，改完留在工作区，由主 agent 验完再提交
- 子 agent 报回的是「**改了什么 + 证据**」，不是文件原文或完整 diff
- 主 agent 必须自己复核关键差异（`git diff` 尾部 + 门禁），不能只信报告

### 派活 prompt 的最低要求

1. **自包含** —— 子 agent 看不到主会话：绝对路径、目标文件、口径、判定标准全写进 prompt
2. **边界明确** —— 只读 or 可写；允许改哪些文件；禁止做什么（如「不要 commit」「不要跑全量测试」）
3. **返回格式固定** —— 结论一行 + 逐条证据（`文件:行号` + 摘录）+ 待决问题；**不要复述文件内容**
4. **一 agent 一目标** —— 目标多了拆成多个并发派，别塞进一个 prompt

### 主会话省消息的做法

- 长输出**在子 agent 内消化**，主会话只拿摘要
- 主 agent 自己跑命令时**截断输出**（如 `| Select-Object -Last 20`），别把整屏日志灌进上下文
- 一批独立任务**并发派**（同一条消息里多个 Task 调用），别串行等
- 子 agent 的中间过程**不回灌**主会话，只要最终结论与产物路径

> 反向约束：**子 agent 不替主 agent 做判断**。它交的是证据与结论；采不采纳、口径对不对，仍是主 agent 的事。

---

## 编译环境（阶段四 ~ 阶段六前必读）

**跑编译前先确认开发实例没在跑。** 开发实例（`npm run dev:full` 起的 Electron + `WishfulClaw.Worker.exe`）会占住 `bin/Debug/net11.0/` 下的 dll，MSBuild 复制新产物时必失败：

```
error MSB3021: 无法将文件 "…\WishfulClaw.Core.dll" 复制到 "bin\Debug\net11.0\WishfulClaw.Core.dll"
error MSB3027: 无法将 "…\WishfulClaw.Core.dll" 复制到 "…"。超出了重试计数 10。失败。
              文件被 "WishfulClaw.Worker (23516)" 锁定
```

**怎么判断这不是代码错误**：报错全是 `MSB3021` / `MSB3027`，且**一个 `CS####` 都没有**。有 `CS` 错误才是代码问题。这类失败还会白等 —— `MSB3027` 本身要跑满 10 次重试。

**处理顺序**（按序做）：

**1. 先看有没有开发实例在跑**

```powershell
Get-CimInstance Win32_Process -Filter "Name='WishfulClaw.Worker.exe'" |
  Where-Object { $_.ExecutablePath -like '*\bin\Debug\*' } |
  Select-Object ProcessId, ExecutablePath
```

**2. 有就关掉**（老大已授权：跑门禁 / 验证编译时开发实例在，允许关）

```powershell
Get-CimInstance Win32_Process -Filter "Name='WishfulClaw.Worker.exe'" |
  Where-Object { $_.ExecutablePath -like '*\bin\Debug\*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
  Where-Object { $_.ExecutablePath -like '*\wishful-claw\node_modules\electron\*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

⚠️ **必须按 `ExecutablePath` 过滤，不能按进程名一刀切** —— 打包版（`C:\Program Files\WishfulClaw\...`）也跑着同名 `WishfulClaw.Worker.exe`，按名字关会把它一起杀掉；`Stop-Process -Name electron` 还会误伤其它 Electron 应用（VSCode 等）。

关完**告知老大一声**：「开发实例我关了，要测请重开 `npm run dev:full`」。

**3. 不要用外置输出绕**（`-o` / `-p:BaseOutputPath=<仓库外目录>`）

它能让编译过关，但代价是两个：

- 产物落在仓库外，跑回归测试时若误用了外置的 exe，**验的就不是仓库里的代码**（本迭代栽过「验证的不是 HEAD」）
- 在仓库外留垃圾（`D:\claw\_wc_*` 就这样攒出了 291 MB）

仅当**关掉实例仍编不过**（有其它进程占着）才允许外置，且必须三条都做到：输出落 `.wishful-claw/tmp/build-*`（**工作目录内**，见下一节）、**同一条命令里编完即删**、**绝不拿外置产物跑测试**。

**实测对照**（2026-09-20，同一台机器、同一条 `dotnet build src/runtime/WishfulClaw.sln`）：

| 条件 | 用时 | 结果 |
|---|---|---|
| 开发实例在跑 | 51.69 s | 14 个 `MSB3021` / `MSB3027`，0 个 `CS` |
| 关掉开发实例后 | 1.32 s | 0 错 0 警 |

---

## 测试产物落点

**约定：测试产物一律落在工作目录内，不出工作目录。**

落点 `<仓库根>/.wishful-claw/tmp/` —— `.gitignore:63` 已整目录忽略，不会污染 `git status`。

理由：散在系统临时目录里的回归数据既难找也难清。2026-09-20 实测系统 TEMP 下攒了 **717 个目录 / 1.78 GB**（从 6 月积到 9 月），用户根本不知道去哪找这些垃圾；聚到工作目录内一处后，删一个目录就干净。

| 产物 | 落点 |
|---|---|
| C# 回归套件 | `.wishful-claw/tmp/<套件名>-<guid>/` |
| TS 测试脚本（esbuild bundle） | `tests/<name>/out/program.cjs`（本来就在工作目录内） |
| 编译的外置输出（最后手段） | `.wishful-claw/tmp/build-*` |

**C# 套件怎么定位落点**：统一走 `tests/TestSupport/TestOutputRoot.cs`，各测试工程以 `<Compile Include="..\TestSupport\TestOutputRoot.cs" Link="..."/>` 链接进来（**不单独建工程**）。所以**改落点只需要动这一个文件**。

- `Resolve()` → 产物根 `.wishful-claw/tmp`（并保证目录存在）
- `RepositoryRoot()` → 从测试 exe 位置往上找含 `.git` 的目录；找不到才退回系统 TEMP（exe 被挪出仓库也不至于崩）

**一键清理**：`npm run test:clean`

**已知遗留**：部分套件的 `TryDeleteDirectory` 清不掉自己的目录 —— `Microsoft.Data.Sqlite` 的连接池持着 `.db` 句柄，`Directory.Delete(recursive)` 抛异常后被 `catch {}` 静默吞掉，于是每跑一次留一个目录。修法是删除前 `SqliteConnection.ClearAllPools()`，**尚未处理**；在那之前用 `test:clean` 兜底。

---

## 测试怎么跑

**一条命令跑完全部回归测试：**

```bash
npm test
```

它按顺序做三件事 —— 编译 `tests/WishfulClaw.Tests.sln` → 跑 TS 脚本 → 跑 C# 套件 —— 最后给 `N/M 通过` 汇总；任一失败则非零退出。

**为什么先编译**：C# 套件是直接执行 `bin/Debug/net11.0/<套件>.exe`，不编译就会**拿旧产物验新代码**（本迭代栽过「验证的不是 HEAD」）。编译被开发实例锁住时，脚本会直接把「编译环境」那一节的指向打出来。

**子集与选项**：

```bash
npm test -- --ts-only           # 只跑 TS 侧
npm test -- --csharp-only       # 只跑 C# 侧
npm test -- --no-build          # 跳过 C# 编译（复用现有 exe）
npm test -- --filter memory     # 只跑名字含 "memory" 的
```

单个测试仍可单独跑（调试时用）：

```bash
npm run test:context-cap                                                                    # 单个 TS
tests/WishfulClaw.GoalRegressionTests/bin/Debug/net11.0/WishfulClaw.GoalRegressionTests.exe  # 单个 C#
```

**成本**（2026-09-20 实测，全量一次 **36 秒**）：编译 1.8 秒 + TS 34 个约 9 秒（单个 0.1~0.4 秒）+ C# 11 套约 26 秒（其中 CompactionSnapshot 15.4 秒、ProviderHeader 4.5 秒，其余 9 套合计约 5 秒）。**便宜到每步都能跑全量** —— 别为省这点时间只跑子集。

**什么时候跑**：

| 阶段 | 跑什么 |
|---|---|
| 阶段四（执行态，每步 Mini 验证） | 相关的那几个；改动面大就直接全量（36 秒） |
| 阶段六（验证态） | **必须全量**，结果作为验证报告的证据 |
| push 前（自动，不用管） | 钩子跑 `typecheck` + TS 侧；纯文档 push 自动跳过 |
| 迭代收尾 | 全量跑一遍，再合 main |

**加新测试**：C# 在 `tests/` 下建 `WishfulClaw.<名字>RegressionTests` 工程并注册进 `tests/WishfulClaw.Tests.sln`；TS 在 `tests/<名字>/program.ts` 写脚本，并在 `package.json` 加 `test:<名字>`。两处都会被 `npm test` 自动收进来 —— **不需要改 `scripts/run-tests.mjs`**。

---

## 新增工具的红线（S-270 教训）

**背景**：工具中文名表停在 OpenCowork 迁移期那批（23 条），之后十几个迭代新增的浏览器 / 桌面 / codegraph / 目标 / 交互类工具**一个都没补**，界面上一直露 `BrowserNavigate` 这种裸 camelCase。**之所以一直没人发现，是因为漏了不报错** —— 渲染点是 `t(key, { defaultValue: name })`，key 缺失静默回退英文原名。

横跨十几个迭代的静默漏，靠「下次注意」治不了。三条规矩：

### 1. 工具名只有一个出口

显示工具名的任何地方，一律走 `resolveToolDisplayName(name, t)`（`src/renderer/src/lib/tools/tool-display-name.ts`）。

**禁止**：

| 写法 | 为什么不行 |
|---|---|
| `{name}` 直接渲染 | 裸英文。`FileChangeCard` 与 `ProcessTextLine` 原来就这么干的 |
| ``t(`permission.toolLabels.${name}`, { defaultValue: name })`` | 缺 key 静默回退英文 —— **38 条漏登记的藏身处** |
| ``t(`toolCall.xxx.${name}.title`)`` 不给 defaultValue | 缺 key 把 `toolCall.xxx.Foo.title` 原文顶上去 |
| 组件里自写 `fallbackTitle()` 之类的兜底 | 末行往往 `return name`，等于又开一个后门（`BrowserToolCard` 就是） |

### 2. 新增工具必做四件事

1. `locales/zh/chat.json` 与 `locales/en/chat.json` 的 `permission.toolLabels` **各补一条**；中文不许混英文（`PowerShell` / `Shell` / `MCP` / `URL` / `AI` / `API` / `SSH` 白名单除外）。**C# 侧新增工具同样要补** —— 工具名除了 TS 常量，还可能是 `ToolDefinitionPlaceholder("X", ...)` 或 `public string Name => "X"`，两处都在扫描范围内。
2. 有专用卡片的，卡片标题兜底同样换成 `resolveToolDisplayName`，别再自己写一套映射。
3. 带新前缀族的（像 `codegraph_*`），在 `tool-display-name.ts` 加一个分支 + 动作词表，**别让它落到通用兜底**。
4. `npm run test:tool-labels-coverage` 必须绿。

**边界**：这一条只管**我们自己写进源码的常驻工具** —— 也就是源码里存在 `*_TOOL_NAME` / `*_TOOL_NAMES` 常量、随版本一起发布的那批。第三方插件、MCP 服务器带来的工具是**运行时数据**，不进表、不受这条约束，见下面 §2.1。

### 2.1 第三方插件与 MCP：不进表，走兜底

| 来源 | 工具名从哪来 | 显示方式 | 要不要补 locale |
|---|---|---|---|
| 内置 App 插件（浏览器 / 桌面 / 图像 / codegraph） | 源码常量 | 中文标签 | **要** —— 测试闸就管这批 |
| MCP 服务器 | `mcp__{server}__{tool}` | 拆词首字母大写 | 不要 |
| 第三方 / 自定义插件 | 运行时字符串 | 「工具 · 原名」 | 不要（也补不了） |

**测试闸扫的是源码里的常量字面量，运行时字符串永远扫不到 —— 这是有意的。** 反过来设计（拿 locale 表去反查所有工具名）会让「用户装了个插件」把 CI 弄红，等于用闸锁死自己的扩展性。

所以装第三方插件不会受限：工具名不认识的走 `resolveToolDisplayName` 的兜底，界面显示「工具 · 原名」，`npm test` 一个字都不会报。

**将来若要插件自带中文名**：那是插件 manifest 里的显示名字段 + 运行时透传，**别往 locale 表里塞** —— 静态表装不下动态内容，塞了必漏。

### 3. 三道闸各管什么（别以为有前两道就够了）

| 闸 | 扫什么 | 漏在哪 |
|---|---|---|
| `tsc` | 类型 | 完全管不到文案 |
| `test:i18n-coverage` | 代码里 `t('字面量')` 的 key | **扫不到动态拼接的 key** —— 工具名正是 `${name}` 这种 |
| `test:tool-labels-coverage` | **TS 侧常量 + C# 侧 `Tools/` 的注册与 `IToolExecutor`**，反查 locale 表 | 只管「声明」；运行时才出现的名字（第三方插件 / MCP）靠兜底 |

**新工具常量忘了补中文 ⇒ 第三道闸直接红。** 这是唯一一条不依赖人记性的防线，别为省 0.3 秒跳过它。

### 4. 推广到所有「显示名」类改动

同一类坑不止工具名：**任何「枚举 + 查表 + `defaultValue` 静默兜底」的结构都是同一个形状**（模型名、渠道名、状态标签、插件显示名…）。

写这类代码时先自问一句：**漏一条会不会静默变成英文或 key 原文？** 会，就配一个反查测试，别只补数据。

---

## 提交前自动把关（pre-push + CI）

**结论：不用再手动敲 `npm run typecheck` 和 `npm test -- --ts-only`，push 时自动跑。** 想手动跑就 `npm run ci:checks`。

**⚠️ 交付门禁清单里也不要再列 `ci-checks`。** 交付门禁只有三条：`npm run typecheck` + `npm test` + `dotnet build`（两套 sln）。`ci-checks` 内部就是前两条的子集，并列写进交付清单等于 typecheck 与 TS 测试各跑两遍，白烧约 38 秒，而且会让「119/119」和「90/90」看着像两套独立判据（实际 90 是 119 里的 TS 部分）。这条 2026-11-03 栽过一次，别再犯。

两层，同一个判据：

| 层 | 触发 | 跑什么 | 失败后果 |
|---|---|---|---|
| 本地钩子 `.git/hooks/pre-push` | `git push` | `scripts/ci-checks.mjs` | push 被拦，代码出不了本机 |
| GitHub Actions `.github/workflows/ci.yml` | push 到 `main` / `dev/**`、PR 到 `main` | 同一个脚本 | 远程红叉（本地被 `--no-verify` 绕过时兜底） |

**为什么钉 push 不钉 commit**：一次门禁实测 **38 秒**（typecheck 22.7 s + TS 侧 15.2 s / 67 套件）。一天十几刀 commit、一两次 push —— 钉 commit 前每天白花十几分钟，钉 push 前只花几十秒。

**钩子怎么装**：`npm install` 后由 `prepare` 自动装。换机器、钩子被清、或想确认状态，跑 `npm run setup:hooks`。`.git/hooks` 不受版本控制，所以钩子本体只是几行薄壳，逻辑全在 `scripts/ci-checks.mjs`（入库）。

**纯文档 push 跳过**：改动全部命中 `docs/` · `*.md` · `.wishful-claw/` · `.gitignore` · `.gitattributes` · `LICENSE` 时直接放行。判定方向是**白名单**，认不出来就跑 —— 宁可多花 38 秒也不能漏。要强制跑：`CI_FORCE=1 git push`。

**绕过**：`git push --no-verify`。只在远程 CI 兜得住、且确实等不及时用；当常规手段就等于没守。

**C# 侧不进 CI**：`tests/WishfulClaw.Tests.sln` 要 .NET 11 预览版 SDK，GitHub runner 没有。C# 回归仍在本地 `npm test` 全量跑，阶段六与收尾照旧必须全量。

**加检查步骤**：改 `scripts/ci-checks.mjs` 的 `STEPS` 数组，本地与 CI 一起生效，别只在 yml 里加。

**没引 husky 的理由**：为两个钩子加依赖不值当，且 husky 会接管 `core.hooksPath`，把 `.git/hooks` 里已有的东西（本机就有 Qoder 装的 `post-commit` / `post-checkout` 追踪钩子）一并挤掉。

## 文件字节级卫生（BOM / 混合换行）

**这两类问题所有门禁都是绿灯，只有人眼能发现，所以由量具管：`node scripts/check-mojibake.mjs`。**
它同时查三件事：GBK 乱码、UTF-8 BOM、同文件混合换行。`src` / `scripts` / `tests` 下命中 → exit 1；
`docs` 下只警告（历史文档里 BOM 一大片，一次全修会把真改动淹掉）。

### 不要用 `Set-Content` 写中文文件

Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` **默认写 BOM**，`git diff` 里首行会变成
`+﻿import ...`，看着像改了整行。2026-11-10 因为批量回写把 21 个文件写成 BOM，白验一轮。

```powershell
# ❌ 带 BOM
Set-Content -Path $f -Value $text -Encoding UTF8

# ✅ 无 BOM
[System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))

# ✅ 已经带了，逐字节剥前 3 字节（内容不动）
$b = [System.IO.File]::ReadAllBytes($p)
if ($b[0] -eq 0xEF -and $b[1] -eq 0xBB) { [System.IO.File]::WriteAllBytes($p, $b[3..($b.Length - 1)]) }
```

### 追加内容前先看目标文件的换行

`here-string` 里的换行是 LF，往 CRLF 文件里追加就成了**同文件混合换行**（diff 噪声、`git blame` 错行）。
单文件纯 LF 或纯 CRLF 都能接受，混着不行。追加后统一一次：

```powershell
$t = [System.IO.File]::ReadAllText($p) -replace "`r`n", "`n"
$t = $t -replace "`n", "`r`n"   # 目标文件是 CRLF 就保留这行，是 LF 就删掉
[System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))
```

### 中文内容一律用 Write / Edit 工具改

PowerShell 的 `-replace` 就地改中文文件已经两次把整片内容变成 GBK 乱码（见 T-178 §风险、T-215）。
`Write` / `Edit` 工具按 UTF-8 读写，不碰文件头，不碰换行。

---

## 六阶段工作流

### 阶段零：原则漂移巡检（每轮开工先跑，不占阶段序）

**目的：把「瞎猫撞死耗子」变成「按表扫」**（2026-12-03 立，见 `AGENTS.md`「原则漂移巡检」）。

- 打开 `docs/principle-drift.md` §三 判据表，**逐条**用表里的 Grep / 命令扫一遍当前分支；
- 命中新漂移 ⇒ 登记 `T-56X` 单据（四处必写：原则出处 / 反面形态 `文件:行` / 后果 / 修法候选）+ `plan.md` §2.5 一行；
- 没有 ⇒ 在 `docs/progress/t3-iter-{M}.md` 写一行「原则巡检：N 条，0 新增」；
- **登记不进本轮刀序**，除非老大明确插队。方向类（删兜底、改默认值）不拍板。

不跑这一步就进阶段一，等于把「干净机器上才炸的兼容性坑」继续攒到下个迭代。

---

### 阶段一：探索态（只读探测）

摸清环境现状。主 agent 委托 subagent 只读探测，禁止修改任何文件。

**任务**：
- 探测项目当前结构、已有代码、依赖状态
- 阅读相关参考项目源码（路径见 AGENTS.md）
- 确认当前迭代目标（见 `docs/plans/iter-v3-{M}/plan.md` 的「一、目标」）

**Git 操作**：无（只读阶段）

**输出**：`docs/plans/plan_XXX/exploration_findings.md`

**内容要求**：
- 当前项目状态概述
- 参考源码的关键文件和位置
- 潜在风险和依赖

---

### 阶段二：规划态（写计划）

想清楚再动手。

**步骤**：
1. 创建 `docs/plans/plan_XXX/`
2. 读取相关规范文档（AGENTS.md / docs/data-storage.md / docs/archive/main-repo/mvp-scope.md）与本迭代计划（`docs/plans/iter-v3-{M}/plan.md`）
3. 写 `plan.md`，包含：
   - 任务目标
   - 步骤清单（每步带验证检查点）
   - 涉及的文件和模块
   - 参考源码的具体文件路径
4. 启动规划验证 → 用户确认后才能执行

**Git 操作**：
```bash
# 新迭代：从 main 切开发分支
git checkout main
git checkout -b dev/iter-{N}
```

规划文档**不单独提交**，留在工作区，随本迭代第一个需求的提交一起入库（`git add` 时把 `docs/plans/...` 一并加上）。

**plan.md 格式**：

```markdown
# Plan: XXX

## 目标
一句话描述本计划要完成什么。

## 步骤清单
- [ ] 步骤1：描述 + 验证检查点
- [ ] 步骤2：描述 + 验证检查点
- ...

## 涉及文件
- src/runtime/.../xxx.cs — 新建/修改
- src/renderer/.../xxx.tsx — 新建/修改

## 参考源码
- OpenCowork: D:\gy\OpenCowork\... — 具体参考什么
- KodaClaw: D:\gy\koda-claw\koda-claw\... — 具体参考什么
```

---

### 阶段三：规划验证

启动独立 subagent 检查 plan.md 是否符合规范，输出 `compliance_report.md`。

**检查项**：
- 步骤是否完整覆盖任务目标
- 每步是否有明确的验证检查点
- 文件路径是否符合项目结构（AGENTS.md）
- 分层依赖是否正确（Core 不依赖 Workspace 等）
- 是否参考了正确的源码文件

**输出**：`docs/plans/plan_XXX/compliance_report.md`

**Git 操作**：无。合规报告与规划文档一样留在工作区，随所属需求的提交一起入库，本阶段不 commit、不 push。

**完成后**：更新 `docs/PROGRESS.md`，改动同样并入需求提交，不单独提交。

**阻断规则**：❌ 项 > 0 时禁止进入用户确认环节

**用户确认后**：进入执行态，不需要再确认其他事情，自动连续执行所有步骤

---

### 阶段四：执行态（循环执行）

```
fs_read(plan.md) → 找到 [ ] 步骤 → 执行 → Mini 验证 → 标记 [✓] → 下一个步骤 → ... → 整个需求测通 → commit
```

**执行规则**：
- 每次只执行一个步骤
- 执行完立即做 Mini 验证：
  - **TS 编译零错误**：`npx tsc --noEmit -p tsconfig.web.json` + `npx tsc --noEmit -p tsconfig.node.json`（两个配置都必须零错误，不允许留坑）
  - 能跑？符合预期？
- 验证通过标记 [✓]，**不 commit**，直接进下一个步骤
- 验证失败标记 [✗]，记录原因，**只回退该步骤的工作区改动**（`git checkout -- <文件>` 或 `git stash`），修复后重试
- **commit 时机只有一个**：本需求所有步骤均为 [✓]、整体测通（编译零错误 + 核心流程跑得通）之后
- 从 OpenCowork / KodaClaw / OpenClaw.net 搬代码时，必须适配项目命名空间和分层约定
- 新建文件必须符合 AGENTS.md 中的目录结构

**搬入代码必须遵守两个拆分原则**：

1. **大文件拆分**：参考项目单文件过大（如 OpenCowork 的 `OpenAIChatRuntime.cs` 3828 行）时，搬入时必须按职责拆分为多个文件，每个文件 200~500 行为宜。拆分后保持逻辑等价，不改变行为，只改组织结构。不要为了拆而拆导致过度碎片化。
2. **耦合文件拆分**：参考项目有些文件本身不大，但塞了多个逻辑不相关的东西。判断标准：如果两个类/方法之间没有调用关系或数据依赖，只是参考方随手放在一起，就必须拆开，分到各自的文件中，放入 AGENTS.md 项目结构中对应的目录。

示例：OpenCowork 某个文件里同时放了 Provider 配置模型 + Provider 服务逻辑 + Provider API 客户端 → 搬入时拆为 `ProviderConfig.cs`（模型）+ `ProviderService.cs`（逻辑）+ `ProviderApiClient.cs`（客户端），分别放入 Contracts 和 Core。

**Git 操作（一个需求一个 commit）**：
```bash
# 需求开工前确认工作区干净
git status

# 本需求全部步骤 [✓] 且整体测通后，一次提交
git add <本需求涉及的全部文件 + 该需求的 plan/验证文档>
git commit -m "feat(scope): {需求名} - {一句话说明}"

# 需求内某步搞砸：只丢该步的工作区改动，不要 reset --hard 回上一个需求
git checkout -- <该步涉及的文件>
```

**大需求允许临时中间提交**：一个需求跨多个会话、或改动量大到怕丢时，可以在需求内部先 commit 几刀做保险，但在进下一个需求前用 `git reset --soft HEAD~K` + 重新 commit 折叠成该需求的单个提交。历史里留下的必须是一需求一刀。

**当两个需求的改动不可避免重叠时：保留重叠，在提交信息里指名，不为拆分把代码搬来搬去**（2026-12-03 老大口径：「如果两个是重叠的，标注里面就写上是两个就行，哪有重叠的就把另一个先移除的」）。

重叠的两种常见形态，都不该拆：

| 形态 | 例子 | 处理 |
|---|---|---|
| **两个需求改同一个函数的相邻几行** | T-539 的 `TerminalManager.Create` 与 T-567 的入参补位 | 整批一起进后提交的那个需求，提交信息里写明「本笔同时带入 T-539 的哪一段」 |
| **迭代级索引文件**（`plan.md` §2.5 / `changelog.md` / `manual-verification/*.md`） | 一个需求一行，天然每笔都要碰 | 跟最后一笔走，说明里标注「这两个文件覆盖本迭代全部新登记需求」 |

**为什么这么定**：把某需求的代码临时撤出工作区去凑一个干净 commit，会出现三种代价，且都不出现在历史里：

1. 撤出后的中间态**编译/测试状态与最终态不同**，这一次提交测的到底是不是最终代码说不清；
2. 恢复时靠手工重放，**极易改坏** —— 2026-12-03 就出过一次（`Program.cs` 恢复时把一段 doc 注释弄丢了）；
3. 事后看历史，一个 commit 里同时有 A、B 两个需求的代码却只写了 A 的名字，**比标注重叠更难查**。

**反过来，什么情况必须拆**：两笔改动**完全不共享符号、不共享文件行**（改的是不同文件，或同一文件里相距很远的彼此无关区域）—— 那本来就是两个需求，分开提交没有风险。

**判据一句话**：拆开是否要求把已经写好的代码**搬出工作区再搬回来**？需要 ⇒ 别拆，标注；不需要 ⇒ 正常按需求拆。

**需求 commit 后**：不 push，留在本地（迭代收尾才统一 push）

**终止检查**：所有步骤均为 [✓] / [✗]，0 个 [ ] 残留 → 自动进入审查态，不停下来问。

---

### 阶段五：审查态

启动独立 subagent 审查代码是否满足需求和规范，输出 `review_report.md`。

**审查项**：
- 代码是否符合分层约定（Core / Workspace / Worker / Contracts）
- 是否有硬编码路径、密钥等
- 是否正确实现参考源码的逻辑（不是照搬，是适配）
- 错误处理是否充分
- 是否引入了不需要的依赖

**输出**：`docs/plans/plan_XXX/review_report.md`

**Git 操作**：无独立提交。审查产生的修正、以及 `review_report.md` 本身，全部攒进迭代收尾那一次 `"fix(迭代N): 审查与验证修复调整"` 提交。

**阻断规则**：❌ 项 > 0 时禁止进入验证态

---

### 阶段六：验证态

独立验证，避免自欺欺人。能跑必须跑，必须有工具证据。

**验证方式**：
- 编译通过：
  - C#：`dotnet build src/runtime/WishfulClaw.sln`（**先读「编译环境」节** —— 开发实例在跑必失败）
  - TypeScript：`npx tsc --noEmit -p tsconfig.web.json` + `npx tsc --noEmit -p tsconfig.node.json` + `npx tsc --noEmit -p tsconfig.json` **三个配置必须全部零错误**
- 运行通过（启动应用，执行对应迭代的验证标准）
- 产出截图或日志作为证据

**输出**：`docs/plans/plan_XXX/verification_report.md`

**回填两份账**（2026-11-17 起）：验证报告之外，判据落在 **像素 / 焦点 / 输入法 / 权限 / 装机**上的，一律加/勾 `docs/manual-verification.md` 对应条目，**不许用单元测试冒充已验**；本轮动过平台原语（窗口 / 输入 / 剪贴板 / pty / 打包 / 进程）的，回填 `docs/platform-ledger/` 的 `overview.md` 与 `detail/NN-*.md`。两份账的规矩见「台账（能力账 / 验收账）」节。

**验证结果出来后**：报告 PASS / FAIL / PARTIAL 与证据，**不停等用户裁定**，继续迭代内剩余需求。用户的裁定集中在迭代收尾（合并 main）那一次。

**FAIL 的处理**：先自行修复并重新验证，修正攒进收尾的 `"fix(迭代N): 审查与验证修复调整"` 提交；只有失败到无法在其上继续时，才 `git reset --hard` 回上一个需求提交。

**验证产物归属**：`verification_report.md` 与验证期间发现的修正，一并进收尾的 `"fix(迭代N): 审查与验证修复调整"` 提交；该提交是本迭代最后一刀。

**收尾时**：把本迭代各需求 / 各 Plan 的 VERDICT 汇总给用户，由他裁定是否收尾。**Agent 不得自行判定迭代完成，也不得提前催收尾。**

**最终裁定**：`PASS` / `FAIL` / `PARTIAL`（在收尾时由用户裁定，不是 agent 自行确认；但结论的**给出**不需要等用户）

---

## 文档组织（总览清单 + 明细子文档）

> **md 没有行数硬限。** 「单文件 200~500 行」那条是**代码文件**的拆分规范（见阶段四「搬入代码必须遵守两个拆分原则」），**不适用于文档**（老大口径 2026-10-09 13:49：「文件拆 500 行这个是针对代码文件的」）。
> 但**文档仍按「总览 + 明细」两层组织**，依据是实测：iter-33 的 `raw-requirements.md` 长到 **187 KB / 1341 行**、`compliance_report.md` **168 KB**，iter-34 的 `raw-requirements.md` **140 KB**。单文件一胖，插入、搬移、检索全变成体力活 —— 改一处要通读全文，白付大量上下文，还容易改出「只改数字又造出另一个错」这类伤。
> **判据不是行数，是「改一处要不要通读全文」。**

**一律采用「总览清单 + 明细子文档」两层：总览只放索引与状态，正文一律落在明细子文档里。**

### 目录约定

**跨迭代（全局索引）**：迭代索引统一收敛在 `docs/PROGRESS.md`（每迭代一行），明细见下方「进度文档结构」节。

**跨迭代（需求总览）**：`docs/REQUIREMENTS.md` —— 全部单据的**状态总表**，由 `npm run docs:index` 扫各单状态行**算出来**，勿手改。

> 两者分工：`PROGRESS.md` 答「哪个迭代干什么」；`REQUIREMENTS.md` 答「**还有哪些没结束** + 需求总数」。
> 后者必须算 —— 手写的状态汇总表三天就与事实脱节，脱节之后它就从「入口」变成「误导」。
> 判据：`npm run docs:index:check` 能报出总览是否滞后（挂得进 `ci:checks`）。
> 结构是「总体数字 → 待办清单 → 公共池 → 按迭代 → 历史只给数」：待办清单**全仓扫**（能还欠着就列上，不限哪个迭代），
> 历史单一句不列。生成器会校验各类之和等于总数，不平直接报错。
> 单据状态行格式见下方「需求状态行格式」节 —— 总览靠它归类，写得含糊就会掉进「需人工确认」。

**跨迭代（公共池）**：`docs/requirements/` —— 试跑 / 测试 / 聊天里冒出来的新需求**先落这里**，
不当场塞进当前迭代。开新迭代时从池子挑，挑中的**搬进** `plans/t3-iter-<N>/requirements/`，编号不变。

> **为什么要分池（2026-12-04 老大定的口径）**：以前的流程是「先进迭代，再往里塞需求」，
> 结果每个 `plan.md` 都长成大杂烩 —— 一个目标 + 三十条顺带修的 bug，永远收不了口。
> 以后**一个迭代只做少而专的事**；新冒出来的需求进池子等下一轮挑。
> 判据一句话：**「这条要在本轮做完吗？」** 答不上「是」，就进池子。
> 规则与搬单步骤见 `docs/requirements/README.md`；模板 `docs/requirements/_TEMPLATE.md`。
> 索引脚本会同时扫迭代目录与池子，池子在总览里单占第三节。

> **`docs/archive/main-repo/iteration-plan.md` 与 `docs/archive/main-repo/iterations/` 已废弃**：v2-iter-27 起迭代正文全部落在 `docs/plans/iter-v2-{N}/`（**v3 代际起为 `docs/plans/iter-v3-{M}/`**，历史目录不改名），这两个位置自 iter-34 后停更，仅存历史归档，**新迭代不再写、也不再引用**。

**单个迭代：**

```
docs/plans/iter-v3-{M}/
├── plan.md                  # 迭代总览（≤150 行）：目标 / 需求索引 / 刀序 / 门禁基线
├── raw-requirements.md      # 需求清单（≤150 行）：一行一需求，链到 requirements/
├── requirements/
│   └── S-{NNN}.md           # 单需求明细：原文 / 勘测 / 裁定 / 实施 / 验收修正
├── plan-s{NNN}/             # 该需求单开的计划与报告（复杂需求才开）
│   ├── plan.md
│   ├── compliance_report.md
│   └── verification_report.md
└── changelog.md             # 裁定与口径变更流水（按日期追加，跨需求）
```

### 三条分工

| 文档 | 装什么 | 不装什么 |
|---|---|---|
| `raw-requirements.md` | 需求清单表格（编号 / 标题 / 状态 / 明细链接）+ 文末候选池 | 需求正文、勘测过程、实施细节 |
| `requirements/S-{NNN}.md` | **只装这一个需求**：原文、勘测、裁定、实施记录、验收修正 | 别的需求的内容、跨需求的裁定流水 |
| `changelog.md` | 按日期追加的裁定 / 口径变更流水 | 需求正文 |

**为什么流水单独一个文件**：裁定天然跨需求（一条流水可能同时改两个需求的方案），塞进任何单需求文档都会打架。iter-34 就栽过 —— 「裁定记录」夹在 S-114 与 S-115 中间，读的人以为 S-115 起全是它的内容。

### 需求正文段落模板

> **适用范围：新登记的需求。** 历史需求正文**不回溯补**（S-164 裁定：「164 新需求才补这两节」）。

`requirements/S-{NNN}.md` 按下面七段写，**顺序固定、标题名固定**：

| # | 段落 | 写什么 | 何时写 |
|---|---|---|---|
| 1 | **原话 / 来源** | 老大原话（引用）+ 日期；若来自参考项目，写清项目与版本 | 登记时 |
| 2 | **现象** | 用户看到什么、什么条件下出现；有截图 / 数据库样本就带上 | 登记时 |
| 3 | **代码链路** | 实读出来的调用链，带 `文件:行号` | 登记时 |
| 4 | **根因** | 一句话说清为什么会这样；没确认就写「未确认」，不硬编 | 勘测后 |
| 5 | **修复方向** | 方案对比表（A / B / C…）+ 我的倾向 + 待裁定 | 勘测后 |
| 6 | **代价与取舍** | 这个方案牺牲了什么、为什么可接受 | **实施后回填** |
| 7 | **刻意不做** | 明确列出没做什么、为什么不 | **实施后回填** |

三条口径：

1. **第 6 / 7 段是「防止后人当 bug 修回去」的** —— 它们是这份文档里最值钱的部分，不是凑数。第 6 段写「这个代价我知道，我是故意的」，第 7 段写「这里我选择不做，理由是……」。参考项目的写法可直接对照：*「升级后第一次启动时还没有标记，已经选了「跟随对话」的人会被最后顶回一次；从第二次启动起不再发生」*、*「不转格式、不进撤销 / 审查记录」*。
2. **第 6 / 7 段允许登记时先留空标题** —— 规划态只写预期代价，实施后再改成确认口径；**不允许因为「还没实施」就整段不写**。
3. **裁定流水不写在这里** —— 跨需求的裁定进 `changelog.md`；需求正文里只保留「老大裁定（日期）」这一小节的结论，以及它改动了哪条方案。

### 需求状态行格式（2026-11-12 定 · 历史单不回溯）

每份 `requirements/T-{NNN}.md` 开头用**引用块**一行说完状态：

```markdown
> 状态：**✅ 已修已出包**（2026-11-12，产物名与版本资源已验，装机待验）
```

**只用 `>` 引用块**，不要 `- **状态**：` 列表式，也不要单开 `## 状态` 章节。
理由：标题式会被当成正文大纲混进目录；列表式在多行元信息（类型 / 关联 / 环境）里
和别的键分不开，扫一眼看不出哪行是状态。

**状态词只用这六个，别造新词**：

| 词 | 含义 |
|---|---|
| 📝 **已登记** | 有单，没动手 |
| 🔧 **实施中** | 改了，没验 |
| ✅ **已修** | 代码改完、门禁过，但**没在真实前提下验过**（装机 / 真机 / 真实凭据） |
| ✅ **已验** | 真实前提下验过，能关单 |
| ⏸ **不做 / 搁置** | 决策不做，**必须写翻案条件** |
| 🔍 **待复核** | 别人修完，我还没复核 |

括号里永远是「**日期 + 验到什么程度**」，不写「基本可用」「应该没问题」这种话。

**历史单不回溯改**。`t3-iter-3` 及以前的需求单有引用块 / 列表 / 标题三种写法并存
（实测 50 / 26 / 1 份），那是当时的记录，改格式等于篡改时间线。规矩只管**新登记**的单。

### 落笔纪律

- 登记新需求 = **清单加一行 + 新建一个明细文件**，绝不往清单里贴正文
- 需求明细胖到「改一处要通读全文」⇒ 就地再拆（按「原文 / 实施 / 验收」分文件），不靠"忍"
- 前面各阶段写的「输出：`docs/plans/plan_XXX/xxx.md`」，路径按本节约定解释
- 一份文档只写一个主体；跨主体的内容宁可多开一个文件

---

## 台账（能力账 / 验收账）

> 2026-11-17 从 FerroUI 的移植台账抄来。它治的是同一个病：**半年后没人记得「这块为什么这么做、还差什么」**。
> 两份账各管一头，都只回答一个问题：

| 台账 | 位置 | 回答什么 | 何时动笔 |
|---|---|---|---|
| **能力账** | `docs/platform-ledger/`：`overview.md`（一能力一行）+ `detail/NN-*.md` + `waivers.md` / `waivers/NN-*.md` | 「这块在 Windows 靠什么实现；到了 mac / linux 还差什么」 | 需求碰到**平台原语**（窗口 / 输入 / 剪贴板 / pty / 打包 / 进程）时 |
| **验收账** | `docs/manual-verification.md` | 「哪几条自动化永远抓不到，必须人看着屏幕过一眼」 | 每次出包、每次起 dev 验完 |

### 触发点（不接这三个点，账就是死档）

1. **登记需求时** —— 修法落在平台原语上 ⇒ 先看 `overview.md` 那一行还准不准；本轮会改它，就在需求单的「验收判据」里写一句「回填 `detail/NN`」。若是**新能力**：先在 `overview.md` 加一行（**唯一入口，不许只建明细不进总览**），再建 `detail/NN-*.md`。
2. **阶段六验证态** —— 判据落在像素 / 焦点 / 输入法 / 权限 / 装机上的，进 `manual-verification.md`；**dev 壳就是真机**，A~F 节先起 dev 验，只有 G 节（安装器）必须用正式包。
3. **迭代收尾** —— `docs/PROGRESS.md` 加行之外，再过一遍两份账：本轮动过的能力，`overview.md` 的状态与 `detail` 必须跟代码一致；本轮新出现的「人眼判据」必须已经在验收账里。

### 纪律（违反了这两份账就会开始骗人）

| 项 | 规矩 |
|---|---|
| 只写真查得到的 | 文件、符号、API 以代码为准；没核过写 `待评估` 并注明**查过哪些文件** |
| 不写行号 | 行号会漂，写 `文件:符号` |
| 判据必须可判定 | 「mac 上能用」不算；「`NSWindow.isMovableByWindowBackground` 生效，且三档 DPI 下圆角不抖开」才算 |
| 状态词表只有六个 | `已实现(Win)` / `可复用` / `门控待归位` / `需重写` / `不适用` / `待评估` —— **不许自造** |
| 豁免只增不删 | `waivers/NN-*.md` 是证据，结论变了就**追加新行**、旧行标「已被 <日期> 取代」，**不改写历史** |
| **签收权在老大** | agent 跑过 dev 可以在行尾写 `✅ dev <日期>` 并附照着能做的复现步骤；但「这条算通过」由老大定，**不许自己写「已通过 / 全绿」** |

## 进度文档结构（PROGRESS.md + docs/progress/）

- `docs/PROGRESS.md` — 总览：每个迭代一行（迭代号 + Tag + 日期 + 简述），链接到明细文件
- `docs/progress/v3-iter-{M}.md` — 迭代明细：状态、分支、Plan、VERDICT、Tag、Commit、日期、范围、验证、遗留

迭代收尾时两步：

1. `docs/PROGRESS.md` 对应表格新增一行
2. 创建 `docs/progress/v3-iter-{M}.md` 明细

明细文件格式：

```markdown
# v3-iter-{M}：{迭代标题}
- 状态：已完成，已合并 main
- 分支：dev/v3-iter-{M}（合并后清理）
- Plan: docs/plans/iter-v3-{M}/plan.md
- VERDICT: PASS（编译验证 + 用户人工验证）
- 产品版本: 1.0.{N}
- Tag: v1.0.{N}
- Commit: {merge commit}
- 日期: {YYYY-MM-DD}
- 范围与功能单元：
  - ...
- 验证：...
- 遗留：...
```

## 注意事项

- 参考源码路径以 AGENTS.md 中的为准
- 搬代码时注意 .NET 命名空间统一为 WishfulClaw.*
- 前端代码注意去掉 OpenCowork 特有的频道、CodeGraph 等不需要的功能
- 每个 plan 编号递增（plan_001, plan_002, ...）
- 验证报告必须有实际证据，不能只写"应该没问题"
- **commit 粒度按需求，不按步骤**——一个迭代的历史提交数应当是"需求数 + 1（收尾修复调整）"（老大要求合并两个需求时，按合并后的刀数算）
- **不要按步骤刷提交**——步骤只跑 Mini 验证，提交时机是整需求测通；需求内的中间提交必须在进下一个需求前 `git reset --soft` 折叠掉
- **push 只在迭代收尾做**——本地 commit 只防误操作，收尾时一次性 push main + tags 才防丢数据
- **文档规模按「文档组织」节执行**——md 无行数硬限（「200~500 行」是**代码文件**的规范），但仍要「总览 + 明细」两层，判据是「改一处要不要通读全文」；登记需求只动总览清单那一行，正文进 `requirements/S-{NNN}.md`，跨需求的裁定流水进 `changelog.md`
- **行尾与编码**——仓库多数文件 CRLF、无 BOM。编辑工具（Edit）会自动做行尾归一化匹配并原样写回，**直接用 Edit 改就行，不要写临时脚本去批量替换**（写完还得删，且脚本一旦中途断言失败会留下半成品）。改完可复核：文件应全 CRLF、无裸 LF、无 BOM
