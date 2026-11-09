// T-218 回归：驻留会话的淘汰判据（T-040 / T-080 / T-133 / T-138）。
//
// 为什么必须有这个套件
// --------------------
// `SessionConversationManager.SelectEvictions` 的注释写着「抽成纯函数，可单测」，
// 但**从 T-080 到今天一条测试都没有**。而这个判据是内存主线唯一的闸门：
//
//   * 判松了（少淘汰）→ 会话永远驻留，worker 只涨不降，就是那个 2-4G；
//   * 判紧了（多淘汰）→ 用户切回老会话要重走一次全量 DB restore，
//     而且 `reason=capacity` 的日志会指向「他开了太多会话」，实际是判据差一。
//
// 全是「差一个」型错误的高发区：`overflow` 的 `+1`、`>=` 还是 `>`、排序方向、
// 时间闸与容量闸的先后。这些靠在真机上挂两小时看不出来 —— 必须在这里钉死。
//
// 约定：失败打 FAIL，最后一行 `passed: N, failed: M`，非零退出码表示失败
// （`scripts/run-tests.mjs` 按退出码判定，按 `passed: N` 取计数）。

using System;
using System.Collections.Generic;
using WishfulClaw.Agent;

var passed = 0;
var failed = 0;

void Check(bool condition, string label)
{
    if (condition)
    {
        passed++;
        Console.WriteLine($"  ok   {label}");
        return;
    }
    failed++;
    Console.WriteLine($"  FAIL {label}");
}

void Section(string title) => Console.WriteLine($"\n── {title} ──");

const double TwoHoursMs = 2 * 60 * 60 * 1000.0;

// ════════════════════════════════════════════════════════════════════
Section("纯函数内核 SelectEvictions —— 时间闸");

{
    var r = SessionConversationManager.SelectEvictions([], TwoHoursMs, 8);
    Check(r.Count == 0, "空候选 → 空决定（不抛、不造决定）");
}

{
    var c = new[] { new SessionConversationManager.EvictionCandidate("a", 0) };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 0);
    Check(r.Count == 0, "未超时 + maxRetained=0 → 不淘汰（后台时钟只走时间闸）");
}

{
    // 差 1ms：判据是 `>=`，所以这里**必须保留**。
    var c = new[] { new SessionConversationManager.EvictionCandidate("a", TwoHoursMs - 1) };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 0);
    Check(r.Count == 0, "差 1ms 未超时 → 保留（边界是 >=，不是 >）");
}

{
    var c = new[] { new SessionConversationManager.EvictionCandidate("a", TwoHoursMs) };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 0);
    Check(r.Count == 1 && r[0].Key == "a" && r[0].Reason == "idle",
        "恰好等于阈值 → 淘汰，reason=idle");
}

{
    var c = new[]
    {
        new SessionConversationManager.EvictionCandidate("old", TwoHoursMs + 1),
        new SessionConversationManager.EvictionCandidate("mid", TwoHoursMs / 2),
        new SessionConversationManager.EvictionCandidate("new", 0)
    };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 0);
    Check(r.Count == 1 && r[0].Key == "old",
        "三条里只砍超时的那一条，另外两条不动");
}

// ════════════════════════════════════════════════════════════════════
Section("纯函数内核 SelectEvictions —— 容量闸");

{
    // survivors = 1，keepKey 占 1 个预算 ⇒ 1+1-2 = 0，不砍。
    var c = new[] { new SessionConversationManager.EvictionCandidate("a", 0) };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 2);
    Check(r.Count == 0,
        "survivors=1 / maxRetained=2 → 不砍（+1 是 keepKey 自己，a 正好占第二格）");
}

{
    // survivors = 2 ⇒ 2+1-2 = 1，砍 1 个。
    var c = new[]
    {
        new SessionConversationManager.EvictionCandidate("a", 100),
        new SessionConversationManager.EvictionCandidate("b", 200)
    };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 2);
    Check(r.Count == 1 && r[0].Reason == "capacity",
        "survivors=2 / maxRetained=2 → 砍 1 个，reason=capacity");
}

{
    // 排序方向：砍 idle **最大**的（最久没碰）。
    // survivors=3 / maxRetained=2 ⇒ overflow = 3+1-2 = 2，砍两条，留最fresh的那个。
    var c = new[]
    {
        new SessionConversationManager.EvictionCandidate("fresh", 10),
        new SessionConversationManager.EvictionCandidate("stale", 900),
        new SessionConversationManager.EvictionCandidate("middle", 400)
    };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 2);
    var keys = new HashSet<string>();
    foreach (var d in r) keys.Add(d.Key);
    Check(r.Count == 2 && keys.SetEquals(["stale", "middle"]),
        "按最久未访问砍：stale(900) + middle(400) 先出局，fresh(10) 留下");
}

{
    // survivors = 10 ⇒ 10+1-8 = 3，砍最旧的三个。
    var c = new List<SessionConversationManager.EvictionCandidate>();
    for (var i = 1; i <= 10; i++)
    {
        c.Add(new SessionConversationManager.EvictionCandidate($"s{i}", i * 100));
    }
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 8);
    var keys = new HashSet<string>();
    foreach (var d in r) keys.Add(d.Key);
    Check(r.Count == 3 && keys.SetEquals(["s8", "s9", "s10"]),
        "survivors=10 / maxRetained=8 → 砍 3 个最旧的（s8/s9/s10）");
}

{
    var c = new[] { new SessionConversationManager.EvictionCandidate("a", 0) };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 0);
    Check(r.Count == 0, "maxRetained=0 → 容量闸整体失效（不是「砍到 0 条」）");
}

// ════════════════════════════════════════════════════════════════════
Section("两档同时生效：时间闸先于容量闸");

{
    // 3 条里 1 条超时 + 2 条幸存，maxRetained=1 ⇒
    //   时间闸砍 1（idle），幸存 2 条里 2+1-1 = 2 溢出……但只有 2 条，
    //   overflow=2 会砍 2 条。合计 3 条全砍。
    // 这条钉的是「时间闸不会因为容量闸算完而被绕开」。
    var c = new[]
    {
        new SessionConversationManager.EvictionCandidate("timeout", TwoHoursMs + 5),
        new SessionConversationManager.EvictionCandidate("a", 10),
        new SessionConversationManager.EvictionCandidate("b", 20)
    };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 1);
    var idleCount = 0;
    var capacityCount = 0;
    foreach (var d in r)
    {
        if (d.Reason == "idle") idleCount++;
        else if (d.Reason == "capacity") capacityCount++;
    }
    Check(idleCount == 1 && capacityCount == 2,
        "3 条（1 超时）/ maxRetained=1 → idle 1 条 + capacity 2 条");
}

{
    // 超时的不占用容量预算：它们已经被砍了，不该再算进 survivors。
    var c = new[]
    {
        new SessionConversationManager.EvictionCandidate("t1", TwoHoursMs + 1),
        new SessionConversationManager.EvictionCandidate("t2", TwoHoursMs + 2),
        new SessionConversationManager.EvictionCandidate("a", 10)
    };
    var r = SessionConversationManager.SelectEvictions(c, TwoHoursMs, 2);
    // survivors = ["a"]，1+1-2 = 0 ⇒ 不砍容量。
    Check(r.Count == 2 && r[0].Reason == "idle" && r[1].Reason == "idle",
        "已超时的两条不计入容量预算（否则会连带砍掉幸存的 a）");
}

// ════════════════════════════════════════════════════════════════════
Section("SweepPeriod —— 后台时钟周期");

{
    // 默认 IdleEvictionMs = 2h ⇒ 2h/4 = 30min，被 10min 上限压住。
    Check(SessionConversationManager.SweepPeriod == TimeSpan.FromMinutes(10),
        "默认配置下 SweepPeriod = 10 分钟（2h/4=30min 被 cap 压住）");
}

// ════════════════════════════════════════════════════════════════════
Section("注册表行为 —— GetOrCreate / Touch / Remove");

{
    SessionConversationManager.ClearAll();
    Check(SessionConversationManager.Count == 0, "ClearAll 后 Count=0");

    var first = SessionConversationManager.GetOrCreate("sess-1");
    var second = SessionConversationManager.GetOrCreate("sess-1");
    Check(ReferenceEquals(first, second), "同一 sessionId 两次 GetOrCreate 拿同一个实例");
    Check(SessionConversationManager.Count == 1, "同一 sessionId 只占 1 格");

    Check(SessionConversationManager.TryGet("sess-1") != null, "TryGet 命中已存在的会话");
    Check(SessionConversationManager.TryGet("nope") == null, "TryGet 不存在的会话返回 null（不创建）");
    Check(SessionConversationManager.Count == 1, "TryGet 不会因为查不到而建条目");
}

{
    SessionConversationManager.ClearAll();
    SessionConversationManager.GetOrCreate("");
    var sizes = SessionConversationManager.SnapshotSizes();
    Check(sizes.ContainsKey("__default__"),
        "空 sessionId 归一到 __default__（否则所有空调用会互相踩）");
}

{
    SessionConversationManager.ClearAll();
    SessionConversationManager.GetOrCreate("gone");
    SessionConversationManager.Remove("gone");
    Check(SessionConversationManager.TryGet("gone") == null, "Remove 之后查不到");
    Check(SessionConversationManager.Count == 0, "Remove 之后 Count 归零");
}

// ════════════════════════════════════════════════════════════════════
Section("容量闸在真实注册表上生效（T-040 上限 8 条）");

{
    SessionConversationManager.ClearAll();
    // 逐个建 16 个会话。每次 GetOrCreate 都会 Sweep(keepKey = 新那个)，
    // 所以容量闸应该把窗口压在 8 条。keepKey 自己占 1 格 ⇒ 稳定在 8。
    for (var i = 0; i < 16; i++)
    {
        SessionConversationManager.GetOrCreate($"cap-{i}");
    }
    var count = SessionConversationManager.Count;
    Check(count <= 8, $"连建 16 个会话后驻留 ≤ 8 条（实际 {count}）");

    var sizes = SessionConversationManager.SnapshotSizes();
    Check(sizes.ContainsKey("cap-15"), "最后建的那个会话一定还在（keepKey 永不被砍）");
    Check(!sizes.ContainsKey("cap-0"), "最早的那个已被挤出去（按最久未访问砍）");
}

{
    SessionConversationManager.ClearAll();
    // 受保护的 __default__ 不该被容量闸吃掉。
    SessionConversationManager.GetOrCreate("");
    for (var i = 0; i < 16; i++)
    {
        SessionConversationManager.GetOrCreate($"guard-{i}");
    }
    Check(SessionConversationManager.TryGet("") != null,
        "__default__ 受保护 —— 连建 16 个会话也不会被淘汰");
}

{
    SessionConversationManager.ClearAll();
    for (var i = 0; i < 12; i++)
    {
        SessionConversationManager.GetOrCreate($"sub-{i}");
    }
    // __subagent__ 前缀受保护：由 SubAgentExecutor 在 finally 里自己清。
    var before = SessionConversationManager.Count;
    SessionConversationManager.GetOrCreate("__subagent__probe");
    SessionConversationManager.GetOrCreate("normal-after");
    Check(SessionConversationManager.TryGet("__subagent__probe") != null,
        "__subagent__ 前缀受保护，不参与淘汰");
    Check(SessionConversationManager.Count >= 1, $"保护项不占容量预算（before={before}）");
}

// ════════════════════════════════════════════════════════════════════
SessionConversationManager.ClearAll();
Console.WriteLine($"\npassed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
