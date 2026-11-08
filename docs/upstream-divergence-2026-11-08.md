# 本仓 vs 主仓分叉现状（2026-11-08）

> 用途：回答「主仓那 27 条 bug 需求，本仓还缺哪些」。
> 结论先说：**缺的很少，但「两仓都有」不能当成「已同步」**。
> 本文记录判据、实测数字，以及为什么不能按文件搬。

## 一、结论

本仓与主仓是**双向分叉**，不是单边落后。

| 方向 | 内容 |
|---|---|
| 本仓领先 | 内存治理（T-040 淘汰 / T-045 组包收口 / T-046 图片总量上限 / T-049 request_debug 裁剪 / T-138 阈值可配） |
| 主仓领先 | DB 层结构（S-328~S-338 表访问收进 Db*Store）、死代码清理（S-340~S-350）、Agent 目录搬迁（S-327 十五刀，根目录 140 → 24） |

所以**「主仓有、本仓没有」不等于本仓漏了**，很多是双方各自演进的结果。

## 二、`src/runtime/WishfulClaw.Agent` 的实测数字

按文件名配对、按内容哈希比对（`scripts/probes/agent-file-pair.mjs`，排除 `bin`/`obj`）：

```
同名同内容（已同步）: 92
同名异内容（分叉）  : 170
仅主仓有            : 0
仅本仓有            : 3     InlineImageBudget.cs / PluginAssetManager.cs / PluginAssetModule.cs
```

**「仅主仓有 = 0」这条很关键**：主仓那 263 个文件，本仓每一个都有同名文件。
S-327 的搬迁（把 141 个文件拆进 Compression/Executors/Llm/… 等 16 个子目录）
对内容没有破坏，本仓只是保持了搬迁前的平铺结构。

三个「仅本仓有」：

- `InlineImageBudget.cs` —— T-046 的产物，主仓**没有**这个能力
- `PluginAssetManager.cs` / `PluginAssetModule.cs` —— 插件资源基座，主仓在 `src/main/ipc/` 走 TS 实现，C# 侧没有

## 三、为什么不能按文件搬

170 个分叉文件里，绝大多数是**两边各自演进**，不是谁落后谁。

### 3.1 本仓更完整的例子：`SessionConversationManager.cs`

| 项 | 主仓（156 行） | 本仓（420 行） |
|---|---|---|
| 闲置淘汰 | `IdleTimeout = 2h`，在 `GetOrCreate` 里即时判 | 同 2h，但 **env 可覆盖**（`WISHFUL_CLAW_SESSION_IDLE_MS`） |
| 容量上限 | `MaxResident = 8` | 同 8，同样 **env 可覆盖** |
| 触发时机 | 只在 `GetOrCreate` 时 | 另有后台 `Timer` 每 10 分钟 `SweepIdle()`，**空闲不发消息也会被清** |
| 可测性 | 无 | `SelectEvictions` 抽成纯函数，`EvictionCandidate` / `EvictionDecision` 可单测 |
| 观测 | `Count` | 另有 `SnapshotSizes` / `SnapshotImagePayloadChars` / `SweepPeriod` |

主仓那份注释写的机理本仓都有，而且多了一层「不发消息也会被清」的后台清扫 ——
这恰好是用户反复提的「空闲 2 小时仍占用」那个痛点。**搬主仓的会退化。**

### 3.2 主仓更完整的例子：`memoryFullInjection`

主仓 4 处实现：

```
AgentLoop.cs:250              JsonHelpers.GetBool(parameters, "memoryFullInjection", false)
Llm/SystemPromptCache.cs:64   bool memoryFullInjection = false
Llm/SystemPromptCache.cs:79   memoryFullInjection ? "memfull" : "memptr"
Llm/SystemPromptCache.cs:81   ...
Persona/PromptBuilder.cs:249  var fullInjection = JsonHelpers.GetBool(parameters, "memoryFullInjection", false);
```

本仓 **0 处实现**，只有 `SystemPromptCache.cs:89` 一条注释在说这个概念。

`T-142.md` §4.2 原文：「这是回退口子，不是可选优化 —— 出问题时要能一键切回旧行为，
否则线上只能回滚版本。」**这一条是本仓没做完，不是刻意不做。**

## 四、判据（下次照这个查，别重新发明）

### 4.1 「符号存在」证明不了「已同步」

`bug-sweep.mjs` 第一版按关键符号在两仓的可搜性分流，结果 19 条「两仓都有」。
但 `isBrowserToolName` 这类符号在主仓恒假桩和真实现时**都存在** ——
符号在，只能说明这个名字被提到过，说明不了里面的代码是对的。

**必须落到「主仓那次修复的特征改动」上逐条比对。**

### 4.2 按内容哈希比对要配文件名配对

纯按内容哈希（`agent-reorg-diff.mjs`）得到「171 落后 + 174 独有」——
搬迁+改一行就会两边都对不上，数字完全没法用。
按文件名配对（`agent-file-pair.mjs`）才能回答「哪些文件真的不一样」。

### 4.3 分叉了先问「谁更完整」，别默认主仓对

本仓的内存治理是主线工作，比主仓走得深。看到 170 个分叉先别慌，
逐个查是「本仓领先」还是「主仓领先」。**默认主仓对 = 把本仓的活儿干回去。**

## 五、本轮实测：真正要补的

按上面判据筛过 30 条候选，逐条落到特征改动后：

| 主仓需求 | 本仓状态 | 依据 |
|---|---|---|
| S-346 图片重试死 UI | ✅ 已删净 | T-106，`resolveImageGenerateRetry` 全仓 0 命中 |
| S-350 假参数 `_options` | ✅ 已删净 | 只剩注释里的历史说明 |
| S-142 / S-133 补完 思考流劈开 | ✅ 已同步 | `stream-segments.ts` 两仓**逐字节相同** |
| S-345 `isBrowserToolName` | ⚠️ 需核 | 符号在，但主仓改成了 `new Set` 实现 |
| S-314 热记忆指针化 | ❌ **未做** | 见 §3.2，`memoryFullInjection` 0 处 |
| 其余 25 条 | 待逐条核 | 机械判据只能排除，判不了「实现对不对」 |

## 六、下一步

1. 把 §5 里「待逐条核」的 25 条做完（每条查主仓修复提交的特征改动）
2. `memoryFullInjection` 补上 —— 它是 T-142 明确要求但没做的部分
3. **不做** S-327 搬迁同步和 S-328~S-338 的 DB 重构 —— 纯结构变化，
   与本仓「跑通 Rust 壳 + 内存」的主线无关，搬过来只会制造冲突
