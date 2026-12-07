# t3-iter-18 · 变更流水

> 一轮一迭代：公共池里真坏的 4 条 bug（T-588 / T-591 / T-594 / T-595），新需求一条不塞。
> 入口见 [plan.md](./plan.md)。

## 2026-12-07 11:2x 开轮

- 从 `main` @ `73fc489`（v2.0.15）拆出 `dev/t3-iter-18`；t3-iter-17 已收尾并打 tag `v2.0.15`。
- 公共池 10 条分堆：bug 4 条全收（T-588 / T-591 / T-594 / T-595），新需求 5 条留池，T-575 留池（欠现场）。
- 单据搬运：`git mv docs/requirements/T-58{8}.md …` → `docs/plans/t3-iter-18/requirements/`，编号不变。
- **T-588 重定性**：原判「新需求（缺一句说明）」→ **bug**。依据老大 2026-12-04 原话
  「加个日志写入等级而已 这么难么？你没有全面筛查」——要的是等级真的生效；
  代码核对 `src/tauri/src/log/level.rs:150-158` 仍是 dev 硬钉 `debug`。
- 历史复核（`AGENTS.md`「迭代开工」三步走）落表见 plan.md §2.0：4 条均无同款已修单，不是炒冷饭。

## 2026-12-07 11:21 修订：T-588 撤销

- 老大原话：「T-588 本身 dev 下就是固定的 撤销」。
- **我错了**：dev 构建把日志等级钉死 `debug` 是设计意图（`log/level.rs:150-158` 的
  `debug_assertions` 分支 + `tests.rs:322` 的断言都指向这个设计），我却把它重定性成 bug 塞进本轮。
  同 T-572 的教训：**「与直觉不符」≠「是缺陷」，先确认设计意图再定性质**。
- 处置：单据标 `❌ 撤销（设计如此）`，留在本迭代目录、收口时过账；plan.md 的刀序由 4 刀改为 3 刀
  （T-591 / T-595 / T-594），本轮不再有日志相关的活。

## 2026-12-07 14:00–15:20 试跑中长出来的四条（都是渠道/运行时）

- **T-600 渠道事件推不到界面**：`startBridge.emitEvent` 把函数当成返回值用（少一对括号），
  event 永远没发出去；同一个坑底还埋着「sidecar 把 `console.info` 写 stdout、把帧流污染成 EPIPE、自己重启」。
  两处一起改：`emitEvent(...)` 真调、`console.info/warn/debug/trace` 全部改道 stderr。
- **T-601 启动不自动拉起渠道**：`autoStartChannels()` 有实现、全仓没有调用点（老 Electron 主进程专用路径没人接），
  sidecar 启动后补一次自启。老大的验收原话：「这次飞书可以了」。
- **T-602 渠道收缩到微信 / QQ / 飞书**：五个渠道描述符、provider 目录、工厂分支一起删；
  **坑在于「描述符」与「已播种实例」是两处** —— 老机器数据目录里已播种的实例不会因为删代码而消失，
  所以 `plugin:list` 加了迁移剔孤儿。
- **T-603 渠道审批「回了同意也没用」**（本轮最难的一条）：两层，① 回执被同会话 run 的串行队列堵死 ——
  「同意」不是新指令却被排进队列，而解锁条件正是它要等的那个 run，自己等自己；
  ② 壳对反向请求一刀切 150 s，而 worker 的人工等待上限是 300 s ⇒ 慢于 150 s 必失败且无解释。
  改法：`parseShellApprovalVerdict` 抽到 `src/shared/channel-approval.ts` 两边同源，回执不进队列直接派发；
  壳对交互类 method 单给 330 s。手机真机「申请提权 → 回同意」通过。

## 2026-12-07 15:25–15:40 T-595 被打回一次：修了通路没修读取

- 24 日那版只做了 `agent/update-permission` + 审批豁免信号，老大验：「595 不行 验收不通过，切换YOLO后 还是在弹窗」。
- 根因：`AgentLoop` 从 run 启动起就拿**局部变量 `parameters`（启动快照）**往下跑，
  `ToolCallProcessor.ExecuteAsync(turn.ToolCalls, parameters, …)` 传的就是它；外部改的 `state.Parameters` 进不来。
  ⇒ 每轮迭代开头 `parameters = state.Parameters;`。
- 另一半：worker 放行了、界面上的弹窗还挂着等人点 —— 新增 `approvePendingToolApprovals()`，
  切 YOLO 时把**还挂着的工具审批**按已批准关掉；**只认 `kind:'tool-approval'`**，删会话 / 沙箱提权 / 切档确认都不动。
- 教训（已入记忆 #78）：**凡「运行时改配置」，交付前必须回答两个问题 —— 改的是哪份数据、正在跑的链路读的是哪份。**
