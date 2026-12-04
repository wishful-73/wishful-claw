# t3-iter-15 裁定与口径流水

> 只记「做了什么决定 + 为什么」。改哪个文件不用记，版本库里有。

## 2026-12-04

- 14:1x **本轮收尾：两条真机判据都确认“验不了”，按事实移交，不造假账**。
  老大 14:09 原话：「T-539 刀 5 这个观测不了一点，560需要安装才知道，现在根据 agents.md 进行迭代收尾吧」。
  - **T-539**：双轨（刀 0–4）已交付，刀 5「两边 tab 都看得见、不串号」缺一个不靠肉眼的读法 → 移交。
    教训：验收判据要能被**命令**读出来（记忆 #61 的同一条另一面 —— 判据要落在病灶，也要落在能读的地方）。
  - **T-560**：安装器灰边只有装到那台机器上才能判 → 移交。
  - 承接的 12 条给结论：**2 条过**（T-544 由 T-567 覆盖、T-550 老大 12-04 亲口「进度显示正常了」）、
    **1 条 agent 自判**（T-556 日志已成本地时间，硬证据 `14:07:40`）、**9 条移交**。

- 14:1x **收尾核账拓出 T-586：dev 构建根本不读「日志等级」设置**（本轮最值钱的一条）。
  `log/level.rs:151` `apply_level_for_build` 在 dev 里**无条件 `set_min_level("debug")`**，
  `level_from_settings()` 一次都不调 —— 于是老大 12-03「日志还是info一大堆，加个日志写入等级而已 这么难么？」
  和 12-04「第一步就败了」**两次都是在 dev 里验一个 dev 里不可能生效的设置**。
  - 为什么现在才发现：T-557 修的是「壳自身走 `classify` + `log_at`」（对了），但没人往上游多看一眼「门槛从哪来」。
    **教训：改过滤前先把等级源链画出来（env → dev 分支 → 设置），三条源头只看了一条。**
  - 拆单进公共池，三个方案（A：dev 默认 debug 但用户改过就采纳 / B：全听设置 / C：只加提示）需老大拍。

## 2026-12-04（早段）

- 09:3x **T-581 补公共池：新需求先入池，一个迭代只做少而专的事**。老大 09:24 原话：
  「…一直以来我们都是先新增迭代，然后在迭代里面去增加需求，最近我发现其实好多迭代来说
  我们里面的东西太多了。所以我打算以后一个迭代都做的事情少一点，所以在试试过程中发现的新需求
  都需要登记到一个公共池子里面，当前迭代做什么是比较专一且少的事情」。
  - 这次改的不是工具，是**流程**：之前所有需求都得先有一个迭代才存在，于是「登记」天然等于「排进本轮」，
    每个 plan.md 都被顺带修的 bug 撞得越来越胖。
  - 落点选 `docs/requirements/`，**没另开 `docs/pool/`** —— 索引脚本原已在那里找过文件（当时叫「独立登记区」），
    与其新开一个目录再改一处常量，不如把那个已经预留的位置扶正：名字叫「公共池」，语义从「旁支」变成「主权」。
  - **一条硬纠错**：初版把池子里的单同时算进「未开工」，拿一份测试单当场验了出来 —— 未开工 22→23、
    总数 447→448，同一条单数了两遍。现改为待办三栏只算「已排进迭代的」，池子在总览里单占一行、单占一节，
    加总校验里多一项 `+ 公共池`。教训：新增一类计数时，先拿一份哨兵单跑一次总数，别信加减法看得对。
  - 已写进 `AGENTS.md` §迭代开工（三条）、`docs/dev-workflow.md` §目录约定、`docs/README.md`；
    规则全文本在 `docs/requirements/README.md`。
  - 验收：447 份不变、数字自洽（284+41+22+0+11+89）、`--check` 幂等。

## 2026-12-03

- **12:0x T-567 收口：`WISHFUL_SHELL` 的补位从前移到入口，并把判据钉进断言**。老大 11:13 原话：「c# 终端还是 5.1 实际上我是设置了 7+ 的 这个是还没处理到位么」。
  - 根因不是「忘了读」而是「读错了地方」：`terminal:start` 入参本身不带 `shell`（dev 日志 09:23 的 `反向请求 method=terminal:start {command,cwd,projectId,sessionId,title}`），所以 `spec.Shell` 恒为空，候选链第二项 `powershell.exe` 直接命中 —— 壳侧 08:52 明明已经注入过 `WISHFUL_SHELL=…\runtime\pwsh\7.7.0\pwsh.exe`。
  - **补位点选在 `TerminalManager.Create` 入口，不在 `PtyBackend.LaunchCandidates` 里**，与单据 §四 字面描述有一处偏差，理由写进单据 §七：账本的 `Shell`、`DeriveTitle` 派生的标题、真起的那个进程必须是**同一个值**。只在候选链补的话，账本仍记空串、标签退化成 `powershell`，而实际起的是 7 —— 又一个三处口径不一致的坑。
  - **`WISHFUL_SHELL` 只在进程启动时读一次**：worker 生命周期内它不会变（换设置要重启，壳侧也是这么跟用户说的）；每次都读环境变量只是白花时间，而终端建会话是热路径。
  - **不改写的事比改写的事多**（这是本轮最容易做错的地方）：显式带目录的路径原样用（渲染层已翻译过的那份说了算）；裸名 `powershell.exe` / `cmd.exe` 不换（用户/agent 明确要的另一个 shell）；`WISHFUL_SHELL` 不是 pwsh 时不劫持裸名 `pwsh`；两侧都空时与 T-567 之前逐项一致 —— **默认值没被悄悄改**。
  - 断言单独成文件（`ShellPreferenceChecks.cs`，13 条）：`Program.cs` 本来就在 500 行门禁线上，加完就超了。切法是「测的是哪一条规则」，不是按行数切。
  - **判据不读真环境**（注入值当参数传）：否则在装着 pwsh 7 的机器上跑，断言会因为环境不同而飘 —— 与 `pwsh_shell.rs` 的 `resolve_shell_from_settings_with` 同一手法。
  - 门禁：`typecheck` 零错、`--csharp-only` **48/48**、`--ts-only` **131/131**、`ci:checks` 通过。
  - **验收判据写错过一次，已改（11:37 老大纠正）**：初版写的是「底栗新开一个标签鼎 `$PSVersionTable`」——那一页**一直是 7**，拿它验等于测一个没坏的东西。渲染层 `terminal-store.ts:getRuntimePwshExe()` 会把绝对路径显式传下来，从来不靠补位；真正坏的是 **agent 调 `Terminal` 工具**：`terminal:start` 的入参里根本没有 `shell` 字段，`spec.Shell` 才能恒空。新增断言 `AssertAgentStartPathIsCovered` 把两种入参形状（agent 无 shell / 渲染层带绝对路径）钉在同一处。
  - **教训**：修一个 bug 要先确认「谁在坏」，再写判据。错误从哪个入口报出来，就从那个入口验 —— 不然会出现「改了、验了、问题还在」。

- **11:1x T-566 主体施工：拆掉「自动回收」，换回 Octopus 的「一布尔一动作」**。老大的口径（10:45）是「不能接受的是一秒内几十次跳动…不是回收问题，而是 1 秒内疯狂无效回收」，方案（10:47）是「先看他们方案，把我们的先调整了，登记上」。
  - **删什么**：`scroll-watermark.ts`（267 行）、`scroll-collapse-gate.ts`（74）、`scroll-jitter-probe.ts`（248）整文件，加两个套件；`useMessageListScroll.ts` 里回收分支、悬空救援、水位线、单调下界、冷却锁、两个补位定时器全删，**1046 → 671 行**。净减约 950 行。
  - **新建什么**：`scroll-follow.ts`（`resolveFollowTarget` / `isLayoutClamp` / `shouldStayPinned` / `clampScrollTop`）；`auto-collapse-signal.ts`（订阅式，**只自动折叠才发**）。
  - **为什么删比加对**：旧系统四个延迟层（下界、偏低持续 48ms、240ms 冷却、两个补位定时器）全是在压同一个主环路的自激 —— 判定依据（每秒变几十次的几何）和动作（写 scrollTop）同频闭环。四层补偿的存在本身就证明主环路是错的。
  - **`isLayoutClamp` 是整个新方案唯一的智能**：内容变矮 → 浏览器 clamp → `scrollTop` 变小，看起来像用户往上滚。不识别它，折叠动作本身就把 `isAtBottom` 踢成 false，之后再也不会跟随 —— 那就是「一折叠就永久失去跟随」。判据取「回退量 ≈ 内容缩短量」（容差 8px），是 Octopus `maxLayoutClampDrop` 在 DOM 上的对应物。
  - **自动 vs 手动折叠（老大 10:53）：代码里本来就有这个判据**。`execution-process-block.tsx` 的 `expanded = userToggled ? userExpanded : isStreaming` —— `!userToggled` 就是自动。自动折叠（`isStreaming` true→false）跑完 240ms（面板动画 200ms + 余量）发一次信号重新贴底；手动折叠什么都不做。
  - **内层工具 run 封口没接信号**：`deriveToolRunCollapsed` 是纯函数派生、没有 effect 挂载点。但封口发生在流式期间（下一段内容已开始），那时本来就在跟随，layout effect 会自然跟上 —— 不缺这次通知。
  - **与单据 §5.3 的差异记账**：一帧合并锁未做（删掉回收后只剩一道幂等守卫，再加锁是第二层保险）；频率计探针改为删除（回收没了，假底/节拍两条判据无从成立）；`utils.ts` 的旧注释未改（两个常量现在零使用点，下轮顺手清）。
  - 门禁：`ci:checks` **131/131**（两个旧套件被 `test:scroll-follow` 57 项替代，总数不变）、`typecheck` 零错。人眼四条已补进 `docs/manual-verification/windows.md` §I。

- **10:0x 刀 4：终端后端从环境变量变成设置项**。老大 09:50 要求「其它登记的需求一起先推进」。
  - 设置 → 系统 → 新增「终端后端」段（`worker` = C# ConPTY / `sidecar` = 旧 node-pty）。值落 `settings/general.json` 的 `wishfulclaw-settings.state.terminalBackend`；壳侧 `terminal::backend(data_dir)` 读它，**env `WISHFUL_TERMINAL_BACKEND` 仍优先**（诊断/临时回退不能被 UI 挡）。
  - 为什么只在第一次取用时读一次：会话一旦起在哪边就不能换边（同一个 tab 一半在 sidecar 一半在 worker = 错数据）。所以 UI 写「重启后生效」，不给一个其实不会立刻变的开关。
  - 默认仍是 `worker` —— 这是老大 12-03 要的「能在壳里看到 C# 终端」，不是 agent 自己改的默认值。

- **10:0x T-565 落地：「用 shell 读文件」第二道闸**。判据形状（agent 自定，可一行推翻）写在单据 §7.1。
  - **关键一条**：只看**每段命令的首词**，且**管道下游不判**。否则 `git log | Select-String` 会被误杀，而那是需求 §五 明说不禁止的用法。
  - 首放二拒：初次只记一条 INFO（拦下来会让「偶尔查一眼」也变成一轮浪费），同一 `RunId` + 同一目标第 2 次硬拒。
  - 拒绝文案给的是**可直接粘的** `Read(file_path="…")` / `Grep(pattern="…", path="…")` / `Glob(…)`，不是「请用 Read」这种废话（需求 §四 判据 4）。
  - prompt 同步补三行正反例 —— 只靠 prompt 不够（那条规则本来就在，今天还是犯了），但两边一起才能让模型第一次就走对。
  - 回归：`ShellSelfGuardRegressionTests` 40 → **85 断言**（新增 `FileReadGuardChecks.cs`）。

- **09:4x 反向 `terminal:read` 修好：形状 + 参数名两个错叠在一起，都不报错**。老大 dev 实测恒回 `{"error":"Failed to read terminal."}`。
  - 参数：executor 发 `terminalId`，C# handler 只读 `id` ⇒ 会话永远找不到。
  - 形状：C# 回 `{id, chunks}`，executor 读 `{success, text, status}` ⇒ 没 `success` 走失败分支，`error` 也没有 ⇒ 拿默认文案。start / stop 当时已对齐，只有 read 漏了。
  - 改法与回归写在 `docs/plans/t3-iter-13/requirements/T-539.md`「刀 2c 补丁」；断言 73 → 83，`ci:checks` 132/132。
  - **教训记一笔**：契约定在「谁读这份返回」上，不在「IS 什么形状好看」。两个后端对同一命令给两种形状时，不会有一边报错，只会有一边永远空着。

- **09:1x 刀 2c 完成：终端的正向与反向都落到 worker（C# ConPTY），默认后端临时改成 worker**。老大 08:40 原话：「你需要接入到壳当前的显示我才能测试，而且需要暂时把提供的工具常驻终端那个切换到 c# 的终端上」。
  - 正向（渲染层那六条 `terminal:create|input|resize|kill|get|list`）在 `terminal.rs` 按 `WISHFUL_TERMINAL_BACKEND` 分流。**为什么不是「猜方法名」**：`guess_worker_method` 的兜底分支在 worker 零注册时只回「未知方法」，界面上表现是 dock 打开一片空白、输入无回显、而且**不报错**（`dispatch.rs:282-287` 记的就是这个坑）。
  - `adapt` 对齐的是 **TS handler 的返回形状**，不是 worker 的形状：`terminal:create` TS 把会话字段摊平、`terminal:get` 是 `{success, session}`、`list` 直接数组。照 worker 原样转出去的后果是渲染层拿不到 id（`{session:{id}}` 里翻不到）。
  - 反向（agent 的 `Terminal` 工具那三条 `terminal:start|read|stop`）原先**硬指 sidecar**，`reverse.rs` 里连 `backend()` 都没读。不接的后果不是报错，而是「看不见」：dock 的 tab 只列它那一批会话，agent 起的那条永远不出现在底栏。现在反向也读同一个判定。
  - **C# 补了两条反向命令**：`terminal/start`（`CreateWithCommandAsync` —— 建会话并**等命令真的敲进 shell** 才回 tail；不等的话模型拿到空 tail 会以为命令没起来）与 `terminal/stop`。
  - **取证（本机，不靠真机）**：dev 壳里点标题栏终端按钮，xterm 画出 `PowerShell 7.7.0` + `PS D:\claw\wishful-work>`（`.wishful-work/notes/t539-dock.png`）；日志 `[shell] 终端后端：worker(ConPTY)` + `事件 terminal:created/output/exit`；`terminal-roundtrip` 探针 0 失败；`ci:checks` **132/132**。
- **刀 2c 的哨兵口径（plan §四 #6）由 agent 定：双轨期不写第三份正则，也不复用 shell**。
  - C# 的 `terminal/start` 一律新开终端、回 `reused:false`，`commandRunning` / `commandExitCode` 两个字段先不报。
  - 理由：TS 那两个复用分支（同命令还在跑就 attach、同 shell 刚跑完就重打）判据都是 `commandRunning`，而它来自哨兵解析。**没有判据就复用 = 把第二条命令打进还在跑第一条的 shell**，两条输出调在一起，模型读到的 tail 是别人的尾巴。多开一个 shell 只是多个 tab，串台是错数据 —— 所以先选「多」，不选「错」。
  - 代价说清：同一命令重复 start 会攒 tab；模型不能从「命令跑完没有」判断要不要再 read（只能看 `status` / `exitCode`）。仍不认可就设 `WISHFUL_TERMINAL_BACKEND=sidecar`，一行回旧路、不删代码。
- **顺手拆了 `TerminalManager.cs`（546 行 → 336 行）**：`SessionRuntime` 搬成 `Terminal/TerminalSessionRuntime.cs`。不是为门禁好看 —— 这一块的寿命与 manager 不同（pty 泵线程直接进 `HandleOutputAsync`），混在一起时「谁在锁里」要靠翻 200 行才知道。

## 2026-12-02

- **20:3x 刀 2b 收尾：命令面按 TS 契约对齐**。首版只是「能跑」，返回形状没对。趁没人消费把能对的全对上（等 2c 接完线再改就要连着渲染层一起动）：
  - `terminal/resize` clamp + **同尺寸不碰 pty**（T-274 §5.5：PSReadLine 重画会往 pty 流里灌重复行）+ 不在的会话回 not found；`terminal/input` 区分 not found / already exited，Ctrl+C 置 `interrupted`；`terminal/kill` 不在就回 not found；补 `terminal:created` 事件（渲染层靠它先建 tab，T-360 已处理先后序）。
  - **顺手修的一个真坑**：`WriteAsync` 的 `_writeLock.WaitAsync` 原先在 try 外面，kill 与写并发时 semaphore 已被 dispose，`ObjectDisposedException` 会一路抛回 IPC，变成一次莫名其妙的请求失败。现在两处都接住，并返 bool 表示「写没写进去」。
  - **契约里还差的三项刻意不做，写进 design §七 当 2c 前置清单**：① `terminal:list`/`get` 在 TS 那边是平铺数组且带 `buffer`（2b 的 `{sessions}` 包装不带 buffer，接完线才能测）；② 记录缺 `command`/`commandRunning`/`interrupted`/`exitSignal`，其中 `commandRunning` 牵出哨兵解析 —— 仓库已有两份哨兵实现，写第三份必漂；③ `terminal/read` 是 2b 多加的通道（TS 壳侧没有）。
  - **验证**：TerminalPtyRegistry **73 断言**（+7：created 事件、同尺寸 unchanged、真 resize 落到记录、clamp、未知会话 resize/write 被拒、已退出拒写）；`ci:checks` 132/132；C# 48/48。
- **20:1x 三条长期红的 C# 套件结清 —— 没有一条是产品代码错了，`npm test -- --csharp-only` 首次 48/48**。
  - **ShellSelfGuard：根本没编进来**。`WishfulClaw.ShellSelfGuardRegressionTests` 从来不在 `tests/WishfulClaw.Tests.sln` 里，`run-tests.mjs` 编完找不到 exe 就判红。手写 sln 条目（`dotnet sln add` 会把 Worker 应用工程也登进去）。编进去后 **40 条断言一次全过**，gate 本身一行未改。**教训**：跑不起来与断言错了看起来一样，都是红；先分辨「这道测试到底跑了没有」。
  - **Goal：Read 的口径被 T-538 刀 3 改过，断言没跟上**。旧断言要求 Read 吃通用闸做内联截断；而刀 3 已经明确改成「Read 自管预算、全局闸放行」（`OutputLimit.cs:111-116`），连截断也不做。旧断言等于在要求一个被明确否决的行为。改成三条更严的：不落盘、不截断、**逐字节原样返回**。
  - **RequestBuildAllocation：夹具超出了 T-537 刀 2 的出口预算**。20 张 × 599,036 = 约 12 M 字符，而单请求图片预算是 3,000,000 字符，超出的按设计不发（就是日志里那串 `tool result image skipped before provider turn`）。所以 `body.Length > 20 张载荷` 永不成立。
  - **差点把另一个数字搞错（记下防重蹈）**：把 T-045 的放大倍数分母也换成「闸后剩 5 张」后，1.38x 跳到 5.52x 并把 `under 3.5x` 判红 —— 因为组包在过闸**之前**就要把每张 base64 量一遍、拼一遍，成本在闸的上游。所以两个口径必须分开：T-045 用会话完整载荷（口径不变），「body 带没带图」用预算放行数。
  - **门禁**：`npm test -- --csharp-only` **48/48**（此前 45/48）；Goal 398 断言 / ShellSelfGuard 40 / RequestBuildAllocation 8。
- **19:5x T-539 刀 2b：真 shell 接上了，但仍然没接壳**。`Terminal/PtyBackend.cs`（MiniPty 1.7.1 薄封装）+ `Terminal/TerminalManager.cs`（泵线程 / 环缓 / 反向事件）+ `Modules/TerminalModule.cs`（`terminal/create|read|list|get|write|resize|kill`）。默认后端还是旧 node-pty，渲染层一行未改。
  - **体积真实数字**：接线前 19.19 MB / 非 pdb 21.07 MB → 接线后 **19.59 / 21.47 MB**，**零新增原生 DLL**。即 ConPTY 双轨的全部代价是 **0.40 MB**。
  - **一个差点写错的数字**：只引包不引用的那版 AOT 产物与基线**逐字节一致** —— 裁剪器把没人调的 MiniPty 整个扔了。所以「体积增量」只能在真接线之后量，否则拿到的是一个漂亮但假的 0。刀 0 与计划里插针那句「≈ 0」已按真数字修正。
  - **事件绑连接不绑请求**：`create` 几百毫秒就回，泵要活到会话结束，所以事件走 `context.ForBackgroundOperation()`。
  - **退出后摘句柄走线程池**：在泵自己的回调里 `await` 自己的 `DisposeAsync` 会 await 到自己身上，直接死锁；丢给 `Task.Run`，泵返回后自然完成。
  - **名字口径两套是故意的**：命令用 `/`（跟 `worker/ping` / `memory/read` 同族），事件用 `:` —— 壳侧三份白名单（`events.rs` / `messagepack-channel-routing.ts` / `api-shim.js`）早就按渲染层名字锁好了 `terminal:output` / `terminal:exit`，三重一致的门禁会拦住任何一边写错。
  - **验证**：`TerminalPtyRegistry` **66 断言**（新增 8 线程 × 400 片并发 append 不坏账、真 spawn 往返：起 shell → echo → 收到输出 → `exit 7` 收到退出码；ConPTY 不可用时打 SKIP 而不假装通过）；`ci:checks` 132/132；`npm test -- --csharp-only` **45/48**（三条既有红未变）；`dotnet build` EXIT=0。
- **19:4x 技术欠账结清：`ImageVisionMemory` 的反射序列化在发布版里是**必炸**，不是「隐患」**。
  - **先取证再改**：临时搭了一个带 `JsonSerializerIsReflectionEnabledByDefault=false` 的小程序（与 `Worker.csproj` 同开关，不往仓里加工程），同一句话两种写法跑出来 —— 反射路径 `InvalidOperationException: Reflection-based serialization has been disabled`，源生成路径正常。worker 的 `wishful-work-worker.runtimeconfig.json` 里确实有这条开关（Debug / Release 两边都有，进程级生效）。
  - **真实后果比欠账描述重**：`RememberUnsupported` 抛在 `AgentLoop` 剥图重试分支里，那个 `catch` 之后就是「剝图并重试」——异常一抛，重试永远走不到，用户拿到的是一个错误而不是「押掉图片的文字回答」；同时记忆文件从未写出来过（`Persist` 在写盘前就抛了）。
  - **改法**：`AgentRuntimeJsonContext` 注册 `Dictionary<string, DateTimeOffset>`，读写都走源生成元数据（不依赖 worker 启动时配没配 resolver —— 那样会把库的正确性挂在 `Program.cs` 的一行上）。两个 catch 补上 `InvalidOperationException` / `NotSupportedException`：**记不住一张表，绝不能比它要省的那一次 400 代价更大**。
  - **为什么它能藏这么久**：测试进程没有那条开关，反射路径在测试里一路绿。所以新增的 `tests/WishfulClaw.ImageVisionMemoryAotRegressionTests` **自己也带上同一条开关**，第一条断言就是「这个进程真的禁了反射」——否则后面几条绿全是假绿。九条断言，含「落盘内容能被源生成上下文原样读回」与「`JsonSerializable` 注册还在」（后者靠属性引用，删了就编译不过）。
  - **验证**：新套件 9 断言 EXIT=0；`npm test -- --csharp-only` **45/48**（基线 43/46 + 新增 2，3 条既有红不变）。
- **19:3x T-539 刀 2a：C# 侧会话表落地，一行接线都没动**。`src/runtime/WishfulClaw.Worker/Terminal/`（`PtyOutputBuffer` + `PtySessionRegistry`）+ `tests/WishfulClaw.TerminalPtyRegistryRegressionTests`（**51 断言**）。
  - **为什么先做这一刀**：刀 2b/2c 都要接进 shell 与渲染层，只有上了真机才看得出对不对；而 2a 是纯账本 —— 它是双轨里**唯一能在本机单测**的一段。先把两个后端的口径钉死，再谈接线。
  - **口径逐项照 TS**：seq 从 1 起、64 KB 按 **UTF-8 字节**淘汰、超限从头部丢但**至少留一片**、读游标推到 `NextSeq`（不是最后一片的 seq）、32 条活跃配额、退出 120 s 回收（`>` 严格大于）。这六条全在断言里，因为每一处都能让「切开关后同一条命令两个后端读到的尾巴不一样」。
  - **存字节不存字符串**：pty 一次 read 会在 UTF-8 多字节序列中间断开（中文一个字三字节），先 `GetString` 就永久丢掉半个序列，回放乱码且无法修 —— 原始字节一旦解码就没了。
  - **时钟与 id 注入**：「120 秒后回收」不注时钟就只能 sleep 或干脆不测，那种断言最后一定被删。
  - **两处刻意偏离设计文档**（写在单据里，防下一个人当漏做）：① 没引 MiniPty —— 2a 一行 PTY 代码未碰，引包与 AOT 体积对账属 2b，提前引只会让「体积变了」归属不明；② 没做「退订」—— 没有接线就没有订阅者，空事件 API 是死代码，随 2b 的反向帧一起加。
  - **验证**：新套件 51 断言 EXIT=0；`npm test -- --csharp-only` **44/47**（基线 43/46 + 新增 1，3 条既有红不变）。新工程进 `tests/WishfulClaw.Tests.sln`（纯追加 14 行；`dotnet sln add` 会顺手把 Worker 也登成成员，已手工移除——测试解决方案里不该出现应用工程）。
- **18:3x 文档欠账：`docs/manual-verification.md` 按它自己写的口径拆开**（iter-14 §七 / iter-15 计划第 69 行挂着的那条）。
  - **触发线是文档自己定的**：第 65 行写「单节 > 40 条或文件 > 120 行就按平台拆」。当时 56 条 / 172 行，两条线都过。收尾那天没拆是怕带出链接锚点，现在拆成本已经最低。
  - **拆法**：条目明细（A~H）整段搬进 `manual-verification/windows.md`（100 行），主文件只留状态总览、图例、口径、维护规则和平台索引（82 行）。mac / linux 仍是「未移植」一行字，**没有为了凑三个文件去建两个空文件** —— 拆分依据是条目数，不是对称。
  - **拆的过程里顺手对出两处旧账**：总览表 G 节写 5 条、实际 4 条；H 节写 12 条、实际 13 条（T-543 开始菜单那条是后补的，没回头改表）；人眼合计因此从 44 更正为 **43**。总数 56 一直是对的。所以新规则写成「加条目时同一次提交里改两处」，并在总览表头写了「条数必须与明细逐节对得上」。
  - **自证方式**：拿 `git show HEAD:` 的旧文件做集合比对，56 条**逐字一致**、顺序无关，零丢失零改写。`ci:checks` **132/132**。
  - **引用跟着改**：`plans/t3-iter-15/plan.md` 里两处「`docs/manual-verification.md` H 节」改指 `manual-verification/windows.md`，否则按图索骥的人会翻到一个没有 H 节的文件。`AGENTS.md:484` 只提路径不指节，继续保持有效。

- **19:0x T-547 施工（P0 交付链）：`installer.nsi` 从「渲染产物」还原成真模板**。三条修法选了**模板化**——相对化靠「makensis 的 cwd 固定」这个由别人给的前提；把文件移出仓库则丢掉门禁的比对对象。
  - **改了什么**：安装段 51 条 `File /a` + 9 行 `CreateDirectory` → `{{#each resources}}` / `{{#each resources_dirs}}`；卸载段 51 条 `Delete` → 同一个循环；三个 `!define`（`INSTALLERICON` / `MAINBINARYSRCPATH` / `ADDITIONALPLUGINSPATH`）→ handlebars 占位；语言 `!include` → `${__FILEDIR__}\SimpChinese.nsh`。`!define VERSION` **故意留字面量**——它是 T-310 版本号判据的锚点。
  - **新增 `scripts/render-nsis-template.mjs`**：`--nsis-only` 绕过 tauri，必须自己渲染，否则 makensis 不认识 `{{#each}}`。只实现用到的 handlebars 子集，空值/未知语法**直接抛错**（静默留字面量会以「安装器少装文件」的形式在用户机器上出现）。上下文变量名照抄 tauri-cli 内嵌的默认模板（从 `cli.win32-x64-msvc.node` 里提取）。
  - **门禁跟着换判据**：旧的「路径必须以本机仓库根开头」恰好是这次要消灭的东西。现在是：① 模板不许有机器绝对路径（只看代码行）；② 渲染清单必须与 `bundle.resources` 同源（漏装/漏删/目录缺建/RMDir 顺序反了都报）；③ 与 tauri 的真实渲染对账。
  - **自证方式：与改动前逐项比对**（`git show HEAD:` 取旧文件）：File 52/52、CreateDirectory 9/9、Delete 55/55、RMDir 11/11，**零差异**——换写法没丢一个文件。加 `--nsis-only` 真编译 EXIT=0（安装包 15.83 MB，5 条告警全是既有的未引用函数）、`ci:checks` **132/132**。
  - **一处必须说清楚的边界**：跨实现对账（tauri 渲染 vs 我们的渲染）**还没做**——本机有个 dev 实例的 cargo 还在跑，release 构建会抢同一个 target。`--nsis-only` 会在工作目录写一行 `; rendered-by: wishful-work/render-nsis-template.mjs`，门禁见到它就跳过而不自比自；下次真 bundle 时自动比对。

- **18:1x T-560 取证：本机量不到那条灰边，所以不碰 `window-frame.cpp`**。新增 `scripts/probes/installer-frame-probe.ps1`（装到 `%TEMP%` 沙箱、拍窗口、量像素、注册表与快捷方式由 `probe-install-sandbox.mjs` 兜底还原，跑完 `--verify` 必须过；不点「立即安装」，磁盘上一个文件不落）。
  - **量到的（Win11 26300 / 150% / 浅色 / 2.0.12 构建）**：窗口与客户区都是 900×810（600×540 设计 ×1.5，正好对上）；顶层窗口 `GCLP_HBRBACKGROUND = 0`（**没有类画刷**）；首帧 t=0 / 120ms / 400ms 四边全 `#FFFFFF`；稳定后四边前 10px 全 `#FFFFFF`；四角全 `#FFFFFF`；`DWMWA_EXTENDED_FRAME_BOUNDS` 与窗口 rect 差 **0/0/0/0**。窗口外侧做差后 Δ 由 58 单调衰减、15px 内归零 —— 是**柔和投影**，不是硬边框。
  - **结论：§三 的「`FrameProc` 缺 `WM_ERASEBKGND return 1`」假设在本机被推翻**（连画刷都没有，谈不上擦成灰）。这一片已经被「猜着改」过四次（T-326/T-372 各两次），再猜一次的成本不是代码，是老大手上那台机器的可信度。所以本刀**只交取证能力和结论，零代码变更**。
  - **探针自己的两个坑（差点又写成错误结论，必须记）**：① 声明了 `SetProcessDpiAwarenessContext` 却**漏了调用**，于是 `GetWindowRect` 报 600×540 而真实是 900×810，`PrintWindow` 按小尺寸渲染、**静默裁掉**窗口右侧与下侧；「路径输入框药丸」的左上圆角（物理 96,525 = 64×1.5,350×1.5）于是正好落在图里，看着就是一条 `#F2F4F7` 灰带 —— 第一版报的「右边有灰边」是这个假象。现在先比「窗口尺寸 vs 设计尺寸 × dpi/96」，不一致先报 WARNING。② `CopyFromScreen` 拍到的是**它后面的窗口**：安装器按设计不抢焦点（只闪任务栏），所以外侧颜色全是背景。现在先 `SetForegroundWindow`，被拒就临时 `HWND_TOPMOST`（拍完立刻撤），并且自检「窗口内角 4px 必须是页面底色」，不成立就明说「这一帧不可信」。
  - **下一步（不需要新机器）**：在报问题那台机器上跑同一条命令，报告里三行就能定位 —— 全白（观感来自投影）/ 边沿 `#F0F0F0` 且画刷非 0（真类画刷）/ 别的颜色（自绘或暗色分支）。判据表在 `T-560.md` §七。

- **18:4x T-561 施工：探针自己收拾现场 + 安装器不再无条件信任历史路径**。这两步是 17:18 那份污染的直接后果，都做到了**本机可自证**，不再依赖「再找一台干净机器」。
  - **5.1 新增 `scripts/probe-install-sandbox.mjs`**（不装任何东西，只管「拍快照 → 还原 → 逐项比对」）。快照用 `reg export` 拍 manu 键 + 卸载键，HKCU 与 HKLM 两个根都拍（perMachine 写 HKLM，只拍 HKCU 会漏）；快捷方式按注册表 `User Shell Folders` 里的真实桌面 / 程序目录拍，不自己拼 `%USERPROFILE%\Desktop`（桌面可能被重定向到 OneDrive，拼出来的就是另一个目录）。`--run` 把还原放在 `finally` 里 —— 安装器崩了、超时了、被杀，现场都得还回去，这正是当初缺的那一步。比对不等就 exit 非零，污染不许静默通过。
  - **实测（三处都对得上）**：① 干净状态 `--verify` 通过；② 手动把默认值改成 `%TEMP%\ww-drift-v2` + 往开始菜单塞一个杂文件，`--verify` 报 **2 处不一致、exit 1**，并把差异**定位到第 3 行**（「快照 `(默认) REG_SZ D:\tools\WishfulWork` → 现在 `…ww-drift-v2`」）；③ `--restore` 后默认值回到 `D:\tools\WishfulWork`、杂文件消失、再 `--verify` 通过。
  - **两个自己踩的坑，值得记**：① `reg.exe` 按**控制台 OEM 代码页**输出（中文机是 936），Node 按 UTF-8 解就成 `(Ĭ��)` —— 比对还能过（两次一样乱），但报告没法给人看；现在问一次 `chcp` 按真实代码页解。② 解码口径一改，旧快照的指纹就和新快照**不可比**，比出来全是假差异；所以快照加了 `version`，旧格式直接拒绝并提示重拍，不糊着比。
  - **5.2 安装器改动**（`installer.nsi` 的 `RestorePreviousInstallLocation`）：原来「注册表里有字就照用」，现在要有两条之一才沿用 —— ① 目录里有 `uninstall.exe`（安装器每次都写它，**与主 exe 名无关**，T-252 改过 exe 名，用 exe 名判会误判成「不是我们的目录」）；② 目录存在且非空。都不成立就保留 `.onInit` 刚算出的默认路径。升级安装（目录在）行为不变，用户手删安装目录后重装不再被「送回」一个不存在的路径。
  - **改动的验证**：`check-nsis-template.mjs` 通过（68 vs 68 符号，差异全在白名单）；并且用 `makensis` **真编译了一次**（工作目录 `installer.nsi` 换成仓库模板，输出到临时文件，EXIT=0，5 条告警全是既有未引用函数告警）—— 模板检查 ≠ 能编译，这步不能省。
  - **仍未做**：真机跑一次 `--run`（需要仓库里存在安装包 + 会短暂写一次 HKCU，能还原，但老大不在电脑前，**不擅自动真机**）。步骤见 `T-561.md` §5.3。

- **18:10 T-562 落地：先取证（复现不出）+ 再做「失败即自愈」**。老大 17:19 登记的「第一次 Ctrl+V 没反应、要按第二次」。
  - **本机 dev 复现不出来**：CDP 真按键探针（真 Ctrl+V + 真剪贴板）四个场景全一次就进 —— 点后等 300ms、点后 0ms、连粘两次、以及失焦对照。`prevented=true` 证明走的确实是我们的 handler，不是浏览器默认插入在后面兜的。
  - **旧版探针报的「全失败」是假象，但原因不是「坐标偏了」**（这条 18:4x 已订正，见 `T-562.md` §6.1）：真实鼠标点击确实打中编辑器，错在**点完立刻读 `document.activeElement`** —— 编辑器的 focus 走 React 受控渲染，同步读拿到的是 `BODY`，等 150 ms 就对了。另外 `document.elementFromPoint()` 在**窗口隐藏在托盘**时会把整个视口报成 `div.dsu-plate`，看着像「输入框被浮层盖死」，用 CDP 真实鼠标事件复核后才排除（`mousedown`/`click` 的 target 都是编辑器本体）。教训：判据只走真实输入事件；`elementFromPoint` 在隐藏窗口下不可信。
  - **改动**：`insertHTML` 成功后挂一帧回读 DOM，内容不在就落一条 warn（带 selection / snapshotLen）+ 立刻走受控替换补写。内容在则零动作零日志。判据取头部 12 字而非长度（长度相等不代表内容对），不足 4 字则不校验（误判方向是「不补」= 维持现状）。
  - **验证靠造桩而不是靠人眼**：把 `execCommand` 打成「第一次 return true 但什么都不插」，跑 2 次都自愈成功；正常粘贴 hits=1 不重复；正常粘贴 `[paste]` 日志增量 **0**；两条 warn 正好对应两次注入。「正常路径能粘」只能证明没退化，证明不了失败时会自愈。
  - **口径**：这是「按失败形态做的自愈 + 取证」，**不是「复现后修」**。本机跑不出来就不能声称修好；真机上再出现，靠那条 warn 的 `selection` 定是「选区不可靠」还是「state 拍子落后」。
  - **18:4x 实物复测（真实点击，`focusFallback=false`）**：点编辑器 → 0ms 立刻粘 **hits=1**、点后等 300ms **hits=1**、连粘两次 hits=2（叠加，正确）。新增一条遗留观察：**焦点不在编辑器时粘贴静默无效**（`prevented=false`，一个字都不进）—— 形状像老大说的「第一次没反应」但成因是焦点不是插入，正常路径不受影响，是否要做「应用在前台就把粘贴路由进编辑器」属行为变更，**等老大定**，未开工。
  - **改动**：`insertHTML` 成功后挂一帧回读 DOM，内容不在就落一条 warn（带 selection / snapshotLen）+ 立刻走受控替换补写。内容在则零动作零日志。判据取头部 12 字而非长度（长度相等不代表内容对），不足 4 字则不校验（误判方向是「不补」= 维持现状）。
  - **验证靠造桩而不是靠人眼**：把 `execCommand` 打成「第一次 return true 但什么都不插」，跑 2 次都自愈成功；正常粘贴 hits=1 不重复；正常粘贴 `[paste]` 日志增量 **0**；两条 warn 正好对应两次注入。「正常路径能粘」只能证明没退化，证明不了失败时会自愈。
  - **口径**：这是「按失败形态做的自愈 + 取证」，**不是「复现后修」**。本机跑不出来就不能声称修好；真机上再出现，靠那条 warn 的 `selection` 定是「选区不可靠」还是「state 拍子落后」。
- **17:18 两个安装器问题登记：T-560（灰边）+ T-561（探针改坏真机）**。第二个是**自己造成的**，先说结论：
  - 老大这台机器上，`HKCU\Software\wishfulwork\WishfulWork` 默认值、卸载键、**桌面与开始菜单快捷方式**全部指向 `…\Temp\ww-clean-probe`（**已被删掉的临时目录**）；而真实的 `D:\tools\WishfulWork`（2.0.10）**没有任何登记指向它**。净结果：快捷方式全点不开，卸载会失败，安装器第一步显示一个不存在的路径。
  - 根因在**探针**，不在 NSIS：`-D=<dir>` 只改 `$INSTDIR`，而写注册表、建快捷方式这些是**全局且无条件**的。T-553 的探针装到临时目录，却没有对应的恢复步骤。
  - **已现场清理**（可回滚）：备份两个 `.reg` + 两个 `.lnk` 到 `.wishful-work/notes/backup/20261202-171847-*`；删了 manu 键默认值（保留键内 `Installer Language`）、整个 Uninstall 键、两个快捷方式；**`D:\tools\WishfulWork` 没动**。清完默认值回落空 ⇒ 下次是全新安装，走 `$LOCALAPPDATA\WishfulWork`。
  - **放大效应要记下**：本仓这周多条「其它机器装完找不到快捷方式」的记录，与本机无关；但本机这份污染会让每一次本地复现都指向同一个假象（想验全新安装，实际走的是 upgrade 分支）。以后凡「装一次看看」的结论，先确认机器是干净的。
  - **T-560 没改代码，只钉了假设**：`FrameProc` 缺 `WM_ERASEBKGND return 1`（只有 `ProgressProc` 有）。T-326/T-372 那四条（NCCALCSIZE 两形式 / NCPAINT / DWM 34 / 扩展帧 1px）**代码全还在**，所以「系统 hairline」这条解释这次不成立 —— 现象比 hairline 宽。下一刀先取证再改，底部要能自证：卡片外 6px 像素必须全 `#FFFFFF`。

- **17:50 刀 2 拆细：先钉进程模型，再写代码**。摸完链路后写 [`design/t539-blade2-pty-sessions.md`](design/t539-blade2-pty-sessions.md)：
  - 摸实的三条：worker 是 MessagePack IPC **服务端**（`maxNumberOfServerInstances: 1`）、它唯一的客户端是 **Rust 壳**、agent 的 Terminal 工具**已经**是反向请求（worker → 壳 → `terminal:*`）。
  - **否决「sidecar 再开一条 pipe 直连 worker」**（看起最省事）：那会造出 `渲染层 → 壳 → sidecar → worker` **四跳**。单据 §四 收益 2 要的是**换宿主**，不是**加一段管道** —— 四跳多一次序列化、多一个会崩的中点，T-380 的自空闲判活还得继续盯终端域。
  - 拆成 **2a**（C# `PtySessionRegistry`，不接线，可单测）/ **2b**（worker 的 `terminal.*` 命令 + 反向帧）/ **2c**（壳侧分流，即原刀 3）。
  - **2a 实现边界里扣了两个细节**：① 不做哨兵解析 —— 已经有两份（`src/shared/terminal-sentinel.ts` + C# 消费方），再写一份就是三份，必漂；② 环形缓冲**按 UTF-8 字节**截断，不能按 `string.Length` —— 中文一字三字节，按字符截会劈开多字节序列，回放出乱码。
  - **2a 开工前必须先量体积**：MiniPty 加进 21 MB 的 worker 后重跑 `publish-aot-worker.mjs`；探针上增量 ≈ 0 是**独立程序**的结论，不能直接搬到 worker 头上。

- **17:30 刀 1 落地：后端契约抽层，行为未动**。新增 `src/host/terminal/terminal-backend.ts`；`terminal-handlers.ts` 只改四处（两个 import、`pty` 字段类型、`spawn` 调用）。
  - **接触面比预想小**：`IPty` 全局只用到 `spawn / write / resize / kill / onData / onExit` 六项，**没有一处读 `pty.pid`**。所以这一刀不靠猜。
  - **三个为 RPC 后端留的口**（写在文件头）：① `spawn` 定义为 async —— node-pty 同步包一层就行，MiniPty 在 worker 里必须过 RPC；写成同步的话刀 2 要回头改契约和所有调用点。② `write/resize/kill` 保持同步签名 —— RPC 后端自己入队、异步失败自己吞，否则「写一个按键」变成 await，改掉现有时序。③ `onData/onExit` 返回退订函数而不是 `IDisposable`。
  - **MiniPty 后端是故意空实现**（`spawn` 直接 throw「not wired yet」），不是忘了写。刀 1 的验收是「旧行为零变化」；先写个假的能切过去，会让人以为双轨已经能用。
  - **验证**：`typecheck:node` 绿；sidecar 打包对照（stash 前后各打一次）**665 → 666 模块 / 8175.8 → 8177.1 KB** —— 只多出新文件本身，node-pty 仍在 `NATIVE_EXTERNAL`；`ci:checks` 132/132。
  - **未加单测，理由写明**：`terminal-backend.ts` 模块顶层就 `import node-pty`（原生 .node），esbuild 要 `--external`、运行时还要对上 Electron 的 ABI，为一个三行的回落表引这一串风险不划算。**刀 4 真正把开关接上时补集成验收**（那时才真会 spawn）。
  - 顺便记一笔：`build-sidecar.mjs` 文件头写的「609 模块 / 7.8 MB」是 2026-11-10 的数，早已过期（实际 665），但那不是这一刀造成的。

- **17:10 刀 0 探针落地：三项判据全过，否决项一个没触发**。两套探针跑同一套判据（MiniPty 1.7.1 in-box vs node-pty 1.1.0）：
  - 敲键往返 P50 **16.1** vs 17.5 ms；P95 34.9 vs 54.6 ms。中文 / Tab 补全 / 历史 ↑ 重跑 / Ctrl+C 恢复（221 vs 227 ms）全部 ok。
  - **AOT 体积增量 ≈ 0**：同 TF→同裁剪参数下，同形状基线 1,960,448 B、含 MiniPty 的探针 1,925,120 B（反而小 35 KB，裁剪噪声）；publish 目录只有 `.exe`，**一个原生文件都不带**。对 21.06 MB 的 worker 而言就是零成本。
  - **教训（已写进文档）**：第一遍跑两边同判 FAIL —— 判据写歪了（测回显 / 测 `^C` 文本），不是 MiniPty 不行。**只跑新实现就会得出错误结论**，这是对照组不可省的真实代价。
  - **口径钉死：不许拿「更快」当迁移收益**。in-box 的往返由 ConPTY 重绘帧调度决定，换库不改量级（out-of-band 能到 0.2 ms，但要多带 `conpty.dll` + `OpenConsole.exe`，本轮老大定的双轨不引）。真实收益只有两条：终端不随 sidecar 生死、shell 选择收成一份。
  - 探针工程分三份（`minpty-probe` / `minpty-aot-baseline` / `minpty-shape-baseline`）。基线**必须单独成工程**：头一版把基线塞进探针目录，父工程的 glob 把它当源码抓进去，两个 top-level `Program` 直接编译失败。
  - ⚠️ 本机 `pwsh.exe` 三处常见位置都没有，探针只能用 PowerShell 5.1 对照 → 已记 `plan.md` §四 #5，不并进探针结论。

- **16:58 目标拍板：T-539 双轨**。老大：「上个迭代没有做的需求 现在开始推进吧，常驻终端 我希望先两个都在 确定可用以后再抛弃以前的」。
  - 这句话一口气答了 T-539 §八 的三问：① 要不要脱离 sidecar → **走，但不一刀切**；② 打包多两个原生二进制 → **暂不引**（先 in-box ConPTY，打包增量 0）；③ T-529 收口 → 顺带，不单独立项。
  - **否决的打法：直接切换**（旧的停用、新的顶上）。否掉的理由不是保守，是「切换即失去对照组」—— 两边行为一旦不一条，就没有「旧的一定是对的」这个基准去判别到底是谁错了。
  - **本轮不做弃旧**：旧路径一行不删、默认仍是它；弃旧要下一轮且老大点头。
  - T-547（P0）因此**不开工但不沉底**，仍在 `plan.md` §二 待排期。
- **16:55 开轮**：从 `main` 的 `8630939`（t3-iter-14 收尾 merge）切 `dev/t3-iter-15`。**目标未定** —— 三条候选写进 `plan.md` §四，推荐 A（T-547 P0）。按 §3.1 一轮只装一个目标，目标未拍板不排刀、不动代码。
- **16:55 承接账搬完**：t3-iter-14 剩余的 12 条真机待验、T-547 / T-546、3 条 C# 红、`manual-verification.md` 拆分，全部落进 `plan.md` §二。**不在上一轮留悬项**（§3.6 第 3 条）。
- **16:55 已知未结（带过来，不假装已清）**：t3-iter-14 的 `main` 本地 **ahead 47**、tag `work-clean-machine-20261202` **未推到远端** —— 收尾当时本机没有任何代理端口在监听（`127.0.0.1:7897` 连不上，clash 内核未起），直连被 reset。推送属老大发起（D-007），开代理后补推 main + tag。
- **16:55 推荐 A 的理由（若被否，改 §四）**：T-547 是账上唯一一条「现在就在伤害交付链」的 —— `installer.nsi` 51 条 `File /a`、54 行写死 `D:\claw\wishful-work\…`，同一台机器永远绿，换目录/换人/CI 就失败，最坏把旧文件打进安装包。且它的验收**能在本机完整证明**（clone 到临时目录构建 + 核对产物时间戳），不需要真机。

- **08:2x T-563 微信扫码绑定的码内容修了（老大家里实测报的）**。现象：微信扫我们的码，出来的是一串 32 位 hex（像 GUID），不跳绑定页。
  - **为什么「页面都是以前的、只换了壳」会变**：页面真没换，换的是画码的人。旧 Electron 壳走 `normalizeQrDisplayUrl` → 把 liteapp 页塞进隐藏 `BrowserWindow`（`qr-page-capture.ts:111`）截 canvas，截出来的码里编的是 `qrcode_img_content`（litteapp 落地页链接）；Tauri 的 sidecar 是纯 Node，起不了窗口，T-183 改成用 `qrcode` 包自己画，却拿的是 `qrcode` 字段（码 ID）。
  - **字段语义实测翻过来**：`qrcode` = 码 ID（`get_qrcode_status?qrcode=` 轮询用）；`qrcode_img_content` = 扫码器真正读的 liteapp 链接。T-183 的结论写反了，且它唯一的真人扫码项一直空着，所以这个错判活到现在。
  - 修法：`handlers.mjs` 新增 `pickWeixinScanContent`（优先落地页，`data:`/图片扩展名不采信，否则回退码 ID）+ 启动日志打出选了哪个来源；同步更正 `handlers.mjs` / `weixin-login.ts` / T-183 三处错误注释。
  - 本机闭环（不靠手机）：`.wishful-work/notes/t563-qr-verify.mjs` —— 拉真响应 → 从 `handlers.mjs` 正则抽出**真函数** → 画码 → jsQR 解回来。结果：修复后解出 `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=…`，旧写法解出 `3f5c6839…`（复现 bug）。
  - **08:38 老大真机扫码确认：弹对了。**
  - **飞书对账（老大点名的）：没有同一个坑。** 飞书画的是 `verification_uri_complete`（跳转链，`open.feishu.cn/page/launcher?user_code=…`），而且画码在**渲染层**、不经壳，所以换壳前后行为一致。闭环（`t563-feishu-qr-verify.mjs`）：真 begin 响应 → 复刻 `buildQrUrl` → 画码 → jsQR 解回逐字相等、`user_code` 不丢、落地页 200。
    - 两条未改的观察：飞书用 `width:200, margin:1`（微信是 320/2，静区偏窄，能扫但不稳）→ 改不改由老大定；`from/tp/source` 三个参数拄自 Reasonix，保留。
  - `node --check` 过；`build-sidecar.mjs --check` 可行（666 模块 / 8178.5 KB）。**门禁未跑**，真人扫码仍待老大。

## 收尾（待填）

**门禁结果**：

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | 待跑（基线 132/132） |
| 类型检查 | 待跑 |
| `npm test -- --csharp-only` | 待跑（基线 43/46） |

**本轮实施**：待填。

**移交下一轮**：待填。

---

## 裁定流水（追加）

- 15:27 **T-573 定方向：不是「洗数据」，是「两份东西」**。老大原话：「用户数据里面的东西不用管，我们不需要做数据清洗。我的意思非常简单，给 agent 看的数据是数据，实际在终端执行的命令 也就是给用户用来渲染的」。
  - 我原来的单子写成「ANSI 清洗」（删哪些 ESC、`\r` 要不要解释），**方向就是错的**。
    错因：把「agent 收到了噪声」当成「噪声就在数据里」，于是往「多一条规则」上走 ——
    而 T-571 刚刚才把「靠猜形态」换成「靠登记」，茜回去了。
  - **真实根因**：agent 那份数据的源头天生就是**渲染流的切片**。现状已有两份视图，
    但 agent 那份额外做了一道减法（`Scaffolds.Strip`）—— 减得准不准，变成了永久追不完的问题。
  - **为什么总会漏**：`\u001B[?25h` 是 PSReadLine 画提示符时吐的（shell chrome），
    而用户程序也可能吐 ESC（真数据）。**两者在字节层长得一模一样**，差别只在「谁吐的」。
    所以靠形态永远分不开 —— 必须有来源信息。
  - 新单子只问**一件事**：A 源头分道（agent 走非交互通道）还是 B 结构化记录流。
    其余不劳烦老大。

- 15:22 **T-571 真机复验通过，并拓出一条新欠账（T-573）**。老大 15:12：「现在启动 dev 去测试，我记得你是可以给 dev 发送消息的」。
  - **怎么测的**：dev 进程与正式版隔离，没有现成的「发消息」工具。走 CDP（`127.0.0.1:9334`）对 dev 的 composer 派发真实输入事件（`focus` → `Input.insertText` → `Enter`），再读面板文本取回执。脚本落在 `.wishful-work/notes/send-to-dev.mjs` / `cdp-read.mjs`。
  - **单测漏掉的缺陷被真机拓出来了**：PSReadLine 的 inline prediction + `\r` 重绘把一条回显拆成多段，各带半截命令和一个锚点。整行等值判据落榜 → 旧逻辑只抠锚点，把半截假命令留给了模型。补 `IsEchoRemnant`（含命令原文 + 锚点后无实质内容）。
  - **中途被自己的断言救了一次**：第一版残骸判据只看行内第一个锚点，而残骸行有两个 → 断言直接挂。这个坑不是想出来的，是打出来的。
  - **一个必须先排除的误判**：看到 `\u001B[?25h` 时第一反应是「那是终端面板的渲染，模型看不到」。连问两轮，agent 明确回答来自 read 回执。**不排除就合去改一个没坏的东西**（记忆 #61 同型）。
  - **两条新发现，一条登记一条撤销**：T-573（ANSI 残留，干净的单子）；「并发两条同命令各开一个 tab」**我当成了竞态，登了 T-572，老大直接驳回：「本身并发开两个没毛病啊」**。
    教训：我把「我以为的预期」（单飞）当成了规格，但 agent 并发发两条独立命令本就该各有一个终端，
    这不是缺陷而是功能。**「与直觉不符」不等于「错」—— 登记前得先问一句这是不是本来就该这样**。单据已删，只留这条记录。
  - **最终门禁**：C# **181/181**、TS **131/131**、mojibake / 500 行全过。三条反证：成立两条，不成立一条（已如实标注）。

- 15:40 **T-571 五刀全部落盘（177 断言）**。老大 15:05：「根据开发工作流推进，本迭代处理」。
  - **内存问题被解掉了，不是被绕过**：不复制整份缓冲，只存「我们写下去的原样字符串」（登记簿，上限 256 条 ≈ 十几 KB／会话）。
    原始字节缓冲仍是一份 —— 老大「省内存更该用一份」与「显示和数据分开」两条要求同时成立（它们本来不矛盾：要分的不是缓冲，是**解读方式**）。
  - **判据换成等值比对**：整行 == 登记过的锚点串 → 删整行；整行 == 登记过的原样命令行 → 删回显行；否则只抠行内的登记串。
    用户输出里恰好出现同形串（未登记）→ 一个字不动。这一条是旧正则实现**做不到**的。
  - **反证 1 成立**：把 `Strip` 短路回「正则泛剥」→ 挂在「用户输出里的同形串不被误删」。
  - **反证 2 不成立，已如实标注**：短路 `RemoveEchoLines` 后 177 条**依旧全绿** ——
    说明「回显不算结束」那条断言与旧行边界判据重叠，在当前锚点语法（`Write-Output "锚点"`）下不是独立防线。
    没删它（它守的是行为，锚点改成裸输出时就是唯一防线），但在断言旁写清了实情 ——
    理由：一条**看起来在验证东西其实什么都没验**的断言，比没有断言更坏（T-569 同类教训）。
  - 删除了 `StripMarker` 与 `MarkerShape` 正则（无调用点残留）—— 这才是「不再剥数据」的落地。

- 08:43 **T-579 登记：时间轴详细两处调整，本迭代不做**。老大原话：「登记需求 下个迭代处理」——
  所以本单只落单据，**没有动任何代码**。两层意思先说清：
  - **②（极简档形态）根因已钉在代码上**：极简档不是「收得不够」，而是**根本没有折叠块** ——
    `render-density.ts:195` 的 `deriveProcessRenderForm()` 对 `text` 档返回 `'line'`，
    形状是「一行一条纯文本」（S-248 定的）。老大要的「折叠块 + 顶部统计 + 限高」
    要求形态回到 `'card'`，**这不是调参数，是推翻 S-248 那个决定**，所以必须走完整流程。
  - **①（选了档位后浮层自动收起）先不定案**：代码里 `RenderDensityToggle.tsx:68` 的
    `onClick` 只写 `updateSettings`，**没调 close**；Radix Popover 也只在点外部 / Esc 时关。
    但老大的「时间轴」在本项目里是**两个东西**（聊天窗渲染档位 vs 右栏 Timeline 面板），
    若他从 `ActivityPanel.tsx:27` 那个小图标进去，收起后入口只剩一个 3.5px 图标 ——
    观感确实就是「找不到入口」。**两种读法都写进单据 §1.1，下迭代第一步先复现。**
    不臆断的理由：写错病因就会去改一个没坏的东西（记忆 #61）。

- 09:00 **T-580 登记：node / pwsh 的路径要可配，且优先用本机自带**。老大原话：「现在用的 powershell 7 以及 node.js
  都是依赖我们固定的地址…希望有个配置记录地址，优先是查找本机是否存在，存在就用机器自带的」。
  - **取证后发现两者的病不在同一处**（这点决定了下一轮怎么做）：
    - **node 是真设**：`entry.rs:192` 四条顺位里**没有一条是用户指定路径**，第 4 顺位是字面量
      `node`（交给 OS 去猜）。也不探测「本机已装 node」。
    - **pwsh 已经会找本机那三处**（`pwsh_shell.rs:48`：ProgramFiles\PowerShell\7、7-preview、
      WindowsApps），问题只是**排在我们下载的那份后面**（plan §四 #5 记过这个现场）。
      所以 pwsh 那边是个**顺序问题**，node 那边是个**能力缺失**，不能当一件事做。
  - **两边共同的第三个病：没有版本门槛**。三处解析都只 `is_file()`，node v14 / pwsh 6 照样被采纳——
    这正是 T-564 §四 「版本不受控」的现场。所以探测到 ≠ 能用，判据要落在「真跑一次 `--version`」。
  - **与 T-564 的关系先说清**（不然两张单看着自相矛盾）：T-564 反对的是「**隐式**兜底」
    （交给 OS，不知道拿到谁，出事查不出）；本单要的是「**显式**选择 + 在已知位置探测并记录」。
    两者落地后形态是同一个：node 的来源永远是一个**具体路径 + 明确出处**，
    不再有「交给 OS 去猜」这一档。所以本单可作为 T-564 判据 1 的正面解法（删兜底后仍有路可走）。
  - **§六 四个问题属方向类，没自己拍**：最要紧的是「本机自带排我们下载的那份前面还是后面」——
    改动就是默认行为变化（同一台机器升级后可能换解释器），不是我能决定的。
  - 验收全部可以**在本机做**，不需要新机器（记忆 #67：不能每次都用新机器）：
    把 `nodePath` 指向不存在 / 版本过低的路径，看界面有没有**明说**而不是静默换别的。

- 09:2x **T-581 实施：需求总览改成算出来的**。老大原话：「需要有个文件夹去单独登记 以及有个总览文档…
  现在我感觉都分散在各个地方，没有一个统一的地方」。
  - **没手写总览**：手写表三天就与事实脱节，而它一旦脱节就从「入口」变成「误导」。
    改 `scripts/requirements-index.mjs` 扫全部 447 份单的状态行 → `npm run docs:index` 生成 `docs/REQUIREMENTS.md`，
    `--check` 只比对不写盘（挂得进 `ci:checks`）。
  - **第一版是错的，改了一次；第二版也是错的，又改了一次**：
    -
    第一版把未完成项平铺，得到 **106 条「需人工确认」**，大半是已收口迭代的历史单 —— 没人会看第二眼。
    - 第二版按「该轮 `plan.md` 有没有写已收口」筛待办 —— **这一刀切错了**：t3-iter-11 一收口，
      它里没做完的 T-496 / T-510 就整批被归进「历史」藏了起来。而那正是最不能淡出视线的移交欠账。
    - 定稿：**待办看的是「单据自己是否还欠着」，不是它所在迭代收没收口**。迭代收口只用来决定
      「状态写不清的单子该不该占视线」（已收口的当大体已完成）。
  - **老大 09:15 又砍一刀（方向修正）**：「不需要每个清单的，需要的是还没结束的，以及需求总数」。
    所以历史单据**一句不列**，第四节只给数（284 已结 + 89 写不清）；待办那节全仓扫。
  - **加了一条硬校验：计数不自洽就报错**。中途出现过「总数 447，但分类加起来对不上」的中间态 ——
    漏一类，数字叠在一起看不出错。现在是 `已结 + 待验收 + 未开工 + 需确认 + 已收口的写不清 == 总数`，
    不平就 `throw`。**一张数字对不上的总览比没有总览更坏**：它会让人以为已经摸清了家底。
  - **拓出两份源数据错**：t3-iter-7 的 plan.md 写「🔧 进行中」、t3-iter-11 写「🧾 收尾中」，
    而 `PROGRESS.md` 两处都记着已收尾（分别出包 2.0.2 / 2.0.7 并打过 tag）。已就地订正并注明依据。
    这类账不准不会报错，只会静静把一整轮的单子当成「进行中」或反过来 —— 正是总览该拓出来的东西。
  - **归类序是先「欠」后「完」**：`待…` ⇒ 待验收，`已登记/📋/⏸` ⇒ 未开工，最后才 `✅` ⇒ 已完成。
    一份「✅ 已实施…待真机验收」的单子事实上还挂着一件事，归成完成就等于把欠账从总览里抹掉。
    认不出的**不猜**，原文状态照列进「需人工确认」。
  - **独立登记区建了但没搬旧单**：旧单的路径是历史事实（提交号、changelog、plan.md 都在引用），
    搬家打断引用链、收益只是「看着整齐」。整理目录不是本单目的。
  - **踩到 T-244 那个老坑**：`scripts/*` 是白名单，新脚本不补一行就进不了仓库 ——
    `check:script-tracking` 当场拦住（它拦住我的那种方式，就是它存在的理由）。
  - 验收：447 份全入表；连跑两次 `--check` 均「已是最新」；未结清单不再出现已收口迭代的历史单。

- 15:01 **T-571 登记：终端输出不再事后剥锚点**。老大原话：「不要剥数据。这个怎么加规则都是错的，总会有新情况，最好就是显示和实际数据分开」。
  否决了「再加一条规则」的路线 —— 依据是 TS `stripSentinel` 那 50 行正则已经背了 T-340 / T-346 / T-365 三次翻车，C# 这轮又添两条（T-570 第五节漏剥、缺陷 3 误判），每一条都是「事后猜形态」的必然后果。
  方向改为**写入时登记**（自己写的字节自己认）而非事后正则；分层为 raw（给渲染层） / clean（给模型）。
  风险高，按五刀走，1-2 刀纯新增不动行为。待老大确认内存与刀序。

- 15:00 **T-570 缺陷 3 与锚点漏剥已施工**（170 断言）。关键教训：第一版断言即使代码是坏的也会绿 —— 初次开 pty 时 PSReadLine 没接管 stdin，压根不产生回显，碰不到病灶。
  改成「快命令预热 + 同一条慢命令两次」后才命中，并用**反证**（临时改回旧逻辑）确认两条断言各自会挂。记入记忆 #64。

- 14:46 **dev 与正式版都是 agent 自己的工具**。老大：「不要去看什么正式版了，正式版就是你自己……至于 dev 麻烦你需要的时候自己就停掉，不要问」。
  之前把「查进程 → 报告 → 等许可」当流程是错的，记入记忆 #63。
