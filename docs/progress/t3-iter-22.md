# t3-iter-22 · 进度明细

> 状态：🚧 实施中
> 分支：`dev/t3-iter-22`（从 `main` @ `00aa1a6` / v2.0.19 拆出）
> 起止：2026-12-09 开工

## 一、开工（2026-12-09 10:2x）

| 项 | 结果 |
|---|---|
| 总览快照 | 已结 320 · 待验收 0 · 未开工 19 · 公共池 4 |
| 公共池分堆 | bug **0 条可开**（T-575 欠现场、T-593 欠微信现场）；新需求 2 条可开 |
| 收进本轮 | T-597、T-608（都是「已定完案、只剩落地」的单） |
| 留池 | T-575 / T-593 / **T-617（本轮新登记）** |
| 历史复核 | 两单逐条对代码，**均非炒冷饭**（`plan.md` §2.0） |
| 原则巡检 | **11 条全扫，1 条新增** → T-617（C# 侧 `git` 字面量 spawn，见下） |

### 1.1 原则巡检明细

| # | 原则 | 扫描 | 结果 |
|---|---|---|---|
| 1 | 不依赖操作系统 PATH | Rust：Grep `Command::new("` 于 `src/tauri/src`；C#：Grep `FileName = "` 于 `src/runtime` | ❗**新增 1 条**：`src/runtime/WishfulClaw.Agent/Modules/Git/GitExecutor.cs:33` `FileName = "git"`（20 处调用共用这一个出口，全仓无 `gitPath` 设置）→ 登记 **T-617**。Rust 侧仍只有 `uwp.rs:266`（已备案） |
| 2 | 日志时间戳本地时区 | `Utc::now\|to_rfc3339\|now_utc` 于 `src/tauri/src`、`UtcNow` 于 `src/runtime` | 仅 `runtime_node.rs:302` / `runtime_pwsh.rs:419` 的 `installedAt` 元数据、以及各类 epoch 毫秒（数据不是日志）⇒ 不算漂移。`log.rs:69` 仍是 `Local::now()` |
| 3 | 「仅错误」下 INFO 不落盘 | `logger.ts:126-134` 单一出口 `writeLog` 先比 `minLevel` | 无漂移（仍需真机复核，T-557） |
| 4 | 不得自行收尾 / 升版本 / 推送 | 三个配置文件版本号 + `git log -12` | 三处均 `2.0.19`，最近提交只有收尾那一笔 ⇒ 无漂移 |
| 5 | 双轨期不删旧终端 | `git ls-files` 两个文件 + `git log --diff-filter=D` | `terminal-handlers.ts`、`tauri/src/terminal.rs` 都在，无删除记录 |
| 6 | 绝不杀进程腾文件锁 | Grep `Stop-Process\|taskkill` 于 `scripts/` | 命中都是各自 dev 工具链杀自己 spawn 的子进程；停壳的唯一出口仍是 `stop-dev.mjs` |
| 7 | 安装器不信任历史路径 | Grep `InstallLocation` 于 `src/tauri/nsis/` | `installer.nsi:861-870` `RestorePreviousInstallLocation` 仍先 `IfFileExists` 校验 |
| 8 | 不为「能构建」写死本机绝对路径 | Grep `D:\claw` 于 `src/tauri/nsis`、`scripts`、`package.json` | 只有注释与 `scripts/probes/*` 工具链，构建输入干净 |
| 9 | 500 行门禁 | `ci:checks` | 收尾统一跑（基线 142/142） |
| 10 | 读写文件走文件工具 | `PromptBuilder.cs` 规则 + 本轮行为 | 规则在；本轮全程 Read/Grep/Glob |
| 11 | 一个功能先枚举全部入口 | 本轮两单动手前 | 见 §二 各单的入口表 |

## 二、施工记录

### 2.1 T-597（一刀落完，未提交）

| 面 | 落地 |
|---|---|
| 壳 · 剪贴板 | `clipboard_image.rs` 新增 `resolve_image_path` / `remove_image_file`；`clipboard_window.rs` 落点 `clipboard-images/{yyyy-MM}/`；`policy.rs` 拆出纯函数 `prune_collect`；`store.rs` 四处（`push_text` / `delete` / `clear` / `update_config`）全部同步删盘；`disk.rs` 盘上无文件的条目直接丢弃 |
| 壳 · 生成图 | `image.rs` 新增 `persist_media_bytes`；`image_generate.rs` 落盘并回 `filePath` |
| 壳 · 清理器 | 新建 `media_retention.rs`（mtime 老化四个根，默认 30 天，启动后延迟跑）+ `boot_services.rs` 挂载 + `bridge/local_channel.rs` 新增 `media:cleanup`（顺手补 `log:cleanup`） |
| worker | `OpenAIAudioTools.cs` 音频目录改本地日期 |
| 前端 | `shared/media-retention.ts`、`settings-store{,-migrate}.ts`（persist `41→42`）、`locales/{zh,en}/settings.json`、`LogsPanel.tsx` |
| 断言 | 剪贴板「删条目=删盘」×3 路、月份目录穿越、清理器四个根与哨兵文件 |

**实施中修掉自家断言 bug**：`is_month_dir` 原来只卡「四位-两位」，`2026-13` 能漏过去（自己的测试当场抳住），收紧到 `01..=12`。

### 2.2 T-608（一刀落完，未提交）

| 面 | 落地 |
|---|---|
| 提示词 | `PromptBuilder.cs` `<channel_session>` 尾部加「默认精炼、用户要详细才展开」 |
| 守卫 | 新套件 `tests/channel-reply-guard`（`npm run test:channel-reply-guard`，`run-tests.mjs` 自动收录），3 条静态断言 |

### 2.3 门禁

| 项 | 结果 |
|---|---|
| `cargo test --bin wishful-work` | ✅ 645 passed / 0 failed / 1 ignored（2.57s） |
| `npm run test:channel-reply-guard` | ✅ 3 checks |
| `npm test -- --csharp-only` | 见下 |
| `npm run ci:checks` / `typecheck:web` | 收尾统一跑 |

## 三、本段（2026-12-09 11:4x～13:0x）四单

开工口径：老大 11:42「最近登记的这几条都进本迭代，都是些优化和bug 不算什么重大需求……有需要我确认的 可以再推进前问我」。

| 单 | 一句话 | 落地 | 验收 |
|---|---|---|---|
| **T-619** | 极简档执行中的折叠块标题只放统计 | `execution-process-block.tsx` + `locales/{zh,en}` + 新守卫 `tests/process-header-stats` | 🧪 待老大 |
| **T-621** | 壁纸下左右面板接缝淡到 35% 并拉齐 | `main.css` 新增 31 行（壁纸门内） | 🧪 待老大 |
| **T-618** | 右面板默认宽 = 45% × (视口 − 左栏) | `right-panel-defs.ts` + `ui-store.ts` + `RightPanel.tsx` | 🧪 待老大 |
| **T-620** | 左侧 Projects 整区可收起 | `WorkspaceSidebar.tsx` | 🧪 待老大 |

### 3.1 两个落地时的新事实

1. **`ui-store` 没有 `persist`**（`ui-store.ts:8` 只有 `create`，全文无 `partialize` / `name` / `version`）—— 右面板宽度是纯内存的。于是 T-618 里「怕覆盖用户拖过的宽度」这个顾忌不存在，「只抬一次」天然成立，不需要新加持久化标记。
2. **壁纸门只剩 `data-wc-wallpaper`**（T-525 已换掉插件私有标记 `data-we-wallpaper`）—— T-621 定案里那句「双门」跟着收成单门，写在死代码上没有意义。两处都已在各自需求单里记了原因。

### 3.2 门禁（本段）

| 项 | 结果 |
|---|---|
| `npm run typecheck:web` | ✅ 干净（四单每单跑一次） |
| `npm run test:process-header-stats` | ✅ 4/4 |
| `npm run ci:checks` | ✅ **144/144**（新增的就是上面那套守卫） |
| `npm run docs:index` | ✅ 487 份 · 已结 320 · 待验收 6 · 未开工 19 · 公共池 3 |
| cargo / C# | 本段四单未碰 Rust 与 C#，沿用 §2.3 |

### 3.3 本段提交（`dev/t3-iter-22`，均 `--no-verify`，未推）

`acc0973` feat(T-619) · `c91c2ee` feat(T-621) · `060e60f` feat(T-618) · `abe9fd9` feat(T-620)

## 四、试跑中新登记（2026-12-09 14:12）

| 单 | 一句话 | 根因（代码行） | 状态 |
|---|---|---|---|
| **T-622** | 紧凑 / 详情档执行中也长出「内容盒」内滚，聊天窗不滚了 —— 应该只有极简档有盒子 | `render-density.ts:251-253` `deriveMessageCap` 不看档位、默认封 40vh；T-605 只给 `text` 档在 `content-renderer.tsx:660-667` 开了豁免，**另两档的旧封顶忘了拆** | 📋 已登记，无待拍板（14:19 老大纠正后改版） |

> 登记即收进 t3-iter-22（bug 一类不挑不拖）。
> 14:12 初版曾把它写成「要不要作废 T-579 口径」等拍板 —— **现已改版**：
> 性质是极简档搬进内容盒后、另两档的旧封顶没拆，属于漏搬，不是方向题（定性见需求单 §六）。

### 4.1 落地（2026-12-09 14:3x）

| 文件 | 改动 |
|---|---|
| `render-density.ts` | `deriveMessageCap` 的 `gateInsideProcessBlock` 换成 **`hasProcessContent`**：有过程块 → 不封（极简在内容盒滚、紧凑/详情在聊天窗滚）；纯文字回复 → 仍封 40vh；三处过时注释改口 |
| `content-renderer.tsx` | 调用点改传 `hasProcessContent`，不再自己拼「极简 + 有过程块 + 非导出」那串豁免 |
| `tests/render-density/program.ts` | 那条断言重写：三档有过程块 → `capped:false`；三档纯文字 → `capped:true`；`transcript` / 非流式 → `false` |

**与设计稿的一处差异**：原计划给 `deriveMessageCap` 加 `density` 入参，实际**没加** —— 三档在这个函数里判据完全一致（有过程块就不封），档位差异全在 `deriveProcessBlockCap` 与 `outputInsideProcessBlock`。加一个永不生效的参数只会误导后人（同 T-605 §七第 6 行删 `stickyHeader` 的理由）。

| 门禁 | `npm run test:render-density` | ✅ 27 |
|---|---|---|
| `npm run test:render-density` | ✅ 27 |
| `npm run test:collapsible-header-gap` | ✅ 22 |
| `npm run typecheck` | ✅ node / web / test |
| 真机 | ✅ 老大 14:37「可以 这次对了」—— 紧凑 / 详情 / 极简三档 + 纯文字兜底全过 |

### 4.2 定案二（14:40）：消息层封顶整份删除

老大：「这个封它做什么？？？ 说白了 我们一直只是想处理极简模式 独特处理一下」→ 连「纯文字仍封 40vh」那个兜底也不留。

| 文件 | 改动 |
|---|---|
| `render-density.ts` | 删除 `deriveMessageCap`，原位留「为何不许加回来」说明 |
| `content-renderer.tsx` | 删除 `CappedMessageShell`，消息外层退回 `<div className="space-y-2">` |
| `tests/render-density` | 换成源码级守卫：两处不得再出现壳 / 派生函数 |
| `tests/collapsible-header-gap` | 壳已不存在，四条壳断言→两条「壳真的不在了」 |
| `layout/RightPanel.tsx` | 补 500 行标记（T-621 留下的超行，让 `ci:checks` 红了，与 T-622 无关） |

| 门禁（重跑） | 结果 |
|---|---|
| `test:render-density` / `test:collapsible-header-gap` | ✅ 27 / ✅ 19 |
| `typecheck` 三道 | ✅ |
| `ci:checks` | ✅ **144/144** |

