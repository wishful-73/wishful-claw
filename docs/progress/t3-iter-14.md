# t3-iter-14：把「换一台机器才露」的那一整串清掉

- 状态：**✅ 已收尾**（2026-12-01 开，2026-12-02 收尾）
- 版本：`2.0.12`
- Tag: `work-clean-machine-20261202`
- Commit: 合并 `--no-ff`，见 tag
- 分支：**`dev/t3-iter-14`**（从 `main` 的 `4748875` 切出 = t3-iter-13 收尾 merge；已合并，可删）
- Plan: [`docs/plans/t3-iter-14/plan.md`](../plans/t3-iter-14/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-14/changelog.md)
- 需求编号：**T-544 起**（T-544 ~ T-559，共 16 条：实施 15 条、补单移交 2 条重叠计入）
- 迭代定位：**老大在另一台机器上装完就用不了的那一摞，全部先在本机复现、再修。**

## 为什么开这个迭代

上一个迭代（t3-iter-13）收尾交出来的是「本机全绿」，但老大拿包去别的机器一装，连续撞出三条：
选了的 pwsh 不生效、市场起来了却用不了、开始菜单找不到快捷方式。三条的共同形状是
**「我们自己的机器上有一条隐形的腿撑着，换一台就站不住」**。

开轮时的判断是「先 bug 后新功能」—— 这个迭代没有新功能，也没有方向类讨论，
全部是现场撞到的东西。到收尾时盘点：16 条里 13 条属于同一个母题。

## 本迭代单据（十六条）

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-544](../plans/t3-iter-14/requirements/T-544.md) | 设置里选了 pwsh 7，Agent 用的是 7、常驻终端却还是 5.1 | 🔧 三刀 + 补刀 A/B/C 已落，待真机复验 |
| [T-545](../plans/t3-iter-14/requirements/T-545.md) | 干净机器装上市场后「插件市场已停止运行」+ 侧栏还是内置入口 | ✅ 四刀已落，本机 L2 实测通过，待真机 |
| [T-546](../plans/t3-iter-14/requirements/T-546.md) | 干净机器装出来的 dsh 平台包是 `0.1.7-rc.2`（semver prerelease 规则，不是装错） | ⏸ 移交下一轮（已定性，修法待定） |
| [T-547](../plans/t3-iter-14/requirements/T-547.md) | `installer.nsi` 里 51 条 `File /a`、54 行写死 `D:\claw\…` | ⏸ 移交下一轮（P0，收尾补建单据） |
| [T-548](../plans/t3-iter-14/requirements/T-548.md) | 移除左侧面板「扩展」分组下的「绘图」 | 🔧 三刀已落，待人眼验收 |
| [T-549](../plans/t3-iter-14/requirements/T-549.md) | 全局快捷键首次唤出要按几次、且慢（3 秒级） | ✅ 已落，L2 实测 |
| [T-550](../plans/t3-iter-14/requirements/T-550.md) | 「安装 Node」点下去后进度一闪又跳回「安装」 | ✅ 已落，待真机 |
| [T-551](../plans/t3-iter-14/requirements/T-551.md) | 市场安装完成却一直「正在加载插件目录」 | ✅ 已落（真凶并入 T-555），待真机 |
| [T-552](../plans/t3-iter-14/requirements/T-552.md) | 插件出口 4xx 成片落盘（日志刷屏） | ✅ 已落，待真机 |
| [T-553](../plans/t3-iter-14/requirements/T-553.md) | 「干净机器」无法在本机复现：每验一次消耗一台真机 | ✅ 已落地：探针 `scripts/probe-clean.mjs` 收尾入库 |
| [T-554](../plans/t3-iter-14/requirements/T-554.md) | 运行时就位报 `os error 5`（拒绝访问），不知道卡在哪个文件 | ✅ 已落，待真机 |
| [T-555](../plans/t3-iter-14/requirements/T-555.md) | 市场一直「加载中」的真凶：npm 跑 postinstall 时 PATH 里没有 node | ✅ 已落，待真机 |
| [T-556](../plans/t3-iter-14/requirements/T-556.md) | 日志时间戳是 UTC，看着出戏 | ✅ 已落，待真机 |
| [T-557](../plans/t3-iter-14/requirements/T-557.md) | 「仅错误」等级下 INFO 照样成片写盘 | ✅ 已落（判据抽成 `log/classify.rs`），待真机 |
| [T-558](../plans/t3-iter-14/requirements/T-558.md) | 运行时下载能静默挂半小时（`chunk()` 不计时） | ✅ 已落（30 秒无新字节判停滞、可续传），单测覆盖 |
| [T-559](../plans/t3-iter-14/requirements/T-559.md) | 市场首开「加载中」4 分半：远端目录单次 267.1 秒 | 🔧 刀 A 已落（安装页三处文案），待 `--fresh` 走一遍 |

## 交付要点

- **「选了就得生效」不再靠两处各自推**：设置页把 `pwshRuntime.exe` 的**绝对路径**直接写进
  `defaultShell`，终端建标签优先读这个值，Rust 侧额外认 `%ProgramFiles%\PowerShell\7`——
  三处同一个值，不再「验证一套、使用另一套」。
- **PATH 不再被当成可信输入**：npm 子进程的 PATH 前置「已选定的解释器目录」，
  而不是去系统 PATH 里碰运气（`koffi` 装不上 → `cordis` 缺失 → 市场空转的根链）。
- **日志有了统一判据**：四条写盘通道（壳 / IPC / worker / 插件出口）全部走 `log_at` +
  `log/classify.rs`，4xx 不再算 ERROR，完成态文案走白名单；时间戳改本地时。
- **下载层能判「死了没有」**：从「整请求 1800 秒上限」改成「30 秒没新字节 = 停滞」，
  半死连接不再静默挂半小时，`.part` 保留可续传。
- **验证方式换了**：`scripts/probe-clean.mjs`（`--fresh` / `--status` / `--stop` / `--keep-dir`）
  让「干净机器」变成一条本机命令，不再消耗真机。

## 门禁

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **132/132** exit 0（105.5 s，含 `test:rust` 24.5 s） |
| 版本守卫 | 六处一致 **2.0.12**（含 `Cargo.lock`、前端产物、NSIS 模板 `VERSION`） |
| 出包 | `release/WishfulWork-2.0.12-x64-setup.exe` **15.83 MB**（cargo release 4 m 50 s） |
| 壳产物 | `wishful-work.exe` 15.08 MB / `worker/` 21.06 MB / `sidecar/` 10.60 MB / `es/` 0.25 MB |
| 已知红 | `npm test -- --csharp-only` **43/46**：`Goal` / `RequestBuildAllocation` / `ShellSelfGuard` 三条既有欠账，**不进 `ci:checks`** |

## 移交下一轮

- **真机待验 12 条**（判据都写在各自单据的「验收判据」一节）：T-544 / T-545 / T-548 / T-550 /
  T-551 / T-552 / T-554 / T-555 / T-556 / T-557 / T-558 / T-559。
- **未动手 2 条**：**T-547**（P0，出包链硬编码绝对路径）、**T-546**（prerelease 语义，涉「跟不跟上游」）。
- **技术欠账**：3 条 C# 回归红；`ImageVisionMemory.cs` 的反射式 `JsonSerializer`（AOT 隐患）；
  `clean::target` 在 cargo 残留时偶被跳过。
- **方向类未探讨**：T-539（终端 PTY 迁 C#）、T-540（Octopus 模块盘点，无 LICENSE 只能读思路）。
