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

// ── 六、Append 累加、Clear 归零 ──
mixed.Append([ImageWireMessage(5_000)], []);
Check(mixed.CountImagePayloadChars() > mixedPayload, "append grows the payload count");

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

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
