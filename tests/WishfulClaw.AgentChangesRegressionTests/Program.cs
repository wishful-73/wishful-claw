// T-134 回归：`AgentChangeTools` 的变更集回收。
//
// 存在的理由：`_changeSets` 是纯内存表，**原先零清理路径**，而每条存的是
// `Before` + `After` 两份文件全文。agent 改文件是高频操作，进程活多久涨多久。
//
// 这里验三组判据（都是「差一个」型高发区，不靠推理）：
//   1. 老化判定的边界（正好到期 / 差 1 毫秒 / 时钟缺失 / 混合）
//   2. 容量上限真的压住，且砍的是**最旧**的
//   3. **id 不复用** —— 容量闸引入的新风险
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败
// （scripts/run-tests.mjs 按退出码判定，按 "passed: N" 取计数）。

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent.Tools.AgentChanges;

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

const long HOUR = 60 * 60 * 1000L;
const long RETENTION = 2 * HOUR;

static List<(string RunId, long UpdatedAt)> Rows(params (string runId, long updatedAt)[] items) =>
    items.Select(t => (t.runId, t.updatedAt)).ToList();

// ── 一、老化判定的纯函数内核 ──────────────────────────────────────────

// 1.1 空输入：回收空集（挂在 RecordChange 尾部，每次写文件都跑，必须零成本）
Check(
    AgentChangeTools.SelectStaleRunIds(Rows(), 10_000_000L, RETENTION).Count == 0,
    "empty input yields no stale ids"
);

// 1.2 正好到保留期即回收（判据 `<=`，与 T-080 时间闸同口径）。
//     差一个符号会让「早就该回收」的条目永远留在内存里，这正是要治的病。
Check(
    AgentChangeTools.SelectStaleRunIds(Rows(("r1", 1000L)), 1000L + RETENTION, RETENTION)
        .SequenceEqual(new[] { "r1" }),
    "entry exactly at retention is reclaimed"
);

// 1.3 差 1 毫秒不回收：反向边界，防止把判据写成「总是回收」
Check(
    AgentChangeTools.SelectStaleRunIds(Rows(("r1", 1000L)), 1000L + RETENTION - 1, RETENTION).Count == 0,
    "entry one ms short of retention is retained"
);

// 1.4 还在改的不回收（updatedAt 等于 now）
Check(
    AgentChangeTools.SelectStaleRunIds(Rows(("r1", 9_000_000L)), 9_000_000L, RETENTION).Count == 0,
    "freshly updated entry is retained"
);

// 1.5 updatedAt 缺失（<= 0）一律不动。
//     宁可多留，也不要在时钟异常时把所有还能撤销的记录一次清光。
Check(
    AgentChangeTools.SelectStaleRunIds(Rows(("r1", 0L), ("r2", -5L)), 100_000_000L, RETENTION).Count == 0,
    "missing/negative updatedAt is never reclaimed"
);

// 1.6 混合输入只挑到期的，不误伤刚更新的邻居
var mixed = AgentChangeTools.SelectStaleRunIds(
    Rows(("old", 1000L), ("fresh", 9_000_000L), ("mid", 8_000_000L)),
    9_000_000L,
    RETENTION
);
Check(
    mixed.SequenceEqual(new[] { "old" }),
    $"only the stale run is picked (got {string.Join(",", mixed)})"
);

// ── 二、端到端：容量上限真的压住，且砍最旧的 ──────────────────────────
//
// 纯函数正确**不等于**字典真的变小：PruneStale 可能忘调用、可能删错 key。
// 这条走真实写入路径。

const string SessionId = "s134";
for (var i = 0; i < 600; i++)
{
    AgentChangeTools.RecordChange(
        "t134-cap", SessionId, $"C:/tmp/f{i}.txt", false, null, $"content-{i}");
}

static string DumpSession(string sessionId)
{
    var parameters = JsonDocument.Parse("{\"sessionId\":\"" + sessionId + "\"}").RootElement;
    var response = AgentChangeTools.ListSessionHydrated(parameters).GetAwaiter().GetResult();
    var bytes = response.ToJsonBytes(null);
    return Encoding.UTF8.GetString(bytes);
}

var dumped = DumpSession(SessionId);
var ids = ExtractIds(dumped);

Check(
    ids.Count <= 500,
    $"capacity gate caps changes per run at 500 (got {ids.Count} after 600 writes)"
);
Check(
    ids.Count == 500,
    $"capacity gate keeps exactly the cap when far over (got {ids.Count})"
);

// 2.2 砍最旧的：最后写的那条在，最早的不在。
Check(
    dumped.Contains("content-599"),
    "capacity gate keeps the newest change"
);
Check(
    !dumped.Contains("\"content-0\""),
    "capacity gate drops the oldest change"
);

// ── 三、id 不复用 —— 容量闸引入的新风险 ────────────────────────────────
//
// 原来 id 是 `{runId}:{Changes.Count + 1}`。从头部砍掉后 Count 回退，
// 下一条会撞上已存在的编号 ⇒ 撤销时命中错误的变更。
// 改成单调序号后，id 必须互不相同。
Check(
    ids.Count == ids.Distinct().Count(),
    $"change ids stay unique after capacity eviction (got {ids.Count} total, {ids.Distinct().Count()} distinct)"
);

// 3.2 id 必须单调递增：既能证明序号没回退，也保证「撤销」按 id 定位不出错。
var seqs = ids
    .Select(id => int.TryParse(id[(id.LastIndexOf(':') + 1)..], out var n) ? n : -1)
    .ToList();
Check(
    seqs.All(n => n > 0),
    "every change id carries a positive sequence number"
);
Check(
    seqs.SequenceEqual(seqs.OrderBy(n => n)),
    "change ids are monotonically increasing"
);

// ── 四、纯函数：id 里不带内容，只带 runId + 序号 ──────────────────────
Check(
    ids.All(id => id.StartsWith("t134-cap:", StringComparison.Ordinal)),
    "change ids are prefixed with the runId"
);

static List<string> ExtractIds(string json)
{
    var result = new List<string>();
    using var doc = JsonDocument.Parse(json);
    if (!doc.RootElement.TryGetProperty("result", out var resultEl)) return result;
    if (!resultEl.TryGetProperty("changeSets", out var sets)) return result;
    foreach (var set in sets.EnumerateArray())
    {
        if (!set.TryGetProperty("changes", out var changes)) continue;
        foreach (var c in changes.EnumerateArray())
        {
            if (c.TryGetProperty("id", out var id))
                result.Add(id.GetString() ?? string.Empty);
        }
    }
    return result;
}


// ── 五、端到端 TTL：RecordChange 真的会回收老条目 ──────────────────────
//
// 这一节是本轮最重要的用例。没有它，`PruneStale` 写了但**忘了在 RecordChange 里调**
// 也会让全套绿 —— 而「逻辑对、接线漏」正是这类缺陷的典型形态
// （T-131 的 `Emit` 从未被赋值就是同一个病）。
//
// 实现方式：用 `BackdateForTest` 把某个 run 的 UpdatedAt 往前拨 3 小时，
// 再写一次文件触发 PruneStale，然后断言那条已从列表里消失。

const string TtlSession = "s134-ttl";

// 5.1 先建两个 run：一个稍后被拨老，一个保持新鲜。
AgentChangeTools.RecordChange("t134-old", TtlSession, "C:/tmp/old.txt", false, null, "old-content");
AgentChangeTools.RecordChange("t134-fresh", TtlSession, "C:/tmp/fresh.txt", false, null, "fresh-content");

var beforePrune = DumpSession(TtlSession);
Check(
    beforePrune.Contains("t134-old") && beforePrune.Contains("t134-fresh"),
    "both runs are listed before pruning"
);

// 5.2 把 old 拨到 3 小时前（超过 2 小时保留期）。
Check(
    AgentChangeTools.BackdateForTest("t134-old", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 3 * HOUR),
    "backdate hook found the target run"
);

// 5.3 写一次文件触发 RecordChange → PruneStale。
//     注意：必须写到**另一个** run，否则触发写会刷新 old 自己的 UpdatedAt，测不出来。
AgentChangeTools.RecordChange("t134-trigger", TtlSession, "C:/tmp/trigger.txt", false, null, "trigger");

var afterPrune = DumpSession(TtlSession);
Check(
    !afterPrune.Contains("t134-old"),
    "end-to-end: stale run is really removed from the static dictionary"
);
Check(
    afterPrune.Contains("t134-fresh"),
    "end-to-end: fresh run survives the pruner"
);
Check(
    afterPrune.Contains("t134-trigger"),
    "end-to-end: the write that triggered pruning is recorded"
);

// 5.4 拨老之后**再被写入**的 run 会续期，不该被回收。
//     这条挡的是「把判据写成按 CreatedAt 老化」——那会把还在改的 run 清掉。
AgentChangeTools.RecordChange("t134-revived", TtlSession, "C:/tmp/r1.txt", false, null, "r1");
AgentChangeTools.BackdateForTest("t134-revived", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 3 * HOUR);
AgentChangeTools.RecordChange("t134-revived", TtlSession, "C:/tmp/r2.txt", false, null, "r2");
var afterRevive = DumpSession(TtlSession);
Check(
    afterRevive.Contains("t134-revived"),
    "end-to-end: writing to an aged run renews it (must not be stale-reclaimed)"
);

// 5.5 驻留计数量具本身要对：至少不能恒为 0（恒 0 和「真的没有」观测上一样）。
var counts = AgentChangeTools.SnapshotCounts();
Check(
    counts.ChangeSets > 0 && counts.Changes > 0,
    $"snapshot counts report real numbers (got sets={counts.ChangeSets}, changes={counts.Changes})"
);

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
