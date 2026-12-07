// T-045 / T-049 取证 + 回归：组包与调试事件在「会话里有 N 张历史截图」时的真实内存代价。
//
// 争论焦点：「反复截图几分钟涨到 2–4 GB」到底由什么驱动。两种解释形状完全不同：
//   ① 累积 —— 图片一直活着，堆只涨不落。修法在 wire 层（淘汰 / 占位化）。
//   ② 分配风暴 —— 每轮把全会话重拼一遍，GC 收得掉，但两次 GC 之间能顶到 GB。
//      修法在组包层（复用 / 去重 / 不传）。
//
// ## 口径（上一版算错过，记在这）
//
// `.NET string` 是 UTF-16，**每个字符占 2 字节**。上一版拿 `payload.Length`
// 当字节数去除分配量，把放大倍数报成了 10.26x —— 那是 **5.13x** 的两倍。
// 这里统一用 `Encoding.UTF8.GetByteCount` 与实际分配量比。
//
// ## 量的是分配量，不是存活量
//
// `GC.GetTotalAllocatedBytes` 量的是「分配了多少」，不是「留住多少」。分配量大
// 不构成泄漏，但它决定短时间内能冲多高 —— 正是用户描述的症状形状。
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败。

using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Core.Protocol;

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

static JsonElement Json(string raw)
{
    using var doc = JsonDocument.Parse(raw);
    return doc.RootElement.Clone();
}

static JsonElement JsonArray(IEnumerable<JsonElement> blocks)
{
    var stream = new MemoryStream();
    using (var writer = new Utf8JsonWriter(stream))
    {
        writer.WriteStartArray();
        foreach (var block in blocks) block.WriteTo(writer);
        writer.WriteEndArray();
    }

    using var doc = JsonDocument.Parse(stream.ToArray());
    return doc.RootElement.Clone();
}

static uint Crc32(byte[] a, byte[] b)
{
    var table = new uint[256];
    for (uint i = 0; i < 256; i++)
    {
        var c = i;
        for (var k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
        table[i] = c;
    }
    var crc = 0xFFFFFFFFu;
    foreach (var x in a) crc = table[(crc ^ x) & 0xFF] ^ (crc >> 8);
    foreach (var x in b) crc = table[(crc ^ x) & 0xFF] ^ (crc >> 8);
    return crc ^ 0xFFFFFFFFu;
}

// 真实 PNG 字节（含 IEND 尾块）。为什么不拼假 base64：S-264 的闸门会查容器完整性，
// 没有 IEND 的「看起来像 png」会被正确拦下，于是图整块被丢弃，量到的就不是带图的组包。
// 踩过两次：一次长度不是 4 的倍数、一次尾部缺 IEND，两次都被闸门丢掉。
static byte[] BuildPng(int width, int height)
{
    var raw = new MemoryStream();
    for (var y = 0; y < height; y++)
    {
        raw.WriteByte(0);
        for (var x = 0; x < width; x++)
        {
            raw.WriteByte((byte)(x % 256));
            raw.WriteByte((byte)(y % 256));
            raw.WriteByte((byte)((x + y) % 256));
        }
    }
    raw.Position = 0;

    var compressed = new MemoryStream();
    using (var z = new ZLibStream(compressed, CompressionLevel.Optimal, leaveOpen: true))
    {
        raw.CopyTo(z);
    }

    var png = new MemoryStream();
    png.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

    void Chunk(string type, byte[] data)
    {
        var len = data.Length;
        png.Write([(byte)(len >> 24), (byte)(len >> 16), (byte)(len >> 8), (byte)len]);
        var typeBytes = Encoding.ASCII.GetBytes(type);
        png.Write(typeBytes);
        png.Write(data);
        var crc = Crc32(typeBytes, data);
        png.Write([(byte)(crc >> 24), (byte)(crc >> 16), (byte)(crc >> 8), (byte)crc]);
    }

    var ihdr = new byte[13];
    ihdr[0] = (byte)(width >> 24); ihdr[1] = (byte)(width >> 16);
    ihdr[2] = (byte)(width >> 8); ihdr[3] = (byte)width;
    ihdr[4] = (byte)(height >> 24); ihdr[5] = (byte)(height >> 16);
    ihdr[6] = (byte)(height >> 8); ihdr[7] = (byte)height;
    ihdr[8] = 8;
    ihdr[9] = 2;
    Chunk("IHDR", ihdr);
    Chunk("IDAT", compressed.ToArray());
    Chunk("IEND", []);
    return png.ToArray();
}

var provider = Json("""
    {"type":"openai-chat","model":"gpt-4o","contextLength":128000,"maxTokens":4096}
    """);
var parameters = Json("""
    {"sessionId":"bench","contextCompressionEnabled":false}
    """);

// 真实 PNG 的 base64 载荷。一次生成、全程复用 —— 每张图引用同一个 string，
// 「图片载荷」这个自变量是干净的，量到的差异只来自组包逻辑。
var pngBase64 = Convert.ToBase64String(BuildPng(900, 600));
const int ImageCount = 20;
const int ShotBase64Chars = 670_000;

static List<AgentRuntimeChatMessage> BuildShotConversation(int imageCount, string payload)
{
    var messages = new List<AgentRuntimeChatMessage> { new("user", "take screenshots", [], []) };
    if (imageCount == 0) return messages;

    var content = JsonArray(new List<JsonElement>
    {
        Json("{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\""
             + payload + "\",\"filePath\":\"shot.png\"}}"),
        Json("{\"type\":\"text\",\"text\":\"Saved to shot.png\"}")
    });

    for (var i = 0; i < imageCount; i++)
    {
        var callId = $"call_{i}";
        messages.Add(new AgentRuntimeChatMessage(
            "assistant", "",
            [new AgentRuntimeChatToolUse(callId, "desktop_screenshot", Json("{\"target\":\"screen\"}"))],
            []));
        messages.Add(new AgentRuntimeChatMessage(
            "user", "", [], [new AgentRuntimeToolResult(callId, content)]));
    }

    return messages;
}

// 同结构、无图：基线，把「跟图无关的固定开销」从分配量里扣掉。
var textOnly = BuildShotConversation(0, pngBase64);
var textResult = Json("[{\"type\":\"text\",\"text\":\"Saved to shot.png\"}]");
for (var i = 0; i < ImageCount; i++)
{
    var callId = $"call_{i}";
    textOnly.Add(new AgentRuntimeChatMessage(
        "assistant", "",
        [new AgentRuntimeChatToolUse(callId, "desktop_screenshot", Json("{\"target\":\"screen\"}"))],
        []));
    textOnly.Add(new AgentRuntimeChatMessage(
        "user", "", [], [new AgentRuntimeToolResult(callId, textResult)]));
}

var state = new AgentRuntimeRunState("bench-run", "bench");
var withImages = BuildShotConversation(ImageCount, pngBase64);

// 预热：JIT 与首次静态初始化都计入分配量，先跑一遍把它们排除掉。
OpenAIChatProvider.BuildRequestBodyForTests(parameters, provider, textOnly, [], state);
OpenAIChatProvider.BuildRequestBodyForTests(parameters, provider, withImages, [], state);

var beforeBaseline = GC.GetTotalAllocatedBytes(precise: true);
var baselineBody = OpenAIChatProvider.BuildRequestBodyForTests(parameters, provider, textOnly, [], state);
var baselineAlloc = GC.GetTotalAllocatedBytes(precise: true) - beforeBaseline;

var beforeBig = GC.GetTotalAllocatedBytes(precise: true);
var bigBody = OpenAIChatProvider.BuildRequestBodyForTests(parameters, provider, withImages, [], state);
var bigAlloc = GC.GetTotalAllocatedBytes(precise: true) - beforeBig;

var imageAlloc = bigAlloc - baselineAlloc;

// 载荷按 **UTF-8 字节** 计（`Length` 是 UTF-16 字符数，翻倍才是托管堆上的真实占用）。
// base64 是纯 ASCII，UTF-8 字节数 == 字符数，所以这里是 ImageCount * Length。
// 而托管 string 本身占 2 倍 —— 两个口径都打出来，避免再算混。
//
// 口径分两个，别混：
//   · `payload*Bytes` = **会话里的完整载荷**（20 张）—— T-045 的放大倍数用它做分母。
//     组包在过预算闸**之前**就得把每张的 base64 量一遍、拼一遍，成本发生在闸的上游；
//     拿「闸后剩下几张」当分母会把这个固定成本除小，凭空把放大倍数报大。
//   · `admittedPayloadChars` = **真正进了 body 的部分**（T-537 刀 2 的出口预算放行数）。
//     「body 里到底有没有图」这类断言用它。
var admittedImages = (int)(ImageUploadBudget.MaxRequestBase64Chars / pngBase64.Length);
var admittedPayloadChars = (long)admittedImages * pngBase64.Length;
var totalPayloadChars = (long)ImageCount * pngBase64.Length;
var payloadUtf8Bytes = totalPayloadChars;
var payloadUtf16Bytes = payloadUtf8Bytes * 2;
var ratioVsUtf8 = (double)imageAlloc / payloadUtf8Bytes;

Console.WriteLine($"png base64:            {pngBase64.Length,12:N0} chars  ({ShotBase64Chars} 是真实截图量级)");
Console.WriteLine($"text-only (20 turns):  body={baselineBody.Length,12:N0} chars  alloc={baselineAlloc,14:N0} B");
Console.WriteLine($"20 images:             body={bigBody.Length,12:N0} chars  alloc={bigAlloc,14:N0} B");
Console.WriteLine($"  预算放行 {admittedImages}/{ImageCount} 张（单请求上限 {ImageUploadBudget.MaxRequestBase64Chars:N0} 字符），其余不发");
Console.WriteLine($"image-attributable:    alloc={imageAlloc,14:N0} B");
Console.WriteLine($"  payload (UTF-8 口径): {payloadUtf8Bytes,12:N0} B  -> amplification {ratioVsUtf8:F2}x");
Console.WriteLine($"  payload (UTF-16 口径):{payloadUtf16Bytes,12:N0} B  -> amplification {(double)imageAlloc / payloadUtf16Bytes:F2}x");

// ── 逐项归因：每个嫌疑调用点单独跑 {ImageCount} 次 ──
// 参数在循环外构造好 —— 上一版把 JSON 拼接写在循环里，③ 的数字被拼接污染了。
Console.WriteLine();
Console.WriteLine("── 逐项归因（每项 20 次，参数已预构造）──");

long Measure(Action action)
{
    action();
    var b = GC.GetTotalAllocatedBytes(precise: true);
    action();
    return GC.GetTotalAllocatedBytes(precise: true) - b;
}

var sourceObj = Json("{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"" + pngBase64 + "\",\"filePath\":\"shot.png\"}");
var imageBlock = Json("{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\""
                      + pngBase64 + "\"}}");

var getStringAlloc = Measure(() =>
{
    for (var i = 0; i < ImageCount; i++) _ = JsonHelpers.GetString(sourceObj, "data");
});

var detectAlloc = Measure(() =>
{
    for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.DetectImageMediaTypeFromBase64(pngBase64);
});

var gateAlloc = Measure(() =>
{
    for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.IsSendableImageBlock(imageBlock);
});

var urlAlloc = Measure(() =>
{
    for (var i = 0; i < ImageCount; i++) _ = "data:image/png;base64," + pngBase64;
});

Console.WriteLine($"① GetString(data)          {getStringAlloc,14:N0} B   ({(double)getStringAlloc / payloadUtf16Bytes:F2}x 载荷)");
Console.WriteLine($"② Detect(嗅探)             {detectAlloc,14:N0} B   <- T-048 应为 0");
Console.WriteLine($"③ 闸门校验(纯)             {gateAlloc,14:N0} B   ({(double)gateAlloc / payloadUtf16Bytes:F2}x 载荷)");
Console.WriteLine($"④ 拼 data: URL             {urlAlloc,14:N0} B   ({(double)urlAlloc / payloadUtf16Bytes:F2}x 载荷)");
Console.WriteLine($"   ①+③+④ 合计              {getStringAlloc + gateAlloc + urlAlloc,14:N0} B");
Console.WriteLine($"   组包实际                {imageAlloc,14:N0} B");

// ── T-045：string 版 vs 字节版 ──
//
// 这一节是修复效果的**判据**。修法是把请求体全程保持 UTF-8：`BuildRequestBodyBuffer`
// 直接吐 `WrittenSpan.ToArray()`，配 `ByteArrayContent` 发出去 ——
// 省掉「UTF-8 → UTF-16 → UTF-8」那一趟往返。
var beforeStr = GC.GetTotalAllocatedBytes(precise: true);
_ = OpenAIChatProvider.BuildRequestBodyForTests(parameters, provider, withImages, [], state);
var stringVersionAlloc = GC.GetTotalAllocatedBytes(precise: true) - beforeStr;

// 预热字节版（它内部同样会 JIT 一次）
_ = OpenAIChatProvider.BuildRequestBodyBuffer(parameters, provider, withImages, [], state);

var beforeBytes = GC.GetTotalAllocatedBytes(precise: true);
_ = OpenAIChatProvider.BuildRequestBodyBuffer(parameters, provider, withImages, [], state);
var byteVersionAlloc = GC.GetTotalAllocatedBytes(precise: true) - beforeBytes;

var stringRatio = (double)stringVersionAlloc / payloadUtf16Bytes;
var byteRatio = (double)byteVersionAlloc / payloadUtf16Bytes;

Console.WriteLine();
Console.WriteLine("── T-045 修复效果（UTF-16 口径）──");
Console.WriteLine($"string 版组包           {stringVersionAlloc,14:N0} B   {stringRatio:F2}x");
Console.WriteLine($"字节版组包              {byteVersionAlloc,14:N0} B   {byteRatio:F2}x");
Console.WriteLine($"省下                    {stringVersionAlloc - byteVersionAlloc,14:N0} B   {(1 - (double)byteVersionAlloc / stringVersionAlloc):P1}");

// ── 断言 ──

Check(baselineAlloc > 0, "allocated bytes are measurable");
Check(bigAlloc > baselineAlloc, "images dominate allocation vs text-only baseline");
Check(admittedImages is > 0 and < ImageCount,
      $"the fixture straddles the per-request budget (admitted {admittedImages} of {ImageCount})");
Check(bigBody.Length > admittedPayloadChars, "request body carries the images the budget admits");
Check(bigBody.Length < totalPayloadChars,
      "the over-budget remainder is dropped instead of being sent (T-537 blade 2)");

// T-048：嗅探必须零分配。这是它存在的唯一理由，回归要卡死。
Check(detectAlloc == 0, $"media-type sniffing is allocation-free (actual {detectAlloc:N0} B)");

// T-045：字节版必须**严格优于** string 版，且落到 3x 以内。
// 修法就是砍掉末尾那次 UTF-8 → UTF-16 整包转换（1.00x）+ 调用方的 UTF-16 → UTF-8
// 往返，预期从 5.13x 降到 ~3.1x。留一点余量卡 3.5x，别把断言写成「精确等于」。
Check(byteVersionAlloc < stringVersionAlloc,
      $"byte version allocates less than string version ({byteVersionAlloc:N0} vs {stringVersionAlloc:N0})");
Check(byteRatio < 3.5, $"byte version amplification under 3.5x (actual {byteRatio:F2}x)");

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
