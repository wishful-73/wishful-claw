# t3-iter-5：实测驱动迭代

- 状态：**✅ 已收尾**（2026-11-12 开 → 2026-11-12 收，当日开当日收）
- 版本：**v1.0.7**
- 分支：**`dev/t3-iter-5`**（从 `main` 的 `db30dc3` 切出，收尾后删除）
- Plan: [`docs/plans/t3-iter-5/plan.md`](../plans/t3-iter-5/plan.md)
- 变更日志：[`changelog.md`](../plans/t3-iter-5/changelog.md)
- 需求编号：**T-297 起**（T-286~292 空号不回收，沿用 t3-iter-4 约定）
- 迭代定位：**不排刀序，问题从实测里生长。**

## 为什么这个迭代只有三天

它是「不排刀序」的第一枪：开张预料的问题一个没来，实际长出来的是两条——**三方授权被主仓合规下架、本仓要还原**，以及一条 dsh 插件体系的可行性判定。后者当天就把实验跑通了（T-248 §八），但**没时间施工**，故整体结转下个迭代。

## 本迭代做完的

| 编号 | 一句话 | 结果 |
|---|---|---|
| **T-298** | 私有仓还原「授权 AI 服务商」全链（12 文件 + 4 层注册/判定/投影/可用性），菜单改名「三方授权」 | ✅ 完成，判据全过 |

T-298 的分量在这里：主仓 `wishful-claw` 公开分发，下架 OAuth 类服务商是合规决定；本仓私有自用，那条约束不成立。
历史上跟着主仓同步的「公开面收敛」属于**过度同步**——把分发成本转嫁成了自用功能缺失。还原涉及五层，缺一层都救不回来，
其中投影层（`protocolFieldsOf` 的 `oauthConfig`）比文件删除更早，只回滚到删除点也救不回来。

## 顺带收口的文档与仓库卫生

| 项 | 做了什么 |
|---|---|
| 发布口径 | `AGENTS.md`「迭代收尾与发布（本仓）」重写：不往官网 / GitHub Release 发，产物只出 `release/`；主仓 SOP 的 4.2 / 4.3 / 4.4 明确不执行 |
| 版本号清单 | 补全为 4 处，补上此前遗漏的 `src/tauri/Cargo.toml` 与 `tauri.conf.json` |
| 官网残留 | 删 `website/`(63) `server/`(11) `deploy/`(5) + 两个只服务它们的测试 + 两个 npm script |
| 日志路径 | `AGENTS.md` 的 `~/.wishful-claw*` 订正为 `.wishful-work*`（真源 `data_dir.rs:33-34`），并加「别和主仓混」警示 |
| 探针欠账 | `settings-tab-sweep.mjs` 的硬编码 tab 清单补上「三方授权」，踩坑写进文件头 |

## 结转下个迭代（t3-iter-6）

| 编号 | 一句话 | 卡在哪 |
|---|---|---|
| [T-248](../t3-iter-3/requirements/T-248.md) | dsh 插件接入（Cordis ABI shim） | **判定实验已过，A 层 + B 层都可行**，等裁定「先接哪批插件」——可开工 |
| [T-297](../t3-iter-5/requirements/T-297.md) | 工具插件运行时体系（含 dsh 插件市场） | 方案四轮纠偏已定，**待四个裁定点**——紧接 T-248 |
| [T-299](../t3-iter-5/requirements/T-299.md) | `SshListConnections` 字段错位（`auth_type` → `authType`，摘要丢 4 字段） | 登记待裁定，代码已核对，两处待拍板 |
| [T-284](../t3-iter-3/requirements/T-284.md) | 执行中弹 cmd 黑窗 | 代码已改、实验已证，**缺装机确认** |
| [T-271](../t3-iter-3/requirements/T-271.md) | 跨进程回来后首次 Ctrl+V 无反应 | 卡手测，拿不到三条测量数据不动代码 |
| [T-265](../t3-iter-3/requirements/T-265.md) | 浏览器回执 6 项 | 已修待复核 |

**已关闭、不再捡起**：[T-279](../t3-iter-3/requirements/T-279.md) §7.5 `add_child` 无超时 —— 判「不做」（架构级），翻案条件写在原单。

## 相关提交

| 提交 | 内容 |
|---|---|
| `453589b` | 开 t3-iter-5：main 快进到 `db30dc3`，清掉三个旧 dev 分支 |
| `46c2d4c` | 订正远程状态：不是没权限，是 git 不走系统代理 |
| `3950d1b` | AGENTS.md 补「推送与远程」：把 281 提交没推上去的教训固化 |
| `e1c33d4` | 订正推送口径：默认直连，代理只临时带，不写全局配置 |
| `3352dc4` | 记录代理已关的现状 |
| `e50ad9c` | **T-298** 私有仓还原「授权 AI 服务商」全链 |
| `85d3b00` | **T-298** 菜单名「授权 AI 服务商」→「三方授权」 |
| `daec846` | 发布口径收归本仓：不往官网 / GitHub Release 发 |
| `d2552dd` | 收尾刀：T-298 验证 + 删官网残留 + 日志路径订正 + 探针补 tab + 版本 1.0.7 |
| `885f798` | `merge --no-ff` 合并进 `main`；tag `work-auth-restore-20261112` |

> ⚠️ **推送未完成**（2026-11-12 12:4x）：直连 `Connection was reset`，代理 `127.0.0.1:7897` 未监听。
> `main` 与 tag 都已在本地，网络恢复后执行：
> `git push origin main` + `git push origin work-auth-restore-20261112`。

## 门禁

`npm run ci:checks` **82/82** 通过（typecheck 三配置 + TS 侧全部套件）；`check:mojibake` / `check:file-size` 无新增违规。
