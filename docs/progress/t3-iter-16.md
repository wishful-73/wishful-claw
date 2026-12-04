# t3-iter-16：bug 清零（公共池里坏的那些，一次收干净）

- 状态：**✅ 已收尾**（2026-12-04 15:07 开，2026-12-04 21:1x 收尾）
- 版本：`2.0.14`（安装包 `WishfulWork-2.0.14-x64-setup.exe`，16,770,211 B / 15.99 MiB）
- Tag：`v2.0.14`
- 分支：`dev/t3-iter-16`
- Plan: [`docs/plans/t3-iter-16/plan.md`](../plans/t3-iter-16/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-16/changelog.md)
- 需求编号：T-560 / T-564 / T-575 / T-582 / T-584（撤单：T-585 / T-586）
- 迭代定位：**不设一个大功能，主线就是「这东西现在是坏的吗」** —— 坏的当场收，能用但不够好的留池。

## 为什么开这个迭代

老大 2026-12-04 15:07 定了新的开轮口径：

> 「并不是公共池的需求都需要丢进来哈，调整一下开新迭代的描述，开了新迭代 公共池子里面属于bug这一类的
>  第一时间丢进来，处理完后，如果体量不大的情况下加入其它新需求」

以前是「从池子里挑几条」，挑的动作本身就把「哪条更要紧」押在开轮那天的顺眼程度上。改成按性质全收之后，
新需求天然排在 bug 后面，范围也不会在规划阶段被撑大。同日 15:2x 又加了一条硬规矩：
**列入当前迭代前先查历史迭代是否已登记、是否已处理**（原话：「而不是炒冷饭」）—— 这条当场撤掉了两条单。

## 本迭代单据

| 编号 | 一句话 | 结果 |
|---|---|---|
| [T-584](../plans/t3-iter-16/requirements/T-584.md) | 终端长静默被误判「命令已结束」，同一条命令被重敲两遍 | ✅ 拔掉 `commandRunning` 启发式（T-573 刀 6 的残留），纯减法；36 + 158 断言 |
| [T-564](../plans/t3-iter-16/requirements/T-564.md) | `resolve_node()` 第 4 顺位静默吃系统 PATH | ✅ 改「自己检索 → 试跑 → 报来源」，删掉字面量兜底；`test:rust` 631/631 |
| [T-582](../plans/t3-iter-16/requirements/T-582.md) | 验收不分「谁验得了」 | ✅ 待验收按 🧪 agent / 👤 老大 / ❓ 未标三档分列；5 断言 |
| [T-560](../plans/t3-iter-16/requirements/T-560.md) | 安装器首屏外面那圈灰色边框 | ✅ **第三次终于除根**：8px `COLOR_3DFACE` 对话框带 + DWM 1px 边框色两条一起抽；三页面都量过 |
| [T-575](../plans/t3-iter-16/requirements/T-575.md) | 终端会话中途 `not found` + worker 重启 | ⏸ 移交：现场可读的加固已落，**欠现场就不能判结** |
| [T-585](../plans/t3-iter-16/requirements/T-585.md) | 回执 `note` 自称「已跑完」 | ✅ 已撤（T-573 刀 6 已改，登记时没核对代码） |
| [T-586](../plans/t3-iter-16/requirements/T-586.md) | dev 日志等级不看设置页 | ✅ 已撤（与 T-557 重复，且 dev 无条件 debug 是设计；残留拆 T-588 入池） |

## 收尾时确认的两件事

1. **T-560 前两轮为什么没修掉**（T-326 / T-372）：都是「改完就待验」，**没一次拿到失活态像素证据**。
   这次先把测量方法本身修正 —— 不用 `PrintWindow`（取不到 DWM 合成层）、截图进程必须先
   `SetProcessDpiAwarenessContext(-4)`、边缘固定出现的 `#F0F0F0` 不能当背景（它就是对话框带本体）。
   然后才在**同一台机器**上修：`WM_NCACTIVATE` 两向 `return TRUE` + `ApplyBorderNone` 补设。
   结论写进 `T-560.md` §十 / §十一，判据写进常驻记忆「UI 像素类问题排查铁律」。
2. **三页（欢迎 / 进度 / 结束）怎么在真装的禁区外验**：`CheckIfAppIsRunning` 按**进程名**杀
   `wishful-work.exe`，点「立即安装」就会杀掉正在用的实例。改法是新探针
   `scripts/probes/installer-pages-probe.ps1` —— 调真 DLL 建出两个界面、四态各量四边，不装不动注册表。
   并用 A/B（把 `ApplyBorderNone` 改成 `return E_NOTIMPL` 重编）先证明**这把尺子量得出灰**。

## 门禁（收尾实测 2026-12-04 21:1x，出包之后）

| 项 | 结果 |
|---|---|
| `npm run ci:checks` | **133/133**（上一轮 132，本轮 T-582 带来的分派用例 +1） |
| `npm run test:rust` | **631/631**（1 ignored） |
| `npm run build:worker` | 0 警告 / 0 错误 |
| `npm run typecheck` | node / web / test 三道全过 |
| `WishfulTerminal 两套回归` | Tool 36 断言 / PtyRegistry 158 断言 |
| `node scripts/check-nsis-template.mjs`（在 ci:checks 内） | 51 个资源文件 / 9 个目录 / 52 条 `File`，68 符号一致 |
| `npm run build:tauri:bundle` | ✅ `WishfulWork-2.0.14-x64-setup.exe`（release 里 2.0.13 已清） |

## 收尾动作（2026-12-04 21:1x）

- 版本号同步到 `2.0.14`；**`package-lock.json` 根条目从 2.0.12 一次补到 2.0.14**（上一轮记过的坑，这次真补上了 ——
  它从 2.0.8 起就没跟上门禁，因为 `check-version.mjs` 不核根条目）。
- 出包：`release/WishfulWork-2.0.14-x64-setup.exe` **16,770,211 B**；壳 15.11 MB / worker 21.58 MB /
  sidecar 10.60 MB / es 0.25 MB。未签名，不产 `latest.json`。
- 台账回填：`platform-ledger/detail/11`（T-560 两条根因与探针）、`manual-verification/windows.md` G 段
  （T-560 改成三处判据 + 探针读法）。
- Git：`main` ← `--no-ff` 合并；tag `v2.0.14`；`dev/t3-iter-16` 删除。

## 交接下一轮

详见 [`plan.md`](../plans/t3-iter-16/plan.md) §七。三句话：

- **T-575 等现场复发**，不要无证据地「再查一遍」——账本快照（单据 §四）已经能在复发时直接定案。
- **T-579（时间轴详细）该谈了**：老大 12-03 明确「只登记需求，下个迭代处理」。
- **公共池已经没有 bug** 了（剩 T-579 / T-580 / T-587 / T-588，全是新需求/能力），
  所以 t3-iter-17 不能再拿「bug 清零」当主线，得挑一个真功能。
