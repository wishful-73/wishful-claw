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

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
