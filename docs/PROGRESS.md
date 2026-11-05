# 开发进度

> 进度总览：每个迭代一行（迭代号 + Tag + 日期 + 简述），明细见 `docs/progress/` 下对应文件。
> 迭代收尾时：本表新增一行，并在 `docs/progress/` 创建对应明细（格式见 `docs/dev-workflow.md`）。

> **本仓编号规则与主仓不同**：迭代 `w3-iter-{M}`、需求 `T-{NNN}`（Tauri 的 T，**固定三位补零**，从 `T-001` 起）、分支 `dev/w3-iter-{M}`。
> 下文 v1 / v2 / v3 三张表是**从主仓带来的历史记录，本仓不再续写**；本仓的新迭代只进 `w3` 表。
> ⚠️ v2-iter-29 那批 `T-1 ~ T-15` 是主仓的临时需求编号，**不补零**，与本仓的 `T-001` 起不是一套。
> 权威见 `docs/iteration-naming.md`。

## w3 迭代（本仓）

> 本仓（wishful-work）自有迭代。主线先跑通 Tauri/Rust 壳，跑通前的改动不占迭代。

| 迭代 | 分支 | 日期 | 简述 |
|---|---|---|---|
| [w3-iter-1](plans/iter-w3-1/plan.md) | dev/w3-iter-1 | 2026-11-05 | 清债 + 同步主仓观感修复：T-064 ✅ 清 T-061 残留补丁 / T-065 ✅ 工具折叠抖动（主仓 S-315+S-319）/ T-066 待开工 请求头编辑器两态（主仓 S-317） |

> **跑通期的需求登记（2026-11-04）**：这几项属于「壳跑通」范围内，不占迭代号，直接记在本表下方。

| 需求 | 状态 | 内容 |
|---|---|---|
| T-001 | ✅ | Electron 内存采样被 logLevel 过滤；Tauri 侧补 `diagnostics:memory` 真实快照 |
| T-002 | ✅ | Tauri `memory.rs`：进程树采样 + WebView2 角色分类 + 5s/5min 监控 |
| T-003 | ✅ | 任务板两处宽订阅（`DispatchDialog` / `TaskDetailPane`）改签名订阅 |
| T-004 | ✅ | Tauri `log:*` 四个接口（`list-files` / `read-file` / `cleanup` / `write`） |
| T-005 | ✅ | IPC 缺口量化：338 channel，显式 26，猜测命中 22，真缺口 236 → 见 `tauri-missing-channels.md` |
| T-006 | ✅ | `fs:*` 21 个 + `shell:*` 2 个 + 3 个对话框；单测 8 个 |
| T-007 | ✅ | **58 个 MessagePack 事件此前全部发裸 JSON**，渲染端一个也解不开；补 `events.rs` + 机械化校验脚本 |
| T-008 | ✅ | `git:*` 32 个压到 5 个 worker 方法；`okMutation`/`fail` 形状逐字对齐；单测 9 个 |
| T-009 | ✅ | 兜底猜测层加可观测性：WARN 落盘 + 按域计数 + 诊断面板暴露 `unhandledChannels` |
| T-010 | ✅ | `web:fetch` 转发 + 字符串化 JSON 归一化（对齐 `normalizeNativeResult`） |
| T-011 | ✅ | **双壳共写同一个 `index.db`**：数据目录改 `.wishful-claw-tauri`，加 `shell.lock` 单实例锁 |
| T-012 | ✅ | `input-draft:*` 改本地文件实现；删掉 3 条指向不存在 worker 方法的错误映射 |
| T-013 | ✅ | `cron:*` 数据库半边（list/add/update/delete/toggle + 行→对象还原）；调度器未做 |
| T-014 | ✅ | **P0：`git::handle` 缺前缀守卫，吃掉 dispatch 后半段五层**；同时修正覆盖率分母（338 → 403） |
| T-015 | ✅ | `api:request` 通用 HTTP 转发（reqwest + native-tls）；oauth/copilot/workbuddy 四处登录依赖 |
| T-016 | ✅ | `update:*` 状态机外壳：拦住兜底猜测 + 明确失败文案；不做下载安装（发布系统独立工程） |
| T-017 | ✅ | **内存实测定性：无持续泄漏**（强制 GC 后回落至基线以下）；shim 快速路径 + `toBase64` O(n²) 修复；详见 `tauri-memory-report.md` |
| T-018 | ✅ | **品牌统一**：新增 `brand.rs` 作唯一真源；窗口标题 `心相智能助手` → `Wishful Claw`（与 Electron 对齐）；设 AppUserModelID 修任务栏归组 |
| T-019 | ✅ | **WebView2 数据目录隔离**：显式 `data_directory(<data_dir>/webview)`，不再落到 `%LOCALAPPDATA%\com.wishfulclaw.desktop` |
| T-020 | ✅ | **内存读数校准**：真因是采样时机（窗口后 56ms 就采，渲染进程还在解析 JS）而非权限；`FIRST_SAMPLE_DELAY=8s` 后与 PowerShell 逐进程吻合；worker 从进程表摘除去重；补 `PeakWorkingSetSize`；推翻并纠正「sysinfo 权限不足」的假结论 |
| T-021 | ✅ | **采样节流**：渲染层对 `diagnostics:memory` 零调用，却每 5s 全树枚举一次（实测 39ms/次 = 0.78% 单核常驻）。改为面板读取后 60s 内才快采，否则只在 5 分钟落盘点采。实测 CPU 降到 0%，日志不断 |
| T-022 | ✅ | **首次生产构建实测**：`vite build` → `dist-renderer` + `cargo build --release`。dev 176.5 MB vs prod 176.2 MB，**证伪「dev server 导致内存高」**；同时暴露 `index` chunk 5.37 MB、`setup` chunk 3.72 MB 的打包问题（应用层，独立需求） |
| T-023 | ✅ | **编译警告清零**（2 → 0）：`reset_unhandled_summary` 加 `#[cfg(test)]`（生产无调用方）；`project_dir` 原本是死字段，改为在「worker pipe」日志里真实输出，顺手多一条可排查信息 |
| T-024 | ✅ | **release 壳其实一直在加载 devUrl**（`custom-protocol` feature 从未启用 → `tauri::is_dev()` 恒真 → 永不内嵌前端资产）。`Cargo.toml` 补 `[features] custom-protocol`；`main.rs` 加编译期闸门（漏 feature 的非 debug 构建直接编译失败）；启动日志补打印 `tauri::is_dev()` 与 feature 状态。exe 5.4 MB → 9.49 MB，页面 URL 从 `127.0.0.1:5173` 变 `tauri.localhost` |
| T-025 | ✅ | **首次拿到真实主界面内存曲线**（此前 176 MB 全是 SplashPage）：生产构建静置 420 s，renderer 232.7 → 228.2 MB、全树 800 → 753 MB，**无泄漏**；再静置后全树 **675.6 MB**。Electron 生产版同机 25 h：全树 ~1962 MB、主窗口 renderer 821 MB。dev 模式比生产多约 60 MB |
| T-026 | ⬜ | **首屏 chunk 巨型单文件治理**（T-022 遗留）：`index` 5.15 MB 单文件，`MainLayout`（340 KB 源码）与 `SettingsPage`（674 KB）都是**静态 import**却互斥渲染。已用 sourcemap 定量（`gpt-tokenizer` 9.4%、`katex` 10.7%、`lucide-react` 10.5%），**尚未改 vite 配置**。`setup` 3.55 MB Monaco 已证实懒加载，非首屏开销 |
| T-027 | ✅ | **为了分析塞进 exe 的 sourcemap 忘了拿掉**：诊断时手工用 `--sourcemap` 构建了 `dist-renderer`（67.8 MB，其中 51.4 MB 是 `.map`），Tauri 把它整个 Brotli 压缩嵌进 exe，19.4 MB 里约 10 MB 是 sourcemap。换成 `electron-vite build` 的干净产物（28.56 MB，0 个 map）后 **exe 19.40 → 10.51 MB**。根因是 `dist-renderer` **没有任何脚本负责生成**（`tauri.conf.json` 只声明 `frontendDist`），全靠手工敲命令 |
| T-028 | ✅ | **`dist-renderer` 归位**（T-027 的根因修复）：新增 `scripts/build-frontend-tauri.mjs`（清旧产物 → vite build → 产物自检），`tauri.conf.json` 加 `beforeBuildCommand` 指向它，`npm run build:frontend:tauri` 可直接调。现在「产物里出现 `.map`」是**构建期断言**（exit 1），不再靠人记。实测：干净 123 文件/16.35 MB/0 map，`--sourcemap` 236 文件/67.80 MB/113 map 且带警告 |
| T-029 | ✅ | **worker 是真凶，连推翻两个假设**：worker private(252 MB) > WS(161 MB) 的倒挂引出的调查。① **Server GC 假设伪**：default 与 `gcServer=0` 完全相同（空闲 13.9 MB / 10 线程），强制 `gcServer=1` 才 22.8 MB / 30 线程 ⇒ 默认就是 Workstation GC，所以设 `DOTNET_gcServer=0` 无效。② **AOT 假设也伪**：用安装版 AOT worker 做 A/B，`managed` 三次独立启动（Debug×2 + AOT×1）**全是 212.7 MB**，AOT 只省 23 MB 工作集。⇒ 那 212 MB 是**真实数据**，不是 JIT/GC 开销，**别再在构建方式上花时间**。另发现 Tauri 壳跑的是 Debug 托管 worker（`resolve_worker_path()` 找不到 AOT 就回退 `bin/Debug`）。详见 `tauri-memory-report.md` §5.10 |
| T-030 | ⬜ | **【主仓应用层】Electron worker 托管堆 1060 MB 疑似泄漏**：`memory high role=worker pid=18300 managed=926.7MB`（11-04 10:34）→ `1062.9MB`（15:54），15 小时 +136 MB 且未回落；`heap` 908.9 → 1073.9 MB。**比整个 renderer（158–240 MB）还大，是本仓见到的最大单项**。属主仓范围，不在「跑通壳」内，需回主仓处理 |
| T-031 | ✅ | **【P0】2–4 GB 暴涨定位到 Worker，不是 renderer**：`~/.wishful-claw-tauri-dev/logs/2026-11-05.log` 实测 `01:39:17 worker ws=158.9MB` → `01:44:34 ws=2053.1MB managed=1313.4 heap=1561.3 frag=767.4 [memory high]`，5 分钟涨 1.9 GB 且 5 分钟后仍是 2050.4 MB **不回落**。同期 renderer `peak=1207.7` 但 `ws=252.8` ⇒ **renderer 是可回收峰值，不是泄漏**。**修复**：`worker.rs:288` 的 `resolve_worker_path` 原来硬编码只找 `bin\Debug`，改为 `["Release","Debug"]` 优先序（保留 Debug 回退，开发流程不受影响）。实测基线 `managed` **212.7 → 177.1 MB**、`ws` 168.9 → 152.5、`frag` 17.5 → 15.5。详见 `project-analysis-2026-11-05.md` §7.1 |
| T-032 | ⬜ | **【P0】截图 base64 在 Worker 里有 4–5 份并发副本**：`desktop-screenshot.ts:198` 生成 base64 → IPC 传输层一份 → `AgentRuntimeReverseRequests.cs:97` `result.Clone()` 深拷贝整棵树 → `AgentRuntimeDesktopExecutor.cs:205` `GetString` 再产一份新 string → `Encoding.cs:54` 写进 ArrayBufferWriter → `Encoding.cs:68` `RootElement.Clone()` 再深拷贝一次。反复截图 100 次 ≈ 450 MB 全落 LOH |
| T-033 | ✅ | **【P0】Worker LOH 压缩策略**：`frag=767.4 MB` 说明回收后空洞不归还。**修复**：新增 `AgentRuntimeDesktopExecutor.RequestLohCompaction()`，在 `DesktopScreenshot` / `CaptureAppWindow` 两处返回点设 `GCSettings.LargeObjectHeapCompactionMode = CompactOnce`（**不主动 `GC.Collect`** —— 只交出许可，让运行时决定时机，跑完自动复位） |
| T-034 | ✅ | **【P0】Worker GC 更积极归还内存**：**修复**：`WishfulClaw.Worker.csproj` 加 `<RuntimeHostConfigurationOption Include="System.GC.ConserveMemory" Value="5" />`，已确认落进 `runtimeconfig.json`。取 5 不取 9（Worker 常驻，9 明显吃 CPU）；**未设 `HeapHardLimit`** —— Worker 与 Electron/WebView2 抢同一台机器内存，硬限会让大任务直接 OOM。⚠️ 踩坑：`RuntimeHostConfigurationOption` 是 **ItemGroup 元素**，放 `PropertyGroup` 里报 `MSB4066`。**另推翻 T-029 的一半结论** —— T-029 的「构建方式无关」针对空闲基线（`managed` 恒 212.7 MB），而 2–4 GB 是运行期峰值，与 LOH 压缩策略强相关；T-031 实测 Release 后 `managed` 212.7 → 177.1 MB |
| T-035 | ⬜ | **【P1】meta 重复存储**：最大单条 meta 里 `toolCalls` 239 条/2.58 MB 与 `segments` 505 条/2.78 MB 是**同一批工具调用的两遍**。全库 `meta_bytes=450.6 MB` 中约 175 MB 是重复 |
| T-036 | ⬜ | **【P1】`SessionSummaryPanel` 全量回退带 LIMIT**：全库 124 会话中 18 个有摘要，其中 **13 个摘要落在最近 5 轮内**（走内存路径），**仅 5 个**触发全量 `db/messages-list`（无 LIMIT 的 `SELECT *`），合计 meta 仅 12.3 MB（最大 6.3 MB）⇒ **不是 2–4 GB 主因，已降级**。触发条件不是「没摘要」，而是 `max_turn - last_summary_turn > 5`（压缩后又聊了 5 轮以上） |
| T-037 | ⬜ | **【P1】`desktop:*` 在 Tauri 壳侧未实现** ⇒ 截图/点按在壳上不工作，「反复截图暴涨」场景只能在 Electron 侧复现 |
| T-038 | ⬜ | **【P1】4 个 msgpack 通道未映射**：`db:messages:{list-locator,list-page,request-context,window-around}:msgpack`。`bridge.rs:87` 只映射了不带 `:msgpack` 后缀的版本，实测 invoke 返回 `byteLength: 1`（空载荷） |
| T-039 | ✅ | **会话缓存驻留可观测**：`SystemModule.cs` 新增 `worker/session-cache`（`bridge.rs` 显式映射），返回 `sessionCount` / `totalWireMessages` / `topSessions`（最大 5 个）。配套 `SessionConversationManager.SnapshotSizes()` / `Count`。**实测空载 `sessionCount: 0`** —— 反向证实「纯切换会话不建条目」，滞留只来自**发过消息**的会话。探针：`.wishful-claw/notes/probe-session-cache.mjs` |
| T-040 | ✅ | **【本轮最重要】`SessionConversationManager` 闲置淘汰**：原来 `Remove` 只在「删会话」和「subagent/goal 结束」两处调用，发过消息的会话**跑完后永远占着**（解析后对象 + wire JSON 两份）。原设计假设「压缩只重置单会话，总量不会太大」—— 单会话成立、**多会话累加不成立**：压缩让 A 变小，从不让 B 退出；空闲 2 小时仍占用就是这个缺口。**修复**：① `IdleEvictionMs = 2 小时`（对齐真实痛点，30 min 会把「切回去继续聊」变成一次全量 DB restore）② `MaxRetainedSessions = 8` 容量闸 ③ 两档分开：`Sweep(keepKey)` 挂 `GetOrCreate`（时间+容量），`SweepIdle()` 由 `Program.cs` 的 `Timer` **每 10 分钟后台独立跑**（**只查时间不查容量** —— 后台不该无声清掉用户正在读的老会话）。丢弃安全：`AgentLoop.cs:89` 的 `MessageCount == 0` 会从 DB 懒恢复，只丢 status bar 的 cache 计数。保护 `__subagent__` / `__goal__` / `__default__` |
| T-041 | ✅ | **【P0】图片尺寸缓存钉死截图 data URL**：`use-image-display-src.ts` 的模块级 `imageDimensionCache = new Map<string, ImageDimensions>()` 永不淘汰，key 是 `src:${完整 data URL}` —— 一张截图钉住数 MB 直到进程退出，只换来 `{width,height}` 两个数。**修复**：新增 `shrinkCacheKey`（超 256 字符转摘要）+ 容量上限 200 条；`displaySrc` 处裸拼 `display:` 前缀统一走 `buildImageDimensionCacheKey` |
| T-042 | ✅ | **【P0】图片 data URL 在 render 体内反复拼接**：`resolveImageBlockSource`（`lib/tools/image-block-source.ts`）每次调用都执行 `data:${mediaType};base64,${data}`，一张 2520×1680 截图 ≈ 670 KB 新字符串；`DesktopActionToolCard.tsx` 在 `images.map` 里逐次调用，**流式期间每个 token 都重拼**，且 `key` 直接用了这个巨大字符串。**修复**：新增 `resolveImageBlockSourceMemoized`（WeakMap 按 `source` 对象缓存），调用点全部切换：`DesktopActionToolCard`（`imageSources` 移进 `useMemo`，key 改 `image.source.filePath ?? index`）、`content-renderer.tsx`、`ImagePluginToolCard`、`ToolCallCard/utils.ts`、`BrowserToolCard` |
| T-043 | ✅ | **会话缓存图片负载可观测**：`SessionConversation` 新增 `CountImagePayloadChars()` 统计 `_wireConversation` 里 image block 的 base64 字符总量；`SessionConversationManager` 加按图片计的入口；`SystemModule.SessionCacheSnapshot` 增 `TotalImagePayloadBytes` / `ImageHeavySessions`；`memory.rs` 的 worker 采样行追加 `sessions= wire= img=`。**实测空载 `sessions=0 wire=0 img=0.0MB`**。⚠️ 踩坑：`emit_log` 是**同步**函数、`capture` 才是 async，直接把 `capture_session_cache(worker).await` 写进 `emit_log` 报 E0425/E0728 —— 正确做法是在 `capture` 里取数存进 `Snapshot.session_cache`，`emit_log` 只读字段 |
| T-045 | 🟡→✅ | （历史诊断记录，最终实现见下方第二条 T-045）**组包路径每轮把全会话图片重拼 5.13x**（口径已修正，见行尾）：`OpenAIChatRequestBuilder` 每轮把历史里所有 base64 图重新拼成 `data:` URL。逐项归因实测（20 张 × 599,036 字符）：`GetString(data)` 23.96 MB、嗅探 0 B、闸门校验 23.97 MB、拼 URL 23.96 MB，加上 `Utf8JsonWriter` 写入与 `Encoding.UTF8.GetString` 整包回 UTF-16 各一份，合计 122.87 MB / 载荷 23.96 MB = **5.13x**。**这是结构性成本，不是某一处的 bug** —— 每次「UTF8 → UTF16 → UTF8」都要整段复制一遍 1.2 MB。⚠️ **口径纠正**：上一版拿 `payload.Length`（UTF-16 字符数）当字节数去除分配量，把倍数报成 10.26x，**正好虚高了一倍**。`.NET string` 每字符 2 字节，UTF-8 口径 10.26x == UTF-16 口径 5.13x。**修法方向**：让 `BuildRequestBody` 直接产出 UTF-8 字节（它本来就从 `Utf8JsonWriter` 来），配 `ByteArrayContent` 免掉末尾那次整包转换 | 
| T-046 | ⬜ | **【P1】单会话图片总量无上限**：`SessionConversation._wireConversation` 只增不减，截图结果原样进 wire，`ProviderContentHelpers` 只做格式校验不做历史裁剪。压缩时才占位化（`ContextCompression.ImagePlaceholder.cs`），两次压缩之间可以无限累加 |
| T-047 | ✅ | **LOH / 累计分配指标接入 Rust 采样行**：`memory.rs` 的 `WorkerRow` 增 `large_object_heap_bytes` / `total_allocated_bytes`（读 `worker/memory` 快照的 `largeObjectHeapBytes` / `totalAllocatedBytes`，老 worker 缺字段时 `num()` 落 0、采样行整段省略不打印无意义的 `loh=0`）。采样行变为 `... frag=... sessions= wire= img= loh= alloc_total=`。**为什么数这两个**：managed/heap 是快照，分不清「老对象赖着」（真泄漏）和「每次操作分配一大块、用完就死」（分配风暴）——后者 GC 后能落回去但 LOH 反复被撑大；`alloc_total` 两次相减就是区间真实分配量，反复截图场景下一旦是「每张图 × 数倍」，分配点当场现形。cargo build + 63 项测试全绿。**注意**：正在跑的 dev 壳还是旧代码，重启后生效 | 
| T-048 | ✅ | **`StripDataUrlPrefix` 零分配**：新增 `StripDataUrlPrefixSpan`，`DetectImageMediaTypeFromBase64` 改走 span + `stackalloc` + `Convert.TryFromBase64Chars`。**实测嗅探分配 0 B**（原为每张图两份 64 字符 string，量级小但确认归零）。踩坑：`ReadOnlySpan<char>` 没有 `Replace`（CS1929）；`Convert.FromBase64String` 只收 string，必须换 `TryFromBase64Chars` 才能真正零分配 | 
| T-049 | ✅ | **【P0】`request_debug` 每轮把整份 body（含全部历史截图 base64）经 MessagePack → IPC 发给 renderer**：`OpenAIChatProvider.cs:46` 传 `body`，`AgentStreamMessagePackEmitter.cs:303` `WriteString("body", ...)` 全量序列化。而渲染层 `debug-store.ts` 非 dev 模式本来就把 body 整个剥掉、dev 模式也只留最新一条 —— **这条链路上没有任何消费者需要完整 body**，却每轮都在付全额带宽。**修复**：新增 `RequestDebugBodyTrimmer`（结构化裁剪：解析 → 超 8 KB 的字符串值换占位 → 重新序列化），三个 provider 全部接入。**实测 11,983,135 → 2,695 字符（0.02%），13 项断言全绿**。⚠️ 不能用硬截断 —— 那会把 JSON 截成非法形态，面板 `JSON.parse` 直接失败 |
| T-050 | ✅ | **【P0】Tauri 壳对 `agent/stream` 做「解 MessagePack → 再编码」往返**：`worker.rs` 的 `dispatch` 先 `read_value` 建完整 `rmpv::Value` 树（每个 base64 字符串再复制一份），`main.rs:269` 又 `write_value` 编码回字节 —— 一整趟解码 + 一整趟编码，**只为拿回本来就在手上的字节**。会话里攒了截图时这帧十几 MB。**修复**：`EventSink` 增加原始字节参数，`dispatch` 对 `agent/stream` 走 `peek_event_name` 快路径（手写 MessagePack 游标，只读 map 头和 `event` 键，不建树），`main.rs` 直接 `base64::encode(raw)`。实测壳内**零重编码**。新增 6 个单测覆盖 map16 / str8 / 截断 / 各容器 skip |
| T-051 | ✅ | **既有测试并发缺陷**（T-050 顺带发现）：`log.rs` 的 `unhandled_summary_aggregates_by_domain` 与 `unhandled_summary_sorts_by_count_desc` 共用进程级 static 且都调 `reset_unhandled_summary()`，cargo 默认并行跑测试 ⇒ **全量跑必挂一条、`--test-threads=1` 必过**。**修复**：加一把 `SUMMARY_LOCK` 把「reset + 断言」圈成临界区（不关并行，避免拖慢全部测试）。并行连跑 3 次全绿 |
| T-052 | ✅ | **【P0】数据目录隔离从「靠自觉」改成「靠代码」**：从正在运行的正式版派生的 shell 继承 `WISHFULCLAW_DATA_DIR=C:\Users\<user>\.wishful-claw`，任何从这里起的 worker / 测试 / 探针都写 838 MB 真实库（11-05 一天内踩两次，T-044 只治了壳自身）。**三层固化，不依赖任何人记得**：① C# 侧 `WishfulClawDataDir` 新增实例身份（`WISHFULCLAW_INSTANCE_KIND`，未声明视为 prod）+ 源码树判据（上溯找 `src/runtime/WishfulClaw.sln`，源码树构建强制非 prod——声明 prod 也不信，因为那个声明多半是继承来的）+ 生产库自动改写到同级 `-dev`（stderr 留痕，不报错不阻断）；② 启动入口消毒：`dev-tauri.mjs` / `run-tests.mjs` 统一删掉继承的生产路径并声明 dev 身份；③ Electron 主进程 `native-worker.ts`（按 `app.isPackaged`）与 Rust 壳 `main.rs`（按 `is_dev`）显式喂身份。逃生舱 `WISHFULCLAW_ALLOW_SHARED_DATA_DIR=1`（与 Electron S-293 同名同义）。新增回归 `WishfulClaw.DataDirGuardRegressionTests` 10 项全过（含「未声明身份 + 继承生产路径」这条最贴近真实事故的用例）。实测：继承正式库环境变量直接跑 exe ⇒ 自动落 `.wishful-claw-dev`；`npm run dev:tauri` ⇒ worker `dbPath=...\.wishful-claw-tauri-dev\index.db` |
| T-053 | ✅ | **实验仓更名 Wishful Work**：exe `wishful-claw-shell.exe` → `wishful-work.exe`（Cargo 包名 / `brand::EXE_NAME` / `tauri.conf.json` productName / identifier / AUMID 同步），窗口标题、托盘 tooltip、HTML title、Electron 侧 `DISPLAY_NAME` 全部带 Work，与主仓正式版在任务栏 / Alt-Tab / 任务管理器物理区分。**刻意不动**：数据目录 `.wishful-claw`、IPC pipe 前缀、`WISHFULCLAW_DATA_DIR` 环境变量——落盘与通信端点改名只会造成环境漂移。坑：PowerShell `Set-Content -Encoding UTF8` 写 BOM，tauri 的 JSON 解析器拒收 |
| T-054 | ✅ | **Tauri 壳托盘 + 关闭最小化到托盘**（此前点 X 直接退出，与 Electron 行为不一致）：新增 `tray.rs`，`Cargo.toml` 开 `tray-icon` + `image-ico` feature。托盘菜单「显示/隐藏主窗口 / 退出」，左键单击 toggle（右键弹菜单），图标 `include_bytes!` 编译期嵌入。`CloseRequested` 一律 `prevent_close + hide`，退出只能走托盘菜单——对齐 Electron `main/index.ts` 的 close 拦截。dev 冒烟通过：日志 `托盘已创建`，数据目录走脚本固化的 `.wishful-claw-tauri-dev` |
| T-055 | ✅ | **托盘 / 窗口标题区分 dev 版**：`brand::display_name(is_dev)` —— dev 带后缀「Wishful Work (开发版)」，prod 用 `PRODUCT_NAME`，对齐 Electron 的 `isPackaged` 分支。落地在窗口标题（Alt-Tab / 任务栏）与托盘 tooltip（托盘悬停）。实测 dev 壳窗口标题 `[Wishful Work (开发版)]`。注意只管 OS 级标题，前端 TitleBar 自绘文案是渲染层的事 |
| T-056 | ✅ | **【P0】最小化→恢复后聊天被拉到底**：任务栏收起再打开，滚动位置丢失。根因——最小化/隐藏时 WebView2 把视口报成占位尺寸（实测 1680×1072 → 144×18，S-131 在 MainLayout 侧边栏上踩过同一坑），聊天列表的 ResizeObserver（`useMessageListScroll.ts:957`）与底部跟随 effect（`:943`）被点燃，`canAutoScroll()` 为 true 时无条件贴底。**修复**：`canAutoScroll()` 加「虚假视口守卫」——`document.hidden` 或 `innerWidth < 480` 时事件驱动的滚动处理全部跳过（判据与 S-131 同源：壳窗口下限 960，低于一半不可能是真实视口）；不拦用户主动的 scrollToBottom 按钮。任务栏行为保持系统默认（最小化），不做自定义隐藏切换——与 Electron 正式版一致，避免多一处两边差异 |
| T-057 | ✅ | **dev 端口与主仓物理区分：5173 → 5273**：`dev-tauri.mjs` 的「5173 有服务就复用」实际可能复用到主仓/正式版的前端服务——同一个 app 别的实例、别的数据目录，渲染层连到别人的 worker。三处同步（dev-tauri.mjs / vite.renderer.config.mts / tauri.conf.json devUrl），`WISHFUL_CLAW_DEV_PORT` 覆盖口保留。实测：壳正常起、5273 监听、5173 空闲 |
| T-058 | ✅ | **终端停止后壳残留**：Ctrl+C / 停终端只杀了 node 与 `shell: true` 的 cmd 包装层，壳（wishful-work.exe）和 worker 成孤儿——且 T-054 之后壳永不自行退出（点 X 藏托盘），孤儿永远活着。**修复**：`dev-tauri.mjs` 记录壳 spawn 引用，`shutdown` 对壳走与 vite 相同的 `taskkill /T /F` 进程树清理；壳正常退出时清引用避免重复杀。实测：起壳 → 停终端 → 壳与 worker 全清 |
| T-062 | ✅ | **【P0】最小化→恢复后窗口控制按钮 hover 卡死**（T-061 的遗留症状，同一根因的另一半）：鼠标停在小化按钮上 → 最小化 → 恢复，按钮**一直保持 hover 高亮**，鼠标其实早就不在上面；等多久都不会自己消失，必须二次移入再移出才清。**根因**：Chromium 的 `:hover` 由鼠标进入/离开事件驱动。最小化那一下窗口被系统夺走，`WM_MOUSEMOVE` / `WM_MOUSELEAVE` 全部断流，Chromium 收不到「离开」，于是把最后一次命中结果（悬停在最小化按钮）一直缓存着。它靠**下一个鼠标事件**纠正——但用户去点了任务栏，光标根本不在窗口上，这个「下一个事件」迟迟不来，于是一直错下去。**为什么 T-061 没顺带修好**：T-061 只挡住 resize，没碰鼠标事件；窗口尺寸不变 ≠ 鼠标状态会自己纠正。**修法**：恢复时往 `Chrome_RenderWidgetHostHWND` 投一个**落在视口之外**的 `WM_MOUSEMOVE(-100,-100)`——Chromium 命中测试不到任何元素，直接清空 hover 集合。**三个关键细节**：① 必须发给 `Chrome_RenderWidgetHostHWND`（渲染层），发给 `WRY_WEBVIEW` 或宿主窗口会被 Chromium 的宿主层吞掉，到不了渲染层；② 用视口外坐标而不是 `GetCursorPos()` 读真实光标——点任务栏后光标位置在不同显示器/DPR 下换算容易出错，而「视口外」这个语义永远成立（实测 `SetCursorPos` 在多屏环境下还会被系统限制）；③ 用 `WAS_MINIMIZED` 标志位串起所有恢复路径（`SC_RESTORE` 与 `WM_SIZE` 正常尺寸两条），`swap(false)` 保证一次最小化只清一次，拖边框改尺寸不会误触发。**实测**：① 真实用户路径（CDP 悬停按钮 → 点击 → 恢复）恢复后 `:hover = []`；② 模拟任务栏路径（PostMessage SC_MINIMIZE/SC_RESTORE）同样清空；③ 修复前对照：等 2 秒仍残留，修复后立即消失；④ T-061 滚动零漂移回归三连跑全绿（`st=3733` 全程不动）；⑤ cargo check 0 warning |
| T-063 | ✅ | **主仓需求同步评估**（只做分析，不改代码）：对比主仓 1.0.7 + v3-iter-8 规划，产出 `docs/upstream-sync-2026-11-05.md`。**核心发现：同步不是单向的** —— ① 主仓 → 本仓 5 组可同步（S-315/S-319 工具折叠抖动、S-317 请求头编辑器两态、S-316 请求头数据化、S-305 插件卡片通道、S-313/S-314 工作流与热记忆指针化）；② **本仓 → 主仓 3 条**（T-040→S-322、T-048→S-324、T-049→S-323，主仓 v3-iter-8 刀 6~8 来源就是对本仓的分析，本仓已实现、主仓未实现）；③ **S-318 授权类按兄弟要求整体不碰**（私有仓无合规压力）。**顺带发现本仓技术债**：T-061 声称「前端补丁全部回滚」，实测 `useMessageListScroll.ts:187/974/986/998` 的 T-056/T-060 补丁**仍在 HEAD 里从未撤过**——当时只 checkout 了 T-060v4 新增那部分。同源度实测：`components` 430 文件仅 19 个有差异 ⇒ 可按文件移植，不需整仓合并 |
| T-061 | ✅ | **【P0】最小化→恢复重刷/拉底/hover 卡死，一次性治本**（推翻 T-060 / v3 / v4 / v5 全部方案）：前三轮都在**症状出现之后**补救（冻结 scrollTop、禁言窗口、写回阅读位、SetIsVisible、SetBounds、补 mousemove），越补越乱，因为根因从未被拿掉。**真正的根因链**：最小化 → DefWindowProc 把宿主设成 0×0 → tao 的 WM_SIZE 照常转发 → wry 调 `put_Bounds` → **WebView2 按新 bounds 重排，页面收到 144×18 的 viewport** → 渲染层 ResizeObserver / 虚拟列表按 144×18 重算（行被卸载、内容高度骤减）→ 浏览器把 scrollTop 钳到底 → 恢复后行补回来但 scrollTop 已钳死。**关键认知**：`SetIsVisible(false)` 挡的是「绘制」不是「排版」——页面照样收到小视口，也照样重算；这就是加了 SetBounds 之后仍不对的原因（那只是恢复后又调了一次 bounds，中间那次致命重排已经发生）。**正解**：在 `put_Bounds` 之前把尺寸变化吃掉。`SetWindowSubclass` 拦 `WM_SIZE`：① `SIZE_MINIMIZED` **不往下传**，改为把 webview bounds 钉成「最小化前的客户区」；② 退化成 0×0 / ≤1px 的中间态同样吃掉；③ 正常尺寸变化放行并记录新尺寸。窗口最小化本身仍走系统默认（任务栏图标保留，与 Electron 一致）。**前端补丁全部回滚**——页面从头到尾收不到 resize，滚动位置天然不动，一行补丁都不需要。**实测（CDP 高频曲线 + PostMessage SC_MINIMIZE/SC_RESTORE 真实路径）**：曲线从头到尾只有一条 `vw1440x940 st=3733 sh=7465 ch=690`，零漂移、零 resize、hover 状态干净（`document.querySelectorAll(':hover')` 为空）；IsIconic 全程 False→True→False 证明窗口确实最小化过。三连跑一致 |
| T-060v4 | ❌ | **方案作废，被 T-061 取代**：在 v3 基础上补 `controller.SetBounds()` 修「恢复后视口卡 144×18」，并加前端「占位首帧记录 st + 恢复帧 rAF 写回」。**双重误判**：① 壳层 SetBounds 只是恢复后又补一次 bounds，中间那次 144×18 重排已经发生，滚动位置照样丢；② 前端写回是给症状打补丁。另顺带加了 `refresh_hover`（补发 WM_MOUSEMOVE）——同样无效，因为 IsVisible 来回切本身会打断 hover 状态机 |
| T-060v3 | ❌ | **方案作废，被 T-061 取代**：`SetIsVisible(false)` 前置隐藏 + 恢复 `SetIsVisible(true)`。**核心误判**：以为 IsVisible 能挡住占位视口，实际它只挡绘制不挡排版，页面照样收到 144×18。且 v3 的「实测零漂移」是假阳性——验证脚本走 `ShowWindow(SW_MINIMIZE)`（WM_SIZE 路径），而真实用户点击走 `WM_SYSCOMMAND`，两条路径行为不同 |
| T-060 | ❌ | **方案作废，被 T-061 取代**（原记录保留作诊断史）：① **窗口行为定型仍有效**——最小化就是最小化（任务栏图标保留），只有点 X 才藏托盘；顺手修了 `window:maximize` 已最大化时误调 `unminimize` 的 bug。② **滚动修法已作废**：当初在 `useMessageListScroll.ts` 的 ResizeObserver 里做「冻结 scrollTop + 两段复位」，本质是症状补丁；T-061 证明页面压根不该收到那个 resize |
| T-059 | ⚠️ | **方案作废，被 T-060 取代**：「剥 MINIMIZEBOX/MAXIMIZEBOX」实测确实让任务栏点击不再最小化，但**同时也让它什么都不发**——兄弟定义的预期是「点缩小任务栏还在，点关闭才只有托盘」，剥位方案实现不了且不必要（最小化本来就是系统默认，T-059 当初对「正式版行为」的判断有误）。`brand::strip_minmax_box_bits` 及常量保留为位运算参照（`#[allow(dead_code)]`），无调用方 |
| T-056 | ❌ | **已被 T-061 取代**：`canAutoScroll` 加「虚假视口守卫」（`innerWidth < 480` 跳过自动贴底）。方向对了一半——发现占位视口是问题源头，但修在渲染层，属于症状层。T-061 证明只要壳层不让 resize 传下来，这类守卫一个都不需要 |
| T-045 | ✅ | **【P0】provider 组包路径的 base64 放大收口**：20 张截图（真实量级）每轮组包实测 **5.13x → 2.59x**（UTF-16 口径；早期误报 10.26x 是把 string.Length 当字节数，.NET string 是 UTF-16 每字符 2 字节）。**三层修复**：① 探测与写入合并——原写法 `HasImageBlock`（决定分支）+ `WriteToolImageParts`（写入）各自调判据，同一张图每轮取两遍 1.2 MB 的 data；改为 `BuildSendableImages` 一遍判完、结果列表直接喂写入侧。② 消灭 UTF-16 URL 中间串——`data:` 前缀与 base64 都是纯 ASCII，没必要先拼成 1.2 MB 的 UTF-16 string 再让 writer 整串转码；新增 `SendableImage`（载荷+媒体类型）+ `WriteDataUrlUtf8`（stackalloc 前缀 + ArrayPool 缓冲 + 逐字节截取，直写 `Utf8JsonWriter`）。③ `HasImageContent` 降级为「只判形态」——修前它对 `source.data` 调 `GetString` 只为判非空，白取一份 1.2 MB；现在只看 `ValueKind == String`，空串/脏图由 `BuildSendableImages` 筛（曾评估「降级判据」方案并放弃，见 T-045 旧记录——放弃的是削判据，这次削的是重复调用）。**回归**：RequestBuildAllocation 6 项 + ImageInput 62 + ImageMediaGate 38 + CompactionImagePlaceholder 26 + RequestDebugTrim 13 + SessionHistory 40 + MessageParts 68 + ProviderRejection 43 + ProviderHeader + JsonHelpers 28 + ReadImage 77 全绿 |
| T-044 | ✅ | **【P0】dev 壳读到正式库**：`~/.wishful-claw-tauri-dev` 隔离失效，dev 壳加载了正式库。**根因两处，均在 `src/tauri/src/main.rs`**：① 宿主正式版注入的 `WISHFULCLAW_DATA_DIR` 被 `Start-Process cmd.exe` 继承到子进程；② `let data_dir = resolve_data_dir(is_dev)`（L172）**在设环境变量之前调用**，而 `resolve_data_dir` 第一件事就是读该变量（L486），后面再 `set_var` 已经晚；且 `if std::env::var(...).is_err()` 的判据是「变量存在就跳过」。**修复**：把 `resolve_data_dir(is_dev)` 移到覆盖之后 + 无条件覆盖 + 在 `resolve_data_dir` 内加运行时断言（dev 模式解析出正式目录直接失败退出）。**验证**：故意保留 `WISHFULCLAW_DATA_DIR=C:\Users\龚翼\.wishful-claw` 启动，壳正确落在 `-tauri-dev` |

## v1 迭代（MVP）

| 迭代 | Tag | 日期 | 简述 |
|---|---|---|---|
| [迭代1](progress/iter-1.md) | v0.1.0 | 2026-07-20 | 项目骨架 |
| [迭代2](progress/iter-2.md) | v0.2.0 | 2026-07-21 | AI 服务商 + 模型管理 |
| [迭代3](progress/iter-3.md) | v0.3.0 / v0.3.1 | 2026-07-21 | Agent Loop + 对话 |
| [迭代4](progress/iter-4.md) | v0.4.0 | 2026-07-22 | 工具链（最小集） |
| [迭代5](progress/iter-5.md) | v0.5.0 | 2026-07-22 | 项目注册 + 会话历史 |
| [迭代6](progress/iter-6.md) | v0.6.0 | 2026-07-23 | 人格系统 |
| [迭代7](progress/iter-7.md) | v0.7.0 | 2026-07-23 | 记忆系统 |
| [迭代8](progress/iter-8.md) | v0.8.0 | 2026-07-23 | 集成验证 |

## v2 迭代

| 迭代 | Tag | 日期 | 简述 |
|---|---|---|---|
| v2-iter-1 | — | — | 无进度记录（规划见 iteration-plan.md） |
| [v2-iter-2](progress/v2-iter-2.md) | v2.2.0 | 2026-07-2? | 缓存命中率修复 + LLM 上下文压缩 + 版本号统一 |
| [v2-iter-3](progress/v2-iter-3.md) | v2.3.0 | 2026-07-2? | Infrastructure 层拆分 + DeepSeek 缓存命中率深度修复 |
| v2-iter-4 | — | — | 无进度记录（规划见 iteration-plan.md） |
| [v2-iter-5](progress/v2-iter-5.md) | v2.5.0 | 2026-08-03 | 渠道配置测试与完善 |
| [v2-iter-6](progress/v2-iter-6.md) | v2.6.0 | 2026-08-04 | SSH 远程执行 + Agent 终端旁观 + 项目档案 |
| [v2-iter-7](progress/v2-iter-7.md) | v2.7.0 | 2026-08-04 | 主聊天折叠块模式 |
| [v2-iter-8](progress/v2-iter-8.md) | v2.8.0 | 2026-08-05 | 计划模式（人机协同执行引擎） |
| [v2-iter-9](progress/v2-iter-9.md) | v2.9.0 | 2026-08-07 | Goal 模式自动编排 + 系统完善 |
| [v2-iter-10](progress/v2-iter-10.md) | v2.10.0 | 2026-08-08 | 全局会话 + 项目编排工具 |
| [v2-iter-11](progress/v2-iter-11.md) | v2.11.0 | 2026-08-09 | Native AOT 打包 — SqlSugar → Microsoft.Data.Sqlite 迁移 |
| [v2-iter-12](progress/v2-iter-12.md) | v0.2.12 | 2026-08-14 | Goal 生命周期一致性、可审计历史与运行态修复 |
| [v2-iter-13](progress/v2-iter-13.md) | v0.2.13 | 2026-08-14 | OpenAI Responses API + 请求超时配置 + 文件树/输入框/设置页收口 |
| [v2-iter-14](progress/v2-iter-14.md) | v0.2.14 | 2026-08-17 | 历史消息反向分页 + 滚动修复 + 侧边栏收起图标统一 |
| [v2-iter-15](progress/v2-iter-15.md) | v0.2.15 | 2026-08-18 | 快捷键系统 + 快速启动器 + 剪贴板增强 + 开机启动 |
| [v2-iter-16](progress/v2-iter-16.md) | v0.2.16 | 2026-08-19 | 左侧面板整理 + use_capability 工具发现增强 |
| [v2-iter-17](progress/v2-iter-17.md) | v0.2.17 | 2026-08-20 | 缺陷修复迭代 |
| [v2-iter-18](progress/v2-iter-18.md) | v0.2.18 | 2026-08-20 | 429 重试配置化 + 输入框状态独立显示 + 默认模式工具审批 |
| [v2-iter-19](progress/v2-iter-19.md) | v0.2.19 | 2026-08-23 | Goal 编排记录可视化 + 三层生命周期收口 |
| [v2-iter-20](progress/v2-iter-20.md) | v0.2.20 | 2026-08-24 | 审查修复 · 安全与运行时健壮性 |
| [v2-iter-21](progress/v2-iter-21.md) | v0.2.21 | 2026-08-25 | 设置页重构 + 运行时健壮性补强 |
| [v2-iter-22](progress/v2-iter-22.md) | v0.2.22 | 2026-08-27 | 微信/飞书渠道与定时任务打磨 |
| [v2-iter-23](progress/v2-iter-23.md) | v0.2.23 | 2026-08-29 | 会话可靠性与缺陷收口 |
| [v2-iter-24](progress/v2-iter-24.md) | v0.2.24 | 2026-09-05 | 全局产品经理 Agent + 会话临时 Todo |
| [v2-iter-25](progress/v2-iter-25.md) | v0.2.25 | 2026-09-07 | 微信渠道全局会话闭环 |
| [v2-iter-26](progress/v2-iter-26.md) | v0.2.26 | 2026-09-09 | 桌面自动更新体验收口 + 4 项 Obsidian 待办 + 项目变更面板 |
| [v2-iter-27](progress/v2-iter-27.md) | v0.2.27 | 2026-09-11 | 更新弹窗全屏阅读 + 扩展互斥切换 + 会话 Todo 闭环 + 日志/数据目录隔离 + 粘贴撤销修复（Provider fallback 移交 iter-28） |
| [v2-iter-28](progress/v2-iter-28.md) | v0.2.28 | 2026-09-13 | 模型用量统计面板 + 工具可见性收敛到注册期声明 + 渠道设置全局化 + 内置服务商懒物化 + 聊天执行态渲染修复 + 使用指引与补位模型 |
| [v2-iter-29](progress/v2-iter-29.md) | v0.2.29 | 2026-09-15 | S-16~S-25 十项正式需求 + T-1~T-15 十五项临时需求 + 渠道配置页改版 + 限额自动接管收口 |
| [v2-iter-30](progress/v2-iter-30.md) | v0.2.30 | 2026-09-16 | 工具输出落盘 spill + 免费对话页 + 聊天窗跳动收口 + 工具可见性体系收口（preset 退役）+ 会话 todo 每轮注入 + 配对错自愈 |
| [v2-iter-31](progress/v2-iter-31.md) | v0.2.31 | 2026-09-18 | 死代码清理 + 代码图谱核心化 + 子代理轮次与报告回传 + 时间戳/排队/终端/权限档/剪贴板/文档预览/更新巡检七项修复 + 服务商推荐分组 |
| [v2-iter-32](progress/v2-iter-32.md) | v0.2.32 | 2026-09-19 | 沙箱模式（工具参数路径边界校验）+ 会话级上下文上限与压缩阈值滑条 + 聊天窗最低宽度保护 + 输入框/审批弹窗/提示条收口 + memory_hot_write 三处修复 |
| [v2-iter-33](progress/v2-iter-33.md) | v0.2.33 | 2026-09-20 | cron 工具对全局会话开放 + Grep 通配符修复 + 记忆系统治理（整理 400 / 召回 / 呈现 / 分页 / 时间筛选 / 多关键词）+ 上下文压缩滚动摘要 + 沙箱放开数据根与项目创建父目录 + 主窗口快捷键与开机静默 + 服务商页收口 |
| [v2-iter-34](progress/v2-iter-34.md) | v0.2.34 | 2026-09-22 | 官网首版（四页面 + 下载区 + 更新日志）+ 全局请求上下文上限 + agent 常驻终端（可起 / 可读 / 可停）+ 更新机制改 6h 巡检与顶栏图标 + 消息分叉 + shell 停止进程生效 + 朗读音色可配 + 流式正文不被工具卡 / 思考块劈开 + 流式渲染降级 + 聊天窗最低宽度 + 消息操作按钮组死链清理 |
| [v2-iter-35](progress/v2-iter-35.md) | v0.2.35 | 2026-09-23 | 首次加载剥掉快照带入的旧 usage（重启后首条消息不再误触发压缩）+ 流式段按 (iteration, type) 定位（思考 / 正文不再被劈开） |
| [v2-iter-36](progress/v2-iter-36.md) | v0.2.36 | 2026-09-29 | 官网成完整更新源（清单驱动 + 下载三件套 + ICP / 公安备案）+ Read 读图 / 读视频 + 文件搜索接入 es.exe 自渲染 + 微信「正在输入」+ 渲染降级与滚动回跳收口 + 终端选项卡随进程关闭 + 内置产出物沙箱放行 |
| [v2-iter-37](progress/v2-iter-37.md) | v0.2.37 | 2026-10-08 | 外部投递统一走会话绑定（修多会话模型串台与手切被顶）+ 压缩后中断重发不再误触发压缩 + 通用生图不要求单独配图像模型 + 生图卡片就地出口与 SaveImage + 关于页接官网与指引改指官网 + 死配置清扫（渠道工具开关 / 新会话默认模型 / AI 生成人格入口）+ 设计系统文档 + AI 辅助创建人格改形态（入口进新增人格页）+ 辅助通道补头链与 persona 生成退出后端 + DeepSeek 默认协议切 OpenAI Chat + OpenCode Go 清单全量刷新 + 人格两层作用域与保存回环修复 |
| [v2-iter-38](progress/v2-iter-38.md) | v0.2.38 | 2026-10-09 | 应用内更新链路四处缺陷（差分 blockmap 保留 5 版 / 更新说明兜底拉取 / 多区间差分无进度 / 安装闸门改判事实）+ 主链流式头链 5 份收敛到 `ProviderHttpHeaders` + 图片生成模型设置落到「模型管理」第四档 + 聊天窗流式留白真修 + 渠道空闲后首条消息误报修复 + 子 Agent 排队态可见与卡片贴底 + 后台子 Agent「完成会自动唤醒」规则补进提示词 + `JsonHelpers.GetBool` 宽松解析字符串化布尔（S-172 ~ S-181；S-174 绘图工作台暂缓移出） |
| [v2-iter-39](progress/v2-iter-39.md) | v0.2.39 | 2026-10-14 | 沉淀迭代：缺陷收口与体验打磨 —— 官网下载统计与加速站下载（S-182 / S-186）+ 全局 PM 对项目会话的掌控（S-188 / S-189）+ 子 Agent 异常退出收敛（S-191）+ 停止后队列自动续（S-192）+ 用量统计可重置与 token 单位统一（S-193 / S-194）+ 桌面工具卡片状态渲染修复（S-195）+ 消息耗时 `481h56m` 修复（S-196）+ 状态栏动态耗时（S-197）+ 内置 provider 链接刷新（S-198）+ `Grep`/`Glob`/`LS` 支持单文件目标（S-200）+ 小米 MiMo 清单刷新（S-201）+ 主动取消不再按「出错」收尾（S-202）+ 项目档案页与内置人格精简（S-183 / S-184 / S-185）+ Git 选项卡收敛（S-187）（S-182 ~ S-202；S-199 待裁定） |
| [v2-iter-40](progress/v2-iter-40.md) | v1.0.0 | 2026-10-21 | **产品转正 1.0.0** —— 官网与 README 文案重写 + 首屏背景动画 + 页脚贴底（S-203 / S-205 / S-206）+ 「清空会话」改为真删库并补浮窗入口（S-204）+ 沙箱越界可申请临时关闭（S-207）+ 自动压缩抢跑修订（S-208）+ 空回复催办（S-209）+ 折叠块收尾按事实显示、中断补耗时（S-210 / S-215）+ 渠道入站图片（S-211 / S-212 / S-213）+ 关于页指引并入官网（S-214）+ 内置浏览器设备仿真与站内跳转不再整页重载（S-216）（S-203 ~ S-216，14 条；S-213 下载层留待发布后实测） |

## v3 迭代（正式版）

> 产品转正后开的新代际，自 `v1.0.1` 起。代际规则与产品版本的对应关系见 `docs/release-workflow.md` 第二节。

| 迭代 | Tag | 日期 | 简述 |
|---|---|---|---|
| [v3-iter-5](progress/v3-iter-5.md) | v1.0.5 | 2026-11-01 | 通信回执闭环 + 桌面坐标参照系 + 渲染链「每帧重做」收口 —— 全局会话与项目会话通信三连：派活消息不再裸文本（S-278）+ 普通消息也能回执、另建 `global_message_dispatches` 零迁移（S-279）+ 回执不再押在 agent 自觉上（S-280）+ 真机暴露的需求未达成补课（wire 带 `dispatchId` + 回执卡片化）+ 桌面：相对坐标 / 截图网格 / 窗口枚举（S-272 第二段）+ 自家窗口元素树走 CDP（S-273 段 A）+ 截图链路四刀：image 块不再被 32 KB 截断（S-290）、图片能放大到 1:1（S-288）、`path` 参数不再被吞（S-268）、卡片点开是图片预览（S-294）+ 助手消息块拆 `message_parts` 零迁移（S-285）+ 换数据目录不再静默退出（S-282）+ 内存定性为「每帧重做」并收口（S-247 / S-297，跑完能还）+ 折线图圆点与截图尺寸显示修正（S-289 / S-286）（12 条实施 / 撤销 1 条 S-281；移交 v3-iter-6 六条：S-277 / S-291 / S-293 / S-295 / S-296 + S-265） |
| [v3-iter-4](progress/v3-iter-4.md) | v1.0.4 | 2026-10-30 | 插件基座落地与上下文链路收口 —— 插件基座五条：清单扩展 + 视图独立窗口 + 资产下载器 + 录音采集 + 安装确认与卸载清理（S-240 ~ S-244，含 S-243 探路）+ 400 与脏图五层收口（S-261 / S-262 / S-263 / S-264 / S-266 / S-267）+ 摘要请求 429 按人家说的等（S-269）+ 压缩对 image block 就地占位化（S-275）+ 窗口判据只数真实用户消息（S-276）+ 截图落盘返回路径（S-283 / S-284，真库 −90.2%）+ 长文本流式崩溃级重渲染修复（S-274，3.85 GB → 1.3 GB）+ 纯文本档换形态（S-248）+ 超长文本静止（S-256）+ 工具中文名补到 124 条含 C# 侧与状态栏（S-270）+ 失败工具不再跳出折叠（S-271）+ 桌面坐标参照系第一段（S-272）+ 资源与诊断页签（S-247）+ 浏览器保活池上限 2（S-260）（24 条实施；移交 v3-iter-5 共 15 条含 S-272 第二段） |
| [v3-iter-3](progress/v3-iter-3.md) | v1.0.3 | 2026-10-28 | 存量修准与大文件拆分 —— 文件搜索失败三态分离、该拉起自动拉起（S-253）+ 聊天窗顶部吸附条补图片与粘贴块（S-255）+ 右侧面板跨会话串扰（S-259）+ 「清空会话」补二次确认并统一三处措辞（S-258）+ 更新说明二次打开空白（S-234）+ 内置浏览器清除浏览数据（S-235）+ Read 读图被误判（S-236）+ HTTP 400 不再盲目重试（S-237）+ 耗时读数去小数、补天并秒常驻（S-245 / S-254）+ 脏图片块不再污染历史（S-246）+ 粘贴块补字数统计（S-257）+ 39 处超 500 行文件拆分（S-249 ~ S-252）（16 条实施；基座五条 S-240 ~ S-244 与 S-247 / S-248 / S-256 / S-260 结转 v3-iter-4） |
| [v3-iter-2](progress/v3-iter-2.md) | v1.0.2 | 2026-10-27 | 官网用户反馈登记：提交 · 后台审核 · 首页公开展示（含独立反馈服务与本地一条命令启动，S-226）+ 官网「能干什么」改 banner 切换（S-227）+ 聊天窗时间轴渲染详细度三档（纯文本 / 紧凑 / 详述，全局设置 + 聊天窗入口，S-225）（S-225 ~ S-227，3 条实施；S-230 / S-233 / S-234 结转 v3-iter-3，S-232 无限期搁置） |
| v3-iter-1 | v1.0.1 | 2026-10-26 | 更新安装沿用历史安装范围与路径（S-217）+ WorkBuddy 账号接入（国内版 / 国际版，S-218 / S-229）+ 同 turn 多次编辑同一文件报 SharingViolation（S-219）+ 内置浏览器刷新按钮改硬刷新（S-220）+ 官网右侧悬浮联动导航与回到顶部按钮（S-221 / S-228）+ 聊天窗时刻统一为时分、跨天补日期（S-222）+ dev 实例项目级数据目录隔离（S-223）+ 聊天图片落盘按月份桶、DB 只存路径（S-224）+ 运行时附加块改为后置，修第三方会话标题污染（S-231）（S-217 ~ S-231，11 条） |
