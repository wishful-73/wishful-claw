// T-049 回归：`request_debug` 的 body 必须被裁到「与图片数量无关」的量级。
//
// 为什么这条必须有回归：这个 bug 不会报错、不会崩、界面一切正常 —— 只是每一轮
// 把十几 MB 的请求体（含全部历史截图 base64）经 MessagePack → pipe → 壳重编码
// → base64 → JSON 推给渲染层。除了「内存曲线难看」以外没有任何可观测症状，
// 所以只能靠断言把它钉住。
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败。

using System;
using System.Diagnostics;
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

// 造一份「20 张截图」形状的真实请求体：每张 599,036 字符 base64，与真实截图同量级。
const int ImageCount = 20;
var fakeBase64 = new string('A', 599_036);

var bodyBuilder = new StringBuilder();
bodyBuilder.Append("{\"model\":\"gpt-4o\",\"messages\":[");
for (var i = 0; i < ImageCount; i++)
{
    if (i > 0) bodyBuilder.Append(',');
    bodyBuilder.Append("{\"role\":\"tool\",\"tool_call_id\":\"call_")
        .Append(i)
        .Append("\",\"content\":[{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,")
        .Append(fakeBase64)
        .Append("\"}}]}");
}
bodyBuilder.Append("],\"stream\":true}");
var body = bodyBuilder.ToString();

Console.WriteLine($"原始 body: {body.Length:N0} chars");
Check(body.Length > 10_000_000, "test body is realistically large (>10M chars)");

// ── 裁剪 ──
var sw = Stopwatch.StartNew();
var trimmed = RequestDebugBodyTrimmer.Trim(body);
sw.Stop();

Console.WriteLine($"裁剪后 body: {trimmed.Length:N0} chars  耗时 {sw.ElapsedMilliseconds} ms");
Console.WriteLine($"压缩比: {(double)trimmed.Length / body.Length:P2}");

// 核心断言：裁剪后必须**与图片数量无关**。8 KB/张 × 20 = 160 KB 上限，给一倍余量。
Check(trimmed.Length < 400_000, $"trimmed body is small (actual {trimmed.Length:N0} chars)");
Check(trimmed.Length > 0, "trimmed body is not empty");

// 必须仍是**合法 JSON** —— 面板要 JSON.parse 它。硬截断会破坏这一点，结构化裁剪不会。
var parsedOk = true;
try
{
    using var doc = JsonDocument.Parse(trimmed);
    parsedOk = doc.RootElement.ValueKind == JsonValueKind.Object;
}
catch (JsonException ex)
{
    Console.WriteLine($"  JSON.parse 失败: {ex.Message}");
    parsedOk = false;
}
Check(parsedOk, "trimmed body is still valid JSON");

// 结构必须保住：model / messages / stream 都还在，面板才有东西可看。
using (var doc = JsonDocument.Parse(trimmed))
{
    var root = doc.RootElement;
    Check(root.TryGetProperty("model", out var model) && model.GetString() == "gpt-4o", "model preserved");
    Check(root.TryGetProperty("stream", out var stream) && stream.GetBoolean(), "stream flag preserved");
    Check(root.TryGetProperty("messages", out var messages) && messages.GetArrayLength() == ImageCount,
          "all messages preserved (only payload strings are omitted)");

    // 每条消息的图片占位符必须点明「这里被裁了」，不能静默成空串 —— 否则看面板的人
    // 会以为是模型收到了空图。
    var omittedMarkers = 0;
    foreach (var message in messages.EnumerateArray())
    {
        var content = message.GetProperty("content")[0].GetProperty("image_url").GetProperty("url");
        if (content.GetString()!.Contains("omitted", StringComparison.Ordinal)) omittedMarkers++;
    }
    Check(omittedMarkers == ImageCount, $"every image payload carries an omission marker (actual {omittedMarkers})");
}

// ── 快速路径：短 body 必须原样返回，不为几十字节的请求付解析 + 重新序列化的代价 ──
const string smallBody = "{\"model\":\"gpt-4o\",\"messages\":[]}";
var smallTrimmed = RequestDebugBodyTrimmer.Trim(smallBody);
Check(ReferenceEquals(smallBody, smallTrimmed), "short body returns the same instance (no parse/serialize)");

// ── 非法 JSON 兜底：硬截断 + 说明，绝不把十几 MB 原样推出去 ──
var brokenBody = new string('x', 100_000);
var brokenTrimmed = RequestDebugBodyTrimmer.Trim(brokenBody);
Check(brokenTrimmed.Length < 20_000, $"broken body is hard-truncated (actual {brokenTrimmed.Length:N0} chars)");
Check(brokenTrimmed.Contains("truncated", StringComparison.Ordinal), "broken body explains the truncation");

// ── null / 空串 ──
Check(RequestDebugBodyTrimmer.Trim(null) == string.Empty, "null body becomes empty string");
Check(RequestDebugBodyTrimmer.Trim("") == string.Empty, "empty body stays empty");

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
