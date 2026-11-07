# 内存闭环复核（T-125）

> 2026-11-07 实测。**目的不是"再测一遍"，而是回答一个之前一直没回答的问题：
> 那几轮修复到底有没有效，用的是壳自己记的日志，不是我的探针。**

## 0. 一句话结论

**worker 峰值 1096.5 MB → 96.4 MB，降 11 倍，修复真实生效。**
但**这些数据全部来自空载**（`sessions=0`）—— 真实负载（发消息跑 agent、反复截图）从来没在 dev 壳上跑过，
所以"内存问题已解决"这句话**只对空载成立**，别拿它去关 T-030。

## 1. 三天的峰值对比（同一套 `memory.rs` 采样，可比）

| 日期 | 采样数 | worker ws 峰值 | 状态 |
|---|---:|---:|---|
| 2026-11-05 | 241 | **1096.5 MB** | 修复前 |
| 2026-11-06 | 95 | 92.8 MB | 修复后 |
| 2026-11-07 | 23 | 96.4 MB | 修复后 |

数据源：`~/.wishful-claw-tauri-dev/logs/{date}.log`，`role=worker` 行。

**11-05 那天峰值长什么样**（这才是要修的东西）：

```
13:21:13  ws= 974.9  managed=1271.7  frag= 29.3
15:49:13  ws=1030.5  managed= 832.5  frag=244.8
16:13:02  ws=1065.4  managed= 333.7  frag=406.7
16:18:06  ws=1096.5  managed= 373.1  frag=319.4
```

两个特征直接对上了修复项：
- `managed=1271.7 MB` → **T-045 的组包放大**（`BuildSendableImages` / `WriteDataUrlUtf8`），已修到 2.59x；
- `frag=406.7 MB` → **LOH 碎片**，正是 T-033（`LargeObjectHeapCompactionMode = CompactOnce`）要处理的。

修复后 `frag` 上限降到 **11.6 MB**，差 35 倍。

## 2. 今天的完整时间序列（2 小时，23 个采样）

```
02:08:08  ws=  67.1  managed=   8.7  heap=   0.0  frag=  0.0
02:23:23  ws=  80.3  managed=  15.4  heap=  19.1  frag=  8.3
02:43:43  ws=  82.3  managed=  16.7  heap=  23.6  frag=  8.0
03:00:45  ws=  67.9  managed=   8.9  heap=   0.0  frag=  0.0   ← 回落
03:21:05  ws=  71.2  managed=   0.1  heap=   4.2  frag=  3.0   ← 回落到 0.1
03:46:32  ws=  96.4  managed=  21.2  heap=  31.5  frag= 11.6
03:56:42  ws=  92.5  managed=  21.9  heap=  31.5  frag= 11.6
```

**判据是"能不能回落"，不是"数值高低"**（这条来自 `docs/tauri-memory-report.md`）：
- `ws` 61–96 MB 区间**震荡**，不是单调上涨；
- `managed` 21.5 → 0.1 反复回落 ⇒ GC 正常工作，不是堆只增不减；
- `frag` 最高 11.6 MB；
- 全程 `sessions=0`。

## 3. renderer 侧：GC 后纹丝不动

`scripts/probes/mem-gc-truth.mjs`（新写，5 轮强制 GC）：

```
第 1 轮 GC 后: jsHeap 73.7 MB  nodes 735
第 5 轮 GC 后: jsHeap 73.7 MB  nodes 735
jsHeap 累计 0 MB / 每轮 0.00 MB   ✅ 无泄漏
DOM 节点 735 → 735（Δ+0）          ✅ 稳定
主 renderer private: 256.9 → 245.1 MB（Δ-11.8）
```

**renderer 无泄漏**，与 11-05 的结论一致。

### 但 private 245 MB 和 jsHeap 73.7 MB 差着 171 MB，得说清是什么

| 项 | 值 | 性质 |
|---|---:|---|
| private | 245.1 MB | 进程私有提交 |
| JS 堆（GC 后） | 73.7 MB | 活对象 |
| 差额 | ~171 MB | V8 编译码 / DOM 结构 / WebView2 共享内存 / 图形缓冲 |

这 171 MB **GC 动不了**，也不随会话增长（5 轮 delta=0）。它属于 WebView2 的固有成本，
不是"泄漏"。想压它只能减少渲染层代码量（T-026 首屏 chunk 那批），不是靠修 bug。

## 4. 顺带澄清一个长期误判

`PID 3008`（vite dev server）WS 210.9 MB / Private 248.5 MB —— 之前被我看成"worker"。
**它是 `node .../vite.js --config src/tauri/vite.renderer.config.mts`，是开发服务器。**
`npm run dev:tauri` 起的 vite 会常驻，跑 7 小时占 200 MB 是正常的，**不属于产品内存**。
真正的 worker 是：

| 进程 | 路径 | WS | Private |
|---|---|---:|---:|
| PID 30492（**正式版**） | `C:\Program Files\WishfulClaw\resources\worker` | 454.2 MB | 667.6 MB |
| PID 35324（**本仓 dev**） | `D:\claw\wishful-work\src\runtime\...\Release\net11.0` | 92.6 MB | **59.3 MB** |

正式版那个 667.6 MB 是兄弟在用的实例，**不是本仓的问题**，也**不能动**（T-030 仍挂着它）。

## 5. 边界：这套结论覆盖不到什么

**`sessions=0` 是硬伤。** 11-06、11-07 两天日志里 `sessions` 从未大于 0 ——
说明 dev 壳从来没跑过"发消息 → 建会话 → agent 干活"这条路径。

没验证过的场景，一个都不能写进结论：
- 发消息触发 agent 循环（`SessionConversationManager` 建条目）—— §5.1 已补；
- 反复截图 / 读图（T-041/T-042 的路径）—— §5.2 已补；
- 长时间真实负载下 LOH 会不会重新堆积 —— **仍未验**；
- T-040 的闲置淘汰（2 小时 + 上限 8 条）实际有没有触发过 —— **两条闸都已运行时验证**：
  容量闸见 §5.1.1，时间闸见 §5.1.2 / `T-138`。

**要关 T-030 或宣布内存问题解决，必须先在 dev 壳上跑一轮真实负载并留日志。**
在那之前，只能说"空载下 worker 与 renderer 都已闭环"。

## 5.1 真实负载已补测（2026-11-07，`mem-under-load.mjs`）

上面那个盲区已经补上了。脚本走真实路径：点开会话 → 往 `contenteditable` 输入框打字 → 回车 → 等 agent 循环。
**判据是 `sessionCount` 从 0 变正** —— 那才是"真实负载"的定义，空载时它恒为 0。

两轮实测：

| 指标 | 第一轮（sessions 0→1） | 第二轮（同会话追加） |
|---|---|---|
| worker `managed` | 9.1 → 峰值 **13.1** → 末值 13.1 MB | 13.3 → **回落到 1.8 MB** |
| worker `loh` | 全程 **0.0 MB** | 1.8 MB 后不动 |
| `frag` | 0.0 MB | 3.9 MB 后不动 |
| renderer `jsHeap` | 65.7 → 68.7 MB | 68.7 → 69 MB |
| DOM 节点 | 730 → 809 | 809 → 868 |

**三个结论**：
1. **`sessions` 确实从 0 变 1**，后端条目建立了，这条路径真的覆盖到了。
2. **第二轮 `managed` 从 13.3 回落到 1.8 MB** —— GC 正常工作，不是只增不减。
3. **`loh` 全程只有 1.8 MB** —— agent 对话链路**不会**冲大对象堆。
   这和"反复截图推 2-4G"是两回事：截图走的是 base64 图片（MB 级进 LOH），对话文本不是。

**DOM 节点涨了（730→868）不是泄漏**：那是新增的对话轮次本身。GC 后连续 5 轮稳定在 868、
`jsHeap` 69 MB 纹丝不动、private 还降了 1.3 MB（`mem-gc-truth.mjs`）。

**仍未验证的**：反复截图/读图（T-041/T-042 路径，§5.2 已复测闭合）、长时间挂机下 LOH 是否重新堆积、
T-040 时间闸（2 小时闲置）有没有触发（容量闸已验，见 §5.1.1）。后两项要单独造场景。

### 5.1.1 T-040 淘汰闸**运行时验证通过**（2026-11-07 订正）

> **订正上一版结论。** 这一节原先写的是「T-040 至今从未被真实触发」，**那是错的**，
> 错因不是代码，是**我读错了日志文件**。保留这段订正记录，因为这是本项目最容易复发的一类误判。

#### 错在哪

worker 的 `WorkerLog.Write`（`src/runtime/WishfulClaw.Core/Protocol/WorkerLog.cs`）是：

```csharp
Console.Error.WriteLine($"[WishfulClawWorker][{ts}][{level}] {message}");
```

**日志走 stderr，不写 `logs/` 目录。** stderr 被 `npm run dev:tauri` 重定向到
`.wishful-claw/notes/dev-tauri.log`。而 `~/.wishful-claw-tauri-dev/logs/*.log` 里只有**壳自己**的
内存采样行（`role=worker`），根本没有 worker 的 WARN。

拿「`logs/` 里搜不到 `session conversation evicted`」去判「淘汰闸没生效」，
等于**在错误的文件里找一个本来不会出现在那里的字符串**。

#### 真相

`.wishful-claw/notes/dev-tauri.log` 里有：

```
[WishfulClawWorker][2026-11-07T19:16:42.9426958+08:00][WARN] session conversation evicted key=1lbTYMkFcamnpXrgIy4KN resident=8 reason=capacity (T-040)
[WishfulClawWorker][2026-11-07T19:16:46.8860749+08:00][WARN] session conversation evicted key=raqtWM3fiho4d6S2cJoet resident=8 reason=capacity (T-040)
[WishfulClawWorker][2026-11-07T19:16:50.7557484+08:00][WARN] session conversation evicted key=fw87oO_i_LMYhy4yyulzu resident=8 reason=capacity (T-040)
```

对照设计（上限 8 条）：

| 检查项 | 期望 | 实测 |
|---|---|---|
| `reason` | `capacity` | `capacity` ✅ |
| `resident` | 恒为 8（淘汰后仍保留 8 条） | 8 / 8 / 8 ✅ |
| 淘汰后 `sessionCount` | 不再上涨 | 精确卡在 8，13 轮负载未破 ✅ |
| 触发条件 | 第 9 条会话建立时 | 第 9/10/11 条各触发一次 ✅ |

**容量闸：运行时验证通过。** 从 2026-11-05 挂到现在的最大空白项关闭。

#### 仍然没验的：时间闸（2 小时闲置）→ **已验（T-138，2026-11-07 晚）**

本节最初写「`reason=idle` 零条，时间闸从没验过」。**已在 T-138 补上**：
给阈值加了 env 覆盖口 `WISHFUL_CLAW_SESSION_IDLE_MS`，用 5 秒跑通，`reason=idle` 实测触发 2 次，
`sessions` 从 1 回到 0 并连续 7 次采样稳定不反弹。详见 `requirements/T-138.md`。

生产默认仍是 2 小时（默认路径逐字节等价，不设环境变量时行为不变）。

**这条闸仍不覆盖**：2 小时在真实使用节奏下够不够用；淘汰后 `ws` 会不会真的降下来
（本轮被淘汰的会话本身很小，看不出回收效果）。

#### 顺带说明：造负载时 `sessions` 为什么一度恒为 0

当时 `opencode-go` provider 返回 `HTTP 429 upstream overloaded`，重试到 16/20 还在失败。
会话条目**建立在发消息那一刻**（前后端分离设计），但 agent 循环跑不完。
所以「`sessions` 恒为 0」是**上游模型不可用**造成的，不是壳的 bug，也不是探针失效。
换到可用 provider 后 4 秒就建成条目。

> 排查时先清掉噪音：`agent-runtime:sync` 那条死链路每 7 秒刷两条 WARN、
> 在 `unhandledChannels` 里顶着 `agent-runtime` 域 40 次，会掩盖真正没接的通道（T-135 已修）。

### 5.1.2 T-040 时间闸：`reason=idle` 首次实测触发（T-138）

容量闸验完之后，剩下 `reason=idle` 零条。卡了两天的原因是**阈值是编译期常量 2 小时**，
验它必须让 worker 连续活过 2 小时 —— 靠等没法学。

T-138 给阈值加了 env 覆盖口（默认值一字未动），用 `WISHFUL_CLAW_SESSION_IDLE_MS=5000`
跑通。同时把 `WISHFUL_CLAW_SESSION_MAX_RETAINED` 设成 100 **把容量闸顶掉**，
这样 evicted 行只可能来自时间闸，读数不会串。

```
19:28:54  agent run ...                      ← 发消息建立后端条目
19:28:59  session conversation evicted key=LjnIZd0Cb4wzzLYW4qv_O resident=0 reason=idle (T-040)
19:29:35  sessions=1                          ← 第二次发消息
19:29:36  session conversation evicted key=LjnIZd0Cb4wzzLYW4qv_O resident=0 reason=idle (T-040)
19:29:39  sessions=0  ← 之后连续 7 次采样稳定在 0，不反弹
```

**三个判据**：

| 判据 | 期望 | 实测 |
|---|---|---|
| `reason=idle` 出现 | ≥1 | **2 次** ✅ |
| 可重复 | 第二次同样触发 | ✅ |
| 淘汰后不反弹 | `sessions` 稳定 0 | 连续 7 次全 0 ✅ |

第三条是单测**永远覆盖不到**的：如果 `Touch()` 被什么东西周期性刷新，阈值就永远到不了，
而单测直接调 `SelectEvictions` 绕过了时钟。实测不反弹才排掉这个可能。

**`resident=0` 别误读**：这是**淘汰后**的驻留数，当时字典里只有那一条，砍完就是 0。
容量闸的 `resident=8` 是「砍完仍保留 8 条」，两者语义不同。

**不覆盖的**：淘汰后 `ws` 会不会真降下来。本轮被淘汰的会话本身很小（`ws` 全程 78–89 MB），
看不出回收效果。要验「淘汰真的还内存」，得先让单条会话驻留到几百 MB 再淘汰。

## 5.2 截图链路：40 次往返，堆零变化（2026-11-07 复测）

这是历史上把内存推到 2-4 GB 的**主嫌**，单独压一遍：

```
#0 基线  heap=69.0MB nodes=868 renderer=208MB worker=82MB(managed 2) total=698MB
#5       heap=69.0MB nodes=868 renderer=218MB worker=82MB(managed 2) total=741MB
#20      heap=68.9MB nodes=868 renderer=215MB worker=82MB(managed 2) total=744MB
#40      heap=68.9MB nodes=868 renderer=212MB worker=82MB(managed 3) total=734MB
#final   heap=68.9MB nodes=868 renderer=212MB worker=82MB(managed 3) total=734MB

净变化 -0.1MB，峰值 +0.0MB，失败 0/40
```

**判据级结论**：`heap` 从头到尾没动过；`renderer` 一度涨到 218 MB 又**自己回落到 212 MB**；
worker `managed` 只从 2 涨到 3 MB。

截图后紧接着查完整快照（T-126 补的字段这时才有用）：

```
workingSet 81.9 MB  managed 2.6 MB  loh 1.8 MB  frag 3.9 MB  totalAllocated 16.7 MB  sessions 1
```

**`loh=1.8 MB` / `frag=3.9 MB`** —— 对照 11-05 那天的 `frag=406.7 MB`，差两个数量级。

**所以「反复截图推 2-4G」这条，在今天这套代码上复现不出来。**
原因是四条链式修复都到位了：T-041/T-042（渲染层反复分配）、T-045（worker 组包放大 5.13x→2.59x）、
T-049（`request_debug` 全量 body 推 renderer），以及 T-033 的 LOH 压缩。

> **别只看 total 那个数**：上面 total 在 698–744 MB 之间跳，但它是**工作集之和**，包含 GPU 进程
> 的固有开销。判泄漏看 `heap` 和 `managed` 能不能回落，不看 total。



## 6. 复现方式

```powershell
# renderer：GC 后能不能回去（判据：累计 <10MB 且每轮 <2MB）
node scripts/probes/mem-gc-truth.mjs 9334 5

# worker：即时问一次完整快照
node scripts/probes/mem-snapshot.mjs 9334

# worker：读壳自己的采样（比探针可信，是产品代码记的）
Select-String -Path "$env:USERPROFILE\.wishful-claw-tauri-dev\logs\$(Get-Date -f yyyy-MM-dd).log" -Pattern "role=worker"

# T-040 淘汰闸：只读判定（不造负载）
node scripts/probes/eviction-capacity.mjs --report

# T-040 淘汰闸：造负载逼容量闸触发（10 轮建会话 + 发消息）
node scripts/probes/eviction-capacity.mjs 9334 11
```

> **读 evicted 行必须看 `.wishful-claw/notes/dev-tauri.log`（worker stderr），
> 不是 `~/.wishful-claw-tauri-dev/logs/`。** 详见 §5.1.1 的订正记录。

**别用工作集（WS）单指标判泄漏** —— 必须看 `managed` 有没有回落、`frag` 有没有失控、`sessions` 是多少。

## 7. 观测通道本身的缺陷（T-126，已修但未重启生效）

查这条时发现一个很实际的问题：**T-047 加的 LOH 指标，`diagnostics:memory` 根本没返回。**

`memory.rs` 解析了 `largeObjectHeapBytes` / `totalAllocatedBytes` / `sessionCount`，但 `to_json()`
只吐了 `pid / managedBytes / heapBytes / fragmentedBytes / workingSetBytes` 五个字段 ——
当时只写进了日志（`memory.rs:535-539`），忘了往 IPC 快照里放。

后果：上面第 6 节里「去翻日志」这个办法之所以必要，**不是因为设计如此，是因为这条通道缺字段**。
已在 T-126 补上（含 `diagnostics-types.ts` 的类型），但 **正在跑的 dev 壳是旧二进制，重启才生效**。

**一个判据细节**：老 worker 不认这两个端点时两者都是 0，所以新代码输出 `null` 而不是 `0`。
`0` 会被读成「LOH 很健康」—— 这类「假健康值」正是前面几轮内存结论不可信的原因之一。

