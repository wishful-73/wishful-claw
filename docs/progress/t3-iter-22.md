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

