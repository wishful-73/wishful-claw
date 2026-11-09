# Tauri 壳 IPC 缺口清单（T-005）

> 生成时间：2026-11-04
> 关联文档：`docs/tauri-shell-and-memory-analysis.md` §3.3
> 编号规则：`docs/iteration-naming.md`（本仓 `T-*`）

## 0. 结论先行

> ⚠️ **2026-11-04 18:35 口径修正**：本文原先用 `channels.ts` 的 338 个声明当分母，
> 这个分母**本身是错的**。渲染层真正走 MessagePack 的 channel 全量清单在
> `src/renderer/src/lib/ipc/messagepack-channel-routing.ts` 的 `MESSAGEPACK_INVOKE_CHANNELS`，
> 去重后 **403** 个，比 `channels.ts` 多 **76** 个（`agent-changes:*`、`agent-history:*`、
> `pet-window:*` 等整域都不在 `channels.ts` 里）。
>
> 按新分母重算：壳显式覆盖 **175 / 403 = 43.4%**，缺口 228。详见 §11。

渲染层声明 **338** 个 channel，Tauri 壳显式处理 **26** 个，靠 `guess_worker_method` 兜底能猜中
**22** 个。**236 个 channel 在 Electron 主进程里有真实实现，Tauri 侧完全没有对应逻辑。**

更要命的是这 236 个里，**大多数连「转发给 worker」都做不到** —— worker 只注册了 247 个方法，
命名空间集中在 `db`(140) / `skills`(13) / `agent`(11)，`fs` / `mcp` / `cron` / `ssh` / `terminal` /
`plugin` 这些域在 worker 侧**一个方法都没有**。也就是说这些能力**只能在 Rust 壳里重新实现**，
没有捷径可走。

> **进度（2026-11-04）**：`fs:*` / `shell:*`（T-006）、`git:*`（T-008）已落地，详见 §9–§10。
> 实测缺口从 236 降到 **161**。
>
> 后续追加：`web:fetch`（T-010）、`input-draft:*`（T-012）、双壳数据目录隔离（T-011）。
>
> ⚠️ **T-012 的教训值得记一笔**：`THIN_FORWARDERS` 里曾有三条 `input-draft:*` 映射，
> 注释写着「已转正、功能可跑」，但 worker 侧**根本没有** `input-draft/*` 方法（全仓核实为 0）。
> 它们能"看起来没坏"，是因为路由走的是兜底放行 —— 失败只留一行日志。
> **凡是「转正」进 `THIN_FORWARDERS` 的条目，都必须先在 worker 源码里数到对应方法名，
> 不能因为「日志不刷了」就当成接上了。**

## 1. 判定方法

三个集合逐个比对，不靠印象：

| 集合 | 来源 | 提取方式 |
|---|---|---|
| A. 渲染层声明 | `src/renderer/src/lib/ipc/channels.ts` | 匹配 `^  NAME: '...'` 字面量，去重 |
| B. Electron 本地实现 | `src/main/**/*.ts` | channel 字面量是否出现在主进程源码 |
| C. worker 已注册方法 | `src/**/*.cs` | 匹配 `Register("...")`，去重 |

- **缺口** = A ∩ B − (C 显式映射) − (Tauri 显式处理)
- **可转发** = 缺口 ∩ C
- **必须本地实现** = 缺口 − C

> 旧文档「90 个 channel / 覆盖率 25.6%」的口径是错的：只扫了部分文件，漏掉 248 个声明。
> 分母必须是 `channels.ts` 全量。

## 2. 缺口按域归主

| 域 | 缺口 | worker 同域方法 | 归主 | 优先级 |
|---|---:|---:|---|---|
| `plugin:*` | 46 | 0 | Rust 本地（飞书/微信渠道） | P3 |
| `ssh:*` | 44 | 0 | Rust 本地（连接池 + 远程 fs） | P2 |
| `git:*` | 32 | 5 | 转发 `git/query`\|`git/exec-local` | ✅ **T-008 已修** |
| `fs:*` | 21 | **0** | Rust 本地（标准库直接干） | ✅ **T-006 已修** |
| `mcp:*` | 15 | **0** | Rust 本地（MCP 客户端） | P1 |
| `extension:*` | 9 | 10 | 部分转发 + 本地存储 | P2 |
| `terminal:*` | 9 | **0** | Rust 本地（pty） | P2 |
| `skills:*` | 8 | 13 | 转发 + 本地文件 | P1 |
| `cron:*` | 8 | **0** | Rust 本地（调度器） | P2 |
| `plugin-asset:*` | 8 | 0 | Rust 本地（下载器） | P3 |
| `update:*` | 7 | 0 | Rust 本地（更新器） | P2 |
| `plugin-view:*` | 4 | 0 | Rust 本地（子 webview） | P3 |
| `codegraph:*` | 4 | 0 | Rust 本地（资源下载） | P3 |
| `desktop:*` | 4 | 0 | Rust 本地（屏幕控制） | P3 |
| `agent:*` | 4 | 11 | 转发 + 本地 diff | P1 |
| `shell:*` | 2 | 1 | Rust 本地（openWithApp/trash） | ✅ **T-006 已修** |
| `global:*` | 2 | 0 | 事件广播 | P1 |
| `browser:*` | 2 | 0 | webview2 控制 | P2 |
| `memory-organization:*` | 2 | 0 | 转发 memory | P1 |
| `input-draft:*` | 2 | 0 | Rust 本地（草稿文件） | P1 |
| `web:*` | 1 | 1 | 转发 `web/fetch` | P1 |
| `image:*` | 1 | 0 | Rust 本地（落盘） | P1 |
| `clipboard:*` | 1 | 0 | Rust 本地（图片） | P1 |

## 3. P0：让「打开项目」这条主链路真跑通

用户第一次打开项目，走的就是这条链。**这几个不修，界面第一眼就是空的。**

### 3.1 `fs:*`（21 个）—— 必须本地实现，worker 零支持

| channel | Electron 实现 | Rust 对应 |
|---|---|---|
| `fs:read-file` | `fs.promises.readFile` | `std::fs::read_to_string` |
| `fs:write-file` | `fs.promises.writeFile` | `std::fs::write` |
| `fs:stat-path` | `fs.promises.stat` | ✅ 已转发（`fs/stat-path`） |
| `fs:list-dir` | `readdir({withFileTypes})` | `read_dir` |
| `fs:mkdir` / `fs:delete` / `fs:move` | `mkdir`/`rm`/`rename` | 同名 |
| `fs:read-file-binary` / `fs:write-file-binary` | Buffer | `Vec<u8>` + base64 |
| `fs:read-text-file-lines` | 按行切片 | `lines().skip().take()` |
| `fs:glob` / `fs:grep` | `fast-glob` / ripgrep | `glob` + `regex` crate |
| `fs:watch-dir` / `fs:watch-file` / `fs:unwatch-*` | `chokidar` | `notify` crate + 事件 |
| `fs:select-file` / `fs:select-folder` / `fs:select-save-file` | `dialog.showOpenDialog` | `tauri-plugin-dialog` |
| `fs:read-document` | 文档解析 | 需确认格式 |
| `fs:default-chat-working-folder` | 计算默认目录 | 本地 |

> ⚠️ `fs:watch-*` 要往渲染层**主动推事件**，不是请求-响应。这是壳里第一条反向通道，
> 需要先确认 shim 的 `on()` 实现能接住。

### 3.2 `git:*`（32 个）—— 转发，但**不能靠猜名字**

关键事实：worker 只有 5 个 git 方法（`git/query`、`git/query-local`、`git/exec-local`、
`git/status-detailed`、`git/scan-repositories`），而 channel 有 32 个。

`guess_worker_method("git:get-status")` → `git/get-status` → **worker 没这个方法，必然失败**。

正确做法是照 Electron `git-cache.ts` 的做法：**channel → (方法, 参数) 的显式映射**。

| channel | worker 方法 | 参数来源 |
|---|---|---|
| `git:get-head`、`git:get-status`、`git:get-changed-files` 等查询类 | `git/query` | `{...target, op: '<动作>'}` |
| `git:commit`、`git:push`、`git:checkout-branch` 等写操作 | `git/exec-local` | `{...target, args: [...]}` |
| `git:scan-repositories` | `git/scan-repositories` | 直通 |
| `git:get-status-detailed` | `git/status-detailed` | 直通 |

> **必须先读 `git-cache.ts` 的 `queryGit` 实现**，确认 `op` 字段名和 payload 形状，
> 不能凭 channel 名反推 —— 这是本次分析里最容易搞错的地方。

### 3.3 `shell:*` 剩余 2 个

| channel | Electron | Rust |
|---|---|---|
| `shell:openWithApp` | `openPath` + 指定程序 | `Command::new(app).arg(path)` |
| `shell:trashPath` | `shell.trashItem` | `trash` crate 或 SHFileOperation |

## 4. P1：主要界面能不能用

| 域 | 说明 |
|---|---|
| `mcp:*`(15) | MCP 客户端，worker 零支持。要么 Rust 实现（JSON-RPC over stdio），要么先把 UI 隐藏 |
| `skills:*`(8) | worker 有 13 个 `skills/*` 方法，先读注册表逐条对上，剩下的本地 |
| `agent:*`(4) | `agent:changes:diff-content` 可本地算 diff；`undo-file`/`undo-run` 走 `agent/*` |
| `input-draft:*`(2) | 草稿落盘，纯文件操作 |
| `global:*`(2) | `dispatch-changed`/`task-changed` 是**推送事件**，需反向通道 |
| `web:fetch` | worker 有 `web/fetch`，补映射即可 |
| `image:persist-generated` | 生成图落盘，纯文件 |
| `clipboard:write-image` | 剪贴板写图 |
| `memory-organization:*`(2) | 走 `memory/*` |

## 4.5 ⚠️ P0 之上：双壳共写同一个 `index.db`（T-011，新发现，优先于一切功能补齐）

**这不是「缺功能」，是「会毁数据」。**

### 现场（2026-11-04 18:17 实测）

| 进程 | 起始时间 | 用的数据目录 |
|---|---|---|
| Electron 生产版 `WishfulClaw.exe` (26604) | 11-03 16:09 | `C:\Users\龚翼\.wishful-claw` |
| Electron 的 worker (18300) | 11-04 13:23 | 同上 |
| **Tauri 壳（release 构建）** | 11-04 17:32 | **同一个 `.wishful-claw`** |
| Tauri 的子 worker (18276) | 11-04 17:32 | 同上 |

两家各自起了一个 worker，**同时打开了同一个 `index.db`**（838 MB，带 `-wal` / `-shm`，
18:17 仍在写入）。

### 为什么是隐患

1. **日志互相盖**：Tauri 壳的日志和 Electron 的写进同一个 `logs/2026-11-04.log`，
   按 `[main]` 分不清是谁。本轮排查就被这一点误导了半小时 —— 一直以为壳没写日志。
2. **同一个库两个写入者**：SQLite 允许多进程，但 WAL 下写事务是串行的，
   且两家的迁移/写入时序完全不受控。**轻则锁等待、重则 schema 竞争**。
   两边版本号本来就不同（`package.json` 1.0.5 / `tauri.conf.json` 1.0.6）。
3. **会话状态互相干扰**：一套 UI 里删的会话，另一套还在内存里。

### 结论

**在跑 Tauri 壳之前，必须先关掉 Electron 生产版**；或者给 Tauri 壳一个独立数据目录。

判定依据（别猜，看命令行）：`--wishful-project-dir` 只挂在 Electron 主窗口 renderer 上；
Tauri 壳的进程名是 `wishful-claw-shell.exe`。

### 待办

- [x] 给 Tauri 壳一个**独立的数据目录名**（T-011）：`.wishful-claw-tauri` / `.wishful-claw-tauri-dev`
- [x] 启动时检测「同名数据目录已被另一壳占用」，直接拒绝启动并提示
- [ ] 日志文件名带壳标识，便于事后区分（数据目录已隔离，优先级降低）

### 已实施（T-011）

`src/tauri/src/main.rs`：

| 改动 | 说明 |
|---|---|
| `DATA_DIR_NAME` | `.wishful-claw` → **`.wishful-claw-tauri`** |
| `DEV_DATA_DIR_NAME` | `.wishful-claw-dev` → **`.wishful-claw-tauri-dev`** |
| `acquire_instance_lock` | `<data_dir>/shell.lock`，`create_new` 抢占 |
| 残锁回收 | 读 pid + `sysinfo` 探测存活；进程已死则删锁重来，避免崩一次就永久起不来 |
| 拦截时机 | `setup()` 内、**起 worker 之前**；`blocking_show` 弹窗 + `exit(1)` |

**为什么在 `setup` 而不是 `main` 开头**：release 构建 `windows_subsystem = "windows"` 没有控制台，
必须弹窗。弹窗要 `app` 句柄，而 `app` 只在 `setup` 里才有。位置仍然在 `Worker::start()` 之前，
所以 worker 不会抢到 `index.db`。

**实测验证**（2026-11-04 18:22）：

```
实例1 PID=35120 → 正常起窗口，写 shell.lock "pid=35120"
实例2 PID=15228 → 窗口标题「WishfulClaw 无法启动」，日志写「启动中止」，
                  日志里**没有** spawning worker 那一行 ⇒ 拦截早于 db 打开
```

> ⚠️ 代价：两套壳现在各有一份会话库，**看不到 Electron 版的历史会话**。
> 这是刻意取舍 —— 本次是换壳验证，隔离比共享重要。要互通得做库迁移，不在本轮范围。

## 5. P2 / P3：桌面能力，可以最后做

| 优先级 | 域 | 理由 |
|---|---|---|
| P2 | `ssh:*`(44)、`terminal:*`(9) | 独立子系统，不影响主链路 |
| P2 | `cron:*`(8) | 调度器，需要常驻任务 |
| P2 | `update:*`(7) | 已有 `update:status` 占位，先别报错 |
| P2 | `extension:*`(9)、`browser:*`(2) | 依赖各自的原生能力 |
| P3 | `plugin:*`(46)、`plugin-asset:*`(8)、`plugin-view:*`(4) | 渠道生态，工作量最大 |
| P3 | `desktop:*`(4)、`codegraph:*`(4) | 边缘功能 |

## 6. 建议的执行顺序

```
第 1 步  fs:* 21 个        ← 不做这个，打开项目就是空的
第 2 步  git:* 32 个        ← 先读 git-cache.ts 确认 op 字段
第 3 步  shell:* 剩 2 个
第 4 步  把猜测层降级     ← 未登记 channel 直接报错，不许静默转发
第 5 步  P1 各域
```

**第 4 步单独说明**：现在的兜底会把未登记 channel 猜成任意方法名发出去，错误只落日志。
建议改成「未登记 → 记录 + 返回明确错误」，让缺口**立刻暴露**而不是静默失效。
这个改动会让一堆功能从「静默坏」变成「报错」，**属于预期行为**，别当成回归。

> **已做（T-009，2026-11-04）**：先只做**可观测性**，不动行为 ——
> - 未登记 channel 记 `WARN`（生产 `logLevel=warn` 也能落盘，不用开 `info` 才看得见）；
> - 按 channel 前缀**聚合计数**，一眼看出「哪一域整块没接」；
> - 统计挂进 `diagnostics:memory` 的 `unhandledChannels` 字段，诊断面板直接能看到。
>
> 暂不改成硬错误，理由：渲染层大量调用会在会话早期集中打过来，一刀切成硬错误
> 会让界面从「部分功能坏」变成「整页白」，反而更难定位。等 P0/P1 域补完再收紧。

## 7. 复现方法

```powershell
# 提取渲染层全部 channel（分母）
Select-String -Path src\renderer\src\lib\ipc\channels.ts -Pattern "^\s+[A-Z_0-9]+:\s*'" |
  ForEach-Object { ($_.Line -split "'")[1] } | Sort-Object -Unique

# 提取 worker 已注册方法
Get-ChildItem src -Recurse -Filter *.cs |
  Where-Object { $_.FullName -notmatch '\\(bin|obj)\\' } |
  Select-String -Pattern 'Register\(\s*"([a-zA-Z0-9\-/_]+)"' -AllMatches |
  ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
```

## 8. 已知不可靠的判断

- **不能靠 channel 名反推 worker 方法名**。`git:get-status` → `git/get-status` 是错的，
  真实是 `git/query` + 参数。凡是「一个 worker 方法服务多个 channel」的域（git、agent、skills），
  都必须读 Electron 源码确认参数形状。
- `extension:*` 的 10 个 worker 方法不一定与 9 个 channel 一一对应，需逐个核对。
- 少数 channel 可能由 `worker:request` 逃逸舱口在渲染层直接调用，**不经过 bridge**，
  这部分不算缺口。需要在运行时加日志确认实际调用面。

---

## 9. T-006 实施结果：`fs:*` / `shell:*` 全部落地

新增两个模块，`cargo test` 从 8 个用例涨到 **20 个，全绿**。

### 9.1 `src/tauri/src/fs.rs` —— 21 个文件系统通道

| channel | 实现要点 |
|---|---|
| `fs:read-file` | 读不到 / 是目录 ⇒ 返回 `""`（照抄 Electron，改报错会让界面崩） |
| `fs:read-text-file-lines` | 同上但返回 `null` —— 两者空值语义**不同**，必须分开 |
| `fs:write-file` | 自动补父目录 |
| `fs:stat-path` | `mtime` 要**毫秒**（Electron `mtimeMs`），Rust 的 `SystemTime` 是纳秒 |
| `fs:list-dir` | 分隔符跟随入参：含 `/` 不含 `\` 就用 `/`，否则用 `\` |
| `fs:mkdir` / `fs:delete` / `fs:move` | 删不存在的路径 ⇒ 静默成功 |
| `fs:read-file-binary` | 支持 `offset`/`length` 分片读（视频抽帧），上限 64 MiB |
| `fs:write-file-binary` | base64 解码后落盘 |
| `fs:glob` | 手写 glob→regex，`**` 跨目录、`*` 不跨（顺序反了就全错） |
| `fs:grep` | `RegexBuilder::case_insensitive`，**不能用 `(?i)`** |
| `fs:search-files` | 按文件名子串匹配，失败要抛错（Electron 特意不吞） |
| `fs:default-chat-working-folder` | `<Documents>/<YYYY-MM-DD>/Chat` |
| `fs:read-document` | 文本直读；`.docx` 明确报未实现 |
| `fs:list-desktop-directories` | 桌面目录列表，按名排序 |
| `fs:watch-dir` / `fs:watch-file` / `fs:unwatch-*` | `notify` crate，事件走 MessagePack 推送 |
| `fs:select-file` / `fs:select-folder` / `fs:select-save-file` | `tauri-plugin-dialog`（`dialog.rs`） |
| `shell:openWithApp` | 复用 `shell.openPath` 语义（Electron 也忽略 appId） |
| `shell:trashPath` | **明确报未实现**，不静默删 —— 误删不可恢复 |

**`fs.rs` 的 8 个单测锁住**：glob 三种通配符语义、日期换算、参数兼容、缺失文件返回值、监听 key 隔离。

### 9.2 `src/tauri/src/dialog.rs` —— 3 个选择对话框

- 用 `tauri_plugin_dialog` 的 `blocking_*` API。
- 多选不是「模式开关」，而是换方法：`blocking_pick_files` vs `blocking_pick_file`。
  2.8.x **没有** `set_multiple_mode`（试过，编译不过）。
- 插件必须在 `Builder` 阶段 `register`，漏了是**运行时 panic**，不是编译错误。

### 9.3 顺带修掉的系统性问题（T-007）

查 `fs:dir-changed` 怎么推事件时发现：**`main.rs` 的 sink 只对 `agent/stream` 做了
MessagePack 包装，其余事件全走 `mp_to_json` + 裸 emit**。

而渲染端 `ipcClient.on` 对 `MESSAGEPACK_EVENT_CHANNELS` 里的 channel 会
**无条件按 MessagePack 解码**。名单共 **58 个**事件，包括：

```
process:output   terminal:output   shell:output   ssh:output
cron:run-progress   global:task-changed   global:dispatch-changed
goal:updated   chat:session-updated   update:available   …
```

**这些事件此前全部「发了但没人收」** —— 不报错、不崩溃，只是安静地没有更新。
表现就是「进程输出不刷新 / 任务板不联动 / 目标状态不动」。

修复：新增 `src/tauri/src/events.rs` 存名单（58 条，与 TS 逐字一致），
`main.rs` 按名单决定是否包 `{__mpBin}`。同时加了
`scripts/check-msgpack-events.mjs` 做机械校验，防两边跑偏。

```powershell
node scripts\check-msgpack-events.mjs
# ✓ MessagePack 事件名单一致（58 个）
```

### 9.4 剩余差额说明

`fs:*` + `shell:*` 共 34 个名字，其中：

| 项 | 数量 | 说明 |
|---|---:|---|
| 已实现 | 27 | 含 3 个对话框 |
| 事件名（非请求-响应） | 2 | `fs:dir-changed` / `fs:file-changed`，已能推送 |
| 渲染层声明但**无任何调用方** | 2 | `fs:download-file-copy` / `fs:import-profile-avatar`，死代码 |
| `shell:exec` / `shell:output` / `shell:started` | 3 | **不是壳的活**：由 worker 执行 bash 并推事件，壳只管转发（已随 T-007 修好） |

---

## 10. T-008 实施结果：`git:*` 32 个全部落地

新增 `src/tauri/src/git.rs`，9 个单测锁住易错点。

### 10.1 32 → 5 的压缩表

| channel 类别 | 目标方法 | 参数 |
|---|---|---|
| 13 个查询类（`get-head`/`get-status`/`get-file-diff`/…） | `git/query` | `{cwd, operation, ...}` |
| 16 个写操作（`commit`/`push`/`stage-*`/…） | `git/exec-local` | `{cwd, args, timeoutMs, maxStdoutChars, maxStderrChars}` |
| `git:scan-repositories` | `git/scan-repositories` | 直通 + 默认 `maxDepth:3` |
| `git:get-status-detailed` | `git/status-detailed` | 直通 |
| `git:get-repo-summary` | `git/status-detailed` | **二次裁剪** |

### 10.2 三个必须照抄、不能「优化」的细节

**① `git:commit-graph` 的 operation 是 `get-commit-graph`**

channel 名和 operation 名不一致（`git-handlers.ts:162`）。照 channel 反推会拼成
`commit-graph`，worker 不认。单测 `commit_graph_operation_is_not_the_channel_name` 锁住。

**② 不传的可选参数必须整个省略，不能给 `null`**

`git:get-commit-history` 不传 `limit` 时，params 里**不能出现** `limit: null` ——
worker 会当成「显式空值」而不是「未指定」。单测
`query_params_omit_missing_optional_keys` 锁住。

**③ 写操作的返回形状要自己拼，不能透传**

`git/exec-local` 回的是 `{success, stdout, stderr, exitCode, errorType}`，
但渲染层期待的是：

- 成功：`{success: true, stdout, stderr}`（Electron `okMutation`）
- 失败：`{success: false, error, errorType, exitCode, stdout, stderr}`，
  且 **`error` 优先取 `stderr`**，stderr 为空才用兜底文案（`fail()`，`git-cache.ts:233`）

透传的话 `success` 虽然也是 `true`，但多出来的 `exitCode` 之类字段不影响；
真正的坑在**失败分支**：渲染层读 `result.error` 拿不到东西，只会显示一个空错误。

### 10.3 空路径的三种语义

`stage-files` / `unstage-files` / `discard-files` 在 `paths` 为空时，
Electron **不跑 git**、直接返回 `ok({})`。壳侧照抄（`argv_is_empty_case`），
否则会执行 `git add --` 这种空参数命令，行为不可预期。

### 10.4 顺带说明

Electron 的 `okMutation` 会调 `invalidateGitQueryCache` 让该仓库的查询缓存失效。
壳侧**不做查询缓存**（每次都直查 worker），所以这个副作用天然不需要复刻 ——
但也意味着壳的 git 查询比 Electron 略慢，换来了「永远不会有缓存不一致」。

## 11. T-014：分母修正 + 按「真实调用方」重排优先级

### 11.1 两个口径错误，一个比一个贵

**错误一：分母用错。**

| 口径 | 数量 | 判定 |
|---|---:|---|
| `channels.ts` 的 `IPC` 常量表 | 338 | ❌ 不完整，漏 76 个 |
| `messagepack-channel-routing.ts` 的 `MESSAGEPACK_INVOKE_CHANNELS` | **403** | ✅ 权威 |

`channels.ts` 只是「渲染层用到的常量集合」，不是全量。
`agent-changes:*`(4)、`agent-history:*`、`pet-window:*`(6)、`pet:*`(5)、
`plugin-asset:*`(7)、`team-runtime:*`(7)、`sync:*`(7) 这些整域只出现在 routing 清单里。

按 403 重算：

```
覆盖 175 / 403 = 43.4%      缺口 228
```

之前写的「26.6%」「跌破 50%」都是分母错导致的，真实覆盖率一直比记录的高。

**错误二：按 channel 数量排优先级。**

补救这条时才发现 —— 228 个缺口里**一大半是零调用方的死 channel**。
本次实测（扫 899 个渲染层文件，排除 `channels.ts` / `messagepack-channel-routing.ts` 自身）：

| 缺口 channel | 真实调用方文件数 | 判定 |
|---|---:|---|
| `api:request` | 4 | ✅ 真的在用 |
| `update:check` | 2 | ✅ 真的在用 |
| `skills:read/save/list-files/delete/scan/...` | 各 1 | ✅ 真的在用 |
| `skills:scan` / `skills:load` / `skills:ensure-builtin` | **0** | ❌ 死 channel |
| `souls:builtin-list` / `souls:get-target-paths` | **0** | ❌ 死 channel |
| `ssh:*`（40 个） | **0** | ❌ 死 channel（见下） |
| `shell:exec` | **0** | ❌ 死 channel |
| `commands:*`（5 个） | **0** | ❌ 死 channel |

**结论：缺口数量不等于工作量，更不等于用户价值。**
`ssh:*` 40 个、`plugin:*` 43 个看着吓人，但渲染层一个都没调 ——
现在补它们等于给未来的自己写代码，对「跑通壳」零收益。

> ⚠️ 注意 `ssh` 的判定要谨慎：`ssh:*` 的调用方很可能在**动态拼接**（`IPC.SSH_FS_GLOB` 这类
> 常量间接引用），字面量扫描抓不到。§8 已登记过这类不可靠判断，这里沿用同一口径：
> **零调用方 ≠ 死代码，只能说明「没有静态字面量调用方」**。
> 决定补之前必须再扫一遍常量间接引用。

### 11.2 T-014 修掉的真实 bug：`git::handle` 吃掉整个 dispatch 后半段

这是本轮最值钱的一个发现，**P0 级**。

`bridge::dispatch` 的调用顺序是：

```
fs::handle → dialog::handle → git::handle → draft::handle → cron::handle
           → web:fetch → local_channel → THIN_FORWARDERS → 兜底猜测
```

`git::handle` 的前两段都正确地用 `match channel { "git:xxx" => ... , _ => {} }` 收口，
但**第三段（写操作）漏了**：

```rust
let argv = match build_mutation_args(channel, args) {
    Ok(v) => v,
    Err(err) => {
        if argv_is_empty_case(channel, args) { return Some(Ok(json!({"success": true}))); }
        return Some(Err(err));          // ← 无条件提前返回
    }
};
```

`build_mutation_args` 的兜底是 `_ => return Err(format!("未登记的写操作 `{channel}`"))`。
两者一组合：**任何非 `git:` 的 channel 走到这里，都会带着一条错误提前返回。**
排在 `git` 后面的 `draft` / `cron` / `web:fetch` / `local_channel` / `THIN_FORWARDERS`
**五层全部变成死代码**。

实测症状：

```
window.api.invoke('cron:list', {...})    → {"error":"未登记的写操作 `cron:list`"}
window.api.invoke('input-draft:get', ...) → Uncaught (in promise)   ← 直接 reject
```

而 T-012 / T-013 的代码本身是**对的**，单测也全过 —— 单测直接调 `cron::handle`，
绕过了 `dispatch`，所以测不出这个顺序 bug。

**修法**：在 `git::handle` 入口加前缀守卫，非 `git:` 一律 `None` 放行。

```rust
if !channel.starts_with("git:") {
    return None;
}
```

**回归测试**：`git::tests::non_git_channels_are_not_claimed`。

> **教训**：在多模块串联的 dispatch 里，「返回 `None` 表示不归我管」是约定。
> 任何一个模块存在「无匹配就 `Err`」的路径，都会静默吃掉后面所有层。
> 新增模块时，**入口第一行必须是前缀守卫**，而不是指望下游 match 的 `_ => {}`。

### 11.3 T-014 端到端验证（CDP 实测，非单测）

构建后启动 dev 壳，用 WebView2 远程调试端口注入 JS 直接打 `window.api.invoke`：

| 调用 | 修复前 | 修复后 |
|---|---|---|
| `input-draft:set` | ❌ reject | ✅ `{"success":true}` |
| `input-draft:get` | ❌ reject | ✅ 原样取回 `{images,selectedFiles,skill,text}` |
| `input-draft:list` | ❌ reject | ✅ `[{"draftKey":"s:1","updatedAt":...}]` |
| `cron:list` | ❌ `未登记的写操作` | ✅ `[]` |
| `cron:run-now` | ❌ `未登记的写操作` | ✅ 明确说明「需要调度器，未实现」 |
| `fs:read-file` | ✅ | ✅ 读到 package.json |
| `git:get-status` | ✅ | ✅ `{"dirty":true,"files":[...]}` |

落盘核对：`input-drafts.json` 111 字节，内容与 Electron 侧格式一致。

> `cron:run-now` 这一行值得单独看：修复前它报「未登记的写操作」，
> 看上去像是我没实现；修复后报「需要调度器」——**同一个功能缺口，两种报错的信息量天差地别**。
> 兜底路径的错误文案必须能指向真实原因，否则调试时方向会被带偏。

### 11.4 覆盖率复核口径（可复现）

```powershell
# 分母：渲染层真实 channel 全量
$mp = 'src\renderer\src\lib\ipc\messagepack-channel-routing.ts'
$all = Select-String -Path $mp -Pattern "^\s*'([a-zA-Z-]+:[a-zA-Z0-9:_-]+)'," |
  ForEach-Object { $_.Matches[0].Groups[1].Value } | Sort-Object -Unique

# 分子：壳侧源码里出现过字面量的 channel
$handled = foreach ($f in (Get-ChildItem src\tauri\src\*.rs)) {
  Select-String -Path $f.FullName -Pattern '"([a-zA-Z-]+:[a-zA-Z0-9:_-]+)"' -AllMatches |
    ForEach-Object { $_.Matches.Groups[1].Value }
}
$handled = $handled | Sort-Object -Unique

"覆盖 $($handled.Where({$_ -in $all}).Count) / $($all.Count)"
```

> 这个分子是**偏高**的：只要源码里出现过该字符串就算覆盖，包括错误文案、注释、
> 以及「提到了但没实现」的情况。真实可用率只会更低，不会更高。
> 要更准就得起壳逐个 invoke —— 那是 §11.3 干的事，不能靠扫源码代替。

## 12. T-015 / T-016：按「真实调用方」补的两处

排序依据见 §11.1 —— 只看「谁真的在调」。`plugin:*`(43)、`ssh:*`(40) 数量最多，
但静态扫描零字面量调用方，本轮不碰。

### 12.1 T-015：`api:request`（4 个真实调用方，价值最高）

| 调用方 | 用途 |
|---|---|
| `lib/auth/oauth.ts:116` | OAuth 换 token |
| `lib/auth/copilot.ts:184` | GitHub Copilot 授权 |
| `lib/auth/workbuddy-signin.ts:60` | 登录 |
| `lib/auth/workbuddy-checkin.ts:84` | 签到 |

**为什么不能用 worker 的 `web/fetch`**（试过了，明确顶不上）：

| 限制 | 位置 | 后果 |
|---|---|---|
| 写死 `HttpMethod.Get` | `AgentRuntimeWebFetchExecutor.cs:116` | 发不了 POST |
| 只认 `urls` 数组 | 同上 | 接不住单 `url` + `headers` + `body` |
| HTML → markdown + 截断 | 同上 | 拿不到原始响应体 |
| 非 2xx 抛异常 | 同上 | 拿不到原始 statusCode |

**实现**：`src/tauri/src/http.rs`，依赖 `reqwest 0.12`（`native-tls`，对齐 Chromium 读系统根证书）。

三个照抄 Electron 的点：

- **只放行 http(s)**：`file://` / `javascript:` 必须拒，否则渲染层被注入就能读本地文件。
- **错误返回 `{ error }` 不抛异常**：四个调用方全是「先判 `error` 再判状态码」，抛异常会让它们炸在解构处。
- **`30s` 默认 / `120s` 上限 / `8MB` 上限**，与 Electron 同值。

**端到端实测**（CDP 打真实网络）：

| 用例 | 结果 |
|---|---|
| GET + User-Agent | `200` / `"Keep it logically awesome."` |
| POST JSON body | `200`，`{"hello":"老郑","n":42}` 原样回传 |
| `file:///C:/Windows/win.ini` | `{"error":"Only http(s) URLs can be requested"}` |
| `http://127.0.0.1:1/` | `{"error":"Failed to connect: ..."}` |
| 不存在域名 | `{"error":"Failed to connect: ..."}` |
| `timeout:1000` 打 5s 延迟接口 | `"Request timed out after 1000ms"` |

### 12.2 T-016：`update:*` 只做状态机外壳

**先划清边界**：Electron 的更新链路是 `updater.ts`(30 KB) + `updater-state.ts`(18 KB)，
基于 `electron-updater`，要处理差分下载、安装包校验、installer/green/compat 三种发行形态、
后台巡检节流、进度聚合、失败重试。**这是一整套发布系统，不是「跑通壳」该做的事。**
硬做等于重写发布链路，工程量和风险都远超本轮目标。

**但不做会留一个更坏的坑**：

```
use-app-updater.ts:68   try { const status = await invoke('update:status') } catch { /* 静默吞掉 */ }
```

`update:status` 走兜底被猜成 `update/status` → worker 无此方法 → 渲染层拿到错误 →
**catch 静默吞掉** → 用户看到的现象是「更新按钮永远没反应」，不报错、不提示、查不出原因。

所以 `updater.rs` 只做两件事：

1. 拦住 `update:*`，不让它们落到兜底猜测；
2. 返回 `{ success: false, error: "<人话>" }` —— `isFailure()` 会把它显示在更新面板里。

**明确不假装成功**：

> `update:status` 若返回 `success: true`，渲染层会 `applyStatus()` 把整份快照写进 state。
> 假快照意味着「当前 1.0.6、无可用更新」—— 用户会以为在用最新版，而根本没查过远端。
> **宁可显式报错，也不要给一个看起来正常的假象。**

`currentVersion` 读 `env!("CARGO_PKG_VERSION")`，不硬编码 —— 顺带把 R5/R7 的
「`package.json` 1.0.5 vs `Cargo.toml` 1.0.6」问题在壳侧收敛到单一来源。

实测：`update:status` → `{"success":false,"error":"`update:status` 尚未在 Tauri 壳侧实现…","currentVersion":"1.0.6"}`，18 个快照字段齐全。

> **坑**：`serde_json::json!` 宏里**重复键会静默覆盖**。第一版同时写了
> `"error": <文案>` 和快照字段里的 `"error": null`，后者把文案覆盖成 `null` ——
> `isFailure()` 照样拦得住，但用户看不到原因。单测
> `every_update_channel_reports_failure_not_silence` 就是为了钉住这条。

### 12.3 本轮明确「不做」的清单（以及理由）

| 域 | 数量 | 不做的理由 |
|---|---:|---|
| `plugin:*` | 43 | 静态扫描零字面量调用方；且是飞书/微信渠道，涉及第三方 SDK |
| `ssh:*` | 40 | 同上（但需注意动态拼接，见 §11.1 的警告） |
| `commands:*` | 5 | **全仓零引用**，连主进程都没实现，纯死 channel |
| `process:*` | 5 | 只有 `channels.ts` / routing 两处常量声明，零调用方 |
| `fs:save-image` | 1 | 同上，全仓仅 routing 一处声明 |
| `fs:download-file-copy` / `fs:import-profile-avatar` | 2 | §判定的死代码，早已确认 |
| `mcp:*` | 13 | 需要完整 MCP 客户端（stdio/SSE 传输 + 生命周期），是独立工程 |
| `terminal:*` | 6 | 需要 pty；`portable-pty` 在 Windows 上要 ConPTY，工作量独立 |

**这一节比「补了几个 channel」更重要** —— 它把「228 个缺口」翻译成了
「真正值得做的不到 30 个」，剩下的要么是死代码，要么是独立工程。
