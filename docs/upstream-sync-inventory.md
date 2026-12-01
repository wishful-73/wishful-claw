# 上游同步差异清单

> 这份清单回答一个问题：**下次同步，哪些东西要保住、哪些要删掉、哪些必须人工核。**
> 上一轮同步之所以翻车，是因为没有这份表，靠「先全量覆盖、再一个个捞回来」——顺序反了。
>
> 数据来源：`git ls-tree` 的 blob hash 比对，不读工作区、不受未跟踪文件干扰。
> 三个基准点：上游 2.0.7（`6a18978`）、上游 2.0.11（`8ae8642`）、本仓同步前（`0c650503`）。
> 复现脚本见文末。

## 一句话结论

本仓相对上游的差异，**只有 27 个文件是真的改过代码**。其余 2000 多个差异要么是「本仓独有」（加进来的），
要么是「本仓下架」（扔掉的），要么是「纯品牌替换」（改个名字）。**把这三类分清楚，同步就是机械活。**

## 总账

| 类别 | 数量 | 下次同步的动作 | 谁负责判断 |
|---|---|---|---|
| 完全一致 | 1912 | 直接跟上游走 | 无需判断 |
| **A. 本仓独有** | **235** | **直接还原，以本仓为准** | 脚本自动（`KEEP_PREFIXES` / `OWN_FILES`） |
| **B. 本仓下架** | **1487** | **不要带回来** | 脚本自动（`patches/*.delete.txt`） |
| **C. 本仓改动** | **267** | **逐个核** | 见 C1/C2 分类 |
| 上游新增 | 61 | 正常铺进来 | 无需判断 |

## A. 本仓独有（235 个）—— 直接还原，不用看

这些上游从来没有，同步时**不许覆盖、不许删**。已全部写进同步脚本的保护表，但下面这张表是给人看的，
方便你一眼认出「这个目录是本仓的，别让上游的东西长进来」。

| 目录 / 文件 | 数量 | 是什么 | 保护方式 |
|---|---|---|---|
| `site/website/` | 64 | 官网前端（本仓独有产品） | `KEEP_PREFIXES: site/` |
| `site/feedback/` | 16 | 反馈服务（后端 + 部署脚本） | 同上 |
| `docs/progress/` | 55 | 历史迭代进度记录 | `KEEP_PREFIXES: docs/` |
| `docs/iterations/` | 38 | 历史迭代计划 | 同上 |
| `docs/reviews/` | 15 | 代码评审记录 | 同上 |
| `docs/*.md`（单篇） | 18 | 发布流程、架构、路线图等 | 同上 |
| `experiments/avalonia-shell/` | 13 | 桌面壳实验（不参与构建） | `KEEP_PREFIXES: experiments/` |
| `scripts/`（8 个） | 8 | 同步工具、合规闸门、块表/清单生成器 | `OWN_FILES` + `KEEP_FILES` |
| `src/tauri/src/updater/`（4 rs + 2 fixture） | 7 | **自写更新链**：清单解析、差分、块表 | `OWN_FILES` + `OWN_PREFIXES` |
| `src/tauri/nsis/utils.nsh` | 1 | 安装器工具宏 | `OWN_FILES` |
| `tests/blockmap`、`tests/latest-manifest` | 2 | 块表与清单的对拍测试 | `OWN_FILES` |
| `patches/README.md` | 1 | 补丁机制说明 | `KEEP_PREFIXES: patches/` |
| `release-notes/` | 1+ | 各版本发布说明 | **⚠️ 尚未保护，见缺口 3** |

**自有代码资产就这些**：自写更新链 6 个文件、同步与发布工具 8 个脚本、2 个对拍测试、官网、反馈服务。
其余「本仓独有」都是文档与实验。

## B. 本仓下架（1487 个）—— 不要带回来

上游有、本仓刻意没有的。**同步时绝不能因为「上游有」就铺进来。**

| 目录 / 文件 | 数量 | 为什么下架 |
|---|---|---|
| `docs/archive/` | 780 | 上游历史归档，公开仓不收 |
| `docs/plans/` | 417 | 上游内部规划（含需求编号、评审记录） |
| `scripts/probes/` | 235 | 探针脚本，本仓 `.gitignore` 整目录排除 |
| `docs/platform-ledger/` | 19 | 平台台账（内部计量） |
| `docs/`（单篇 16 个） | 16 | 上游内部审计、TAURI 分析报告 |
| `docs/progress/`（8 个） | 8 | 上游私有迭代记录 |
| **`src/renderer/.../ProviderAuthPanel.tsx`** | 1 | **三方账号授权面板** |
| **`src/renderer/src/lib/auth/workbuddy-*.ts`** | 2 | **三方账号登录/签到** |
| **`src/renderer/src/stores/providers/workbuddy.ts`** | 1 | **三方账号状态** |
| **`src/tauri/src/workbuddy_checkin*.rs`** | 4 | **三方账号签到（Rust 侧）** |
| `README.product.md`、`dev-app-update.yml` 等 | 3 | 上游产品说明 / Electron 遗留配置 |

**8 个 workbuddy 文件是唯一真正「合规敏感」的下架项**，已写进 `patches/0001-public-fork-baseline.delete.txt`。
其余 1479 个都是文档与探针，靠 `.gitignore` 与 `EXCLUDE_PREFIXES` 挡。

> 注意：`docs/` 同时出现在 A 和 B —— 本仓有自己的 docs（保留），上游的 docs（排除）。
> 同步脚本用 `EXCLUDE_PREFIXES = ['docs/']` 整体跳过，所以两边互不干扰。

## C. 本仓改动（267 个）—— 必须人工核

两边都有、内容不同的。**这 267 个才是同步真正要花时间的地方。**

先按「差异的性质」拆开，只有最后一档需要人看：

| 细分 | 数量 | 性质 | 同步时怎么办 |
|---|---|---|---|
| C0. 保护表兜底 | 9 | 已被 `KEEP`/`OWN`/下架清单覆盖 | 自动 |
| C1. 纯品牌差异 | **203** | 只差 `wishful-work`↔`wishful-claw` 这类名字 | **可机械还原**（见缺口 1） |
| C2. 真改动 | **27** | 品牌之外还有逻辑 | **逐个核**，见下表 |
| C3. 已在补丁 | 26 | 合规下架相关的改造 | 自动重放 |
| C4. 身份表 | 2 | 常量值 | 自动施加 |

### C1. 纯品牌差异（203 个）

把上游内容按 `patches/0001-identity-normalize.json` 的 7 条规则替换后，**逐字等于**本仓内容。
涉及注释里的仓名、数据目录名、crate 名、显示名。**不需要人看，机械替换即可。**

### C2. 真改动（27 个）—— 逐个核，这是清单的核心

| 文件 | 差异行 | 改的是什么 | 补丁里有吗 |
|---|---|---|---|
| `src/tauri/Cargo.lock` | 327 | crate 名与依赖树（版本 + 包名） | ❌ |
| `src/tauri/src/updater/transfer.rs` | 254 | **自写更新链**：下载与校验 | ❌ |
| `scripts/check-nsis-template.mjs` | 136 | 安装器模板一致性闸门 | ❌ |
| `src/tauri/src/updater/check.rs` | 120 | **自写更新链**：读 `latest.yml` 查版本 | ❌ |
| `README.md` | 115 | 公开版说明（不含上游仓名） | ❌ |
| `scripts/build-tauri.mjs` | 115 | 打包脚本：产物名、孤儿清理、块表 | ❌ |
| `src/tauri/src/updater/tests.rs` | 107 | 更新链测试 | ❌ |
| `src/tauri/nsis/installer.nsi` | 90 | 安装器品牌、路径、版本宏 | ❌ |
| `AGENTS.md` | 44 | 协作规则口径 | ❌ |
| `src/tauri/src/updater/mod.rs` | 30 | 更新链模块装配 | ❌ |
| `scripts/check-version.mjs` | 28 | 版本号六处一致校验 | ❌ |
| `src/tauri/nsis/ui/build/compile-window-frame.cmd` | 25 | 安装器窗口边框编译 | ❌ |
| `src/tauri/src/updater/state.rs` | 13 | 更新状态机 | ❌ |
| `src/runtime/.../WishfulClawPaths.cs` | 11 | 路径常量 | ❌ |
| `src/runtime/.../WishfulClawDataDir.cs` | 11 | 数据目录 | ❌ |
| `src/tauri/tauri.conf.json` | 8 | 产品名 / 标识 / 版本 | ❌（且不在身份表） |
| `scripts/check-mojibake.mjs` | 5 | 编码闸门 | ❌ |
| `scripts/ci-checks.mjs` | 5 | 门禁编排 | ❌ |
| `.gitattributes` | 3 | 换行规则 | ❌ |
| `src/tauri/nsis/ui-strings.nsh` | 3 | 安装器文案 | ❌ |
| `src/tauri/src/shortcuts.rs` | 3 | 快捷键钩子环境变量名 | ❌ |
| `src/renderer/.../ProjectArchivePage.tsx` | 2 | 数据目录常量名 | ❌ |
| `src/renderer/.../commands-submenu.tsx` | 2 | 同上 | ❌ |
| `src/renderer/.../skills-submenu.tsx` | 2 | 同上 | ❌ |
| `src/renderer/src/lib/project-data-dir.ts` | 2 | 同上 | ❌ |
| `src/shared/project-dir.ts` | 2 | 同上 | ❌ |
| `src/tauri/src/bridge.rs` | 2 | 环境变量名 | ❌ |

**「补丁里有吗」这一列全是 ❌ —— 这就是缺口。** 下次同步这 27 个会全部退回上游原样：
安装器变回上游品牌、更新链丢掉本仓的清单格式、打包脚本把产物名改回去。

### C3. 已在补丁的 26 个（合规下架相关）

`SettingsPage.tsx`、`locales/*/settings.json`、`stores/*`、`shared/data-dir.ts`、`Cargo.toml`、
`main.rs`、`bridge/dispatch.rs` 等 —— 这些是**去掉三方授权入口**的改造，补丁里已有，重放即可。

### C4. 身份表 2 个

`src/shared/data-dir.ts`、`src/tauri/src/brand.rs` —— 由 `scripts/sync-identity.mjs` 的 10 条正则自动施加。

## 缺口（本次验证发现，已全部修掉）

| # | 缺口 | 后果 | 状态 |
|---|---|---|---|
| **1** | 同步脚本不应用 `identity-normalize.json` | 203 个纯品牌差异全靠补丁，而补丁没有它们 → 同步后满仓冒上游名字 | ✅ 已修：加一步全仓 7 条规则替换 |
| **2** | 补丁不含 27 个真改动 | 安装器、更新链、打包脚本全部退回上游原样 | ✅ 已重生成：54 KB / 26 文件 → **173 KB / 52 文件** |
| **3** | `release-notes/` 不在 `KEEP_PREFIXES` | 加 `--prune` 会删掉发布说明 | ✅ 已修 |
| **4** | `tauri.conf.json` 不在身份表 | 产品名 / 标识退回上游值 | ✅ 已修：加进 `IDENTITY` |

### 修完后踩到的第二个坑（已修）

归一排在身份表**之前**会让同步直接中断：上游 `Cargo.toml` 的 `description = "Wishful Work ..."`
被归一改成 `Wishful Claw`，身份表那条正则（认的是上游原文）就再也匹配不上。

**固定顺序：铺文件 → 身份表 → 归一 → 下架 → 补丁。** 三段都有依赖，不能换位：

1. **身份表**认上游原文，必须最先；
2. **归一**把身份表管不到的几百处品牌词改掉，必须在补丁之前；
3. **补丁**的 preimage 就是「上游 + 身份 + 归一」。

## 往返验证（补丁对不对的硬判据）

只跑一遍同步看不出补丁全不全 —— 它会「成功」，只是丢了几处改造。真正的判据是**能否逐字重建**：

```bash
# 1. 建一个干净的对照 worktree
git worktree add --detach <临时目录> HEAD
cp patches/*.json patches/*.delete.txt patches/*.patch <临时目录>/patches/

# 2. 用上游版本完整跑一遍（带补丁、不跳闸门）
cd <临时目录>
node scripts/sync-upstream.mjs --source <上游 checkout> --apply --force

# 3. 与 HEAD 对比：应该一个字都不差
git diff --cached --stat HEAD -- . ':(exclude)scripts/sync-upstream.mjs' ':(exclude)scripts/sync-identity.mjs'
```

2026-12-01 实测：差异为空。也就是说「上游 2.0.11 + 身份表 + 归一 + 下架 + 补丁」能完整重建本仓。

> 生成补丁那一轮要加 `--skip-compliance`：那轮的产物是 preimage（还没打补丁），
> 被下架入口的注释引用还在，闸门必然不过。**真实同步绝不要加这个参数。**

## 同步前自检（三条，全绿才动手）

```bash
# 1. 差异清单重算：本仓独有的有没有新增却没进保护表
node tmp/diff-inventory.mjs && node tmp/classify.mjs

# 2. 覆盖率核对：每个内容不同的文件都被补丁/身份/保护表覆盖
node tmp/verify-coverage.mjs

# 3. 归一化核对：剩下没覆盖的，是不是纯品牌差异
node tmp/verify-normalize.mjs
```

三条的输出应该是：**「无人覆盖」为 0，「必须进补丁」为 0**。
不为 0 就说明补丁过期了，先补补丁再同步 —— 否则同步一次丢一次。
补完后跑一遍上面的「往返验证」，差异为空才算完。

## 复现脚本

比对逻辑（`tmp/` 下，不入库）：

| 脚本 | 作用 |
|---|---|
| `diff-inventory.mjs` | 三基准点全量分类，输出 `tmp/out/inventory.json` |
| `classify.mjs` | 按目录聚合 + 品牌差异/真改动二分，输出 `tmp/out/classified.json` |
| `verify-coverage.mjs` | 每个差异文件是否被补丁/身份表/保护表覆盖 |
| `verify-normalize.mjs` | 未覆盖的差异里，多少是纯品牌（可机械还原） |

依赖三个快照：上游 2.0.7、上游 2.0.11、本仓同步前。用 `git worktree add --detach` 建，跑完 `git worktree remove` 清掉。
