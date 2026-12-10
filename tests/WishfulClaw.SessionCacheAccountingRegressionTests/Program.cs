// T-043 回归：驻留会话的图片负载计量。
//
// 存在的理由：`worker/session-cache` 和 `memory role=worker … img=` 这两个数
// 是排查「只发过几条消息却占了 800 MB」的唯一直接证据。今天之前它只验到过
// 空载的 0 —— 而「恒为 0」和「真的没图」在观测上完全一样，测不出区别就等于没测。
//
// 所以这里造合成 wire，断言三件事：
//   1. 有图的会话数得出来（不是恒 0）；
//   2. 数量级跟图片大小同步变（不是写死的常数）；
//   3. `Clear()` 之后归零（跟着会话走，不是泄漏在别处的全局计数）。
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败
// （scripts/run-tests.mjs 按退出码判定，按 "passed: N" 取计数）。

using System;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;

var passed = 0;
var failed = 0;

void Check(bool condition, string label)
{
    if (condition)
    {
        passed++;
        return;
    }
    failed++;
    Console.WriteLine($"FAIL {label}");
}

// 造一条 wire 形态的 user 消息，content 里挂一张 base64 图。
// 形状对齐真实链路：tool_result → content[] → {type:image, source:{type:base64, data}}。
// 用普通拼接而不是原始字符串字面量 —— 里面全是 JSON 大括号，跟内插定界符冲突。
static JsonElement ImageWireMessage(int payloadChars)
{
    var data = new string('A', payloadChars);
    var json =
        "{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"call_1\"," +
        "\"content\":[{\"type\":\"image\",\"source\":{\"type\":\"base64\"," +
        "\"mediaType\":\"image/png\",\"data\":\"" + data + "\",\"filePath\":\"shot.png\"}}," +
        "{\"type\":\"text\",\"text\":\"Saved to shot.png\"}]}]}";
    using var doc = JsonDocument.Parse(json);
    return doc.RootElement.Clone();
}

// 纯文本消息：不该被计进图片负载。
static JsonElement TextWireMessage(string text)
{
    var json = "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"" + text + "\"}]}";
    using var doc = JsonDocument.Parse(json);
    return doc.RootElement.Clone();
}

var conversation = new List<AgentRuntimeChatMessage>();

// ── 一、空会话归零（原先唯一验到的那个值） ──
var empty = new SessionConversation();
Check(empty.CountImagePayloadChars() == 0, "empty session counts 0");
Check(empty.MessageCount == 0, "empty session has 0 messages");

// ── 二、有图必须数得出来 ──
var one = new SessionConversation();
one.Initialize([ImageWireMessage(10_000)], []);
var smallPayload = one.CountImagePayloadChars();
Check(smallPayload > 0, "image payload is counted (not stuck at 0)");
Check(one.MessageCount == 1, "one wire message retained");

// ── 三、数量级随图片大小走（挡住「写死常数」这类假通过） ──
var bigger = new SessionConversation();
bigger.Initialize([ImageWireMessage(200_000)], []);
var bigPayload = bigger.CountImagePayloadChars();
Check(bigPayload > smallPayload * 10, $"payload scales with image size ({smallPayload} -> {bigPayload})");

// 上界校验：数的是「整条消息的字符数」，所以必然不小于载荷本身、也不该离谱地大。
Check(bigPayload >= 200_000, "payload floor matches injected size");
Check(bigPayload < 400_000, "payload ceiling stays within one message copy");

// ── 四、纯文本不进图片账 ──
var textOnly = new SessionConversation();
textOnly.Initialize([TextWireMessage(new string('B', 50_000))], []);
Check(textOnly.CountImagePayloadChars() == 0, "text-only session counts 0 despite 50k chars");

// ── 五、混合会话只算带图的那条 ──
var mixed = new SessionConversation();
mixed.Initialize([TextWireMessage("hello"), ImageWireMessage(5_000), TextWireMessage("bye")], []);
var mixedPayload = mixed.CountImagePayloadChars();
Check(mixedPayload > 0 && mixedPayload < 5_000 * 3, $"mixed session counts only the image message ({mixedPayload})");
Check(mixed.MessageCount == 3, "mixed session keeps all messages");

// ── 六、Append 开始新一轮、Clear 归零 ──
// T-627：Append 就是「新一轮」的入口 —— 上一轮的图会被占位，只剩这条新进的。
// 所以这里不再断言「累加」，而是断言「旧账清空、新账刚好一张」。
mixed.Append([ImageWireMessage(5_000)], []);
Check(mixed.CountImagePayloadChars() == 5_000,
    $"append starts a new turn: the previous image is placeholded ({mixedPayload} -> {mixed.CountImagePayloadChars()})");
Check(mixed.MessageCount == 4, "append keeps the old messages and adds the new one");

mixed.Clear();
Check(mixed.CountImagePayloadChars() == 0, "clear resets payload count");
Check(mixed.MessageCount == 0, "clear resets message count");

// 有图的会话被 Clear 后不许残留旧账 —— 否则淘汰逻辑的收益在指标上看不出来。
Check(one.CountImagePayloadChars() > 0, "other sessions unaffected by another session's clear");

// ── 七、T-080：淘汰决策内核（原先零覆盖） ──
//
// 为什么单列一节：`Sweep` / `SweepIdle` 的判据这几年一直是「写了但没人验过」，
// 而它们恰恰是「worker 内存只涨不降」的唯一出口。这里的样本全部按**边界**设计：
// 差 1 毫秒、正好等于阈值、容量差 1 条，不是为了凑覆盖率。

const double HOUR = 60 * 60 * 1000.0;

static SessionConversationManager.EvictionCandidate C(string key, double idleMs) => new(key, idleMs);

static string Describe(List<SessionConversationManager.EvictionDecision> list) =>
    string.Join(",", list.Select(d => $"{d.Key}:{d.Reason}"));

// 7.1 空候选：不淘汰任何东西（后台时钟每分钟扫一次，空转必须零成本）
Check(
    SessionConversationManager.SelectEvictions([], HOUR, 8).Count == 0,
    "empty candidates evict nothing"
);

// 7.2 时间闸：闲置**恰好等于**阈值也要淘汰（判据是 `>=`，不是 `>`）。
//     差一个符号就会让「刚满 2 小时」的会话永远留在内存里，而这正是要治的病。
var exactlyIdle = SessionConversationManager.SelectEvictions([C("s1", 2 * HOUR)], 2 * HOUR, 8);
Check(
    Describe(exactlyIdle) == "s1:idle",
    $"idle exactly at threshold is evicted (got {Describe(exactlyIdle)})"
);

// 7.3 差 1 毫秒不淘汰：反向边界，防止把判据写成「总是淘汰」
Check(
    SessionConversationManager.SelectEvictions([C("s1", 2 * HOUR - 1)], 2 * HOUR, 8).Count == 0,
    "one ms below threshold is retained"
);

// 7.4 后台时钟只走时间闸：`maxRetained: 0` 时**绝不能**按容量砍。
//     这条挡的是「把 SweepIdle 写成也砍容量」——那会在用户读老会话时无声清掉它。
var idleOnlyCapacity = SessionConversationManager.SelectEvictions(
    [C("a", 10), C("b", 20), C("c", 30), C("d", 40), C("e", 50), C("f", 60), C("g", 70), C("h", 80), C("i", 90)],
    HOUR,
    0
);
Check(
    idleOnlyCapacity.Count == 0,
    $"background sweep never applies capacity gate (got {Describe(idleOnlyCapacity)})"
);

// 7.5 容量闸：8 条上限，9 个候选 + keepKey = 10 ⇒ 砍 2 条，
//     且必须从最久未访问的那头砍（idle 90 的 "i"、再 80 的 "h"）。
//     第一次跑这条时我期望只砍 1 条 —— 测试红了，错的是期望不是实现：
//     这就是抽纯函数的价值，边界口径当面摊开，不用猜。
var capacity = SessionConversationManager.SelectEvictions(
    [C("a", 10), C("b", 20), C("c", 30), C("d", 40), C("e", 50), C("f", 60), C("g", 70), C("h", 80), C("i", 90)],
    HOUR,
    8
);
Check(
    Describe(capacity) == "i:capacity,h:capacity",
    $"capacity gate evicts least-recently-used first (got {Describe(capacity)})"
);

// 7.6 `+1` 是 keepKey 自己的预算：8 个候选 + keepKey = 9 ⇒ 砍 1 条。
//     这条专门锁 `overflow` 的 `+1`。少了它，容量闸会宽松一条，症状是
//     「上限写 8、实际常驻 9」，而且完全不报错。
var withKeep = SessionConversationManager.SelectEvictions(
    [C("a", 10), C("b", 20), C("c", 30), C("d", 40), C("e", 50), C("f", 60), C("g", 70), C("h", 80)],
    HOUR,
    8
);
Check(
    Describe(withKeep) == "h:capacity",
    $"keepKey occupies one slot of the budget (got {Describe(withKeep)})"
);

// 7.7 正好 7 个候选 + keepKey = 8，不超 ⇒ 一条都不砍（边界另一侧）
Check(
    SessionConversationManager.SelectEvictions(
        [C("a", 10), C("b", 20), C("c", 30), C("d", 40), C("e", 50), C("f", 60), C("g", 70)],
        HOUR,
        8
    ).Count == 0,
    "exactly at capacity keeps everything"
);

// 7.8 两档叠加：过期的按 idle 砍，剩下的再按容量砍，且各自的 reason 不能串。
//     这里 3 个过期 + 8 个存活，上限 8 ⇒ 共淘汰 3 + 1 = 4 条。
var mixedEvictions = SessionConversationManager.SelectEvictions(
    [
        C("old1", 3 * HOUR), C("old2", 4 * HOUR), C("old3", 5 * HOUR),
        C("k1", 10), C("k2", 20), C("k3", 30), C("k4", 40), C("k5", 50), C("k6", 60), C("k7", 70), C("k8", 80)
    ],
    HOUR,
    8
);
Check(
    mixedEvictions.Count == 4,
    $"idle and capacity gates stack (expected 4, got {mixedEvictions.Count}: {Describe(mixedEvictions)})"
);
Check(
    mixedEvictions.Count(d => d.Reason == "idle") == 3,
    $"idle evictions keep reason=idle (got {Describe(mixedEvictions)})"
);
Check(
    mixedEvictions.Count(d => d.Reason == "capacity") == 1,
    $"capacity eviction keeps reason=capacity (got {Describe(mixedEvictions)})"
);
Check(
    mixedEvictions.Single(d => d.Reason == "capacity").Key == "k8",
    $"capacity picks the freshest-surviving victim (got {Describe(mixedEvictions)})"
);

// 7.9 同一个 key 不许被淘汰两次 —— 否则 `Evict` 第二次是空操作，
//     但决策列表会多一条，日志里看着像淘汰了两条。
Check(
    mixedEvictions.Select(d => d.Key).Distinct().Count() == mixedEvictions.Count,
    "no duplicate eviction decisions"
);

// ── 八、T-133：端到端 —— 淘汰决定**真的**从 static 字典里删掉了条目 ──
//
// 上面那一节验的是纯函数内核（给定候选列表返回决定列表）。但内核正确
// **不等于**字典真的变小：`SweepIdle` 可能忘了遍历、`Evict` 可能删错 key、
// `GetOrCreate` 可能没调 `Touch`。这三条都不会让纯函数断言变红，
// 而它们恰好是「2 小时后内存真的降下来」的唯一保证。
//
// 为什么可以在这里做：容量闸（`MaxRetainedSessions = 8`）**不需要等 2 小时**
// 就能真实触发 —— 连续建 10 个会话即可。时间闸等不起，用容量闸验同一条删除链路。

// 8.1 容量闸真实生效：建满上限后继续建，字典不会无上限涨。
//     上限 8，`Sweep(keepKey)` 里 `retained = 幸存者 + keepKey`，所以建到第 10 个时
//     前两个最旧的必须已经被删掉。
SessionConversationManager.ClearAll();
for (var i = 0; i < 10; i++)
{
    SessionConversationManager.GetOrCreate($"t133-cap-{i}");
}
var residentAfter10 = SessionConversationManager.SnapshotSizes().Count;
Check(
    residentAfter10 <= 8,
    $"capacity gate caps resident sessions at 8 (got {residentAfter10} after creating 10)"
);

// 8.2 被砍的必须是**最旧**的，不是随便哪几个。
//     这条挡的是「排序方向写反」——那会砍掉刚用过的会话，用户切回去就全量重载，
//     功能上看不出错，只是每次切会话都慢一下。
Check(
    !SessionConversationManager.SnapshotSizes().ContainsKey("t133-cap-0")
        && !SessionConversationManager.SnapshotSizes().ContainsKey("t133-cap-1"),
    "capacity gate evicts the oldest sessions first"
);

// 8.3 最近用过的会话不能被误砍。
Check(
    SessionConversationManager.SnapshotSizes().ContainsKey("t133-cap-9"),
    "most recently created session survives the capacity gate"
);

// 8.4 `Touch()` 真的在刷新访问时间 —— 否则「最久未访问」整个概念失效，
//     容量闸会退化成「按创建顺序砍」，也就是把正在来回用的会话砍掉。
SessionConversationManager.ClearAll();
var touched = SessionConversationManager.GetOrCreate("t133-touch");
var idleBefore = touched.IdleMilliseconds;
System.Threading.Thread.Sleep(30);
var idleWithoutTouch = touched.IdleMilliseconds;
touched.Touch();
var idleAfterTouch = touched.IdleMilliseconds;
Check(
    idleWithoutTouch > idleBefore,
    $"idle time advances without touch ({idleBefore:F1} -> {idleWithoutTouch:F1} ms)"
);
Check(
    idleAfterTouch < idleWithoutTouch,
    $"touch resets idle time ({idleWithoutTouch:F1} -> {idleAfterTouch:F1} ms)"
);

// 8.5 受保护前缀不能被容量闸砍掉：子 agent 由 `SubAgentExecutor` 在 `finally` 里显式
//     Remove，覆盖所有退出路径，提前丢掉会让正在跑的子任务拿不到自己的对话。
//     T-133 起 `__goal__` 不再属于这一档 —— 见第九节。
SessionConversationManager.ClearAll();
SessionConversationManager.GetOrCreate("__subagent__t133");
for (var i = 0; i < 12; i++)
{
    SessionConversationManager.GetOrCreate($"t133-guard-{i}");
}
var guarded = SessionConversationManager.SnapshotSizes();
Check(
    guarded.ContainsKey("__subagent__t133"),
    "capacity gate never evicts protected __subagent__ entries"
);

// 8.6 `SweepIdle` 在空字典上是零成本空转（后台每 10 分钟跑一次，不能抛异常）。
SessionConversationManager.ClearAll();
var threw = false;
try
{
    SessionConversationManager.SweepIdle();
}
catch (Exception ex)
{
    threw = true;
    Console.WriteLine($"SweepIdle threw on empty registry: {ex.GetType().Name}: {ex.Message}");
}
Check(!threw, "SweepIdle is a safe no-op on an empty registry");

// 8.7 `SweepIdle` 在有条目但都新鲜时**一条都不删**。
//     这条挡的是「把时间闸写成无论多久都删」——那会在后台时钟第一次 tick（启动 1 分钟）
//     就把所有会话清空，用户接着聊时全部全量重载。
SessionConversationManager.ClearAll();
for (var i = 0; i < 5; i++)
{
    SessionConversationManager.GetOrCreate($"t133-fresh-{i}");
}
SessionConversationManager.SweepIdle();
Check(
    SessionConversationManager.SnapshotSizes().Count == 5,
    $"SweepIdle retains fresh sessions (got {SessionConversationManager.SnapshotSizes().Count}, expected 5)"
);

// 收尾：static 字典是进程级共享状态，不清理会污染后续用例。
SessionConversationManager.ClearAll();

// ── 九、T-133：`__goal__` 的保护范围从「整类」收窄成「仅在跑时」 ──
//
// 原口径（T-040）把 `__subagent__` / `__goal__` 一起划进受保护前缀，理由是
// 「由各自执行器在结束时显式 Remove」。对 `__subagent__` 成立（清理在 `finally`，
// 覆盖成功/失败/取消/抛异常）。对 `__goal__` **不成立**：
// `GoalOrchestratorCompletion.cs:58/75` 只在 `isTerminal` 路径调 `DisposeEventRunState`，
// 而 failed-but-active 的 Goal 按设计留在 `ActiveGoals` 以便 Resume ——
// 于是失败的 Goal 既不进终态、那条 `__goal__` 会话也不被两条闸碰，**永久驻留**。
// 一条 `__goal__` 里压着整个 Goal 的 sub-agent 历史（工具输出、读过的文件、图片）。
//
// 本轮改成第三态：**保护，但仅在运行中**。安全性已核实 —— `AgentLoop.cs:96` 注释写明
// `__goal__` 会话不落库，`ResumeFromDb` 从 `GoalRow` 重建，对话本来就是空的。
// 淘汰它 == 一次进程重启后点 Resume，不丢持久数据。
//
// ⚠️ 这组用例是 T-133 的口径钉子。上一轮它们断言的是「永不回收」并因此全绿；
// 现在改成断言「空闲后可回收、运行中仍受保护」。若哪天又改回整类保护，
// 这里必须变红 —— 口径变化必须经过一次有意识的选择。

SessionConversationManager.ClearAll();
GoalOrchestrator.ClearGoalsForTest();

// 9.1 两个 Goal 都注册在 ActiveGoals 里，一个在跑、一个暂停。
var runningContextId = GoalOrchestrator.RegisterGoalForTest("t133-goal-running", GoalRunStateValues.Running);
var pausedContextId = GoalOrchestrator.RegisterGoalForTest("t133-goal-paused", GoalRunStateValues.Idle);

SessionConversationManager.GetOrCreate($"__goal__{runningContextId}");
SessionConversationManager.GetOrCreate($"__goal__{pausedContextId}");

// 9.2 压上远超容量上限的普通会话，逼容量闸全力工作。
for (var i = 0; i < 30; i++)
{
    SessionConversationManager.GetOrCreate($"t133-bulk-{i}");
}

var afterBulk = SessionConversationManager.SnapshotSizes();
Check(
    afterBulk.ContainsKey($"__goal__{runningContextId}"),
    "capacity gate never evicts a __goal__ whose orchestration is running"
);
Check(
    !afterBulk.ContainsKey($"__goal__{pausedContextId}"),
    "capacity gate reclaims a __goal__ that is registered but not running"
);

// 9.3 后台时间闸：跑着的仍然不动。`SweepIdle` 只走时间闸、不砍容量（T-080），
//     所以这条要在没有新会话涌入的前提下验 —— 直接把仍在跑的那条留在字典里跑一遍。
SessionConversationManager.SweepIdle();
var afterSweep = SessionConversationManager.SnapshotSizes();
Check(
    afterSweep.ContainsKey($"__goal__{runningContextId}"),
    "idle sweep never evicts a __goal__ whose orchestration is running"
);

// 9.4 普通会话必须已经被压到上限以内 —— 证明两条闸本身是工作的，
//     `__goal__` 不是被闸无视，而是真的进了候选。
var normalResident = afterSweep.Keys.Count(k => !k.StartsWith("__", StringComparison.Ordinal));
Check(
    normalResident <= 8,
    $"normal sessions are still capped (got {normalResident} normal)"
);

// 9.5 纯函数层直接验判据：没注册进 ActiveGoals 的 `__goal__` 不算在跑；
//     未在跑的 Goal 不阻止淘汰；`__subagent__` / 普通 key 一律返回 false。
SessionConversationManager.ClearAll();
GoalOrchestrator.ClearGoalsForTest();
Check(
    !GoalOrchestrator.IsGoalConversationRunning("__goal__goal-context:nobody"),
    "unregistered __goal__ conversation is not considered running"
);
var idleContextId = GoalOrchestrator.RegisterGoalForTest("t133-goal-idle", GoalRunStateValues.Idle);
Check(
    !GoalOrchestrator.IsGoalConversationRunning($"__goal__{idleContextId}"),
    "registered but idle __goal__ conversation is not considered running"
);
var runningContextId2 = GoalOrchestrator.RegisterGoalForTest("t133-goal-running2", GoalRunStateValues.Running);
Check(
    GoalOrchestrator.IsGoalConversationRunning($"__goal__{runningContextId2}"),
    "registered and running __goal__ conversation is considered running"
);
Check(
    !GoalOrchestrator.IsGoalConversationRunning("__subagent__x"),
    "__subagent__ key is not routed through the goal running check"
);
Check(
    !GoalOrchestrator.IsGoalConversationRunning("plain-session-id"),
    "plain session key is not routed through the goal running check"
);

SessionConversationManager.ClearAll();
GoalOrchestrator.ClearGoalsForTest();

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
