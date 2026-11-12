# t3-iter-6：插件体系落地 + 结转清算

- 状态：**🔧 进行中**（2026-11-12 开）
- 版本：`v1.0.8`（待定）
- 分支：**`dev/t3-iter-6`**（从 `main` 切出，base = t3-iter-5 收尾提交）
- Plan: [`docs/plans/t3-iter-6/plan.md`](../plans/t3-iter-6/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-6/changelog.md)
- 需求编号：**T-300 起**
- 迭代定位：**先把裁定收口，再落地代码。**

## 接手清单（单留在原目录）

| 编号 | 一句话 | 卡在哪 |
|---|---|---|
| [T-248](../plans/t3-iter-3/requirements/T-248.md) | dsh 插件接入（Cordis ABI shim） | 判定实验已过，等裁定「先接哪批插件」 |
| [T-297](../plans/t3-iter-5/requirements/T-297.md) | 工具插件运行时体系（含 dsh 插件市场） | 四个裁定点待拍板 |
| [T-299](../plans/t3-iter-5/requirements/T-299.md) | `SshListConnections` 字段错位 | 两处待拍板（改 C# 读法 / 改 sidecar 序列化） |
| [T-284](../plans/t3-iter-3/requirements/T-284.md) | 执行中弹 cmd 黑窗 | 缺装机确认 |
| [T-271](../plans/t3-iter-3/requirements/T-271.md) | 首次 Ctrl+V 无反应 | 卡手测，需三条测量数据 |
| [T-265](../plans/t3-iter-3/requirements/T-265.md) | 浏览器回执 6 项 | 已修待复核 |

## 本迭代新增需求

暂无。等实测。

## 相关提交

待补。
