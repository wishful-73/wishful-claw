# 文档地图

> 一份文档只讲一件事。找不到东西先看这张表。
> 最后整理：**2026-11-12**（t3-iter-3 收口时）。

## 一、按「我想知道什么」查

| 想知道 | 看 |
|---|---|
| 项目现在到哪一步 | [PROGRESS.md](./PROGRESS.md) —— 跨迭代进度总账 |
| 当前迭代做什么、做到哪 | [plans/t3-iter-5/plan.md](./plans/t3-iter-5/plan.md)（🔧 进行中，实测驱动、不排刀序） |
| 上个迭代干了什么 | [plans/t3-iter-3/plan.md](./plans/t3-iter-3/plan.md)（✅ 已收口，T-174 ~ T-285 共 112 条） |
| 某条需求为什么这么做 | `plans/t3-iter-<N>/requirements/T-<NNN>.md` |
| 某天改了什么、怎么验的 | `plans/t3-iter-<N>/changelog.md` |
| 代码怎么组织的 | [project-structure.md](./project-structure.md) |
| 怎么开发、跑测试、跑门禁 | [dev-workflow.md](./dev-workflow.md) |
| 怎么出安装包 | [tauri-build-guide.md](./tauri-build-guide.md) |
| 迭代 / 分支 / 需求怎么编号 | [iteration-naming.md](./iteration-naming.md) |
| 数据库、文件、缓存存在哪 | [data-storage.md](./data-storage.md) |
| UI 规范、控件约定 | [design-system.md](./design-system.md) |
| 怎么写 persona / system prompt | [prompt-authoring.md](./prompt-authoring.md) |
| 某能力在别的平台上还差什么 | [platform-ledger/overview.md](./platform-ledger/overview.md) —— 平台能力台账 |
| 哪些必须真人过目、看到什么算过 | [manual-verification.md](./manual-verification.md) —— 真人验证清单 |

## 二、活文档 vs 一次性快照

### 活文档（跟代码走，会一直更新）

| 文档 | 内容 |
|---|---|
| `PROGRESS.md` | 跨迭代总账：每个迭代干了什么、当前门禁基线 |
| `plans/t3-iter-<N>/plan.md` | 迭代计划 + 刀序 + 收口判据 + 结论 |
| `plans/t3-iter-<N>/changelog.md` | 提交级流水（每次改动一行） |
| `plans/t3-iter-<N>/requirements/T-<NNN>.md` | 单条需求：起因、做法、验证、结论 |
| `dev-workflow.md` | 开发流程、门禁、脚本用法 |
| `iteration-naming.md` | 命名与同步主仓的硬规则 |
| `project-structure.md` | 目录职责 |
| `design-system.md` / `data-storage.md` / `prompt-authoring.md` | 专题约定 |
| `tauri-build-guide.md` | 打包步骤与踩坑 |
| `platform-ledger/` | 平台能力台账：总览 + 一条能力一份明细 + 豁免表（体系说明见其 README） |
| `manual-verification.md` | 真人验证清单：按平台分节、一条一行勾选框，自动化闸拓不到的判据全在这 |

### 一次性快照（⚠️ 写死在某一天的实测，**别当现状**）

下面是历史分析报告。数字全部产生于写作当天，后续迭代**已经多次推翻其中结论**；
每份文件头都有「一次性快照，勿当现状」的横幅。

| 文档 | 写作日 | 现在还有用的部分 |
|---|---|---|
| `tauri-shell-and-memory-analysis.md` | 2026-11-04 | 内存排查的**方法论**（判据、量具设计），数字全过期 |
| `tauri-memory-report.md` | 2026-11-04 | 同上；LOH / GC 的实测证据链 |
| `tauri-ipc-coverage.md` | 2026-11-07 | 覆盖率**量具**的用法，缺口数全过期 |
| `tauri-silent-failures.md` | 2026-11-07 | 「静默失败」这个分类的定义 |
| `tauri-usability-acceptance.md` | 2026-11-09 | 验收探针清单（`scripts/probes/`）的用途说明 |
| `tauri-parity-audit.md` | 2026-11-09 | 功能对等审查（T-173）；§9.5 关于 SSH 的判断已被就地订正 |
| `project-full-audit-2026-11-09.md` | 2026-11-09 | 全量审查，代码级 + 真机 + 静态三方交叉 |
| `project-analysis-2026-11-09.md` | 2026-11-09 | ⚠️ 部分结论已被 11-10 版推翻 |
| `project-analysis-2026-11-10.md` | 2026-11-10 | 主仓对账方法与「注册 ≠ 在用」的判据 |
| `project-analysis-2026-11-11.md` | 2026-11-11 | 壳进程静默消失的取证链设计 |
| `browser-tool-investigation-2026-11-11.md` | 2026-11-11 | 内置浏览器超时（T-256）的定位过程 |

## 三、目录布局

```
docs/
├─ README.md            ← 你在这，唯一入口
├─ PROGRESS.md          跨迭代进度总账
├─ plans/
│  └─ t3-iter-<N>/
│     ├─ plan.md          迭代计划与结论
│     ├─ changelog.md     提交级流水
│     ├─ raw-requirements.md  开迭代时的原始需求池
│     └─ requirements/T-<NNN>.md
├─ progress/            每迭代一页摘要（薄，见 §四）
├─ archive/             主仓历史文档（780 文件，**只读**，别往里加东西）
├─ logos/               UI 用图
└─ *.md                 专题文档（见 §一）
```

## 四、三处都记进度，分工是死的

| 位置 | 粒度 | 谁维护 |
|---|---|---|
| `plans/t3-iter-<N>/changelog.md` | **最细**：每次提交 / 每个发现一行，带时间 | 干活时随手加 |
| `plans/t3-iter-<N>/plan.md` | **迭代级**：刀序、判据、结论、移交项 | 开迭代 / 收口时写 |
| `progress/t3-iter-<N>.md` → `PROGRESS.md` | **跨迭代**：一迭代一页摘要 + 总账表 | 收口时更新 |

写新东西时按这个分层选位置，别在三处都写一遍。

## 五、三条硬规矩

1. **过期的结论不删**：就地打叉 / 加横幅 / 写「已过期」，保留历史。删了下次还得重新踩。
2. **新文档一律进 `plans/t3-iter-<N>/`**：`docs` 顶层只放跨迭代的专题文档，不许再往顶层扔分析报告。
3. **`archive/` 只读**：那是主仓历史，本仓不再往里加。
