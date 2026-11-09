# t3-iter-1 裁定与口径流水

> 按日期追加。记录「为什么这么定」，不记录「做了什么」（做了什么看 plan.md 与需求正文）。

## 2026-11-05

### 16:07 兄弟拍板：登记需求，按开发工作流推进

原话：「登记需求 开始根据开发工作流推进」。

**口径**：本仓第一个正式迭代开张。此前 T-001 ~ T-063 都是「跑通期」的散点需求
（记在 `docs/PROGRESS.md` 的临时表里，不占迭代号），从本迭代起走完整六阶段流程。

### 16:07 范围划定：只做「清债 + 观感同步」，不碰内存专项

**依据**：T-063 评估（`docs/archive/main-repo/upstream-sync-2026-11-05.md`）。

**为什么不把内存专项（T-032 等）排进来**：

1. 本仓三条内存治本（T-040 / T-048 / T-049）**已经做完**，剩下的 T-032 / T-046 / T-035 / T-036
   都属于「同一批调研的剩余项」，需要重新做现场测量才能定优先级 —— 那是下一个迭代的独立工作
2. 本迭代的三条（T-064 / T-065 / T-066）互不依赖、改动面小、判据明确，适合先跑通流程本身

**口径**：本仓第一次走正式开发工作流，先用小刀数验证流程是否顺手。流程跑顺了再上大活。

### 16:07 刀序：T-064 → T-065 → T-066

**T-064 必须排第一**，原因是文件撞车：

- T-064 改 `useMessageListScroll.ts`（删 T-056 / T-060 残留）
- T-065 改 `render-density.ts` / `execution-outline.ts`（移植主仓 sealed 判据）
- 两者同在 `components/chat/` 下，且 T-065 是「从主仓搬」，搬的时候会把该目录的差异一起带进来
- **先清债再同步**，否则改完分不清哪部分是清债、哪部分是同步

T-066 与两者无文件重叠，理论上可并发。但为了提交历史干净（一个需求一个提交），仍按顺序走。

### 16:07 明确剔除：S-318 授权类整组不做

兄弟此前已明确（2026-11-05 16:03 前后）：

> 除了 workbuddy 这一类授权删掉我们是私有仓库不需要处理

**口径**：本仓是私有仓库、不对外分发，无合规压力。主仓 S-318 那 5 个 OAuth 冒充 preset
（`workbuddy` / `workbuddy-ai` / `codex-oauth` / `copilot-oauth` / `moonshot-coding`）
在本仓**保持原样**，不删、不加构建期硬拦截，也不往主仓反向同步相关代码。

本仓仍有 14 处 `workbuddy` 引用 —— **保持不动**。

### 16:07 明确跳过：S-321 死代码清理

主仓删宠物（1261 行）+ 翻译（790 行）是为了「公开面干净」。

本仓 `lib/pet/` 7 个文件（`pet-agent.ts` / `pet-exp.ts` / `pet-memory.ts` / `pet-pose-prompts.ts` /
`pet-proactive.ts` / `pet-voice-audio.ts` / `pet-voice.ts`）+ 4 个 `pet-*-store.ts` 都还在。

**跳过的理由**：不占内存、不影响跑壳、不影响 Tauri 线。删了只扩大改动面，收益为零。

### 16:07 明确延后：S-316 / S-305 / S-313 / S-314

| 项 | 延后理由 |
|---|---|
| S-316 请求头数据化 | **依赖 T-066 落地** —— 编辑器改完才好验证「debug 视图与实际请求一致」 |
| S-305 插件卡片通道 | **待兄弟确认是否需要插件功能**。不用插件就不做 |
| S-313 工作流产品化 | 本仓自己就在用 `.wishful-claw/notes/` 这套，产品化收益低 |
| S-314 热记忆指针化 | **风险最高** —— 动 prompt 最前面那 6,000 字符预算，缓存命中率直接受影响。主仓特意单独一刀并留 `memoryFullInjection` 回退开关，本仓也得同样处理 |

### 16:07 反向同步不占本仓工时

T-040 / T-048 / T-049 对应主仓 S-322 / S-324 / S-323，主仓 v3-iter-8 刀 6~8 正等着。
本仓已实现、主仓未实现 ⇒ 随时可把实现细节与踩坑记录交给主仓。

**不占本仓迭代工时**，也不排进刀序。兄弟需要时单独说。

## 2026-11-07

### T-130 为什么不按「域失败次数」排序，而按「可行性」排序

T-129 量出 `ssh` 180 次失败最多，但它依赖 `ssh2` 原生库和整套连接池，一轮做不完。
**做最多失败的那一条不等于推进最多** —— 挑了 `plugin-asset`（36 次），因为它是唯一
「无 Electron API、无原生模块、语义边界清楚」的一块，一轮能做透。

### T-130 关掉了一个量具的盲区：单测全绿 ≠ 通道可用

第一版 32 项断言全绿，真机七条通道**每条都报错** `NoMetadataForType`。两个原因：
anonymous type 没法被 source-gen 注册，具名类型又漏登记 `WishfulClawJsonContext`。
第三个更细：`status-of` 声明类型是 `IReadOnlyList<>`，注册 `List<>` 不管用。

**口径**：以后每个搬进 worker 的模块，**必须同时登记 JSON context 并补一条走真机
序列化路径的断言**。直接调 C# 方法的测试不算数 —— 它连 JSON 层都没碰到。

### T-131 修的是「最后一米」，不是接线

T-130 收尾时我以为进度事件只差壳侧加一行。真去接发现两处断链：
worker 的 `Emit` 从没被赋值（13 处调用全空转），以及 shim 的 `subscribe()`
不做 msgpack 事件名映射 —— 壳发 `xxx:msgpack`，渲染端订 `xxx`，收不到。

**第二处的面比进度条大得多**：名单里 53 个事件全中（terminal:output、
goal:event-added、global:task-changed……）。这解释了之前一批「看起来在跑但界面不动」。

**口径**：Tauri shim 必须对齐 **Electron preload 的行为**，不能只对齐接口签名。
签名对上、行为差一层，就是静默失效。

**口径**：这类修复必须做反向验证 —— 撤掉修复能复现（18 → 0），才算证明确实修对了。
光看到「有事件到达」不算数，因为有可能本来就能到达。

### 刀 3+ 收口：7 条真缺口全部修完（T-141 ~ T-147）

第三轮主仓反查清出的 7 条，除已修的三条（T-141 / T-142 / T-145）外，
本轮补完 T-144 / T-143 / T-147 / T-146。`npm test` 141/141，`typecheck` 三配置 0 错。

### T-147 有一条不能照着主仓删

本仓 8 处裸 console 里，7 处主仓就是直接删的（纯进度吐司，没留存价值）。
但 `session-slice.ts:218` 是**本仓独有**的窗口淘汰诊断行（主仓没有
`MAX_RESIDENT_SESSION_WINDOWS` 这套机制），注释写明「唯一能对上的线索」。
删掉等于把观测能力也删了。改走 `writeLog('info', ...)` —— 打包版 renderer
的 console 不落盘，只有走封装才真能收到日志文件。

**口径**：同步主仓时要区分「主仓删了什么」和「这行在本仓是什么角色」。
同一行代码，在两仓的职责可能完全不同。

### T-146 空函数比抛异常更隐蔽

`generate-commit-message.ts` 两个函数无条件 `return ''`，二进制一样的坏。
UI 按钮真实可点，loading 正常转，然后必然落到「生成失败，请检查 API 配置」——
**用户会去查 API，而问题根本不在 API**。

改成返回结果对象（`ok` / `reason: 'no-changes' | 'provider' | 'empty'`），
三种失败在 UI 上映射成三条不同提示。空串合一的问题就在这：
它抹掉了「没东西可提交」和「模型挂了」的区别。

### T-146 的 bug 是测试跑出来的，不是看出来的

首版正则把 `\s` 写成了 `~`，`Commit message:` 前缀剥不掉。
肉眼看那段正则完全正常 —— 是 `test:commit-message` 第 6 条红的。
**这就是为什么纯函数必须配测试**：正则的错只有跑才知道。

### T-144 幂等必须有反向验证

`WorkflowTemplateWriter.Ensure` 的三条约束里，「已存在的不覆盖」最容易想当然。
把 `if (File.Exists(target))` 改成 `if (false)`（等价于总是覆盖）→ 5 条用例全红。
**只测「第一次写进去了」测不出这条** —— 得测第二次。

### T-143 没写测试，理由要写清

`useLiveElapsed` 的验收点是**时序**（每秒 setState、卸载 clearInterval）。
本仓没有 React 测试环境，`renderToStaticMarkup` 又不跑 effect —— 测不出来。
为一条 hook 引入整套 React 测试设施属于扩大范围。

替代判据：与主仓文件 **SHA256 逐字节一致**（不是照着写，是同一份代码）。
时序行为留给实机验证。**"测不了"要写进文档，别假装测过了。**

### T-148 「落到一处方便清」不等于「有人清」

`TestOutputRoot` 把回归产物统一收到 `.wishful-claw/tmp/`，注释里的理由是对的
——系统 TEMP 里散着 717 个目录没法清，聚到一处「删一个目录就干净」。

**但 `run-tests.mjs` 179 行里 `rmSync` 一次都没出现。** 落点集中只解决了
「可清」，没解决「去清」。结果是把垃圾从系统 TEMP 搬进仓库旁边，一天涨 151 MB，
而且更隐蔽了：`.gitignore` 挡着，`git status` 干净，没人会去数。

两条口径：

1. **清理放入口，不放套件里**。套件没有全局视野，不知道自己是第几个跑的、
   删早了会把别人正在用的库清掉。入口天然知道一次运行的起止边界。
2. **只删本次新增，失败的全留**。删「全部」会连手工造数、待查的失败库一起抹掉；
   失败时删产物等于销毁证据。

`rmSync` 失败（Windows 句柄释放延迟）不算测试失败 —— 卫生问题不该判红。

### T-148 改严 `check-doc-ids` 顺带揪出一个量具盲区

清理时想确认 `docs` 里对脚本的引用有没有指错，顺手看了 `check-doc-ids.mjs`，
发现它是**硬编码 37 个编号的白名单**，且 corpus 只读 `PROGRESS.md` + `t3-iter-1/2`。
于是 `t3-iter-1` 下 21 个需求量一个都扫不到 —— 那是当时正在干活的地方。

改成动态扫之后**先炸出 128 条误报**，才看清编号其实有两套登记方式：

| 号段 | 登记落点 |
|---|---|
| T-001 ~ T-128 | `PROGRESS.md` 的台账行 `\| T-0xx \| 状态 \| 说明 \|` |
| T-129 起 | `docs/plans/*/requirements/T-###.md` 独立文件 |

只认文件会把前 120 多条全部当成悬空引用。**量具的判据必须跟上真实约定**，
否则「改严」只是把噪声放大。

第三类也要认：`docs/iteration-naming.md` 是在**举例讲格式**（`T-234`、`T-999`），
不是真需求；`T-120` 是 `project-overview` §5.3 明确声明过的**空号**（0 命中、0 提交）。

最终：核对面 **37 → 147 个**，缺失 0。反向验证：往 `PROGRESS.md` 植一行 `T-777` →
立刻报缺失、退出码 1；还原后回到 0 缺失。

### T-149 指针化真正的坑不在提示，在 cacheKey

把 MEMORY.md 从「整段塞进提示最前头」改成「只给一行路径」，直觉上是个提示拼接的活。
真正的坑在 `SystemPromptCache.ComputeKey`：**光加指针分支不改指纹判据，等于白做**。

指针模式下提示里没有记忆正文，mtime 变了前缀也不用重建 —— 可 `GetMemoryFingerprint`
原本是无条件进 key 的。不改这里，指针化省下的那几 KB 前缀立刻被「每次改动都重建」
赔回去，还会因为「看起来已经优化过了」而没人再查。

所以这次动的是一对：`BuildMemoryContext` 加分支，`ComputeKey` 加 `memfull` / `memptr`
模式维度、并让指纹**只在全文模式下**参与。

#### 判据必须显式跟随模式，不能靠默认值

原有 12 项测试是照全文模式写的，默认值一改成指针就红了 2 条。红是对的 ——
但它红的方式值得说：如果那两条测试留在「不传参、吃默认值」的状态，
以后开关再翻一次，它会**静默地验错模式**：全绿，但验的是另一条分支。

比变红更危险的是这种无声的失效。所以 ②③④ 全部改成显式传 `memoryFullInjection: FULL`，
默认值只归产品走，测试不依赖它。

#### 「指针一定更短」被自己的断言打脸

第一版断言写的「指针比全文短」，实测：

```
ptr=346  full=224      ← 短记忆（1 行正文）
```

指针有约 **250 字节固定开销**（路径 + 四行说明）。记忆正文短到这个量级以下时，
指针反而更长。改成两条边界判据：短记忆下**必须**更长（钉住开销真实存在），
长记忆（120 行）下 `ptr * 3 < full`（这才是改默认的收益）。

真实 `MEMORY.md` 是几 KB 级，落在后者。但边界不写下来，下一个改动者就会
以为「指针总是更短」，然后照着这句去改别的地方。

#### 量具记下自己的例外，反而成了假缺失

T-148 那轮把 `check-doc-ids` 改成动态扫，changelog 里叙述这件事时写了
`T-234`、`T-777`、`T-999` 三个号。于是量具启动后报出 3 个悬空引用 ——
报的正是**它自己刚被写进文档的那段说明**。

`T-234` / `T-999` 是 `iteration-naming.md` 讲格式的举例（该文件整体由
`SPEC_ONLY_DOCS` 排除，但 changelog 转述例外时又抄了一遍）；
`T-777` 是我反向验证时植的假号，记录这件事就必须写出它。

修法是 `SPEC_EXAMPLE_IDS` 显式登记 + 单独打印一行「举例用编号」，与 `DECLARED_GAPS`
（真的空号）区分。**没有**改成「跳过行内代码」—— 需求编号在正文里本来就常写进反引号，
那样改等于把量具废掉。反向验证：植一个尚未启用的高位号 → 缺失 1、exit 1；还原 → 0、exit 0。

#### 进度

```
npm test                → 141/141 通过
MemoryPromptFingerprint → 12 → 18 项全绿；撤修复 → 4 条精确变红
check-doc-ids           → 核对 150 个编号，缺失 0
```

**没验的**：指针模式下 agent 是否真的会主动 `Read` / 召回，只能实机看；
前缀命中率的提升量没有 A/B 数据。

---

## T-150 渠道运行时缺失（已查证，方案待定）

### 触发点不是翻清单，是倒推

兄弟的日常是「在飞书微信里跟我说话」。打包版要能替代正式版，这条链路必须通。
于是倒着查：渠道怎么收消息、怎么回消息、这条路上 Rust 壳缺什么。

### 缺的是整条链路，不是几个通道

| 环节 | Electron | Rust 壳 |
|---|---|---|
| 飞书扫码安装 | `channel-feishu-handlers.ts:320/327` | **无** |
| 微信扫码登录 | `channel-plugin-handlers.ts:216/247` | **无** |
| 收发消息总入口 `plugin:exec` | `channel-plugin-handlers.ts:490` | **无** |

worker 侧有 11 个 `channel/*` 方法，但**全是配置 CRUD**（`ChannelConfigModule.cs`），
连接维持、长轮询、WebSocket、消息解析一个都没有。这个分工是刻意的：
渠道运行时从来就在主进程（Node），不在 worker（.NET）。

### `plugin:exec` 的严重性，静态清单看不出来

`ipc-gap-scan` 把它列成「6 处调用方」，跟别的缺口混在一起。
读到 `use-channel-auto-reply.ts` 才定性：那 6 处里有 2 处是**回复的唯一出口**，
缺了不是「功能少一点」，是「**收得到、发不出**」—— 对面发过来，agent 想完了，
对面什么也没收到。

**教训**：缺口清单只给数量，不定性。定性要读调用点的上下文，
尤其是「这行挂了会怎样」这个问题。

### 路线：sidecar，不是重写

7378 行 + `@larksuiteoapi/node-sdk` + `ws` + `dingtalk-stream`。
Rust 重写等于重造三个 SDK，且永久放弃跟主仓同步 —— 不现实。

**可行性靠一条实测撑着**：全 `src/main/channels/` 只有 **1 处** 导入 `electron`
（`plugin-command-handlers.ts:9`），且只用 `app.isPackaged` 与 `app.getAppPath()`。
两行适配层就能替掉。**如果依赖深，sidecar 也得砍掉重来** —— 所以这条必须先测，
不能靠「大概能用」拍板。

### 进度

```
未动代码。待兄弟拍板三件事：进程模型（常驻 vs 懒启动）、
打包形态（单文件 vs 带 runtime）、崩溃策略（重启 + 消息丢失处理）。
```

**为什么排在内存专项之前**：内存解决「用久了卡」，渠道解决「根本用不了」。
装上去只能看不能用，内存再省也没意义。

---

## T-151 `plugin-asset:*` 参数被静默丢弃（已修）

### 这一条是我自己此前写错过的

上一轮我在 `docs/archive/snapshots/project-overview-2026-11-08.md` 和记忆里写过：
「worker 侧 `plugin-asset/*` 那 7 个方法**零调用方**，补壳侧转发没用」。

**错。** 这轮 CDP 实测把话说清了：七个方法全部有实现、被这七条通道使用，
`plugin-asset:catalog` 一直正常返回 18 条目录。缺的不是模块，是**参数转发**。

误判的由来：我搜 worker 侧调用方时只看了 C# 内部互相调用，没意识到
调用方是 Rust 壳经 IPC 打进来的 —— **跨语言调用方在静态搜索里看不见**。

### 病灶：三层各写对一半

```
renderer  invoke('plugin-asset:verify', 'demo/logo.png')     ← 裸字符串
   ↓
shim      call(channel, args[0])                            ← 原样透传，没问题
   ↓
Rust      call_worker_mp 把非 map 兜成 { value: ... }        ← 这里坏的
   ↓
C#        ReadId 只认 裸字符串 / {id} / {assetId}            ← 读到空串
   ↓
Manager.Status("") → { id: "", state: "unknown" }           ← 正常返回，不报错
```

**静默**是最恶心的地方：不抛异常、`catch` 不触发、界面表现是「点了没反应」。

对比 Electron 才看得出差距 —— 那边这七条**不走 worker**，主进程自己
`readId(args)` 归一化（`plugin-asset-handlers.ts:40`）。

### 修法：给 `ParamShape` 加第三种

原来只有 `AsIs` / `Wrap(key)`，两者最终都过 `call_worker_mp`，都会撞上 `{value}` 兜底。
新增 `Bare` —— 直接 `worker.request(method, args, None)`，绕过包装层。

7 条映射全用 `Bare`，与 Electron 的 `readId(args)` / `Array.isArray(args)` 语义逐字对齐。

### 验证

| 调用 | 修复前 | 修复后 |
|---|---|---|
| `status-of ['demo/logo.png']` | `[]` | 完整状态 + 真实 path |
| `verify 'demo/logo.png'` | `id: ""`, `unknown` | `id: "demo/logo.png"` + 真实 path |

**反向验证**：七条临时改回 `AsIs` → `status-of` 退回 `[]`、`verify` 退回 `id: ""`，
故障完整复现；恢复后复测通过。

### 顺手排查同类

按 `typeof args === 'string'` / `Array.isArray(args)` 在 `src/main/ipc/` 搜，
命中 4 处。**逐个核实后只有 plugin-asset 是真缺陷**：

- `extension:*` → `extension.rs` 本地实现，实测参数没丢（`open-folder` 正确回显 id）
- `plugin-view:close|list|status`、`plugin-audio:*` → 整块未实现，**显式 THROW**，
  且 renderer 侧 `IPC.*` 各 **0 处调用**，属预留 API

**教训**：`typeof args === 'string'` 只是嫌疑人，不是罪犯 —— 得看 Rust 侧落点，
可能压根不走 worker 转发。

### 进度

```
cargo build                     → 通过（1 既有 warning）
dotnet build WishfulClaw.sln    → 0 错
CDP 三态验证（修前/反向/修后）  → 全部符合预期
check-doc-ids                   → 核对 153 个编号，缺失 0
```

---

## T-152 三个独立窗口未迁移（已量化，未修）

### 分母外那 36 条不是缺口，是「宿主窗口不存在」

`ipc-gap-scan` 一直在报「分母外的 invoke 通道 41 条，壳侧未处理 36 条」。
数字看着像 36 个待补的洞。逐条打开调用方才发现：**全部 36 条来自三个
从未被创建过的窗口**。

分域实测：`launcher` 20 / `clipboard` 8 / `file-search` 6 / `main-window` 2，
加起来正好 36，**没有一条落在主窗口活链路上**。

### 窗口对账

| | Electron | Rust 壳 |
|---|---|---|
| 主窗口 | `index.ts:112` | `main.rs:474` ✅ |
| 插件视图 | `plugin-window.ts:187` | `plugin_view.rs:209` ✅ |
| 快捷启动器 | `quick-launcher/window.ts:143` | ❌ |
| 文件搜索 | `quick-launcher/file-search.ts:228` | ❌ |
| 剪贴板增强 | `clipboard-enhancer.ts:585` | ❌ |

`grep` 整个 `src/tauri/src` 找 `launcher|clipboard|file-search`，只命中
`bridge.rs:478` 一行注释（讲兜底猜错的例子），**零窗口创建代码**。

### 判定：不影响日常使用，降级

这三个是全局快捷键唤起的独立小工具，主窗口一条都不依赖。兄弟确认主窗口可用：
聊天能发、数据能读。所以优先级排在 **T-150 渠道打通之后** ——
渠道是日常沟通入口，这三个是锦上添花。

要做的成本不是「补几个 handler」，是整窗移植（窗口创建 + 全局快捷键 +
失焦隐藏 + 多入口页面），估 2–3 天。建议顺序 file-search → launcher → clipboard。

### 附：量具本身要改

把「宿主窗口不存在」的通道混进缺口清单会误导人。改进方向：按 renderer
入口目录（`launcher/`、`file-search/`、`clipboard/`）分组输出。不阻塞主线，先记着。

## T-156 飞书扫码绑定（已交付，实测）

**断点两处，各自都不报错**：壳侧 `channel.rs::handle` 没有
`plugin:feishu:install-start/poll` 两条通道（`_ => None`）；sidecar 侧
`runtimeHandlers` 也没有对应方法。渲染层拿到空对象后落到通用文案，
真实原因全被盖掉。

**为什么先做飞书**：`feishu-install.ts` 是 224 行**零 import** 的纯 HTTP，
原样搬进 sidecar 即可，连 shim 都不需要。微信那边要
`BrowserWindow.capturePage` 截 HTML 出二维码（`qr-page-capture.ts`），
纯 Node 做不到 —— 这是硬边界，不是工作量问题。

**一个形状陷阱**：两条通道的失败返回不是同一套字段。`install-start` 渲染层读
`result.ok` / `result.message`，`install-poll` 读 `status === 'error'` /
`result.error`。回错形状不会抛错，只会退化成更笼统的文案。

**测试抓到真缺陷**：`read_install_id` 裸串分支忘了 trim，对象分支 trim 过，
`"  inst-1 "` 会原样查不到 Map 并回「无效或已过期的安装会话」——
那句话看着像过期，实际是参数没接上。两侧已统一 trim。

**实测**：真实飞书 API 返回 `qrUrl=https://open.feishu.cn/page/launcher?user_code=WAEW-ED37`，
`installId` / `userCode` / `expireIn=300` / `interval=5` 齐全；`install-poll`
四种参数形态（裸串 / `{installId}` / `""` / 无效值）全部符合预期。

## T-157 打包版渠道永远不可用（已交付，实测）

三个断点叠在一起，**每一个单独看都像「不该有问题」**：

1. `resolve_entry` 默认入口是 `skeleton.mjs`（协议骨架，只登记不连接）
2. dev 段名字表里有 `runtime.mjs` 时会命中 `src/sidecar/runtime.mjs` ——
   那是未打包源码，`import '../main/channels/…'` 指向 `.ts`，纯 Node 跑不起来
3. `bundle.resources` 与 `build-tauri.mjs` **完全没提 sidecar**，装了也白装

**最容易漏的是 node.exe**：bundle 只用 `node:` 内置模块，但它需要一个解释器。
`resolve_node()` 早就预留了 `<exe>/sidecar/node.exe`，只是从来没人往那儿放过文件。
不把它带进包，等于「渠道能不能用」取决于用户机器上装没装 node —— 不能假设。

**改法**：两段查找分开写（打包版找 `sidecar/runtime.mjs`，dev 只认 `dist/`）；
`build-tauri.mjs` 新增「步骤 2/4 构建 sidecar」，并把 `process.execPath` 拷进包；
构建后核对 exe 旁真的有两个文件，缺了就 fail。

**新增探针 `scripts/probes/sidecar-packaged-smoke.mjs`**：用**包里那个 node.exe**
起包里的 `runtime.mjs`，走壳的帧协议对话，验握手 / ping / status / 飞书二维码。
用系统 node 测只能证明「开发机有 node」，证不了「装到别人电脑上能跑」。
它也是首个不依赖 CDP 的 sidecar 验收 —— 打完包直接跑，不用先起壳。

**实测**：`cargo test` 284 通过；打包 exe 10.86 MB；生产模式
（`tauri::is_dev=false`）启动正常，worker/tray/内存全对；冒烟探针七项全 PASS。

**顺带纠正一个此前的误判**：之前以为「T-154/155 验证过就等于壳在用 runtime.mjs」——
不对，那时是手工设 `WISHFUL_CLAW_SIDECAR_ENTRY` 跑的，默认路径一直是骨架。
默认值不改，装机版永远是「能配置不能启动」。

**当天补的第二刀**：改完默认入口后 dev 壳仍跑旧代码。根因是 Tauri 构建会把
`bundle.resources` 拷进 `target/debug/sidecar/`，`<exe>/sidecar/` 里躺着一份过期快照，
而 exe 段排在源码树段前面。已把源码树 `dist/` 提到最前 —— 装机版上
`CARGO_MANIFEST_DIR` 指向构建机、`is_file()` 为假，自然走 exe 段，两种场景都对。
实测 dev 的 sidecar 命令行已是 `…\src\tauri\..\sidecar\dist\runtime.mjs`。


## T-160 反向 14 条渠道工具（已交付，sidecar 侧实测）

T-159 补了 `plugin:exec`，但它的动作表只有四个（`sendMessage` / `replyMessage` /
`getGroupMessages` / `listGroups`）。**发图、发文件、@人、加急、读多维表格全没有** ——
那些是平台自己的 API，走 `channel-feishu-handlers.ts` / `channel-weixin-handlers.ts`。

worker 侧 14 条反向 method 一直在等（`AgentRuntimeChannelPluginExecutor.cs:71-103`），
壳侧一条没接。模型调 `FeishuSendImage` 拿到的是一句「Tauri 壳尚未实现该反向请求」，
然后**以为工具本身坏了**。

**路由判据用前缀而非白名单**，但要排除 `plugin:feishu:install-*`：扫码绑定靠
`startFeishuInstall` 的模块级 `sessions` Map + 同进程轮询，当渠道工具转发会掉进
`Unknown channel method`。白名单写法的毛病是同步主仓时必漏一条，漏的症状是「工具莫名失败」。

**两处键名形态必须分清**：IPC 通道名用冒号（`plugin:feishu:send-image`），
sidecar 方法表用斜杠（`plugin/feishu/send-image`）。注册时转斜杠，但传给
`executeChannelSpecificPluginTool` 的仍是冒号原样（它按冒号前缀分流）。

**踩了两个坑**：

1. 注册语句一开始插在 `runtimeHandlers` **声明之前** —— `const` 有 TDZ，模块加载即抛。
   已挪到文件末尾的 `registerChannelSpecificHandlers()`。
2. 接 14 条把 `channel-handlers/**` 拖进了打包图，暴露 `electron-shim.mjs` 缺两个导出
   （`ipcMain`、`BrowserWindow`），esbuild 直接 `No matching export` 构建失败。
   `ipcMain` 给全空实现；`BrowserWindow` **构造才抛**而不是 import 就抛 ——
   否则静态 import 它的 `plugin:weixin:send-image` 会连不需要浏览器的功能一起废掉。

**新增探针 `scripts/probes/sidecar-channel-tools.mjs`**：走壳的帧协议直问 sidecar，
14 条逐条验「不是 `Unsupported method`」。**带对照组** —— 先证明一个不存在的方法会被拒，
否则「回任何东西都算通」的判据是假的。实测 14/14 PASS，全部回 `{error:"Missing pluginId"}`
（探针不传 pluginId，`executeFeishuChannelTool` 第一件事就是校验它，符合预期）。

**参数形状读码核对过**：worker 发 `{toolName, pluginId, chatId, filePath, …}`，
`pluginId` 有强校验（空则回 `plugin_id is required`），真机不会走到探针那个报错。

**实测**：`cargo test` 285 通过（新增 `is_channel_tool` 回归闸）；sidecar 构建 65 模块
237.2 KB；探针 14/14。**真机整链未验** —— dev 库渠道全空（`appId`/`appSecret` 都是空串）。

**这条顺带纠正一个误判**：「缺 handler」和「缺路由」是两回事。`mcp:call-tool` 的 handler
主仓也有，壳侧缺的只是 `reverse.rs` 里那条分支 —— 症状和「没实现」一模一样。
排查顺序应该是**先看反向路由表，再看 handler 存不存在**。

## T-161 反向 cron 4 条 + 度量工具修正（已交付，单测通过）

`cron.rs` 里 `cron:list/toggle/delete/add/update` **早就实现好了**，只有正向入口
`bridge.rs:421` 在调，`reverse.rs` 一次都没提过 cron。agent 的 `CronAdd` / `CronList`
工具于是拿到「Tauri 壳尚未实现该反向请求」。

**参数要先解包**：worker 发 `{ toolName, input: {…}, parameters }`，而 `cron::handle`
吃扁平参数。主仓同一处只有一行（`cron-reverse-handler.ts:76`：`raw.input ?? raw`）。
两个边界都得守：写成「必须有 input」挡掉正向扁平调用；写成「有 input 就用」
碰到 `input: null` 会拿到 Nil，所有字段校验一起报缺参数，看着像模型没传对。

**度量工具错了两次，方向相反**：

- 版一硬编码 7 个 `.rs`，把 `channel.rs` / `notify.rs` / `desktop/*` 的**正向**字面量
  当反向证据 ⇒ `ssh:exec`、`notify:desktop` 被算作已接，缺口少报。
- 版二改成扫全部 `.rs` 想修「漏掉 `cron.rs`」—— 方向完全错了。问题不是漏扫文件，
  是**采信了不该采信的模块**。结果 `cron:add` 这 4 条**真缺口被洗白**成已接。

判据回到本质：**只看 `reverse.rs` 能不能路由到它**。三条路 —— `RENDERER_METHODS`、
`reverse.rs` 字面量、前缀族；前缀族必须限定在「`reverse.rs` 可达模块」内。
另外补了第二种前缀形态：`crate::desktop::is_desktop_method(&method)` 这种
**判据函数**（`window:capture-self` 就在它的 match 列表里，不特判会误报成缺口）；
而 `channel.rs` 正反混住，只收它的 `starts_with`、不整文件收字面量。

**修完**：49 条，已接 39，缺口 10（该搬 8：`terminal:*` 3 / `mcp:*` 2 / `ssh:*` 2 /
`image:generate` 1；主仓也没有 2）。

**实测**：`cargo test` 286 通过（新增 `unwrap_tool_input` 四形态单测）；重跑扫描
`cron:*` 4 条从缺口消失。**真机未验**，需在 agent 里真跑 `CronAdd`。

**遗留风险**：主仓 `handleCronAdd` 走 `normalizeSchedule`（可能吃 cron 表达式字符串），
`cron.rs` 硬要求对象 —— agent 若传字符串会撞 `schedule must be an object`，待真机确认。

## T-162 反向 image:generate（代码完成，mock 端到端通过）

agent 的 `ImageGenerate` 工具此前直接死掉：壳侧一条没接，回来的是
「属于主进程 method，Tauri 侧尚未实现」。新增 `src/tauri/src/image_generate.rs`，
语义拆自主仓三份源码 —— `image-reverse-handler.ts`（参数/请求体/文案）、
`image-endpoint.ts::resolveImageEndpoint`（选端点）、
`::resolveExplicitImageEndpoint`（显式路由）。

**两条路语义不同**：默认路「当前服务商 → 任何能生图的 → 报错」，模型三级
（声明 → 指定 → 按 host 兜底，兜底表只有智谱和官方 OpenAI 两家）；显式路
是**指令不是偏好** —— 服务商没了 / 没 key / 模型没声明过，一律报错不回落，
静默替换等于抹掉用户的选择且界面无痕。

**踩坑**：一开始照 `cron:*` 用了 `unwrap_tool_input`，错的。worker 的 payload
是「扁平字段 + 外加一个 input」，`imageProviderId` / `imageModelId` 只在**外层**，
剥了就丢 ⇒ 显式路由被静默忽略。主仓 `reverse-handlers/index.ts:31` 也是原样
把 params 交过去。改成新的 `reverse::merge_tool_input`（外层优先、input 兜底）。
**教训：一条反向 method 的解包规则不能推广到另一条**，每条都得对着 worker
的 executor 和主仓的 handler 各自看。

**验证**：单测 10 条 + 两条本地 mock server 端到端 —— 断言了
`POST /v1/images/generations`、`Authorization: Bearer sk-test`、兼容端点
**不带** `quality`/`style`/`n`（带了上游 400，表象是「这家不支持生图」）、
响应解出 `url`/`revised_prompt`、401 时文案含 `HTTP 401` + `via Local` +
上游 message。`cargo test` **297 通过**。

扫描：已接 40/49，缺口 9 → 该搬 7（`terminal:*` 3、`mcp:*` 2、`ssh:*` 2）。

**遗留**：真 key 没验（dev 库服务商配置是空的）；`mcp:call-tool` 要拉起
MCP 子进程做 JSON-RPC 握手，工作量比这轮所有条加起来都大。

## T-163 正向缺口重新定性 + extension 4 条接通（真机验证）

**先修尺子**。旧扫描器只判「壳接没接 / 渲染层有没有调」，照着补会掉坑：
`process:list`/`kill`/`write` 的调用点在 `background-process-slice.ts`，
但**主仓 `src/main` 与 `src/runtime` 一条实现都没有**，全仓只在常量表和
路由表里。照着补只能自己发明语义。

新增判据「主仓侧痕迹」，只认两条：`src/main` 字面量、`src/runtime` 的
`ns/sub` 形态。刻意不加「常量引用」——主进程用局部常量注册
（`ipcMain.handle(ASSET_STATUS, …)`），那些常量不在 renderer 的 `channels.ts`
里无从反查，硬凑会引入假阳性。

**结果**：365 分母，已覆盖 **198（54.2%）**，缺口 167 → 有调用方 46 →
主仓有痕迹 40 / 未见痕迹 **6**。那 6 条是主仓自身缺陷：
`process:list|kill|write`、`browser:clear-cookies|import-cookies`、`commands:load`
—— 全仓零实现。**本仓照抄缺失状态，不自创。**

40 条该搬的分布：`ssh:*` 27、`terminal:*` 5、`mcp:*` 4、`extension:*` 4、
其余 2。前 36 条占 90%，**每一块都是「从零建运行时」**，不是补路由。

**`extension:*` 4 条接通（本轮完成）**。主仓写的是
`nativeExtensionRequest('extension/xxx')`，看着像另一个原生进程，实际
`extension-native-bridge.ts:39` 是 `getNativeWorker().request(...)` —— 同一个 C# worker，
`ExtensionModule.cs:25-29` 早就注册齐了。**「native」这词会骗人，判据永远追到最终注册表。**

参数形状：`install-from-folder`=`{sourcePath}`、`update`=`{id,patch}`、
`read-asset`=`{id,path}` 全 `AsIs`；`remove` 是**裸 id** 必须 `Bare`
（误用 AsIs 会被包成 `{value}`，而 `ExtensionManifestStore.Remove:140-143` 只认裸串或 `{id}`，
症状是「删除点了没反应」）。

刻意没跟的两处主仓副作用：`install-from-folder` 的 `reconcileExtensionSync`、
`update` 的 `syncExtensionResources` —— 都是给 MCP 运行时备料的，壳侧 MCP 运行时还没做，
同步出去也没人消费。也没注入 `bundledDirCandidates`（那是 `extension/list` 和 `skills/*` 用的，
这四条一个都不读，仓库里也没 `resources/extensions` 目录）。

**真机验证**（dev 壳 CDP 直连）：`extension:list` 返回 demo-panel；
`read-asset` 返回 943 字符 HTML；`update` 回 `{success:true}`；
`remove` 传不存在 id 回 `{success:true}`（worker 幂等）。`cargo test` 297 通过。

**下一步要拍板**：`terminal` 还是 `mcp` 先做。两块都能让 agent 立刻多一类能力，
但都不是一天的事。


## 2026-11-08（续）

### T-164 装机版首次完整验证：从「能起」验到「能用」

**为什么这条必须做**：兄弟的终极目标原话是「我本质上是希望我电脑能用当前项目
打包的版本」。但本仓到 11-07 为止的所有验证都是 debug exe，`tauri-build-guide.md`
的验收只到「日志三行出现」—— **没验过渲染、没验过 IPC**。白屏、假生产包、
worker 没进包，这三种失败都会让日志看起来完全正常。

**构建**：`node scripts/build-tauri.mjs --bundle` 四步全过。
worker AOT 18.49 MB / sidecar 0.23+87.19 MB / 前端 124 文件 16.37 MB /
release 2m53s 出 exe **10.90 MB**，NSIS 安装器 **33.78 MiB**。

> PowerShell 报 `exitCode=1` 是已知假阳性（拿 stderr 当错误）。
> 判据看 `[build:tauri] 构建完成` 和产物时间戳。

**验证方式**：装系统不可逆，所以先按安装后的目录布局
（`exe + worker/ + sidecar/`）在临时目录复现，独立 `WISHFULCLAW_DATA_DIR` +
`WISHFUL_CLAW_CDP_PORT=9336` 起。

**一个必须记住的坑**：临时目录在源码树内，`WishfulClawDataDir` 的源码树判据会
把它强制判成非 prod，回落到 `.wishful-claw-tauri-dev` —— 那正是正在跑的 dev 壳
的数据目录，会撞单实例锁。**显式给 `WISHFULCLAW_DATA_DIR` 才直用不改写**
（`main.rs:987`）。

**结果**：

- 日志：`is_dev=false, custom-protocol=true`、worker 从 `install-check\worker\` 拉起、
  `worker pipe 已连接` → `worker 就绪`、托盘已创建
- CDP：URL `http://tauri.localhost/`（不是 devUrl）、`#root` 3 个子节点（React 真挂载）、
  全新库进引导页、`projectDirName=.wishful-claw-tauri`
- IPC：`window.api.ping()` → `{ok:true, pid:18740}`；`settings:get` 返回 4 个插件真实配置
- 内存：8 进程 **526.4 MB**，其中 worker **25.0 MB**（Debug JIT 是 139~162 MB，差 6 倍
  —— 这个读数本身就是「没退回源码树」的硬证据）

**顺带毙掉一条假缺口**：手调 `app:get-version` 报「壳侧没有实现」，但全仓 grep
`get-version` 零命中。是探针自己编的通道名，不是缺口。**教训：CDP 手调出来的报错，
先 grep 调用方再决定要不要当 bug 修**，否则会往壳里塞一堆没人用的转发。

**空库问题落地成脚本**：装机后是全新空库（无 provider / 无会话），这事实不变，
但「怎么灌」不靠手敲了 —— 新增 `scripts/init-packaged-data.mjs` +
`npm run init:packaged-data`。

两个坑写进脚本：① `index.db` 是 WAL 且可能正被写，直接拷会拿到缺页的库，
必须走 `VACUUM INTO` 一致快照（实测 dev 壳运行中拿到 57 会话 / 1335 消息 / 124.8 MB / 443 ms）；
② 缓存占九成体积（`electron-user-data` 768 MB + `webview` 470 MB + `screenshots` 152 MB +
`webview-plugins` 71 MB），必须走白名单，1618 MB 砍到 **128.4 MB / 247 文件**。
另外 `cpSync(recursive)` 在 Windows 覆盖已存在目录会抛 `EIO: Access is denied`，
改自实现递归。

**灌完之后做了源码树外的真装机验证**：`WishfulClawDataDir` 的源码树判据会让
树内的 exe 永远判成 dev，所以把 exe 挪到 `%TEMP%\ww-pkg`，**不设任何数据目录变量**。
结果 `provider-store ... kept=13`、数据目录自己落到 `.wishful-claw-tauri`、
界面直接进主界面（无引导页）、模型显示 `DeepSeek V4.1 Flash`、57 会话 / 6 项目可读。

**要如实说的**：dev 库那 57 个会话大多是「容量闸测试第 N 轮」造数，
数据能读能显示但内容没实用价值。真要日常用还是 `--from=prod --i-backed-up`。


### 20:35 T-165：打包版功能链路是断的 —— 数据目录隔离在 prod 分支有洞

T-164 验到「能起、能渲染、ping 通」就写了「装机版可用」。接着验真正的功能链路
（发消息 → agent 干活 → 落库），三条全断：库不动、`sessions=0`、设置页报
`DB initialization failed: TypeInitialization_Type_NoTypeAvailable`。

**当时的判断「前端根本没发出 IPC」是错的。** IPC 一直是通的，只是写进了另一个库。

三个缺陷其实是同一个根因：

1. `main.rs` 只有 `is_dev` 分支 `set_var`，prod 什么都不设 ⇒ 从正式版派生的终端里
   起打包版，原样继承 `WISHFULCLAW_DATA_DIR=~/.wishful-claw`，而 `resolve_data_dir`
   是环境变量优先 ⇒ 壳和 worker 一起打到**正式库**（965 MB，正式版正在用）。
2. `worker.rs` 的注释写着「靠继承带过去」—— 这个假设让分叉变成静默的，
   唯一信号是一句跟目录毫无关系的 `TypeInitialization_Type_NoTypeAvailable`。
3. **T-044 那条守卫比错了对象**：拿 `home.join(DATA_DIR_NAME)` 的
   `.wishful-claw-tauri` 去比，跟自己比永远不相等，而且只包在 `if is_dev` 里。
   也就是说这道兜底**一天都没生效过**，真正在挡的只有 main 里那道 dev 主动覆盖。

**修法**：prod 分支补上覆盖（规则与 dev 对齐，差别只在后果：dev 拒绝启动、
prod 改写留痕）；新增 `PROD_DATA_DIR_NAME` 常量让守卫能**认出**正式库，dev/prod 都拦；
`worker.rs` 改成显式 `.env()` 三个变量、缺了就记一条。逃生舱沿用 C# 侧同名的
`WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1`（**未实测**，验它就要真打开正式库）。

**验证条件故意用最脏的那种**：当前 shell 本身就继承着正式库路径，不清直接起。
结果 stderr 一句话交代改写，worker 的 AOT 二进制 DB 初始化一次过
（52 DDL + FTS + 迁移），`db/initialize` 返回 tauri 库、`success:true`，
功能链路三条判定全绿、3 秒拿到回复。

**顺带定性**：`TypeInitialization_Type_NoTypeAvailable` 是缺陷 1 的次生症状，
不是独立的 AOT 问题 —— 同一个二进制换个库就好了，trim/provier 方向不用再查。

**正式库有没有被写脏**：直接查两库 `messages` 表找三次发送的特征串 ——
正式库 8203 条里只命中 1 条，且是 assistant 回复正文里**引用了**这句话；
tauri 库 5 条，时间戳与三次发送一一对应。另外关掉实例静置 90 秒，
正式库 `index.db` / `index.db-shm` 的 mtime 纹丝不动。

**探针也修了**：`pkg-functional-check.mjs` 的「回复出现」判据原来是
「全 body 含预期文本 **且** 全 body 不含用户原话」，而用户原话本身就是那句预期文本、
永远躺在历史里 ⇒ 第二条件恒为假 ⇒ 通了也报 ❌。这个假阴性让缺陷 1 多藏了一轮。
改成只看最后一个 `[data-message-id]` 节点。选择器也踩了一个坑：
`[class*="message"]` 只命中 1 个 —— 那是个 SVG，`className` 是 `SVGAnimatedString`。

**教训**：`T-044` 那种「守卫写了但比错对象」比没有守卫更坏 —— 它让人以为有兜底，
于是别处（比如 prod 分支）就不再设防。守卫必须有一条反向验证：把它该拦的东西
真的塞进去，看它拦不拦。

### 21:0x T-166：`e_sqlite3.dll` 从来没进过安装包 —— 上面那条「次生症状」的定性撤回

T-165 收尾时我写过一句「`TypeInitialization_Type_NoTypeAvailable` 是数据目录缺陷的次生症状，
trim/provider 方向不用再查」。**这句只对了一半，另一半是错的。**

真装一次（`/S` → `%LOCALAPPDATA%\Wishful Work`）之后报错依旧，而日志里的 `dbPath`
已经是正确的 `.wishful-claw-tauri\index.db` —— 目录对了，错的是别的东西。

产物清单一列就清楚了：`worker/WishfulClaw.Worker.exe` 18.49 MB 在，`e_sqlite3.dll` 1.89 MB 不在。
`tauri.conf.json` 的 `bundle.resources` 只映射了 exe。AOT 把托管部分全打进 exe，
但 `SQLitePCLRaw` 的 native 库是外置的 —— 少了它，`SqliteConnection` 的静态构造跑不起来，
报错却完全指向别处。

**为什么 T-165 会把它算成次生症状**：那次验证用的是 `Copy-Item -Recurse` 手工铺目录，
整目录拷贝**顺带把 dll 带上了**。一个动作改了两个变量，因果看着完美，其实归错了。
这是本项目第二次栽在「手工验证 ≠ 真实路径」上（T-148 记过同类）。

**修法**：`bundle.resources` 补 dll 映射（现 4 条）；`build-tauri.mjs` 加构建期硬校验 ——
扫 `resources/worker/` 与 `resources/sidecar/` 下每个文件，逐个核对是否出现在映射源里，
漏一个就 fail。反向验证过：临时删掉映射，构建直接报
「bundle.resources 漏了 1 个文件：worker/e_sqlite3.dll」。

**为什么必须放构建期**：这个缺陷的表现是「装完之后某个功能悄悄不工作」，
报错又指向无关方向（我为它多查了一轮数据目录）。装机后发现的代价最高。

**顺带记安装器的两个坑**：① NSIS `/S` 会沿用注册表里的 `InstallLocation`，
残留键能把包装进**源码树内部**（那里还会被源码树判据判成 dev，验的就不是装机行为）；
② 卸载不删 `HKCU\Software\wishfulwork\<产品名>`，不清这个键重装还是回旧位置。
正确顺序：卸载 → 删注册表键 → 重装。

**验收口径改了**：此后装机验证一律「真装 + 清空 `WISHFULCLAW_*` 环境变量后启动」，
不再接受「铺目录能跑」作为结论。

### 21:2x T-167：`plugin:list` 里一条 `{}`，设置页整页崩

`pkg-ui-sweep.mjs` 首次全面板扫描就撞上了：点「渠道配置」tab 抛 TypeError，
整个设置页进 ErrorBoundary，其后所有 tab 都点不动 —— 用户视角是「点了下渠道配置软件就废了，只能重启」。

数据源 `~/.wishful-claw-tauri/plugins.json` 数组 9 条，**第 9 条是空对象 `{}`**。

`channel.rs` 的 `list()` 做老数据迁移：① 按 `type` 去重 → ② 补 id/descriptor → ③ 回写。
漏洞在 ①：`{}` 取 `type` 得 `""`，成了"`""` 的第一次出现"，被当合法条目**保留**；
之后 ②③ 因 `descriptor_of("")` 是 `None` 全部 `continue`，脏数据既不被修补也不被删除，
`changed` 还是 `false`，**文件连回写都不发生**，日志干净得看不出任何异常。

**这条 bug 不是 Rust 壳独有**：主进程 `channel-plugin-handlers.ts` 的 `plugin:list` 原样透传，
同样的 `{}` 在 Electron 壳里一样炸。

渲染层最后一刀在 `plugin-panel-detail.tsx`：
`descriptor?.displayName?.charAt(0) ?? channel.name.charAt(0)` —— 前半段有可选链，
后半段裸着。**兜底写在了错误的位置**：它兜的是"没有 displayName"，不是"没有 descriptor"。

**修法三层**：① `channel.rs` 迁移前加"剔除结构无效条目"（必须是对象且 `type` 非空字符串），
剔了就置 `changed`；② 主进程 `plugin:list` 同过滤；③ 渲染层 `charAt` 两段都兜底、
`PluginPanel` 列表先过滤。
另加两道结构性保险：`ErrorBoundary` 新增 `resetKey`/`fallback`，
设置页单独包一层并绑 `settingsTab` —— **让"某个面板坏了"不再升级成"整个软件不能用"**。

**验证现状**：`typecheck:web` / `typecheck:node` / `cargo check` 全通过；
**壳内复验未做**（应看到 `plugin:list` 返回 8 条、`plugins.json` 被回写且不再含 `{}`）。

**教训**：迁移/去重的判据不能用"缺字段时的默认值"。`""`/`0`/`null` 一旦参与等值比较，
缺字段的坏条目就伪装成正常条目；判据要写"字段存在且合法"，不能写"取出来的值相等"。

### 21:37 ~ 21:46 T-167 收口：`{}` 从两个数据目录里清掉，dev 壳与装机版双复验

**复验前**两个数据目录的 `plugins.json` 尾部都躺着那条 `{}`（dev 2393 bytes / 装机 907 bytes）。
8 个 provider 的 `createdAt` 全是 `1789087668221`（同一时刻播种），而 `{}` 不带这个字段 ——
是更早的旧流程写进去的历史脏数据，不是现在这条链路产的。

**dev 壳**（pid 26476，21:37）：

| 判据 | 前 | 后 |
|---|---|---|
| `plugin:list` | 9 条（含 `{}`） | **8 条**，9 ms |
| `plugins.json` | 2393 bytes，尾部 `{}` | **2360 bytes，0 空对象、0 无 type** |
| 设置 · 渠道配置 | TypeError → 整页 ErrorBoundary | **✅ 441 字符，0 错误** |

**装机版**（pid 4120，21:46）：卸载 → 删 `HKCU:\Software\wishfulwork` → 装新包（34.61 MiB）→
清空 `WISHFULCLAW_*` 后启动。`plugin:list` 8 条 / 12 ms；tauri 库同样回写干净；
面板巡检 28 步 **通过 22 / 有问题 0**（此前渠道 tab 一崩，其后 tab 全点不动）。

**源头为什么不补**：Rust 侧唯一的 `plugins.push` 在自动播种分支，构造的是完整对象；
主进程 `plugin:add` 是直通 push，但渲染层**没有任何调用点**（`PLUGIN_ADD` 只是 `channels.ts`
里的常量）。写入侧当前无人触发 ⇒ 读侧剔除即可。**真到有人开始调 `plugin:add` 那天，
`ChannelConfigStore.Add` 得补结构校验** —— 已记入遗留。

**仍未解决（不是本次引入）**：设置 · 快捷键 tab 全程 3 个 `Uncaught (in promise)`，
`pkg-ui-sweep.mjs` 第一次跑就报，至今未定位。不影响渲染，但该单独登记。

### 21:49 ~ 22:00 T-168 数据目录改名：`.wishful-claw-tauri*` → `.wishful-work*`

产品名改成 wishful-work 之后，数据目录还挂着主仓的名字加一个 `-tauri` 后缀。
`-tauri` 是 T-011 为跟 Electron 壳抢 `index.db` 加的，现在没有存在意义。

| 角色 | 新目录 | 旧目录 |
|---|---|---|
| 封装版 | `~/.wishful-work` | `~/.wishful-claw-tauri` |
| dev 壳 | `~/.wishful-work-dev` | `~/.wishful-claw-tauri-dev` |
| 主仓正式版（守卫仍认） | `~/.wishful-claw` | 不变 |

**改动**：代码 3 个文件（`main.rs` 两个常量 + 3 处过期注释、`single_instance.rs`、`worker.rs`），
脚本 13 个文件，合计 **29 处字面量**，按「先长后短」替换避免短串吃掉长串。

**硬闸没坏**：`pkg-functional-check.mjs` 的判据是 `/dev|test|temp|staging/` ——
`.wishful-work-dev` 含 dev ⇒ 判 dev 目录，`.wishful-work` 不含 ⇒ 判封装版。验证时专程确认过。

**数据没丢**：同卷 rename，`-dev`（1620 MB）与封装版（211 MB）两个目录秒迁。
dev 壳 `provider-store ... kept=13`、`ai-provider/` 14 个文件都在，API key 一个没丢。

**双复验**：

| | dev 壳（12780） | 装机版（24664，重打 34.62 MiB） |
|---|---|---|
| `projectDirName` | `.wishful-work-dev` | `.wishful-work` |
| worker `dbPath` | `...\.wishful-work-dev\index.db` | `...\.wishful-work\index.db` |
| 旧目录残留 | 无 | 无 |

**文档**：只改现役手册（`tauri-build-guide.md` 4 处）；两份 11-08 快照加「T-168 后记」，正文保留；
历史需求 / changelog / `PROGRESS.md` 一律不动 —— 那记的是当时的事实。

**没动**：`src/shared/data-dir.ts` 的 `.wishful-claw` / `.wishful-claw-dev` ——
那是 Electron 壳与 C# `WishfulClawDataDir` 共用的一套，改不改会影响本仓 Electron 壳写哪个库，等拍板。

### 22:14 ~ 22:30 T-169 Electron 壳退场：本仓只保留 Tauri 壳

本仓一直是两条壳并存：Electron（继承主仓）+ Tauri（本仓要做的事）。实际问题：
`npm run dev` 与 `npm run dev:tauri` 敲错一个就起成另一套，
数据目录、端口、进程名全不一样；构建链两套，安装包两种；`data-dir.ts` 还写着主仓的库名。

**删掉的（误用变硬报错）**：9 个 Electron script —— `dev` / `dev:full` / `start` / `build` / `pack` / `pack:full` / `pack:zip` / `pack:installer` / `pack:installer:full`，
外加 `"main": "./out/main/index.js"` 字段与两个配置文件（`electron.vite.config.ts` / `electron-builder.yml`）。

删 `electron.vite.config.ts` 的判据：`src/tauri/vite.renderer.config.mts` 已完整覆盖它的 renderer 段 ——
alias、插件、4 个 HTML 入口一个不少，独有的只剩 Electron 主进程的 `rollupOptions.external`。

**保留的（并写清理由）**：`src/main/` 189 文件 / 34,324 行 —— ① T-150 渠道 sidecar 的唯一搬迁源
（`src/main/channels/` 7378 行）；② 26 个测试套件测的是它；③ Rust 壳 IPC 行为的对照。
连同 `electron` 依赖一起留（`typecheck:node` 要它的类型）。
**Electron 作为运行壳退役，作为参考实现与测试对象保留。**

| 验证 | 结果 |
|---|---|
| `npm run typecheck` 三套 | ✅ 全过，零引用被删配置 |
| `npm test` | **140/141** |
| 根目录 electron 文件 | 0 个 |

**唯一失败是既有项**：`守卫:IPC量具自检` 报 `ssh:fs:read-file-binary` / `process:kill` / `mcp:connect` 三条缺口。
`git stash` 回改动前跑同一守卫 → 同样 9 通过 / 3 失败 ⇒ 与本次无关。守卫在正确报告已知缺口，不是回归。

### 08:04 T-170：Electron 连根拔除，本仓只剩 Tauri 壳

原话：「我们主仓又不会删掉。所以当前仓库你说的 Electron 相关都不成立。本仓库需要全面去除跟 Electron 相关的东西」

**被否掉的是 T-169 的保留理由**：`src/main` 189 文件是「参考实现 + 测试对象」。
主仓不会删，参考实现去看主仓即可；留着它带来的实际代价是——`data-dir.ts` 至今写着主仓的库名，
`electron` 依赖让 typecheck 通过而运行时根本不存在。**留着就一直是污染源。**

**边界是量出来的，不是猜的**：`scan-closure.mjs` 的传递闭包 90 个文件，sidecar 刚需 60 / 仅测试 30 / 无引用 99。
关键事实：137 个测试套件里 **0 个** import `electron` 包，24 个只是经相对路径 import 纯逻辑 ⇒「测试需要 electron 类型」不成立。

**结构**：`src/main` → `src/host`（先移到 `src/runtime/main` 再移出，因为 `src/runtime` 是 C# 树），
剪到 63 文件；6 处 `import ... from electron` 全部改走新建的 `src/host/host-api.ts`。
`BrowserWindow` 构造函数直接抛错而不是静默返回 null —— 微信扫码登录缺口（T-160）必须响，不能装死。

**依赖**：`npm install` **removed 194 packages**。`node_modules` 只剩一个 `electron*` 目录：
`electron-to-chromium` —— 那是 **browserslist 的数据源**（和 caniuse-lite 同性质），不是 Electron。
第一次清理时误删它，dev 壳直接白屏（`Cannot find module electron-to-chromium/versions`）。
**判据应该是「谁的 dependencies 声明了它」，不是「名字里有没有 electron」。**

| 验证 | 结果 |
|---|---|
| typecheck 三套 | ✅ exit=0（electron 包物理不存在） |
| `npm test` | **120/120** |
| build-sidecar | 65 模块 / 237.3 KB |
| dev 壳 | `wishful-work.exe` + 本仓 Release worker，650 DOM |

**仍挂账**：`window.electron` 由壳自己的 `shim/api-shim.js` 注入（`bridge.rs:3`），不是 Electron 残留。
渲染层 13 处历史调用点裸用它，改名 `window.host` 要同时动 shim 与 13 个调用点，独立需求。

### 09:10 T-171：数据目录名三层对齐，拆开「本仓默认名」与「主仓正式库名」

**根因不是笔误，是一个常量背了两个语义。**

T-168 只改了 Rust 壳一层（`.wishful-work*`），TS 与 C# 两层还写着 `.wishful-claw*`。
Rust 壳在 spawn 前显式 `set_var` 喂子进程，所以正常路径上兜底不生效——**这个「无事」依赖单点**。
任何绕过壳直接跑 worker 的路径（测试 / 探针 / `dotnet run`）都会落回主仓正式库。2026-11-05 连踩两次就是它。

危险在于：C# 的 `DataDirName` 既当「本仓默认名」又当「守卫要拦的主仓库名」。
**直接改默认名会顺手把守卫拆掉** —— 改名后它再也认不出 `.wishful-claw`。所以必须拆：

```
DataDirName         = ".wishful-work"     // 本仓默认
DevDataDirName      = ".wishful-work-dev"
MainRepoDataDirName = ".wishful-claw"     // 只用来认出来并拒绝
```

改写目标统一是 `.wishful-work-dev`，**不再**改写到 `.wishful-claw-dev` —— 那还是主仓的地盘。

**测试既加了新用例也留了旧锚点**：新增「显式指向 `.wishful-work` 也必须 block」（TS）和
「dev 身份指向 `.wishful-claw` 必须被改写」（C#）；主仓 `.wishful-claw` 那几条拦截用例原样保留，
它们正是验证「改名没把守卫拆掉」的锚点。

| 验证 | 结果 |
|---|---|
| data-dir | 22 checks（原 21 + 1） |
| project-dir | 5 checks |
| DataDirGuard（C#） | 11 passed（原 10 + 1） |
| `npm test` | **120/120** |
| dev 壳 | `dbPath=...\.wishful-work-dev\index.db`、`provider kept=13`、`projectDirName=.wishful-work-dev` |

正式版 `C:\Program Files\WishfulClaw` 6 个进程全程没碰。

---

## 08:50 T-172 渲染层 build target 钉到 WebView2 基线

**起点是用户的一句反问**：「我们用的是 WebView2 还是需要用这个 npm 包么（`electron-to-chromium`）」。
查这个包的过程中翻到 `src/tauri/vite.renderer.config.mts`，发现 `build` 段**根本没有 `target`**。

### `electron-to-chromium`：留，删不掉

`node_modules/browserslist/index.js:4` 无条件 `require('electron-to-chromium/versions')`，
跟配置里有没有 electron 目标毫无关系。链路：
`@vitejs/plugin-react` → `@babel/core` → `@babel/helper-compilation-targets` → `browserslist` → `electron-to-chromium`。
191 KB / 12 文件，**不进产物**。拆它只能换掉 plugin-react，不成比例。

术语纠正：它跟 Electron **应用**无关，是浏览器版本映射数据包，和 `caniuse-lite` 同一类。

### 真问题：为 chrome87 编译，跑在 chrome145 上

Vite 5 默认 `target: 'modules'` = `[es2020, chrome87, edge88, firefox78, safari14]`。
本机 WebView2 Runtime 实测 **145.0.3800.82**。差 58 个大版本。

改动一行，`build.target: 'chrome110'`（保守取 WebView2 地板，不取 145）。

### A/B（同一份源码，只切 target）

| 指标 | 默认 chrome87 | chrome110 | 差 |
|---|---:|---:|---:|
| 产物总量 | 16.37 MB | 16.23 MB | −140 KB（−0.86%） |
| 其中 JS | 14.88 MB | 14.73 MB | −150 KB |
| 入口 chunk | 4958 KB | 4918 KB | −40 KB |
| `setup-*.js` | 3633 KB | 3600 KB | −33 KB |
| 首屏静态闭包 | 5.073 MB | 5.035 MB | −38 KB |

**诚实说：省得不多。** 现代库本身不做降级，只有零散语法被 esbuild 改写。
真正收益是**配置诚实** —— 声明的值终于和真实运行环境一致，不再让人对着 `modules` 猜兼容范围。

| 验证 | 结果 |
|---|---|
| 构建自检 | 124 文件 / 16.23 MB / 0 map，首屏闭包守卫通过 |
| tsc × 3 套 | exit=0 |
| `npm test` | **120/120** |
| dev 壳 | `projectDirName=.wishful-work-dev`、`domNodes=650` |

dev 模式走 Vite dev server（5273），不读 `dist-renderer`，运行时不受影响。
**未验证**：`chrome110` 产物进 Tauri exe 后的实际表现，下次出包时补。

---

## 09:20 T-173 功能对等审查：渠道 / 插件 / Skill 三条主链

用户要求「全面审查 Tauri 壳下原有功能是否都能用，包括渠道沟通、插件安装、skill 安装」。

旧的 `docs/tauri-ipc-coverage.md` 是 11-07 的静态报告，两个毛病：数字过时（之后四个模块补了大量通道），
口径不够（静态扫描看不出兜底猜名字到底猜没猜中）。所以这轮**不做静态推断，全部真打一发**。

新建 `scripts/probes/subsystem-parity-check.mjs`（只读，15 条探测）。
写操作不能真跑，用「传不存在路径」验链路：兜底没猜中会报「壳侧未实现」，
猜中了会报 worker 自己的业务错误 —— 后者证明整条链路通。

### 结果

| 子系统 | 关键证据 |
|---|---|
| Skill | `skills:list` 数组 **41**；`add-from-folder` 回 worker 的 `No SKILL.md found` |
| 插件 | `extension:list` 数组 1；`install-from-folder` 回 `Extension source folder not found` |
| 渠道 | `plugin:start` **778 ms 拉起 sidecar（PID 26348 / 87 MB）**，回 `Missing required config: Bot Token` |
| UI | 设置 19 个 tab 全渲染；渠道 8 个 / 插件 3 项 / 扩展 demo-panel / Skills 41 |

渠道状态查询也走 sidecar：未启动 → `"stopped"`，启动失败过 → `"error"`；
`plugin:exec` 未运行时 → `{error: "Plugin ... is not running"}`，准确指向原因。
**`plugin:exec` 是 agent 回复渠道消息的唯一出口，它通了 = 收消息→处理→回复的最后一环在壳侧是通的。**

覆盖率：**153 → 198（41.9% → 54.2%）**，缺口 212 → 167。

### 新发现

1. `plugin:sessions:list-all` / `plugin-view:list` 壳侧未实现（`plugin_view.rs` 只做了 `open`）。
   **两者都零调用方**，当前无害，做多窗口时一并收。
2. **MCP 是唯一「看着能用其实不能用」的** —— 配置层有（add/list/remove/update），
   运行时层没有（connect/disconnect/server-info/all-servers-info）。能加配置，连不上。
3. **产品名残留**：设置页写着 `Wishful Claw v1.0.6`。`brand.rs` 管 OS 层标题，
   渲染层文案硬编码，brand 够不着。修 5 文件 8 处（SettingsPage 2 / SplashPage 1 /
   PersonaSelectPage 3 / UpdateDialog 1 / ShortcutsPanel 1）。

**有意不动**：文件头 `Modified by ... for Wishful Claw.` 是上游署名，改掉等于篡改出处；
`WISHFULCLAW_*` 环境变量与 IPC 管道前缀改了会和主仓撞名。

| 验证 | 结果 |
|---|---|
| 探针 | 15 条，2 条真缺口（均零调用方） |
| tsc web / node | exit=0 / exit=0 |
| `npm test` | **120/120** |
| HMR 后 | 设置页 `Wishful Work v1.0.6`，全文无 `Wishful Claw` |

报告：`docs/tauri-parity-audit.md`；需求：`docs/plans/t3-iter-1/requirements/T-173.md`。
