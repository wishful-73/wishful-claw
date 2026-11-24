# scripts/probes —— 诊断与探针脚本

本目录收录**可复跑的诊断脚本**。它们不是产品代码的一部分，但产出的是文档里的结论，所以必须留在仓库里、路径不能变。

## 有一条硬规矩

**文档里引用的脚本路径必须指向这里，不能指向 `.wishful-claw/`。**

`.wishful-claw/` 是软件自己的工作区（相当于草稿纸），整个目录随时可能被清空重建。任何被文档引用、被需求依赖的东西放进去，就变成删不掉又靠不住的东西 —— 之前吃过这个亏：`docs/` 里有 44 处引用指向 `.wishful-claw/notes/`，清理时全都成了断链。

| 放哪 | 什么 |
|---|---|
| **`scripts/probes/`**（本目录） | 能复跑、结论被文档引用的诊断脚本、量具、探针程序 |
| `.wishful-claw/notes/` | 一次性草稿：当次会话的临时笔记、随手写的探针、探针数据目录 |

一次性探针用完就删，不要因为"以后可能有用"而搬进本目录。

## 目录内容

### CDP / 渲染层
| 脚本 | 用途 |
|---|---|
| `cdp-eval.mjs` / `.cjs` / `.ps1` | 对运行中的壳执行任意 JS 表达式，是绝大多数探针的基础 |
| `cdp-mem.mjs` | `HeapProfiler.collectGarbage` + 堆用量，GC 前后对比 |
| `cdp-probe.mjs` / `cdp-heap.mjs` / `cdp-free-test.mjs` | 通用 CDP 探针 |
| `pane-*.js` | 原生子 webview（pane）的生命周期、可见性、遮挡、卸载验证 |
| `pane-shot-collapsed.mjs` | **T-410** 重放事故：「收起右栏 → 截图」× N 轮，分类 `ok / shot-timeout / disconnect / empty`；`--restore` 是不收起的对照组 |
| `pane-shot-crash-forensics.ps1` | **T-410** 事后取证：事件日志（带退出码/故障模块）+ 窗口内壳日志 + 进程树。事故后第一件事跑它 |
| `proc-survive-watch.ps1` | **T-410** 250ms 存活看门狗，只认「从壳 pid 往下」的父链，打 GONE/APPEARED 定死亡顺序 |
| `probe-arm.js` / `probe-scrollables.js` | T-085 最小化恢复判据：打标记 + 列可滚动容器 |
| `scroll-chain.js` | **找滚动容器的正确方法**：从 `elementFromPoint(视口中心)` 往上走祖先链。别用 class 名 match `overflowY`，会误判「没有可滚动容器」 |
| `scroll-state.js` | 消息区容器状态（`clientHeight` / `scrollHeight` / `scrollTop` / `atBottom`） |
| `plant-mark.js` + `check-mark.js` | **T-085 / T-137 判据对**：打全局标记 + `scrollTop=3000`，最小化恢复后校验。`scrollTop` 必须设中间值，设底部则「重载拉到底」和「保住了」读数相同 |
| `session-switch-probe.mjs` | 会话切换的现场采样 |

### 内存
| 脚本 | 用途 |
|---|---|
| `attribute-process.mjs` | 按进程归因内存占用 |
| `gpu-attribution.mjs` | GPU 进程归因（只改操作、同进程同窗口） |
| `stress-screenshot.mjs` / `screenshot-churn-check.mjs` | 反复截图的内存行为 |
| `stress-{cycle,longrun,switch-session}.mjs` | 压力循环（`cycle` 已改为每次采样都 GC，判据只认 GC 后 —— T-116） |
| `session-gc-truth.mjs` | **切会话到底漏不漏的终审判据**：每步 GC 前后各采一次 + 进程级 private 归因 |
| `session-leak-attrib.mjs` | 切会话泄漏归因：堆 / `JSEventListeners` / DOM / Layout 四口分开看 |
| `heap-{census,breakdown,strings,snapshot-diff,split-test}.mjs` | 堆快照分析 |
| `native-{heap-profile,bucket-attribution,churn-pairing,handle-test}.mjs` | 原生内存归因 |
| `dom-{probe,churn-attribution,leak-discriminator}.mjs` | DOM 侧增长判别 |
| `trend-test.mjs` / `plateau-test.mjs` / `watermark-test.mjs` | 趋势与水位判据（判据是趋势，不是首末相减） |
| `live-vs-arena.mjs` | 工作集 vs 真实存活（`EmptyWorkingSet` 对照） |
| `post-fix-{longrun,settle}.mjs` | 修复后稳定性复验 |
| `perf-measure-probe.mjs` / `measure-*.mjs` | React `performance.measure` 累积（T-089） |
| `rss-truth.mjs` / `proc-tree.mjs` / `proc-tree.ps1` | 进程树与真实 RSS |
| `idle-soak.mjs` | **空闲挂机**会不会自己涨（区别于 `stress-*` 的加压）。按分钟级长跑，判 managed / LOH / private 三线漂移 |

### IPC / 通道
| 脚本 | 用途 |
|---|---|
| `ipc-gap-scan.mjs` | **权威覆盖口径**：壳侧已实现 vs `MESSAGEPACK_INVOKE_CHANNELS` 分母 |
| `ipc-gap-verify.mjs` | 上一行的**自检**：12 条已知答案 + 算术自洽，量具坏了先报错（已进 `npm test`） |
| `soft-fail-scan.mjs` | **假成功扫描**：报 `ok:true` 但载荷里藏着 `Unsupported method` 的通道。期望「软失败 0」，有则 exit 1（T-118） |
| `soft-fail-reverse.mjs` | 反向验证：`false` / `[]` / `null` 这类**合法的空返回值**不得被缺方法判据误伤（T-118） |
| `audit-forwarders.cjs` | 转发器审计（带 5 条自检样本，不符即非零退出） |
| `db-msgpack-route-check.mjs` | `:msgpack` 通道是否真穿到 worker |
| `ipc-{payload,bigpayload,percall,only}-test.mjs` | 载荷放大与单次调用成本 |
| `big-payload-test.mjs` / `payload-correlation-test.mjs` | 大载荷相关性 |
| `channel-runtime-probe.mjs` | **渠道读路径**：`plugin:list` / `status` / `settings-get` / `list-providers` 逐条打。只读，不改配置（T-153） |
| `channel-write-probe.mjs` | **渠道写路径**：写 → 读回比对 → 还原 → 复核。带 dev 数据目录安全闸，非 `-dev` 直接拒绝执行（T-153） |
| `sidecar-bridge-probe.mjs` | **T-150 步骤 1 验收**：验懒启动（status 不起进程）、`壳→sidecar`、`sidecar→壳→worker` 全链，再杀 sidecar 验崩溃降级与懒重启。最后一项「重启后 worker pid 不变」是「sidecar 不直连 worker」这条设计的守卫 |
| `sidecar-channel-tools.mjs` | **T-160**：14 条 `plugin:feishu:*` / `plugin:weixin:*` 是否真进了 sidecar 方法表。走壳的帧协议直问，带对照组（不存在的方法必须被拒），否则「回任何东西都算通」是假判据 |

### 功能面验证
| 脚本 | 用途 |
|---|---|
| `login-item-check.mjs` / `login-item-reconcile-check.mjs` | 登录自启（T-070），7/7 断言 + 启动自愈 |
| `skills-channel-check.mjs` | 技能通道（只读通道，不碰会改数据的四条） |
| `render-fetch-check.mjs` | 渲染抓取 —— 判据是返回 HTML 里有没有结果块，不是"没报错" |
| `locator-test.mjs` / `locator-verify.mjs` | 消息定位器 |
| `image-cache-test.mjs` / `image-scan.mjs` | 图片缓存与库内图片体积 |
| `worker-cache-test.mjs` / `probe-session-cache.mjs` | worker 会话缓存条目数 |
| `worker-method-probe.mjs` | worker 方法探测 |
| `db-tables.mjs` / `db-top-sessions.mjs` | 只读查 dev 库（`node:sqlite`）：表清单 / 消息最多的会话排名，用于挑负载测试目标 |
| `eviction-capacity.mjs` | 会话淘汰实测（T-040 / T-138）：`--report` 只读汇总，也可造负载看 `reason=idle\|capacity` |

### 构建产物
| 脚本 | 用途 |
|---|---|
| `static-closure.mjs` / `closure-detail.mjs` | 静态闭包分析（chunk 引入面） |
| `t026-guard-selftest.mjs` | 首屏 chunk 守卫自检 |
| `bisect-render.mjs` / `isolate-{css,leak}.mjs` / `layer-count-test.mjs` | 渲染层二分与隔离 |

### 代码统计
| 脚本 | 用途 |
|---|---|
| `count-rust.mjs` / `count-rust-lines.mjs` / `count-all-lines.mjs` / `count-channels.mjs` | 行数与通道计数 |
| `check-doc-ids.mjs` | 文档引用的需求编号是否真实存在 |

### 插件契约对账（座位 / 服务）

| 脚本 | 用途 |
|---|---|
| `slot-demand.mjs` | 已装（**只算显式 `enabled:true`**）插件在 `slots.register({name:'X'})` / `slots.inject('X')` 里真注册的座位，减去 `registry.ts` 已实现的（已实现名单也读源码，不手抄）。`--log` 与运行时日志对账：日志里出现的座位静态必须解析到，否则 exit 1（T-471 刃 2 / M3 口径修正） |
| `service-demands.mjs` | 插件 `inject` / `ctx.get` 要的服务，减去宿主真的 provide 的那面（四个来源全读源码：`HOST_PROVIDED_SERVICES`、各处 `.provide('X')`、vendor 三件套、`sharedDshServices()` 顶层键）。它回答「服务缺口里哪些是已装插件真要的」 |

> 这两个脚本存在的理由：上一轮用 `includes` 子串匹配 + 手抄 provide 名单，报出 32 个假座位缺口，
> 把 P 级判错了一整轮。**判级只信运行时日志，静态解析只用来提前发现和解释**。

### 主仓同步审计

本仓基线落后主仓，迭代只跟「缺陷类」需求。这套脚本用来回答「主仓修了什么、本仓还缺什么」，
避免靠翻目录和凭印象。

| 脚本 | 用途 |
|---|---|
| `s-index.mjs` | 把主仓 `docs` 下所有 `S-*` 需求抽成 TSV（编号 / 标题 / 文件 / 行号）。**先跑这个**，其余都吃它的输出 |
| `bug-audit.mjs` | 逐条核实主仓 bug 需求在本仓的落地状态（人工判据版） |
| `commit-audit.mjs` | 批量核对主仓某区间的提交，其关键符号在本仓是否存在 |
| `sync-diff.mjs` | 本仓 vs 主仓：主仓已修 bug 涉及的标记文件，在本仓是什么状态 |
| `shared-diff.mjs` | 共享面（renderer / runtime）文件级差异，`--renderer` / `--runtime` 可缩小范围 |
| `sync-check.mjs` | 单条需求的精确比对（改脚本里的目标编号再跑） |
| `sync-audit.mjs` | 某时间点之后的 fix 提交逐个判断是否已同步 |
| `stub-scan.mjs` | 扫「接口在 / 调用方在 / 实现是空的」，判据是函数体只剩 `return false/null/{}/undefined` 或 TODO |
| `residual-scan.mjs` | 在主仓已修过的文件里，扫本仓独有的残留 |
| `console-residual.mjs` | 主仓已清掉、本仓仍残留的裸 `console.log/debug` |
| `bug-sweep.mjs` | 主仓 38 条 bug 类需求的全量**机械初筛**，输出「两仓都有 / 判据失效 / 本仓缺失」短名单 |
| `agent-reorg-diff.mjs` | S-327 搬迁同步状态，**按内容哈希不按路径**（纯搬迁也能认出来） |
| `agent-file-pair.mjs` | 按**文件名**配对后再比内容，回答「哪些文件真的不一样」；`--detail <文件名>` 看单文件 |

> `bug-sweep` / `agent-reorg-diff` / `agent-file-pair` 三个的比对目标都不硬编码：
> 默认主仓 = 本仓的兄弟目录 `../wishful-claw`，可用 `--main <路径>` 或环境变量
> `MAIN_REPO` 覆盖（`agent-*` 另有 `--work` / `WORK_REPO`）。主仓不存在时直接报错退出，
> 不会静默输出一堆「仅一侧有」。

```powershell
node scripts/probes/s-index.mjs D:/claw/wishful-claw/docs   # -> scripts/probes/s-index.tsv
node scripts/probes/bug-audit.mjs
```

`s-index.tsv` 是生成物，可随时重建，不进版本控制。

### 子工程
| 目录 | 用途 |
|---|---|
| `dbprobe/` | 直读 `index.db` 的 C# 探针（`dotnet run --project dbprobe.csproj -- <db 路径>`） |
| `memory-recall-probe/` | 查记忆召回链路：`memory_entries` / `memory_fts` 是否同步、status 分布、用真实词验证检索通路 |
| `probe-build-alloc/` | T-045 组包放大测量 |
| `ws-probe/` | 工作集采样 |

`memory-recall-probe` 的用法（只读打开，不写库）：

```powershell
dotnet run --project scripts/probes/memory-recall-probe -c Release -v q -- "$env:USERPROFILE\.wishful-work-dev\index.db"
```

> **别看到 `recall: no_match` 就判成缺陷。** 先跑这个探针，看「用库里真实存在的词」
> 能不能搜到。`MEMORY.md` 是**纯文件**，压根不进 `memory_entries` 表，这是设计。
> 详见 `docs/plans/t3-iter-1/requirements/T-149.md` §7。

## 已知的历史悬空引用

以下脚本名出现在历史文档里，但文件本身在更早的轮次已被删除。**不要去新建同名文件** —— 那些结论早就不影响了，路径只是当时的记录：

`dev-db-window2.js`、`dev-db-wire.js`、`probe-s210-display.js`、`s297-ab.mjs`、`s297-reverse-verify.mjs`、`wide-sub-ab.mjs`

## 运行前提

脚本几乎都需要一个**带 CDP 端口跑起来的 dev 壳**：

```powershell
npm run dev:tauri            # 带 --remote-debugging-port=9334
node scripts/probes/cdp-eval.mjs --port 9334 --expr "location.href"
```

数据一律读 **dev 库**（`~/.wishful-work-dev/`），不要指向正式库。数据目录隔离的三层防护见 `docs/archive/snapshots/project-baseline-2026-11-06.md` §6。
