# 归档区

> 本目录存放**不再参与当前工作、但需要保留可查**的文档。
> 归档 = 「不再维护，但仍是历史事实」。与删除的区别：**归档的东西不许再改**，
> 只允许追加「后记」说明结论已被推翻。

## 一、三个子区

| 子区 | 内容 | 文件数 | 判据 |
|---|---|---:|---|
| [`main-repo/`](main-repo/) | 从主仓 `wishful-claw` 带过来的 v1 / v2 / v3 全部迭代文档、上层设计文档 | 768 | 内容里 **electron 出现、tauri 为 0** ⇒ 随换壳失效 |
| [`snapshots/`](snapshots/) | 带日期戳的项目分析与状态快照 | 6 | 日期戳文件，**描述某个时刻的状态**，随时间失真 |
| [`tauri-analysis/`](tauri-analysis/) | Tauri 换壳早期的专题分析 | 5 | 结论已被后续实测推翻或收敛，仅作追溯 |

## 二、`main-repo/` 里都有什么

```
main-repo/
├── plans/          主仓 iter-* / iter-v2-* / iter-v3-* / plan_* 全部迭代计划
├── progress/       主仓 v2-iter-* / v3-iter-* 迭代进度
├── iterations/     v1 / v2 早期迭代正文
├── reviews/        13 份代码审查报告
└── *.md            主仓上层文档（development / build-guide / project-* 等）
```

**为什么整目录搬而不是删**：主仓仍在推进 `v3-iter-*`。这些文档是「主仓做过什么」的
唯一记录 —— 本仓要做同步评估（见 `docs/archive/main-repo/upstream-*.md`）时得靠它对照。
删了就变成「凭记忆同步」。

**为什么 `plans/` 里还留着 `t3-iter-1`**：那是本仓自己的迭代，没归档。
本仓的 `docs/plans/` 现在只有 `t3-iter-1` 和 `t3-iter-3` 两个目录。

## 三、`snapshots/` 的读法

文件名带日期，**正文一律保留写作当时的原样**，包括当时的数据目录名
（`.wishful-claw-tauri` / `.wishful-claw-tauri-dev`，2026-11-08 已改名
`.wishful-work` / `.wishful-work-dev`）、当时的进程名、当时的 IPC 分母。

**这些差异是刻意的，不是错漏。** 改正文等于伪造历史。要读「当时的结论还成不成立」，
看每份文件头部的「后记」段。

| 文件 | 写作时间 | 现在的状态 |
|---|---|---|
| [project-analysis-2026-11-05.md](snapshots/project-analysis-2026-11-05.md) | 11-05 | 内存真凶定位到 Worker 的过程记录 |
| [project-baseline-2026-11-06.md](snapshots/project-baseline-2026-11-06.md) | 11-06 | 双壳并存期基线；现在 Electron 已从本仓移除 |
| [project-overview-2026-11-07.md](snapshots/project-overview-2026-11-07.md) | 11-07 | 数据目录改名前的快照 |
| [project-analysis-2026-11-08.md](snapshots/project-analysis-2026-11-08.md) | 11-08 | 同上，正文含旧目录名 |
| [project-overview-2026-11-08.md](snapshots/project-overview-2026-11-08.md) | 11-08 | 同上 |
| [tauri-shell-full-audit-2026-11-09.md](snapshots/tauri-shell-full-audit-2026-11-09.md) | 11-09 | 全量功能审查；**§6.1 结论已被推翻**，见文末后记 |

## 四、`tauri-analysis/` 的读法

| 文件 | 现在的替代者 |
|---|---|
| [tauri-memory-verification.md](tauri-analysis/tauri-memory-verification.md) | [docs/tauri-memory-report.md](../tauri-memory-report.md)（活文档，持续更新） |
| [tauri-missing-channels.md](tauri-analysis/tauri-missing-channels.md) | [docs/tauri-ipc-coverage.md](../tauri-ipc-coverage.md)（分母已修正 338 → 403 → 365） |
| [tauri-shell-gap-analysis.md](tauri-analysis/tauri-shell-gap-analysis.md) | [docs/tauri-parity-audit.md](../tauri-parity-audit.md) |
| [tauri-dead-code.md](tauri-analysis/tauri-dead-code.md) | 量具仍在：`scripts/probes/dead-code-scan.mjs` |
| [tauri-false-gaps.md](tauri-analysis/tauri-false-gaps.md) | 结论已并入 `docs/tauri-ipc-coverage.md` |

**共同点：数字全部过时。** 它们记录了「当时怎么判断的」，不是「现在是什么状态」。
判当前状态一律看 `docs/` 顶层那几份活文档。

## 五、什么该进这里，什么不该

**该进**：
- 描述某个时刻状态的快照（带日期戳）
- 随技术栈变更失效的设计（Electron 时代的构建、目录、进程说明）
- 结论已被推翻、但推翻过程本身有价值

**不该进**：
- 仍在被代码注释 / 脚本引用为**判据来源**的文档 —— 引用会跨目录，容易断
  （例：`scripts/probes/mem-gc-truth.mjs` 的判据指向 `docs/tauri-memory-report.md`）
- 与壳无关的通用约定（`data-storage.md` / `design-system.md` / `prompt-authoring.md`
  三份**故意留在顶层**，它们讲的是数据格式、设计 token、提示词写法，换壳不影响）

## 六、搬进来时做了什么

2026-11-09 一次批量归档，**145 个顶层条目**（目录整体搬，实际落地 **780 个文件**，其中 md **774** 份）。搬迁时同步做了两件事，所以现在不存在死链：

1. **markdown 相对链接重写** 655 条 / 69 文件 —— 目标移动了要按新位置重算相对路径；
2. **正文里的字面路径重写** 443 处 / 295 文件 —— 包括 `.rs` / `.cs` / `.ts` 注释里的
   `docs/plans/iter-v3-4/...` 这类引用。

验证：`node scripts/probes/check-doc-links.mjs` 检查 865 条相对链接，
断开 23 条**全部是搬迁之前就有的老问题**（`iter-v2-36` 里指向 `iter-v2-34` 的死链、
以及 `[通道]` 这类正则误报），迁移本身零新增死链。

**注意**：那 23 条老死链现在也躺在归档区里。**不要修** —— 归档区不维护。

### 6.1 一处搬错后又搬回来的（记录判错过程）

`project-structure.md` 一度被批量脚本归进 `main-repo/`，**这是错的**：

- 它是 `AGENTS.md` 第 27 行「目录地图」的活链接，不是历史文档；
- 它的 7 层架构部分**完全准确**，只有「顶层」一节是 Electron 时代写的。

归档的机械判据是「出现 electron 且 tauri 为 0」，那条判据对**整篇讲 Electron** 的文档成立，
但对**只有一节过时、其余仍是权威**的文档不成立。已移回 `docs/` 顶层，并把过时的顶层结构
改成本仓真实结构（`src/tauri` / `src/sidecar` / `src/host`，明确写出「本仓没有 `src/main/`
和 `src/preload/`」）。

**教训**：批量归档前要按「这份文档还有几个活链接指向它」排一遍，不能只看关键词计数。
