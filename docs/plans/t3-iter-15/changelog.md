# t3-iter-15 裁定与口径流水

> 只记「做了什么决定 + 为什么」。改哪个文件不用记，版本库里有。

## 2026-12-02

- **18:10 T-562 落地：先取证（复现不出）+ 再做「失败即自愈」**。老大 17:19 登记的「第一次 Ctrl+V 没反应、要按第二次」。
  - **本机 dev 复现不出来**：CDP 真按键探针（真 Ctrl+V + 真剪贴板）四个场景全一次就进 —— 点后等 300ms、点后 0ms、连粘两次、以及失焦对照。`prevented=true` 证明走的确实是我们的 handler，不是浏览器默认插入在后面抦的。
  - **旧版探针报的「全失败」是假象**：点击坐标偏了，焦点没进 contenteditable，paste 落到 body，事件根本不经过 React 的 root 容器。探针现在必须自校验「点击后 activeElement 是 contenteditable」与「清空真清干净」，不合格就报错退出 —— 不然测出来的是探针自己。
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

## 收尾（待填）

**门禁结果**：

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | 待跑（基线 132/132） |
| 类型检查 | 待跑 |
| `npm test -- --csharp-only` | 待跑（基线 43/46） |

**本轮实施**：待填。

**移交下一轮**：待填。
