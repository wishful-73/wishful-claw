# Wishful Work 全面分析（2026-11-05 第二轮）

> 承接 `project-analysis-2026-11-05.md`。上一轮把 2–4 GB 定位到 Worker 并修了
> Release 构建 / LOH 压缩 / GC 策略 / 会话淘汰四刀；本轮继续往下挖**「为什么反复截图
> 就能几分钟涨到 GB」**这条链路，并修掉两个让排查失效的问题：dev 壳读了正式库、
> 图片计量只验到空载 0。

## 0. 结论先行

本轮查到的是**一条完整的、可解释的放大链路**，不是零散的疑点。**核心实测数据：组包路径放大 10.26 倍。**

| # | 环节 | 量级（一张 2520×1680 PNG 截图） | 状态 |
|---|---|---|---|
| 1 | 截图 base64 驻留 wire | ≈ 670 KB / 张，**永不淘汰** | 设计如此（模型要看图），靠压缩占位化收口 |
| 2 | 每轮组包重拼 `data:` URL | 每张图每轮 +670 KB 瞬时 | T-042 已修 renderer 侧；**worker 侧仍在** |
| 3 | 图片尺寸缓存 key = 完整 data URL | 每张图钉住数 MB 到进程退出 | ✅ T-041 已修 |
| 4 | render 体内逐 token 重拼 | 流式期间每 token 一次 | ✅ T-042 已修 |
| 5 | 会话驻留无淘汰 | 发过消息的会话跑完永远占着 | ✅ T-040 已修（2h + 8 会话） |

**关键判断：反复截图暴涨，主因是 1 + 2 叠加，不是 renderer。**

一张截图在 worker 里同时存在：
- `_wireConversation` 里的原始 JSON（含 base64，永久）
- `_conversation` 里解析后的对象
- 组包时新建的 `data:{mediaType};base64,{data}` 字符串（**每轮每图一次**）
- `Utf8JsonWriter` 写入的请求体缓冲（整份会话，含所有历史图）

第 4 项是最容易被低估的：**它的大小 = 全会话所有图片之和**，而不是单张。
截 20 张图后，每一轮请求都要重建一份 ~13 MB 的请求体；密集截图 + 迭代推理时，
这些缓冲会同时在 LOH 上叠几代，这正是「几分钟 2–4 GB」的形状。

## 1. 本轮修复

### 1.1 T-044：dev 壳读到了正式库（P0，已修并验证）

**症状**：`~/.wishful-claw-tauri-dev` 隔离失效，dev 壳加载正式库数据。

**根因两处，均在 `src/tauri/src/main.rs`**：

1. **环境变量继承**。宿主正式版给我这个 shell 注入了
   `WISHFULCLAW_DATA_DIR=C:\Users\龚翼\.wishful-claw`，用 `Start-Process cmd.exe`
   启动时被继承到子进程。
2. **解析顺序反了**。原逻辑：
   ```rust
   let data_dir = resolve_data_dir(is_dev);        // L172 ← 先解析
   if std::env::var("WISHFULCLAW_DATA_DIR").is_err() {  // L181 ← 后设
       std::env::set_var("WISHFULCLAW_DATA_DIR", dev_dir);
   }
   ```
   而 `resolve_data_dir` 第一件事就是读这个变量（L486）。**先读后设，等于没设。**
   更糟的是判据写的是 `is_err()` —— 「变量存在就跳过」，而它恰恰存在（是正式库那个值）。

**修法**：
- 把 `resolve_data_dir(is_dev)` 调用移到环境变量覆盖**之后**；
- `is_err()` 改为**无条件覆盖**（dev 模式下由壳自己说了算，不继承宿主）；
- `resolve_data_dir` 内加运行时断言：dev 模式下若解析出的目录与正式目录相同，直接失败退出。

**验证**：故意保留 `WISHFULCLAW_DATA_DIR=C:\Users\龚翼\.wishful-claw` 启动，
日志确认落在 `C:\Users\龚翼\.wishful-claw-tauri-dev`：

```
[shell] Wishful Claw 1.0.6 启动｜模式: dev（tauri::is_dev=true，custom-protocol=false），
项目数据目录: .wishful-claw-tauri-dev，全局数据目录: C:\Users\龚翼\.wishful-claw-tauri-dev
```

**教训**：凡是「读环境变量决定路径」的函数，调用点必须排在「写环境变量」之后。
顺序错了不会报错，只会静默用错目录 —— 这类 bug 靠读代码很难发现，只能靠断言兜住。

### 1.2 T-043：图片负载计量（已补测试）

上一轮加了 `CountImagePayloadChars()` 与 `memory role=worker … img=` 采样行，
但只验到空载 `sessions=0 wire=0 img=0.0MB`。**「恒为 0」和「真的没图」在观测上一样**，
测不出区别就等于没测。

修完 `memory.rs` 的编译错误（`emit_log` 是同步函数，`capture_session_cache` 是 async，
必须由 `capture` 取数存进 `Snapshot.session_cache`，`emit_log` 只读字段）后，
新建回归套件 `tests/WishfulClaw.SessionCacheAccountingRegressionTests`，14 项断言覆盖：

- 空会话归零；
- **有图必须数得出来**（不是恒 0）；
- 数量级随图片大小走（挡住「写死常数」的假通过）；
- 纯文本不进图片账；
- 混合会话只算带图的那条；
- `Append` 累加、`Clear` 归零。

实测 `passed: 14, failed: 0`。

## 2. 为什么 Worker 是主战场

### 2.1 截图进 wire 的完整路径

```
desktop-screenshot（渲染层/主进程）
  → AgentRuntimeDesktopExecutor.Encoding.cs:CreateScreenshotContent
      writer.WriteString("data", data)        ← base64 进 image source（永久）
      writer.WriteString("filePath", filePath) ← S-284 补，给剥离器认
  → AgentLoop.cs:652
      wireConversation.Add(CreateToolResultsWireMessage(pairedResults))
  → SessionConversation._wireConversation      ← 永久驻留，只有压缩才会占位化
```

**wire 层是刻意不剥 base64 的**（`SessionConversation.cs:474-477` 注释）：
模型要看图，落库时才由渲染层剥掉。所以「磁盘库只有 3.3 MB base64」与
「运行时占 GB」并不矛盾 —— 这是同一份数据的两条不同生命周期。

### 2.2 每轮都在重建的请求体

`AgentLoop.RunProviderTurnAsync`（AgentLoop.cs:820+）每轮迭代都走：

```csharp
var wireConversation = InjectSessionTodo(parameters, conversation, state);   // 临时副本
wireConversation = InjectSubAgentTurnReminder(...);
wireConversation = InjectEmptyTurnNudge(...);
wireConversation = InjectSandboxTransition(...);
wireConversation = StripImagesWhenModelCannotSee(...);   // 仅模型不支持视觉时才剥
wireConversation = InjectProviderRejectionNotice(...);
→ OpenAIChatProvider.ExecuteTurnAsync(..., wireConversation, ...)
→ OpenAIChatRequestBuilder → BuildBase64ImageUrl:
      return $"data:{mediaType};base64,{StripDataUrlPrefix(data)}";
```

`BuildBase64ImageUrl` 对**每一张历史图**都新建一个 `data:` 字符串。
20 张截图 × 670 KB = 13.4 MB 新字符串；写进 `Utf8JsonWriter` 后再复制进请求体缓冲，
一次组包峰值 ≈ 2 倍。**密集截图场景下这就是 LOH 上叠几代的来源。**

这一刀本轮**没有动** —— 它属于主仓范围（组包层），且改动面涉及三种协议
（Anthropic / OpenAI Chat / Responses）。已登记为待办。

### 2.2.1 实测：不是 2 倍，是 10.26 倍

上面那段「≈ 2 倍」是**估算，估错了**。实测基准（`tests/WishfulClaw.RequestBuildAllocationRegressionTests`）：

```
png payload:                599,036 chars
text-only (20 turns):  body=       4,548 chars  alloc=        31,776 B
20 images:             body=  11,987,088 chars  alloc=   122,915,240 B
image-attributable:    alloc=   122,883,464 B  payload=  11,980,720 B  amplification=10.26x
```

**每轮组包要把全会话图片重拼约 10 遍。** 不是 2 遍。

这解释了症状的全部形状：
- 20 张截图（≈12 MB 载荷）→ **每轮 123 MB 分配**；
- agent 一轮迭代 = 一次组包；密集截图时一轮任务可能走十几到几十次迭代；
- 每次 123 MB 全在 LOH 上，GC 收得掉但两次 GC 之间足够顶到 GB；
- **截图越多，单轮成本线性涨，而迭代次数不变** ⇒ 「反复截图，几分钟 2–4 GB」。

反过来说：**renderer 在这条链路上根本不是主因**，它连图都不持有（只有 64 MB 的 webview guest）。

### 2.2.2 10 份拷贝来自哪里（逐项定位）

| # | 位置 | 每张图每次分配 | 说明 |
|---|---|---|---|
| 1 | `BuildBase64ImageUrl` L284 `GetString(source,"data")` | 1× | `JsonElement.GetString()` 每次都新建 string |
| 2 | 同处 L288 `ResolveSupportedImageMediaType(data, ...)` → `DetectImageMediaTypeFromBase64` L62 `StripDataUrlPrefix(imageBase64)` → `value?.Trim()` | 1× | **`Trim()` 是整串复制**，600 KB 原样复制一遍，只为看前 64 字符 |
| 3 | 同处 L297 `StripDataUrlPrefix(data)` 再调一次 | 1× | 同一个函数在一条链上被调了两次 |
| 4 | 同处 L297 `$"data:{mediaType};base64,{...}"` 插值 | 1× | 拼出完整 data URL |
| 5 | `IsSendableImageBlock` → `ResolveSupportedImageMediaType` 再走一遍上述 2 | 1× | **闸门探测与真正装配各校验一次** |
| 6 | `ImageFileProbe.HasCompleteContainerInBase64` L159 `StripDataUrlPrefix` | 1× | 再一份整串副本 |
| 7 | `Utf8JsonWriter.WriteString("url", imageUrl)` | 1× | 编码进 UTF-8 缓冲（≈1.5× 字符数） |
| 8 | `Encoding.UTF8.GetString(buffer.WrittenSpan)` L88 | 1× | 缓冲再转回 string |
| 9 | `WriteToolImageParts` 与 `WriteOpenAIContentBlocks` 各写一次 | 2× | tool_result 路径与 user content 路径 |

**最刺眼的是 #2 和 #6**：两处 `StripDataUrlPrefix` 都执行 `value?.Trim()`，
而 base64 载荷里**根本不可能有首尾空白**（是 base64 字母表），这个 `Trim()`
纯粹为了「万一有」而把 600 KB 复制一遍。它一行就能改成零分配。

**#2 更糟**：`DetectImageMediaTypeFromBase64` 只读前 64 字符，却先把整串 Trim 出一份副本。

### 2.2.3 立刻可做且零风险的一刀（T-048）

`StripDataUrlPrefix` 改成不复制：

```csharp
public static ReadOnlySpan<char> StripDataUrlPrefixSpan(ReadOnlySpan<char> value)
{
    // 只在首尾确有空白时才裁 —— Trim() 会整串复制，600 KB 的图白复制一遍
    value = value.Trim();   // 改成 span 版，零分配
    ...
}
```

`ReadOnlySpan<char>.Trim()` 是零分配的切片，而 `string.Trim()` 在有空白时返回新串、
无空白时返回原引用 —— 但**调用点拿到的仍是 string**，后续 `IndexOf` / 切片又各走一遍。
改成 span 全程切片，可以把 #2 / #6 从「每张图 2 份整串」降到 0。

这一刀**不改变任何判据**，纯性能，可独立验证。

### 2.3 已有的收口（别重复造）

| 机制 | 位置 | 作用 | 局限 |
|---|---|---|---|
| S-275 图片占位化 | `ContextCompression.ImagePlaceholder.cs` | 压缩时把尾部超预算消息的图换占位文本 | **只在压缩触发时跑**；不压缩就一直留 |
| S-283 截图落盘 | `Encoding.cs:42` `filePath` 进 source | 给剥离器/模型一条回读路径 | 不减少 wire 占用 |
| S-284 剥离器识别 | 渲染层按 `source.filePath` 非空剥离 | 落库不吃 base64 | 只管落库 |
| S-236 模型不吃图时剥 | `AgentLoop.ImageInput.cs` | 临时副本剥 image | 只在模型明确不支持时 |
| T-040 会话淘汰 | `SessionConversationManager` | 2h 闲置 / 8 会话上限 | 只治「跑完不释放」，不治「单会话内图片累积」 |

**结论：单会话内「图片无限累积」这条，目前唯一的收口是压缩。** 如果用户不发到触发压缩
的量，历史图就一直躺着 —— 这符合设计（模型确实需要看），但意味着「反复截图」这条路径
的上限由压缩阈值决定，不由淘汰决定。

## 3. 本轮实证与证伪

| 假设 | 结论 | 依据 |
|---|---|---|
| dev 壳读正式库是「数据目录没隔离」 | ✅ 确认并修复 | T-044，日志验证 |
| `emit_log` 里可以直接 await | ❌ 编译失败 | E0425 / E0728，已改 `capture` 取数 |
| 图片计量恒为 0 | ❌ 空载 0 只是没有会话 | 新增 14 项回归，有图即非零 |
| renderer 是 2–4 GB 主因 | ❌ 上一轮已证伪 | renderer 可回落到 252 MB，worker 5 分钟涨 1.9 GB 不回落 |
| `MessageList` 无虚拟化 | ❌ 有 | `VirtualListContent.tsx` 的 `rowVirtualizer` |
| `stripImagePayloads` 是热点 | ❌ bench 否定 | 0.86 MB payload 耗时 0.6 ms |

## 4. 待办（按真实收益排序）

### P0

- **T-045 组包层 `data:` URL 复用**：`BuildBase64ImageUrl` 每轮每图重拼。
  可行方向：① 在 image block 里缓存拼好的 `data:` 串（按 `source` 对象做 WeakMap 等价物，
  C# 侧可用 `ConditionalWeakTable`）；② 直接把 `data:` 前缀在写入 wire 时就带上，
  组包层只做白名单校验不再拼字符串。方案 ② 更彻底但要动 S-246 的闸门逻辑，需评估。
- **T-046 单会话图片上限**：给 `SessionConversation` 一个「历史图总量」上限，
  超了把最早的图就地占位化（复用 S-275 的 `PlaceholdImageBlocks`），
  不必等压缩触发。**这一条直接决定「反复截图」的峰值天花板。**

### P1

- T-038：4 个 `:msgpack` 通道未映射（`db:messages:*`），invoke 返回空载荷。
- T-035：`meta` 里 `toolCalls` 与 `segments` 是同一批工具调用的两遍，全库约 175 MB 重复。
- T-026：首屏 chunk 治理。
- `package.json` 1.0.5 vs `tauri.conf.json` 1.0.6 版本不一致。

### P2

- `gpt-tokenizer` / `katex` 瘦身。
- T-032 截图副本三段式再省一份 UTF-8 缓冲。

## 5. 复现与验证命令

```powershell
# 构建壳（绕开运行中 exe 的锁）
$env:CARGO_TARGET_DIR="D:\claw\wishful-work\.wishful-claw\build-check"
cargo build --manifest-path src\tauri\Cargo.toml

# 启动 dev 壳（必须显式给 CDP 端口）
$env:WISHFUL_CLAW_CDP_PORT="9445"
Start-Process cmd.exe -ArgumentList "/c","npm run dev:tauri -- --no-build > scripts/probes/dev-tauri.log 2>&1" `
  -WorkingDirectory "D:\claw\wishful-work" -WindowStyle Hidden

# 确认数据目录隔离
Get-Content scripts/probes/dev-tauri.log -Encoding UTF8 | Select-String '全局数据目录'

# 看 worker 采样行（注意日志时间戳是 UTC）
Get-Content "$env:USERPROFILE\.wishful-claw-tauri-dev\logs\2026-11-05.log" -Encoding UTF8 |
  Select-String 'role=worker.*img=' | Select-Object -Last 3

# 跑图片计量回归
dotnet build tests\WishfulClaw.SessionCacheAccountingRegressionTests\WishfulClaw.SessionCacheAccountingRegressionTests.csproj
tests\WishfulClaw.SessionCacheAccountingRegressionTests\bin\Debug\net11.0\WishfulClaw.SessionCacheAccountingRegressionTests.exe
```

## 6. 铁律（踩过的坑）

- **绝不批量 `Stop-Process -Name wishful-claw-shell`**，只按 PID 精确停，先子后父。
- **严禁碰 Electron 实例** —— 那是用户正在用的软件。
- 壳在跑时构建会 `MSB3027` 锁文件，先停壳。
- 读日志/配置一律 `-Encoding UTF8`。
- `api-shim.js` 经 `main.rs:311 include_str!` 嵌入，改完必须重建。
- **日志时间戳是 UTC**，本地 10:xx 对应日志 02:xx。
- 可复跑的诊断脚本放 `scripts/probes/`（进仓库）；一次性探针放 `.wishful-claw\notes\`，用完即删。任何脚本必须是纯 ASCII。

## 7. 第三段（同日续）：分配口径纠正 + 两条 P0 链路

> 上面第 0 节写的「组包放大 10.26 倍」**口径是错的**。这段先纠错，再补两条
> 此前没被发现的 P0 —— 它们都不在「组包」这一层，而在「组包之后」。

### 7.1 口径纠正：不是 10.26x，是 5.13x

`.NET string` 是 UTF-16，**每个字符占 2 字节**。我之前拿 `payload.Length`
（字符数）当字节数去除分配量：

```
122,875,488 B / 11,980,720 (字符数)  = 10.26x   ← 错
122,875,488 B / 23,961,440 (字节数)  =  5.13x   ← 对
```

**正好差一倍。** 这不是小事：它让「冗余拷贝有多严重」的判断整体夸大了 100%，
也差点让我把优化目标定成不可能达到的数字。现在回归套件两个口径都打出来，
避免再算混：

```
  payload (UTF-8 口径):   11,980,720 B  -> amplification 10.26x
  payload (UTF-16 口径):  23,961,440 B  -> amplification 5.13x
```

### 7.2 5.13x 的完整归因（逐项实测，不是推断）

先把「嫌疑项单独跑 20 次」的数字摆出来 —— 注意每项都**恰好 1.00x 载荷**：

| 环节 | 20 次分配 | 占载荷 |
|---|---|---|
| ① `JsonHelpers.GetString(source, "data")` | 23,961,920 B | 1.00x |
| ② `DetectImageMediaTypeFromBase64` 嗅探 | **0 B** | **0** |
| ③ `IsSendableImageBlock` 闸门校验 | 23,972,824 B | 1.00x |
| ④ 拼 `data:{mediaType};base64,{data}` | 23,962,880 B | 1.00x |
| ⑤ 写进 `Utf8JsonWriter` | ≈ 23.9 MB | ≈1.0x |
| ⑥ `Encoding.UTF8.GetString(buffer.WrittenSpan)` | 23,962,240 B | 1.00x |

**①+③+④+⑤+⑥ ≈ 5.13x，正好对上组包实测。** 结论很清楚：

> 这不是某一处写错了，是**五次「把同一段 1.2 MB 完整复制一遍」的叠加**。

每项本身都合理（要取字符串、要校验、要拼 URL、要写流、要返回 string），
但叠起来就是 5 倍。所以修法不能是「优化某一项」，只能**改变数据形态**。

**T-048 的验证**：② 是 0 B —— span + `stackalloc` + `Convert.TryFromBase64Chars`
确实做到零分配了。

### 7.3 顺手修掉的两处「白复制」

**`ImageFileProbe.HasCompleteContainerInBase64` 还在用 string 版剥前缀。**
T-048 只改了嗅探那一处，这条没改 —— `StripDataUrlPrefix(string)` 的切片
必然新建一份 string，等于每张图每轮再白复制 1.2 MB。改成 `StripDataUrlPrefixSpan`
+ `stackalloc` 解码头尾窗口（`TailBytes=64`，栈上约 68 字节，安全）。

**`request_debug` 每轮把整份 body 推给渲染层（T-049）。**
这是本轮最值钱的一条，见下。

### 7.4 T-049：一条没人需要、却每轮全额付费的链路

`OpenAIChatProvider.cs:46` 把**完整 `body`** 塞进 `request_debug` 事件。
会话里攒了 20 张截图后，这份 body 是 **11.98 MB**，而它是**每一轮、每次重试**
都发一遍的：

```
组包（5.13x）→ MessagePack 序列化（又一份）→ named pipe → 壳重编码
→ base64（再 ×4/3）→ JSON → WebView 里解回来 → 没人要
```

顺带查了 `agent/debug-body-read` 这条「按需拉取」的路 —— **全仓只有 renderer
单方面调用，worker 侧压根没有这个 method，`BodyRef` 也从没被赋过值**。
所以「非 dev 模式走 bodyRef」其实是一条断链，不能指望它兜底。

**修法**：新增 `RequestDebugBodyTrimmer`，**结构化裁剪**而非硬截断 ——
解析 → 把超过 8 KB 的字符串值换成 `[omitted N chars]` → 重新序列化。
三个 provider（OpenAI Chat / Anthropic / OpenAI Responses）全部接入。

为什么不能硬截断：面板要 `JSON.parse` 这段 body，截断会把它变成非法 JSON，
调试面板直接报错 —— **等于用「看不见」换「不卡」，是退步**。

**实测：11,983,135 → 2,695 字符（0.02%），13 项断言全绿**，包括
「仍是合法 JSON」「model/messages/stream 都还在」「每张图的占位符都点明被裁了」。

### 7.5 T-050：壳对 `agent/stream` 的一整趟无用往返

`worker.rs` 的 `dispatch` 先把帧 `read_value` 建成完整的 `rmpv::Value` 树
（**每个 base64 字符串再复制一份**），`main.rs` 又 `write_value` 编码回字节。
一整趟解码 + 一整趟编码，**只为拿回本来就在手上的字节**。

会话里攒了截图时这帧可以到十几 MB，而 `agent/stream` 是唯一「收到就原样转发」
的事件 —— 它根本不需要那棵树。

**修法**：`EventSink` 增加 `&[u8]` 参数把原始字节递出去；`dispatch` 对
`agent/stream` 走 `peek_event_name` 快路径 —— 手写 MessagePack 游标，
**只读 map 头 + 逐个键找到 `event`**，不建树（`rmpv` 没有提供「跳过值」的
游标 API，所以自己写了 `skip_value`）。命中就直接转发原始字节，壳内**零重编码**。

手写解析必须锁死，否则游标错一位就是整条流式链路失联。新增 6 个单测：
map16 头、str8 长字符串、非事件帧返回 None、**任意位置截断都不 panic**、
六种容器 skip、512 KB bin 的零复制跳过。

### 7.6 T-051：顺带发现的既有测试并发缺陷

`cargo test` 默认并行跑。`log.rs` 那两条 `unhandled_summary_*` 共用进程级
static 且都调 `reset_unhandled_summary()` —— 一个刚 reset 完，另一个就把计数
写进去了。**症状极具误导性：全量跑必挂一条，`--test-threads=1` 必过。**

一度以为是自己改动引入的（当时确实在改 `worker.rs`），用单线程复验才确认是既有的。
修法不是关并行（拖慢全部测试），而是加一把 `SUMMARY_LOCK` 把「reset + 断言」
圈成临界区。并行连跑 3 次全绿。

**教训**：测试失败先分清「我改坏的」还是「本来就坏的」——单线程复跑是最快的判别法。

### 7.7 还没做的：T-045 的正确修法

5.13x 是结构性的，逐项优化到不了 3x 以内。真正的解法是**让请求体全程保持
UTF-8 字节**：

- `BuildRequestBody` 现在返回 `string`，末尾 `Encoding.UTF8.GetString(WrittenSpan)`
  把整包 UTF-8 转成 UTF-16（①1.00x），调用方 `new StringContent(body, ...)`
  又转回 UTF-8（再 1x）—— **同一份数据往返两次**；
- 改成返回 `ReadOnlyMemory<byte>` / 直接吃 `ArrayBufferWriter`，配
  `ByteArrayContent`，①和这次往返全部消失，预计落到 ~3x。

这条要动三个 provider 的签名和一堆测试接缝，**留作下一轮**，`BuildRequestBodyForTests`
已经存在所以接缝是通的。

### 7.8 本轮验证命令

```powershell
# 组包分配归因（两个口径都打）
dotnet build tests\WishfulClaw.RequestBuildAllocationRegressionTests\WishfulClaw.RequestBuildAllocationRegressionTests.csproj
tests\WishfulClaw.RequestBuildAllocationRegressionTests\bin\Debug\net11.0\WishfulClaw.RequestBuildAllocationRegressionTests.exe

# request_debug 裁剪（13 项断言）
dotnet build tests\WishfulClaw.RequestDebugTrimRegressionTests\WishfulClaw.RequestDebugTrimRegressionTests.csproj
tests\WishfulClaw.RequestDebugTrimRegressionTests\bin\Debug\net11.0\WishfulClaw.RequestDebugTrimRegressionTests.exe

# 壳侧单测（含新的 peek/skip 6 项）
$env:CARGO_TARGET_DIR="D:\claw\wishful-work\.wishful-claw\build-check"
cargo test --manifest-path src\tauri\Cargo.toml
```

实测结果：`63 passed; 0 failed`（壳）、`passed: 4, failed: 1`（组包 —— 失败的
正是 T-045 那条「< 3x」，**故意让它红着**，等 T-045 修完才该转绿）、
`passed: 13, failed: 0`（裁剪）。
