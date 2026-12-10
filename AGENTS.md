# Wishful Claw - Agents 指南

本文档供 AI 编程助手阅读，帮助理解项目结构和开发约定。

## 项目概述

Wishful Claw 是一个 Agent 编程软件，参考四个开源项目：

- **OpenCowork** —— Agent Loop、工具链、Provider、流式协议。以该项目为基底迁移代码，经过拆分、适配和命名空间重组后纳入 WishfulClaw 架构。
- **KodaClaw** —— 记忆系统、人格系统、PromptBuilder。借鉴设计思路，代码自行实现。
- **OpenClaw.net** —— 记忆主动回忆、记忆工具、上下文预算。借鉴设计思路，代码自行实现。
- **DeepSeek-Reasonix** —— 缓存命中率统计、工具注册发现、工具注入体系（ToolDiscovery/InjectionStrategy）。借鉴设计思路，代码自行实现。
- **OpenAI Codex** —— Goal 模式状态机（plan → execute → verify → continue/adjust）、自检评估机制。借鉴设计思路，代码自行实现。

OpenCowork 的代码经迁移和重构后已成为 WishfulClaw 的一部分；其余四个项目主要借鉴设计思路和架构理念，代码由 WishfulClaw 自行实现。

## 技术栈

- **前端**：TypeScript + React 19 + Electron 35
- **后端**：C# + .NET 11（SDK `11.0.100-preview.7`，用系统安装的 `dotnet`（`C:\Program Files\dotnet`）直接 `dotnet build`，不要设 `DOTNET_ROOT`、不要依赖任何便携版副本；打包产物为 AOT self-contained，不依赖运行时）
- **通信**：IPC + MessagePack

## 项目结构（7 层架构）

7 个项目已落地（Contracts / Core / Infrastructure / Workspace / Persona / Agent / Worker）；另有 `src/runtime/WishfulClaw.CodeGraph` vendored 项目（不参与 7 层依赖链，仅被 Worker 引用）。

- **目录地图**（哪层有哪些子目录、东西在哪）：[`docs/project-structure.md`](./docs/project-structure.md)。那份文档**只写到「层 → 子目录 → 一句话职责」**，不列文件名与文件数 —— 统计写死必然过期，要看实际结构直接查代码树，别在这里再抄一份
- **依赖规则与各层职责禁忌**（什么能依赖什么、该放什么）：见下面「分层约定」

## 分层约定

### 1. Contracts 层（WishfulClaw.Contracts）

纯接口和数据契约，无实现。

- **不依赖**任何其他项目
- 被 Core / Infrastructure / Workspace / Persona / Agent / Worker 共同引用
- 保持轻量，不放业务逻辑

### 2. Core 层（WishfulClaw.Core）

Agent 通用框架，不含任何业务逻辑。

- **依赖** Contracts
- **不依赖** Infrastructure / Workspace / Persona / Agent / Worker
- 包含：Protocol（MessagePack 通信）、Tools（工具框架基类）
- 定义接口在 Contracts 中，由 Infrastructure / Agent / Worker 实现

### 3. Infrastructure 层（WishfulClaw.Infrastructure）

基础设施层，提供数据库、配置存储、HTTP 客户端等通用能力。

- **依赖** Contracts + Core
- **不依赖** Workspace / Persona / Agent / Worker
- 包含：
  - **Db**：DbClient + Entities + Db*Tools — SQLite 持久化
  - **Storage**：ConfigStore + ProviderStore + JsonFileNodeCache — JSON 配置文件读写
  - **Http**：WorkerHttpClientFactory — HTTP 客户端工厂
- 目的：解耦 Worker 对基础设施的直接依赖，使 Tools / Modules 能迁出到 Agent 层

### 4. Workspace 层（WishfulClaw.Workspace）

记忆系统业务层。

- **依赖** Contracts + Infrastructure
- **不依赖** Persona / Agent / Worker
- 包含：Memory（读写/检索/分层流转/巩固/语义降级/FTS5）

### 5. Persona 层（WishfulClaw.Persona）

人格系统。

- **依赖** Contracts + Core + Infrastructure + Workspace
- **不依赖** Agent / Worker
- 包含：PromptBuilder / PersonaGenerator / PersonaStore / PersonaPresetService

### 6. Agent 层（WishfulClaw.Agent）

Agent 运行时核心业务逻辑。

- **依赖** Contracts + Core + Infrastructure + Persona
- **不依赖** Worker
- 包含：AgentLoop / Provider 实现 / 工具执行器 / 上下文压缩 / SubAgent / SessionConversation / Tools（FileTools / SearchTools / ShellTools / MemoryTools / Providers / AgentChanges）

### 7. Worker 层（WishfulClaw.Worker）

进程入口，薄层 IPC 宿主。

- **依赖** Agent + Persona + Workspace + Core + Contracts + Infrastructure
- 负责模块注册、依赖注入、进程生命周期
- 被 Electron Main 进程拉起
- 只保留进程入口与模块注册（Program / WorkerHost / WorkerModuleCatalog），其余已迁入 Agent / Infrastructure

### 依赖方向（严格单向）

```
Contracts
  ↑
Core
  ↑
Infrastructure
  ↑
Workspace
  ↑
Persona
  ↑
Agent
  ↑
Worker
```

> 禁止逆向依赖。下层项目不得引用上层项目。

## 核心设计原则

1. **分层严格分离**——各层通过 Contracts 中的接口交互，依赖方向严格自上而下
2. **Agent Runtime 和 Workspace 严格分离**——Agent 不直接操作记忆，通过工具调用读写
3. **记忆必须被用上**——不靠 System Prompt 全量塞入，Agent 通过工具主动检索读取和实时写入
4. **人格在输出时体现**——不介入 Agent Loop 决策，只在最终输出给用户时加工
5. **工具 Executor 模式**——每个工具自注册、自包含，加工具只需新建一个 Executor 文件
6. **Infrastructure 下沉**——Db/Storage/Http 等通用能力下沉到独立层，Worker 保持薄层

## 参考源码

> 以下是 WishfulClaw 的设计思路来源。OpenCowork 的代码经迁移和重构后纳入 WishfulClaw 架构（迁移文件头部均保留原始版权声明），其余项目主要借鉴设计思路，代码由 WishfulClaw 自行实现。

| 项目 | 仓库地址 | 参考内容 | 本地副本 |
|------|---------|---------|---------|
| OpenCowork | https://github.com/AIDotNet/OpenCowork | Agent Loop、工具链、Provider、流式协议（迁移+重构） | `D:\claw\OpenCowork` |
| KodaClaw | https://github.com/nekonaka/koda-claw | 记忆系统、人格系统、PromptBuilder（借鉴思路） | `D:\claw\koda-claw` |
| OpenClaw.net | https://github.com/nekonaka/openclaw.net | 记忆主动回忆、记忆工具、上下文预算（借鉴思路） | `D:\claw\openclaw.net` |
| DeepSeek-Reasonix | https://github.com/deepseek-ai/DeepSeek-Reasonix | 缓存命中率统计、工具注册发现、工具注入体系（借鉴思路） | `D:\claw\DeepSeek-Reasonix` |
| OpenAI Codex | https://github.com/openai/codex | Goal 模式状态机、自检评估机制（借鉴思路） | — |

## 开发约定

- C# 文件名使用 PascalCase
- TypeScript 文件名使用 kebab-case
- 接口前缀 `I`（C# 遵循 .NET 惯例）
- 新增模块时在 Worker/Modules 下注册
- 新增工具时实现工具基类并在对应 Module 中注册
- 记忆和人格的配置文件使用 Markdown 格式（.wishful-claw/ 目录下）

### 提示词写作

> 完整约定见 `docs/prompt-authoring.md`，此处只列必须记住的硬规则。

系统提示词**每一轮重发**，是 prompt cache 的前缀，所以每一行都在持续付费：

1. **提示词一律英文，注释一律中文**。唯一例外是被引用的用户可见字面量（语言名、人格说话示例、报错文案）。
2. **结构是分节的行为规则（`## 小节` + 一句可执行规则），不是自我介绍**。
3. **加一行之前先过四关**：① 说得出没有它模型会做错哪件具体事；② 形容词换成阈值或例子；
   ③ 能变成事实／工具描述／代码强制的，就不要写成规则；④ 对着真实的失败写。
4. **事实类陈述必须与运行行为一致**（操作系统、shell、路径）—— 假事实比不写更糟。
5. 提示词文本放在模板或常量里，不散落在执行逻辑的字符串拼接中。

### AOT 编译规范

> 项目使用 Native AOT 编译（`PublishAot=true`），AOT 编译禁用反射和动态代码生成。以下规范必须遵守：

1. **禁止 `Activator.CreateInstance` 反射创建实例**：改用 `new` 直接构造，或通过 `IToolProvider[]` 等显式列表注册
2. **禁止 `Assembly.GetTypes()` 等反射扫描**：改用显式类型列表或手动注册
3. **禁止匿名类型 JSON 序列化**：`new { ... }` 不能用于 `JsonSerializer.Serialize` 或 `WorkerResponse.Json`，必须使用具名 `record` 或 `class`
4. **`WorkerResponse.Json` 必须显式传 `JsonTypeInfo`**：`WorkerResponse.Json(value, SomeContext.Default.SomeType)`，不能依赖泛型推断
5. **所有 `JsonSerializer.Serialize`/`SerializeToElement` 调用必须使用已注册的 `JsonTypeInfo`**：新增的序列化类型必须添加到对应的 `JsonSerializerContext`（`WishfulClawJsonContext`/`AgentRuntimeJsonContext`/`InfrastructureJsonContext`）
6. **`JsonSerializerOptions` 必须通过 `WorkerJsonHelper.ConfigureAotResolver` 配置**：不能直接 `new JsonSerializerOptions()` 独立使用，必须继承 `WorkerJsonHelper.JsonOptions`
7. **禁止 `System.Reflection` 命名空间**：除非有明确且必要的理由（如读取自定义特性），否则不得使用反射 API
8. **新增 `JsonSerializerContext` 时必须注册所有序列化类型**：包括 `List<T>` 泛型版本（如 `[JsonSerializable(typeof(List<ProjectRow>))]`）
9. **`JsonArray.Add<T>(T)` 改用非泛型 `Add(JsonNode)`**：避免 IL3050/IL2026 AOT 警告
10. **新增 AOT 编译后，必须验证 `dotnet build` 0 错误 + `AOT 0 警告`**：在 `scripts/publish-aot-worker.mjs` 中编译验证

### 大文件拆分

1. 按职责拆分为多个文件，每个文件 200~500 行为宜
2. **超过 500 行必须拆分** —— 这是硬线，代码审查按此判 ❌
3. 拆分的目的是出问题时方便排查定位——按职责边界拆，让人一看文件名就知道该去哪找问题
4. C# 用 partial class，TypeScript 用 export/import 模块化
5. **只有以下四类可以超 500 行**，且必须在**文件头注释写明豁免理由与豁免日期，行数一律写「行数以实际为准」** —— 否则审查分不清「有意豁免」和「忘了拆」，一律按 ❌ 处理：
   - **不要写死具体行数。** 行数每改一次代码就过期，写死它等于给每轮审查派一个「数一遍对不上」的任务，而豁免的依据从来不是行数，是「拆不拆得动」。格式：
     `// 500 行豁免（<日期>，行数以实际为准）：<理由>`
   - 审查时**只判「有没有豁免标记 + 理由成不成立」**，不核对行数；文件确实超 500 行就够条件，行数多少不影响判断。
   - 单一数据对象（如 provider preset 列表、模型配置表）——内容是同质数据，拆了反而难查找
   - 高度内聚的 store / hook ——逻辑紧密耦合，拆开会割裂上下文
   - 拆分后需要大量 props 透传或 state 搬运的组件——拆出去增加了间接层，排查更难
   - **拆得动，但拆的代价显著大于收益** —— 拆完要在被拆双方之间**新增中间层**（props 链 / context / 事件总线 / 共享可变状态）才能跑通，而这个中间层本身就是新的排查成本；或者拆完仍需反向 `import` 回来、出现循环依赖。**必须在头注释写清代价的实质证据**（哪个状态/回调要跨文件搬、为什么绕不开、拆完多出什么中间层），只写「代价大」不算，审查按 ❌ 判
6. **计划剥离的子系统**（vendored 之后独立演进、或准备移出本仓改成插件引用的）经项目负责人裁定可豁免，头注释须写明剥离计划，行数同样写「行数以实际为准」，否则按 ❌ 判
7. **超 500 行又够不上豁免的，必须在文件头标注「超标待拆分」**：写清拆分方向与登记日期，行数同样写「行数以实际为准」。这不是豁免，是登记欠账 —— 让审查一眼看出「已知未拆」而不是「漏标」
8. **语言文件（`src/renderer/src/locales/{zh,en}/*.json`）按第 5 条第 1 类豁免处理，且无需头注释** —— JSON 不支持注释，`settings.json` / `chat.json` / `layout.json` 等超 500 行属正常，一律不判 ❌。审查时直接跳过这类文件，不必逐轮复判
9. 拆分后保持逻辑等价，不改变行为，只改组织结构
10. **这条规则由脚本执行，不靠自觉**（T-238）：`npm run check:file-size` = `node scripts/check-file-size.mjs`，已接入 `scripts/ci-checks.mjs`（`always: true`，0.8s）。判据：
    - 只查 **git 跟踪** 的文件 —— `src/tauri/dist-renderer/`、`resources/sidecar/runtime.mjs` 等是构建产物，不参与判定；语言 JSON 按第 8 条跳过
    - 超 500 行须在**头 40 行**内有 `500 行豁免` / `500-line exemption` / `超标待拆分` 之一，否则 **EXIT=1**
    - **两种语言写法都必须认**（第 5 条），只认中文会把英文标记的文件误判成「没标记」—— 门禁初版就踩了这个坑，S-329 也踩过一次
    - **脚本只判「有没有标记」，判不了「理由成不成立」** —— 后半句仍是人审。所以标记必须写到**具体状态 / 回调 / 中间层**的层面，只写「代价大」按 ❌ 判

### 耦合文件拆分

1. **逻辑不相关的代码不放在同一个文件**：即使参考项目把它们放在一起，搬入时也要拆分到各自的文件中
2. **判断标准**：如果两个类/方法之间没有调用关系或数据依赖，只是参考方随手放在一起，就必须拆开
3. **拆分到正确的目录**：拆出来的文件放到 [`docs/project-structure.md`](./docs/project-structure.md) 里对应的子目录

### AI 排查规范

> 以下规范针对 AI 编程助手排查问题时的操作流程，非人类开发者的代码规范。

大文件拆分后，相关逻辑分散在多个独立文件中（如 InputArea 拆出了 `use-input-area-effects.ts`、`use-input-area-selectors.ts` 等），AI 排查问题时应：

1. **先扫主文件，再扫周边**：找到主文件后，查看其所有 import 语句，逐一排查从其他文件引入的逻辑
2. **不要只盯着主文件**：拆分出去的独立文件可能包含关键副作用（如 `use-input-area-effects.ts` 中的 `useEffect`），这些 effect 在排查时容易被忽略
3. **关注 hooks/effects 文件名**：文件名包含 `effects`、`selectors`、`controls` 等字样的，通常是独立的行为逻辑，必须主动查看

### 迭代交付标准

每个迭代交付时，功能必须**完整可用**，不能是半成品：

- 有入口（能从导航/菜单进入）
- 有反馈（操作后有可见响应）
- 有闭环（功能流程走得通，不是断头路）
- 编译通过 + 能启动 + 核心流程能跑

## 编译验证

每次写完代码必须确保零报错：

- **C#**：`dotnet build`。**被开发实例锁住时（`MSB3021` / `MSB3027`，文件被 `WishfulClaw.Worker` 占用）应关掉开发实例再编**，不要用 `-o` / `-p:BaseOutputPath` 把输出挪到仓库外绕开 —— 判断依据、处理顺序与实测数据见 `docs/dev-workflow.md` 的「编译环境」节
- **Rust**：`npm run check:rust`（= `cargo check`）/ `npm run build:rust`（= `cargo build`）/ `npm run test:rust`。**这三个脚本强制 `CARGO_TARGET_DIR=.wishful-claw/cargo-check`，绝不手动裸跑 `cargo build`** —— 见下条硬规则
- **TypeScript**：`npm run typecheck` 零错误即可 —— 它 = `typecheck:node` + `typecheck:web`，两条命令都带 `-p` 与 `--composite false`（参数写在 `package.json` 里，不要手敲一套）
- **根 `tsconfig.json` 不要单独跑**：它是 references-only 壳（`"files": []` + `references`），对它执行 `tsc -p tsconfig.json` **不检查任何文件**，跑出来的"0 错误"是假的。真正检查内容的只有 `tsconfig.node.json` 与 `tsconfig.web.json`
- **不允许用 `@ts-ignore` 偷懒**（可选依赖除外）

## 协作纪律（硬规则）

### 绝不杀进程来给自己腾文件锁

**2026-11-11 15:06:02 犯过一次，代价是用户正在手动测的 dev 壳凭空消失**，
用户看到的是「测着测着崩了」，而真实原因是我为了写
`src/tauri/target/debug/wishful-work.exe`，`Stop-Process` 杀了它。
`cargo` 报的 `exit code: 0xffffffff` 就是 `TerminateProcess(h, -1)`。

**判据不是「进程名像不像 dev」，而是「我有没有权力动它」：**

| 情形 | 正确做法 |
|---|---|
| 需要编译 Rust | `npm run check:rust` / `build:rust` / `test:rust`（独立 target 目录，不锁 dev 的 exe） |
| 需要出可安装包 | `npm run build:tauri`（早已用 `.wishful-claw/build-check`） |
| 目标 exe 被占用 | 跑 `npm run check:exe-lock` 看清是谁。**然后停下来告诉用户，由用户自己 Ctrl+C** |
| 用户说「dev 可以自己关」 | 只可关**我自己起的**实例；用户手动起的一个都不许碰 |
| 需要停 dev 壳（重启验证 / 腾开 exe） | **只能走 `npm run dev:stop`**（T-405）。它只认仓库里那份 `target/debug/wishful-work.exe`，正式包路径一律跳过；目标如果是自己的祖先就直接拒执行 |

**禁止**：`Stop-Process`、`taskkill`、`taskkill /F /T` 打到 `wishful-work.exe` /
`WishfulClaw.exe` / `wishful-work-worker.exe` / `WishfulClaw.Worker.exe`。
唯一例外：进程是**本回合我自己启动的**，且已确认不是用户手动起的。

停 dev 不再靠「自己判断该不该动」，改成**只有一条出口**：`npm run dev:stop`
（`scripts/stop-dev.mjs`，T-405）。判据是**可执行文件完整路径**，脚本还自己算一遍
祖先链，发现要停的是自己就跑不起来。别再手写 `taskkill`。

同源证据链（判断「是不是崩溃」的标准动作）：

1. `~/.wishful-work-dev/crash/crash-live.txt` **非空** ⇒ 真崩溃（panic / SEH 现场）
2. 该文件 **0 字节** 且事件日志无 `Application Error` ⇒ **不是崩溃**，是被杀 / 正常退出
3. `crash/trace.txt` 最后一条的时间戳 = 壳最后一口气，与 `logs/` 交叉对时间

### 讨论态 / 实施态

Agent 的工作分两种状态，边界由老大的话决定，不由 agent 推断：

**讨论态**（触发特征：老大说"先聊聊 / 先分析 / 讨论 / 先确定再进文档"，或**开工前**在聊天中补充需求细节、报告问题）
- 允许：读代码、查资料、出分析和方案、给 diff 预览
- 禁止：Edit/Write 改代码文件、git commit
- 老大补充口径、修正细节 ≠ 拍板开工。"做不做"和"怎么做"都聊完、老大明确说"改吧 / 动手 / 按这个推进"，才切实施态
- 判断拿不准是讨论还是开工，按讨论处理，回复里问一句

**实施态**（触发特征：老大对方案明确拍板）
- 按 dev-workflow 六阶段执行，测通即提交的自动规则**只在实施态内生效**
- 实施中发现方案有误，停下来报告等拍板，不得边讨论边改
- 实施态内老大对**当前需求**补充口径、修正细节 ⇒ 照做，**不退回讨论态**（上一条说的是"补充细节不算开工"，不是"补充细节就停工"）；他给的是**新需求 / 新规则** ⇒ 先登记，按新需求另起一刀

> 背景：2026-09-13 R-10.2 讨论中，agent 把老大补充口径当成开工许可，未确认就改码并直接提交。防的是抢跑，不是效率——讨论态多问一句的成本，远低于方向错了返工。

### 原则漂移巡检（自主发现，别等老大撞见）

**2026-12-03 立：** 老大原话「这种问题需要你自主发现……而不是我每次瞎猫撞死耗子的玩法」。

老大拍板的口径落地时常常**改一处、留一处**（新路径写对了，历史兜底忘了收）。这类残留代码能跑、测试能绿、单据里没人提，只在干净机器 / 换目录 / 断网 / 没装某运行时时炸——等炸时现场已查不动。

**账本：`docs/principle-drift.md`**（按「原则」组织，每条写清反面形态与扫描方式）。

三个触发点，缺一不可：

| 何时 | 做什么 |
|---|---|
| **每轮迭代开工**（阶段一之前） | 按账本 §三 判据表逐条扫；有新漂移 ⇒ 登记 `T-56X`；没有 ⇒ 进度文档写「原则巡检：N 条，0 新增」 |
| **干活路上撞见**（发现某处写法跟已拍板口径相反） | **停手登记，不顺手改**：单据 + `plan.md` §2.5 一行 |
| **收尾审查态** | 复查本迭代有没有**新引入**漂移，审查清单固定加一问「有没有留下只有本机能用的兜底？」 |

单据必写四件事：**原则出处（日期+原话）／反面形态（`文件:行`）／后果（用户看到什么）／修法候选（至少两条+代价）**。

纪律：

- **登记 ≠ 开工**，做不做、哪轮做由老大定（方向类不拍板）；
- 删兜底前先查调用面，不许为了「扫得干净」改语义；
- 修完回账本更新状态，**不许静默修复**；
- 扫不到就写「需真机」，**不写「已确认无」**——账本一旦会骗人，就没人看了；
- 一次只汇报一条：哪条原则、哪里违背、什么后果、建议怎么改。

### 读写文件走文件工具

**看文件 `Read`、搜内容 `Grep`、找文件 `Glob`、列目录 `LS`。**

禁止用 `Get-Content` / `Select-String` / `cat` / `rg` / `findstr` 经 shell 去读或搜——那是把文件工具当摆设：输出截断、带 ANSI 转义、没有行号，比不查更糟。

Bash / PowerShell 只用来**跑东西**：构建、测试、git、包管理器、脚本、需要真实执行结果的命令。

> 2026-12-03 犯过一次，老大原话：「这点让我很烦躁啊，工具提供了的意义就没了，你都是这样，其它用户上面的肯定也是这样。」

## Git 提交规范

**核心原则：一个需求一个 commit，迭代收尾再统一一次修复调整 commit。**

即 **一个迭代的历史提交数 = 需求数 + 1**（老大明确要求把两个需求合成一刀时，按合并后的刀数算）。例：迭代 28 共 7 项需求 → 7 个需求提交 + 1 个 `fix(迭代28): 审查与验证修复调整` = 8 个提交。历史里不出现步骤级提交（本项目已累积 1300+ 提交，主因就是按步骤刷提交）。

- **需求是提交单位**：一个需求所有步骤的代码，连同它的 plan 勾选与规划/审查/验证文档，一起进这一个 commit。中间反复修改、调试不产生 commit
- **步骤不提交**：步骤只跑 Mini 验证并勾 [✓]，提交时机是本需求整体测通之后
- **规划/审查/验证阶段不单独提交**：这些文档并入所属需求的 commit；审查与验证发现的问题全部攒进收尾那次修复调整 commit
- **不要碎片化提交**：改一点就 commit 会导致 git history 噪音大、回滚时分不清哪版是好的
- **大需求可临时多提交几刀做保险，但进下一个需求前必须折叠**：`git reset --soft HEAD~K` 后重新提交成该需求的单个 commit。历史里留下的必须是一需求一刀
- **两个需求的改动重叠时：保留重叠，在提交信息里指名，不为拆分把代码搬来搬去**（2026-12-03 老大口径：「如果两个是重叠的，标注里面就写上是两个就行，哪有重叠的就把另一个先移除的」）。判据：拆开是否要求把已经写好的代码**搬出工作区再搬回来**？需要 ⇒ 别拆，标注；不需要 ⇒ 正常按需求拆。绝不为了凑一个干净 commit 把某需求的代码临时撤出 —— 撤出后的中间态与最终态不同，恢复靠手工重放极易改坏。口径细则见 `docs/dev-workflow.md`「提交节奏」
- **提交前必须测通（由 agent 自判，不逐需求停下等老大 OK）**：编译零错误 + 能启动 + 该需求核心流程跑得通 + 各步骤 Mini 验证已过，即可 commit
- **老大唯一的裁定点是迭代收尾**：即他手动说"进行 xxx 迭代收尾"、把分支合并 main 的那一刻。Plan 内的需求提交与验证结论不构成停等门，照实报告即可
- **迭代内一律不 push**：本地 commit 就是防误操作的检查点，一个迭代从开工到收尾之间可以一次都不推
- **只在迭代收尾 push**：老大确认收尾、合并 `main` + 打 tag 时，一次性 `push main + tags`（提交和推送是两回事）
- **Push 默认直连，一次不通立即转代理**：实测直连要硬等 **21.3s** 才报 `Could not connect to server`，**别反复试直连** —— 第一次失败就直接带代理重来，写法见下方「推送与远程」

> 各阶段的具体提交动作见 `docs/dev-workflow.md`「提交节奏 / 防误操作规则」，两份口径必须一致。

### 推送与远程

**口径来源：2026-11-12 实证。远程 `main` 从 11-04 到 11-12 累积 281 个提交没推上去，当时误判成「没权限」。**

**实测数据（同一台机、同一分钟）**：

| 方式 | 耗时 | 结果 |
|---|---|---|
| 纯直连 | **21.3s** | `Failed to connect to github.com port 443 after 21073 ms: Could not connect to server` |
| 走 `127.0.0.1:7897` | **~2s** | 成功 |

**根因**：git **不继承 Windows 系统代理**。系统代理设了 `127.0.0.1:7897`，git 只认自己的 `http.proxy` 配置或 `HTTP(S)_PROXY` 环境变量 —— 两者都空 ⇒ git 走真直连 ⇒ 21s 后失败。浏览器走系统代理所以正常，这个差异容易让人以为「网是通的」。

**约定：默认直连，一次不通立即转代理。不要配 `--global` 的 proxy** —— 配了就永远走代理，「默认直连」名存实亡。要推时临时带：

```bash
git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 push origin <branch>
```

**代理在哪（关键，容易误判）**：

- **启停只认 GUI 软件，服务不碰**（2026-11-25 老大口径：「以后开代理是启动 GUI 软件，而不是启动服务，关也是退出软件，服务不管」）。直连不通时 **agent 自己把 GUI 拉起来，不用等老大批准**（2026-11-20 口径："默认直连，如果直连不上可以自行启动代理，而不是等用户启动"）：
  ```powershell
  # 开代理：起 GUI，内核自己监听 7897，不需要管理员权限
  Start-Process "C:\Program Files\Clash Verge\clash-verge.exe"
  # 等 5~10s 内核起来，确认 7897 在听再推
  Get-NetTCPConnection -LocalPort 7897 -State Listen
  ```
  - 服务方式 `Start-Service clash_verge_service` **不用了** —— 服务起来会自己拉起内核并接管请求，把它的启动类型改成自动后直接影响了我们自己的请求连通性（2026-11-25 踩的坑）。当前实测：服务 `AUTO_START` + `STOPPED`、GUI `clash-verge` 在跑、内核监听 7897 —— **保持这个形态**，不主动启服务、不主动停服务、不改它的启动类型
  - 关代理 = **退出 `clash-verge` 软件进程**，不是关窗口、不是最小化到托盘（2026-11-25 前的老做法是「先停服务再杀进程」，已作废，别照抄）
- 端口固定 `127.0.0.1:7897`，实测监听进程是 **`verge-mihomo`**（Clash Verge 的内核），服务名是 **`clash_verge_service`**（下划线，不是连字符，`Get-Service clash-verge-service` 查不到）
- 判断代理是否可用，只看端口有没有人听，不看 GUI：
  ```powershell
  Get-NetTCPConnection -LocalPort 7897 -State Listen | ForEach-Object {
      Get-Process -Id $_.OwningProcess | Select-Object ProcessName, Id
  }
  ```
  没输出 ⇒ 代理真没起，**自己拉起 GUI 再推**（见上，别去催老大）；有输出但 `clash-verge` 已退出 ⇒ 说明有服务在守护内核，**停下报告老大**，别自己去杀

**五条硬规矩**：

1. **直连失败一次就转代理，别重试直连** —— 每次白等 21s，试三次一分钟没了。
2. **`schannel: failed to receive handshake, SSL/TLS connection failed` 是抖动，不是配置错** —— 重试即可。实测重试第一次就好。
3. **推送会触发 pre-push hook 跑 TS 测试（83 条，约 50s）** —— 这是正常门禁，不是卡死。首次全量推送（281 提交 / 22 MiB）跑了 129s，别中途 Ctrl+C。
4. **定期看 `git branch -vv` 的 `[ahead N]`** —— 攒 281 个提交才发现的代价太大。收尾或每周核一次远程实际状态：`git ls-remote --heads origin`。
5. **推完就关代理 —— 退出 GUI 软件，服务不管**（2026-11-20 老大口径："推送完毕后需要关闭代理工具"；2026-11-25 修订启停方式）：
   ```powershell
   Stop-Process -Name clash-verge -ErrorAction SilentlyContinue   # 退出软件本体（等价于点托盘「退出」），不需要管理员
   Start-Sleep -Seconds 3
   Get-NetTCPConnection -LocalPort 7897 -State Listen             # 应无输出
   ```
   - 退出软件后内核 `verge-mihomo` 随之退出、7897 不再监听；**不碰 `clash_verge_service`** —— 不 stop、不改启动类型、不杀 `clash-verge-service.exe`
   - 若 GUI 已退出但 7897 仍在听 ⇒ 有服务在守护内核，**报告老大**，不自行处置（别再用旧办法「先停服务再杀进程」）
   （"不许 Stop-Process 杀进程"那条只管 WishfulWork 自己的 exe；第三方代理工具照上面退出，别留着过夜）

**排查顺序（照这个走，别猜权限）**：

```powershell
git config --get-regexp 'proxy'                    # 1. 有没有 proxy 配置
echo $env:HTTPS_PROXY                              # 2. 环境变量是否为空
Get-NetTCPConnection -LocalPort 7897 -State Listen # 3. 代理端口有没有人在听（关键）
git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 ls-remote --heads origin   # 4. 验证
```

端口没人听 ⇒ 代理没起，**自己拉起 GUI 再推**（见上）；端口在听但 git 不通 ⇒ 加上 `-c proxy` 参数。

**推断纪律**：报「网络不通 / 没权限」之前**必须先跑完上面四步**。这次直接下「推不上去」的结论，实际是 git 不走代理 —— 老大一句「仓库是你建的，怎么会推不上」把我点醒了。**权限和网络是两码事，别混着归因；「关窗口」和「退出软件」也是两码事，别混着看。**

### 知识库（Obsidian）

- **路径**：`D:\koda\Obsidian\05-WishfulClaw`（2026-09-14 由 `02-AI教学\wishfulclaw` 迁入并更名，旧路径已废弃；路径不存在则跳过并告知老大）
- **维护与回写**：知识库由老大维护（Bug 与优化建议），**回写归档由开发 agent 负责**——老大看不到源码，条目到底落没落地只有 agent 核得准
- **回写是 agent 的职责，不必反复请示**：核对时发现「已排某迭代 / 实际已落地」的滞后条目，直接按代码事实归档，改完照实报告即可
- **归档口径**：`issues/bugs.md` / `issues/改进.md` **只留尚未处理**的条目；已落地的**移进 `issues/历史记录.md`**（表按日期倒序，新归档行插在表头分隔行之后），并在两文件头部「更新：」行写明本次增删
- **备注留代码证据**：归档条目的备注写清落在哪个迭代 / Plan + 代码证据（文件:行）
- **滞后是常态**（老大只往里追加，不删）：核对完成度以**代码与 `docs/progress/`** 为准，不以知识库的旧标注为准
- **归档≠改需求**：只做「移动 + 补证据 + 更新头行」，不改写老大写的需求描述本身

### 迭代与需求编号（本仓专用）

**本仓是 `wishful-73/wishful-claw` 的实验仓，两条线并行推进，编号必须隔离。完整规则见 `docs/iteration-naming.md`。**

| 项 | 主仓 | 本仓 |
|---|---|---|
| 迭代 | `v3-iter-{M}` | **`t3-iter-{M}`** |
| 需求 | `S-{NNN}` | `T-{NNN}`（**Tauri 的 T，固定三位补零**，从 `T-001` 起） |
| 分支 | `dev/v3-iter-{M}` | **`dev/t3-iter-{M}`** |
| 迭代目录 | `docs/plans/iter-v3-{M}/` | **`docs/plans/t3-iter-{M}/`** |
| 进度明细 | `docs/progress/v3-iter-{M}.md` | **`docs/progress/t3-iter-{M}.md`** |
| Tag | `v1.0.{N}` | **`v{产品版本}`**（如 `v2.0.13`）—— 2026-12-04 改；历史上的 `work-{描述}-{YYYYMMDD}` 保留不改 |

**常驻单的子编号 `T-626-{n}`**（2026-12-09 老大定）：常驻单（单据头写 `> 池子：**常驻**`）**自己永不结单、永不进迭代**；
某一轮真要去处理它时，**开子单** `T-626-1`、`T-626-2`……，文件放 `docs/plans/t3-iter-<N>/requirements/T-626-1.md`，
子单照常走 `📋 已排期 → 🔧 实施中 → ⏳ 待验收 → ✅ 已结`，母单留在池子里当「总账 + 比对台账」。
子单**不占新号码段**（不用去查全仓最大号），一眼就能看出它属于哪条常驻单。

**分支 / 目录 / 进度文件三处同名**，只差一层 `dev/`：

```
dev/t3-iter-3                 # 分支
docs/plans/t3-iter-3/         # 迭代目录
docs/progress/t3-iter-3.md    # 进度明细
```

`grep t3-iter-3` 一次把三处全捞出来；看到目录名就知道该 checkout 哪条分支。

**前缀 `t3` 的含义**：`T` = Tauri，与需求前缀 `T-` 同源；主仓 `v3-iter-*` 用 `v`，字形上也不易混。
**全小写**（`t3` 不是 `T3`），因为 git 分支名在 Windows 上不区分大小写，混用迟早出事。

> 命名沿革：`dev/w3-iter-{M}` + `iter-w3-{M}/`（11-04 起）→ `T3-iter-{M}` 无 `dev/`（11-09 上午，只活了几小时）→ **`dev/t3-iter-{M}` + `t3-iter-{M}/`（11-09 定型）**。

**需求编号硬规则：三位补零，永远不写 `T-1`。**

- 写 `T-001` `T-002` `T-010` `T-100`，不写 `T-1` `T-10`。口头说「T-1」，落到文件里就是 `T-001`。
- 文件名、正文、目录名（`plan-t001/`）、提交信息、注释，**全部一致**。
- 理由：字典序排序正确（否则 `T-10` 排到 `T-2` 前面）、表格等宽对齐、且自动与主仓 v2 的 `T-1 ~ T-15` 隔开。

**三条硬规则**：

1. **已带入的主仓历史文档（`docs/plans/iter-v3-*/`、`S-{NNN}.md`）保持原编号，不改**——改了会断掉「文档 ↔ 主仓提交」的映射。
2. **从主仓搬文档**：进 `docs/plans/t3-iter-{M}/references/`，不进 `requirements/`。
3. **cherry-pick 主仓提交**：提交信息里的 `S-{NNN}` 原样保留，需要标本仓上下文就追加（`（主仓 S-309 移植，本仓 T-012）`），不替换。

**⚠️ `T-` 与主仓 v2 历史撞号**：`docs/archive/main-repo/plans/iter-v2-29/` 里主仓自己用过 `T-1 ~ T-15`（语义是 temporary，临时追加需求），**不补零**。本仓一律三位补零，所以 grep `T-[0-9]{3}` 或 `T-0\d\d` 命中的只可能是本仓的。引用主仓那批时写全上下文（「主仓 v2-iter-29 的 T-7」），不写裸 `T-7`。那批历史编号一个字节都不改。

**例外**：源码注释与测试断言里的 `S-xxx` 判断标准是「它引用的是主仓历史，还是本仓要求的编号」——前者留，后者改。测试断言一律不动。

### 迭代开工

- **规划新迭代前，先查需求总览**：`docs/REQUIREMENTS.md`（`npm run docs:index` 生成，勿手改）第一节给数字、第二节「待办清单」给未结单 —— 别靠翻 `docs/plans/*/requirements/` 挨个看，也不要用 shell 去 grep 目录。单据或状态行一改就重跑一次生成，`npm run docs:index:check` 可以判断总览是否滞后
- **规划新迭代前，先看公共池**：`docs/requirements/` 是「还没排进任何迭代」的需求池（总览第三节）。
  **新迭代一开，池子里属于 bug 的那一类全部收进来**（原话 2026-12-04：「开了新迭代 公共池子里面属于bug这一类的第一时间丢进来，处理完后，如果体量不大的情况下加入其它新需求」）。
  分堆判据：「这东西现在是坏的吗？」是 ⇒ bug（含「本该 agent 跑却被推给人」这类流程 bug，**当天收**）；不是 ⇒ 新需求，等 bug 一波做完且体量不大再加，**不硬塞**。
  细节与表格见 `docs/requirements/README.md` §三。
  挑中的单**搬进** `plans/t3-iter-<N>/requirements/`，编号不变，步骤见 `docs/requirements/README.md`
- **池子里有常驻单**（`> 池子：**常驻**`，目前只有 T-626「每轮核对 dsh 上游座位契约」）：**不搬、不排期、不结单**，
  每轮迭代开工时按它 §四 跑一次比对、把结论追加进它 §九 台账；契约变更当场开新单进池。别把它当欠账催，也别在收尾时给它标完成
- **往迭代里收之前，先查这张单是不是炒冷饭**（原话 2026-12-04 15:18：「你列入当前迭代的需求 我需要你先去查看历史迭代是否已经登记，是否已经处理过，而不是炒冷饭……你觉得莫名其妙 我也会觉得莫名奇妙」）：
  三步走 —— ①拿标题核心词搜**全部** `docs/plans/*/requirements/`（含已收尾迭代）；②读同款单的状态行，写着「已修 / 已撤 / 设计如此」就不能当新 bug 开；
  ③用 `Grep` 核对单据说「代码是 X」的那段，X 不在了就说明已修或单据错了。
  做完在 `plan.md` 留一张「历史复核」小表（哪条撤、哪条改定性、往哪张单归并）。细则见 `.wishful-work/workflow/dev-workflow.md` §3.2.1。
  **推翻一个已有单据的定性之前，先看它有没有老大的原话出处** —— 有出处的「设计」不许当 bug 修。
- **新需求先入池，不当场开工**：迭代进行中冒出来的新需求（试跑、测试、聊天里提的），一律登记到 `docs/requirements/T-<NNN>.md` 并在总览里可见，**不塞进当前迭代** —— 判据一句话：「这条要在本轮做完吗？」答不上「是」就进池子。老大明确说「本迭代做」的才例外
- **规划新迭代前，先检查知识库最新内容**（路径与回写规则见上节「知识库」）
- **迭代范围必须先与老大确认**：`docs/archive/main-repo/iteration-plan.md` 是规划草案不是最终需求，不得按默认规划直接开工，以老大确认的范围为准

### 分支管理

- **新分支必须从最新的 main 拆出**：开始新迭代前，先确保上一个迭代分支已合并到 main 并打 tag，然后从更新后的 main 创建新分支
- **禁止从旧分支拆分支**：如果上一个分支未合并 main，新分支会缺少前序迭代的代码变更，导致编译错误或功能缺失
- **标准流程**：`git checkout main` → `git pull origin main` → `git checkout -b dev/v3-iter-{M}` → 开发（**只 commit，不 push**）→ 确认收尾 → 合并 main → 打 tag → `push main + tags` → 删除分支 → 下一个迭代从 main 重新拆出
  - **本仓**：把 `dev/v3-iter-{M}` 换成 **`dev/t3-iter-{M}`**（保留 `dev/` 前缀，只改前缀字母与大写）。

### 迭代收尾与发布（本仓）

**本仓有发布流程，只是不对外发。** 每个迭代收尾照走：升版本号 → 出安装包 → 产物归档 `release/` → 合并 main + 打 tag → 推送 main + tag（2026-11-20 老大口径："以前有发布流程，现在发布流程也要，只是说不需要发布官网这些"）。

**省掉的只有对外渠道**：没有官网下载区、没有 GitHub Release、没有 app 内更新源 —— `website/` `server/` `deploy/` 是从主仓带过来的源码，本仓**不构建、不部署、不上传**。

> `docs/archive/main-repo/release-workflow.md` 是**主仓** `v1.0.x` 的发布 SOP，本仓**沿用它的骨架**：「§三 收尾步骤（git）/ §4.1 打包安装包 / §五 进度文档 / §七 清理本地产物」照做；
> 「§二 版本规则」**不照做**（主仓 `1.0.{N}` 涨 patch，本仓 2026-12-09 起涨 minor，见下）；
> 「§四 4.2 上传官网下载目录 / 4.3 建 Release / 4.4 传资产 / §六 线上核验」这几段对外动作**不执行**。

- **迭代是否完结由用户确认，且由用户手动发起**（原话口径："进行 xxx 迭代收尾"）。Agent 不得自行判定迭代完成，也不得提前催收尾
- **版本规则**：`t3-iter-{M}` 是迭代编号，不是产品版本号 —— 两条序列各自独立。
  - **产品版本本仓自持，从 `2.0.0` 起，不再跟主仓 `1.0.{N}` 走**（2026-11-12 兄弟口径："本仓不跟着主仓的版本号走了，改成 2.0.0"）。主仓涨到多少与本仓无关。
  - **递增（2026-12-09 老大改口径）**：迭代收尾 **`MINOR +1`，`PATCH` 恒 `0`** —— `2.0.20` → `2.1.0` → `2.2.0` ……
    原话：「我们这里的版本号新增 2.1.0 下一个迭代就是 2.2.0 跟目前一样 只是变得是第二位了」。
    为什么：本仓对自己负责到底，bug 一律在本仓修，**不拿 patch 位当计数器**；公共仓由老大另管、与 agent 无关。
    写法仍是**三段** `x.y.0`（不许写成 `2.1`）：版本守卫的前端 baked 正则、NSIS 模板、文件属性都只认三段。
    历史 `2.0.x` 一律保留：不回填版本号、不改老 tag、不补中间号（上一版 `2.0.20` 之后直接 `2.1.0`）。
  - **`PATCH` 只有一个例外**：确实必须先出包、又够不上一个 minor 的事故级修复，才由**老大当场指定**动 patch；agent 不得自行决断（同 D-007）。
  - **tag 用 `v{产品版本}`**（如 `v2.1.0`，与本轮 `tauri.conf.json` 的 `version` 一字不差）。
    **2026-12-04 老大改口径**（原话：「改规则，私仓是我自己用的，委屈我自己？」）—— 老规则是 `work-{描述}-{YYYYMMDD}`（理由是「两仓 tag 必须一眼分开」），但本仓私用、只认版本号，描述性名字每次收尾都要现编一个，反而添乱。
    **历史 11 个 `work-*` tag 保留不改**（原话：「以前的不用改了，以后的都tag版本号」），不要回头重命名，更不要删远端 tag。
    `-a` 注解里写迭代编号与一句话摘要，描述信息就放那里，不再占 tag 名。
- **版本号同步 5 个文件 / 6 个位置**（漏一处就会出现「装的是新版、属性显示旧版」，或安装包文件名还是旧的）：

  | 文件 | 位置 |
  |---|---|
  | `package.json` | 顶层 `"version"` |
  | `package-lock.json` | 顶层 `"version"` **和** `packages[""].version`（两处，容易漏；驻留守卫不核它，但语义上必须同步） |
  | `src/tauri/Cargo.toml` | `[package] version` |
  | `src/tauri/Cargo.lock` | `name = "wishful-work"` 那一条的 `version`（`cargo` 会自动改，但**守卫跑在 `test:rust` 之前**——手改完直接跑门禁会红在这一处） |
  | `src/tauri/tauri.conf.json` | `version` —— 安装器与文件属性版本读它，前几处改这处不改，装进来的还是旧版本号 |
  | `src/tauri/nsis/installer.nsi` | `!define VERSION` 与 `!define VERSIONWITHBUILD`（约 53/54 行）—— **2026-11-17 t3-iter-7 收尾时才补进这张表**：漏改，安装包文件名会是旧的，门禁红在「NSIS 模板一致性」 |

  `scripts/check-version.mjs` 核的是 `package.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` **四处一致**
  （外加前端产物 `dist-renderer` 里的 `app-version.ts`，只在打包后才存在），
  挂在 `npm test` 的「守卫:版本号」；`scripts/check-nsis-template.mjs` 单独核模板与 `tauri.conf.json` 是否一致。
  两处不一致都直接红。

  外加 `docs/PROGRESS.md` 总览表新增一行（与版本号同进收尾一刀，见下方「收尾主线」）。README 无版本徽章，不需要动
- **打包（唯一的发布出口）**：

  ```
  npm run build:tauri:bundle
  ```

  AOT worker → sidecar(+node-pty) → 前端 → `tauri build` → NSIS → 全部归集到**项目根 `release/`**：

  ```
  release/wishful-work.exe                        壳本体，免装可直接跑
  release/worker/  sidecar/  es/                  运行时要的整套资源
  release/WishfulWork-2.0.{N}-x64-setup.exe       NSIS 安装器
  ```

  - 中间物在 `src/tauri/target`（已 gitignore），**不是**发布目录，别从那儿拿包
  - 三道构建期闸别绕：`bundle.resources` 覆盖校验（漏一个文件＝装机后跑不起来）、sidecar 残留 `from "electron"` 反证、`--features custom-protocol` 缺失即编译失败（缺了会编出连 devUrl 的假生产包）
  - `release/` 里跑着旧实例会让拷贝报 `EBUSY` —— 先关掉它，脚本不替人杀进程
- **GitHub Release：不发。** 仓库私有、用户只用本地包，`release/` 留着就是存档；要回滚就留上一版目录树，不靠 Release 资产
- **两份台账要跟着走**（2026-11-17 接线，细则见 `docs/dev-workflow.md`「台账（能力账 / 验收账）」节）：
  - `docs/platform-ledger/` **能力账** —— 需求碰到平台原语（窗口 / 输入 / 剪贴板 / pty / 打包 / 进程）时，先看 `overview.md` 那行还准不准，本轮改了就回填 `detail/NN-*`；新能力**先在 `overview.md` 加行**再建明细。
  - `docs/manual-verification.md` **验收账** —— 判据落在像素 / 焦点 / 输入法 / 权限 / 装机上的，登记或验完就必须写进去；agent 跑过 dev 可标 `✅ dev <日期>` 并附复现步骤，但**「这条算通过」由老大定**，不许自己写「已通过 / 全绿」。
- **收尾主线**：升版本号 → **出安装包 `npm run build:tauri:bundle` 并归档 `release/`（只留当前版本）** → 出包后跑全量门禁 → **收尾一刀**（版本号 6 处 + 需求单状态 + `plan.md` + `docs/progress/t3-iter-{M}.md` + `PROGRESS.md` 一行 + `changelog.md` + 两份台账，全进同一个 commit）→ 合并 main（`--no-ff`）→ 打 tag **`v{产品版本}`** → 推送 main + tag → **关闭代理（技术）** → 删除迭代分支
  - **文档必须进收尾那一刀、必须赶在合并之前**：tag 指向 merge commit，文档晚一步提交就落在 tag 外面，只能等下一轮再推 —— 等于本轮台账缺失。
  - **2026-12-05 修口径**：旧写法是「… → 打 tag（`work-…`）→ 推送 → 关代理 → 删分支 → 更新进度文档 → 回填两份台账」，两处坏：①tag 名与上面 495–498 行的 `v{产品版本}` 冲突；②把文档排在 push 之后，与「文档并进收尾一刀」「只在收尾 push」互斥。已按本条重写，其余段不再重复“更新进度文档”。
  - 出包排在合并之前：包里带的必须是本迭代最终代码；包名与 `tauri.conf.json` / `installer.nsi` 版本号一致才算出成功
  - 门禁跟着出包跑：`npm run ci:checks` 的版本号守卫会核前端产物 `dist-renderer/app-version.ts`，**先出包再跑门禁**才不会假红（别用 `--nsis-only` 绕）
- **收尾完成后当前会话结束**：下个会话直接从 main 拉最新代码开始新迭代，不需要关心旧分支
- **网络**：GitHub 推送**默认直连，一次不通立即转代理 `127.0.0.1:7897`**（实测直连 21.3s 后失败、代理 2s 通）。用临时参数 `-c http.proxy=… -c https.proxy=…`，**不写全局配置**，详见上方「推送与远程」；**推完把代理关掉**，回到默认关闭状态（见「推送与远程」第 5 条）

## 异常日志

项目运行时的所有异常（主进程、渲染进程、Worker、IPC 通道）会自动写入日志文件。

**日志位置**：本实例数据根下的 `logs/` 目录，按日期命名，如 `2026-08-05.log`。

数据根按实例类型分开 —— 同一台机器上开发版与打包版各写各的，互不干扰（唯一真源是 `src/tauri/src/data_dir.rs:33-34`）：

- 开发版（`npm run dev:full`）：`~/.wishful-work-dev/logs/`
- 打包版 / 从 `release/` 直接跑的：`~/.wishful-work/logs/`

`config.json`、`index.db` 等也各自躺在对应数据根下，别拿开发版的日志去解释打包版的现象。

> ⚠️ **别和主仓混**：主仓是 `~/.wishful-claw` / `~/.wishful-claw-dev`（`claw` 结尾），本仓是 `.wishful-work` / `.wishful-work-dev`（`work` 结尾）。两仓实例经常同时开着，按旧名找日志会摸到主仓头上，然后拿着一份不相干的日志排查。

**沙箱**：沙箱模式开着时，本实例数据根始终在允许范围内 —— agent 读日志、读写记忆不必额外放行。

**排查方式**：Agent 排查问题时，优先读取当天日志文件中的 `[ERROR]` 级别条目，获取完整堆栈信息，而非依赖用户口述错误。

日志格式：

```
[2026-07-22T12:30:45.123Z] [ERROR] [renderer] Uncaught TypeError: Cannot read property 'x' of undefined
  at handleClick (ChatPage.tsx:45:12)
  ...
[2026-07-22T12:30:46.000Z] [ERROR] [ipc] Handler error for 'fs:read-file': ENOENT: no such file...
```

来源标记：`[main]` 主进程、`[renderer]` 渲染进程、`[worker]` Worker 子进程、`[ipc]` IPC 通道。
