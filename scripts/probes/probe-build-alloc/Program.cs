// T-045 取证：一条带图消息从 content 到写进请求体，到底分配了几份 1.2 MB。
//
// 上一轮逐项归因卡在「①+③+④ = 3.00x，组包实际 4.13x」—— 还有 1.13x 没着落。
// 这个探针不猜，直接把**单条消息**拆成几个可独立调用的动作分别量：
//
//   A. 只调 HasImageBlock（探测）
//   B. 只调 BuildSendableImageUrl（合并入口：取数 + 校验 + 拼）
//   C. 完整走一条 user 消息的组包
//   D. 完整走一条 tool 消息的组包
//
// 注意：这里的 JsonElement 在循环外构造好，避免把 JSON 构造算进来。

using System;
using System.Buffers;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using WishfulClaw.Agent;
using WishfulClaw.Core.Protocol;

const int ImageCount = 20;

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
    using (var z = new ZLibStream(compressed, CompressionLevel.Optimal, leaveOpen: true)) raw.CopyTo(z);

    var png = new MemoryStream();
    png.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    void Chunk(string type, byte[] data)
    {
        var len = data.Length;
        png.Write([(byte)(len >> 24), (byte)(len >> 16), (byte)(len >> 8), (byte)len]);
        var t = Encoding.ASCII.GetBytes(type);
        png.Write(t); png.Write(data);
        var crc = Crc32(t, data);
        png.Write([(byte)(crc >> 24), (byte)(crc >> 16), (byte)(crc >> 8), (byte)crc]);
    }
    var ihdr = new byte[13];
    ihdr[0] = (byte)(width >> 24); ihdr[1] = (byte)(width >> 16); ihdr[2] = (byte)(width >> 8); ihdr[3] = (byte)width;
    ihdr[4] = (byte)(height >> 24); ihdr[5] = (byte)(height >> 16); ihdr[6] = (byte)(height >> 8); ihdr[7] = (byte)height;
    ihdr[8] = 8; ihdr[9] = 2;
    Chunk("IHDR", ihdr); Chunk("IDAT", compressed.ToArray()); Chunk("IEND", []);
    return png.ToArray();
}

static JsonElement Json(string raw)
{
    using var doc = JsonDocument.Parse(raw);
    return doc.RootElement.Clone();
}

var pngBase64 = Convert.ToBase64String(BuildPng(900, 600));
var payloadUtf16 = (long)ImageCount * pngBase64.Length * 2;

long Measure(Action action)
{
    action();
    var b = GC.GetTotalAllocatedBytes(precise: true);
    action();
    return GC.GetTotalAllocatedBytes(precise: true) - b;
}

// 单块（循环外构造）
var block = Json(
    "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\""
    + pngBase64 + "\"}}");
var contentArray = Json(
    "[{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\""
    + pngBase64 + "\"}},{\"type\":\"text\",\"text\":\"ok\"}]");

var detect = Measure(() => { for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.DetectImageMediaTypeFromBase64(pngBase64); });
var gate = Measure(() => { for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.IsSendableImageBlock(block); });
var hasUsable = Measure(() => { for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.HasUsableImageBlock(contentArray); });
var merged = Measure(() => { for (var i = 0; i < ImageCount; i++) _ = ProviderContentHelpers.BuildSendableImageUrl(block); });

// 写进 writer 的成本（不含取数）
var writeCost = Measure(() =>
{
    for (var i = 0; i < ImageCount; i++)
    {
        var buf = new ArrayBufferWriter<byte>();
        using var w = new Utf8JsonWriter(buf);
        w.WriteStartObject();
        w.WriteString("url", "data:image/png;base64," + pngBase64);
        w.WriteEndObject();
    }
});

Console.WriteLine($"payload UTF-16: {payloadUtf16:N0} B ({ImageCount} 张)");
Console.WriteLine();
Console.WriteLine($"Detect(嗅探)          {detect,14:N0} B  {(double)detect / payloadUtf16:F2}x");
Console.WriteLine($"IsSendableImageBlock  {gate,14:N0} B  {(double)gate / payloadUtf16:F2}x");
Console.WriteLine($"HasUsableImageBlock   {hasUsable,14:N0} B  {(double)hasUsable / payloadUtf16:F2}x");
Console.WriteLine($"BuildSendableImageUrl {merged,14:N0} B  {(double)merged / payloadUtf16:F2}x");
Console.WriteLine($"写 URL 进 writer      {writeCost,14:N0} B  {(double)writeCost / payloadUtf16:F2}x");
Console.WriteLine();
Console.WriteLine($"探测 + 合并 + 写入     {hasUsable + merged + writeCost,14:N0} B  {(double)(hasUsable + merged + writeCost) / payloadUtf16:F2}x");
