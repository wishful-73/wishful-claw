// T-627 回归：图像只活一轮 + 图像块的 token 口径。
//
// 钉住三件事：
//   · 图像块按尺寸档计 token（500 / 1200 / 1600），不随 base64 字符数膨胀；
//   · 新一轮开始时，上一轮的图（含 agent 自己 Read 的、用户贴的）一律占位，
//     只留最后一条 user 消息里的那张 —— 那是当轮要看的；
//   · 纯 ASCII 文本按 4 字符 ≈ 1 token，含 CJK 才退回「按字计」。
//
// 约定：失败断言打 FAIL，最后一行打 "passed: N, failed: M"，非零退出码表示失败
// （scripts/run-tests.mjs 按退出码判定，按 "passed: N" 取计数）。

using System;
using System.Collections.Generic;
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

JsonElement Json(string raw) => JsonDocument.Parse(raw).RootElement;

// ── 造图：只造文件头，估算器只看头部 ──

string Base64Png(int width, int height)
{
    var bytes = new byte[64];
    ReadOnlySpan<byte> sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    sig.CopyTo(bytes);
    bytes[11] = 0x0D;   // IHDR 长度 13
    bytes[12] = (byte)'I';
    bytes[13] = (byte)'H';
    bytes[14] = (byte)'D';
    bytes[15] = (byte)'R';
    bytes[16] = (byte)(width >> 24);
    bytes[17] = (byte)(width >> 16);
    bytes[18] = (byte)(width >> 8);
    bytes[19] = (byte)width;
    bytes[20] = (byte)(height >> 24);
    bytes[21] = (byte)(height >> 16);
    bytes[22] = (byte)(height >> 8);
    bytes[23] = (byte)height;
    return Convert.ToBase64String(bytes);
}

string Base64Gif(int width, int height)
{
    var bytes = new byte[32];
    bytes[0] = (byte)'G';
    bytes[1] = (byte)'I';
    bytes[2] = (byte)'F';
    bytes[3] = (byte)'8';
    bytes[4] = (byte)'9';
    bytes[5] = (byte)'a';
    bytes[6] = (byte)(width & 0xFF);
    bytes[7] = (byte)(width >> 8);
    bytes[8] = (byte)(height & 0xFF);
    bytes[9] = (byte)(height >> 8);
    return Convert.ToBase64String(bytes);
}

string Base64Jpeg(int width, int height)
{
    var bytes = new byte[64];
    bytes[0] = 0xFF;
    bytes[1] = 0xD8;   // SOI
    // APP0：长度 16，载荷 14 字节（2..20）
    bytes[2] = 0xFF;
    bytes[3] = 0xE0;
    bytes[4] = 0x00;
    bytes[5] = 0x10;
    // SOF0：FF C0 | 长度 17 | 精度 8 | 高 | 宽
    bytes[20] = 0xFF;
    bytes[21] = 0xC0;
    bytes[22] = 0x00;
    bytes[23] = 0x11;
    bytes[24] = 0x08;
    bytes[25] = (byte)(height >> 8);
    bytes[26] = (byte)height;
    bytes[27] = (byte)(width >> 8);
    bytes[28] = (byte)width;
    return Convert.ToBase64String(bytes);
}

// ── 构造 wire 消息 ──

string ToolResultWire(string id, string data) =>
    "{\"id\":\"" + id + "\",\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"tu-" + id +
    "\",\"content\":[{\"type\":\"text\",\"text\":\"Saved to C:/shots/" + id + ".png.\"}," +
    "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"" + data +
    "\"}}]}],\"createdAt\":1}";

string UserImageWire(string id, string data) =>
    "{\"id\":\"" + id + "\",\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"看看这个\"}," +
    "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"" + data +
    "\"}}],\"createdAt\":1}";

string TextWire(string id, string role) =>
    "{\"id\":\"" + id + "\",\"role\":\"" + role + "\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}],\"createdAt\":1}";

JsonElement ImageBlock(string data) => Json(
    "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"" + data + "\"}}");

// ── 一、文本口径 ──

Check(ContextCompression.EstimateTextTokens(new string('a', 400)) == 100,
    "T-627: pure ASCII is 4 chars per token (the old Math.Max made it 1:1)");

Check(ContextCompression.EstimateTextTokens("中文字符测试") == 6,
    "T-627: CJK text keeps the conservative 1 token per char");

Check(ContextCompression.EstimateTextTokens("") == 0,
    "T-627: empty text costs nothing");

// ── 二、图像口径 ──

Check(ContextCompression.EstimateImageTokens(ImageBlock(Base64Png(640, 480))) == ContextCompression.ImageTokensSmall,
    "T-627: an image with longest edge <= 768 costs 500 tokens");

Check(ContextCompression.EstimateImageTokens(ImageBlock(Base64Png(1280, 800))) == ContextCompression.ImageTokensMedium,
    "T-627: an image with longest edge <= 1568 costs 1200 tokens");

Check(ContextCompression.EstimateImageTokens(ImageBlock(Base64Png(3840, 2160))) == ContextCompression.ImageTokensLarge,
    "T-627: a 4K screenshot is capped at 1600 tokens, not millions");

Check(ContextCompression.EstimateImageTokens(ImageBlock(Base64Gif(320, 240))) == ContextCompression.ImageTokensSmall,
    "T-627: GIF size is read from the logical screen descriptor");

Check(ContextCompression.EstimateImageTokens(ImageBlock(Base64Jpeg(1024, 768))) == ContextCompression.ImageTokensMedium,
    "T-627: JPEG size is read by walking segments to SOF0");

Check(ContextCompression.EstimateImageTokens(ImageBlock(new string('Z', 8_000))) == ContextCompression.ImageTokensLarge,
    "T-627: an unreadable header falls back to the capped cost");

// 真实现场：一张 300k 字符的截图 + 一句路径文本，整条消息远低于尾预算。
var hugeShot = Base64Png(1920, 1080) + new string('A', 300_000);
var shotContent = Json(
    "[{\"type\":\"text\",\"text\":\"Read image: C:/shots/a.png\"}," +
    "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"mediaType\":\"image/png\",\"data\":\"" + hugeShot + "\"}}]");
var shotMessage = AgentRuntimeChatMessage.UserToolResults([new AgentRuntimeToolResult("tu-1", shotContent, null)]);

Check(ContextCompression.EstimateMessageTokens(shotMessage) < 5_000,
    "T-627: a 300k-char screenshot tool result estimates under 5000 tokens (was ~300000)");

// ── 三、图像只活一轮 ──

var png = Base64Png(800, 600);

// 上一轮 Read 出来的图 + 上一轮的助手回复 + 这一轮用户新发的一条（无图）。
var wires = new List<JsonElement>
{
    Json(ToolResultWire("old", png)),
    Json(TextWire("a-1", "assistant")),
    Json(TextWire("u-2", "user")),
};

var before = wires[0].GetRawText();
InlineImageBudget.PlaceholdHistoryImages(wires);

Check(wires[0].GetRawText() != before,
    "T-627: the image from the previous turn is placeholded when a new turn starts");
Check(!wires[0].GetRawText().Contains(png, StringComparison.Ordinal),
    "T-627: no base64 survives in the previous turn's tool result");
Check(wires[0].GetRawText().Contains("Saved to C:/shots/old.png", StringComparison.Ordinal),
    "T-627: the path text next to the image survives, so the model can Read it again");

// 最新一条 user 消息里的图必须留着 —— 那是当轮要看的。
var withFresh = new List<JsonElement>
{
    Json(ToolResultWire("old", png)),
    Json(TextWire("a-1", "assistant")),
    Json(UserImageWire("u-2", png)),
};

var freshBefore = withFresh[2].GetRawText();
InlineImageBudget.PlaceholdHistoryImages(withFresh);

Check(withFresh[0].GetRawText() != before,
    "T-627: history is cleared in the same pass that keeps the fresh image");
Check(withFresh[2].GetRawText() == freshBefore,
    "T-627: the newest user image is left byte-identical (this turn must see it)");

// 顶层用户贴图也跨轮占位（§4.1.2）。它旁边没有路径文本，所以文案不能承诺 Read。
var topLevel = new List<JsonElement>
{
    Json(UserImageWire("u-1", png)),
    Json(TextWire("a-1", "assistant")),
    Json(TextWire("u-2", "user")),
};

InlineImageBudget.PlaceholdHistoryImages(topLevel);

Check(!topLevel[0].GetRawText().Contains(png, StringComparison.Ordinal),
    "T-627: a user-uploaded image from an earlier turn is placeholded too");
// 原始 JSON 里中文是被转义的，得取值后再比 —— GetRawText 上看不到占位前缀。
var topLevelPlaceholder = topLevel[0].GetProperty("content")[1].GetProperty("text").GetString() ?? "";
Check(topLevelPlaceholder.StartsWith(ContextCompression.UserImagePlaceholderPrefix, StringComparison.Ordinal),
    "T-627: the user-image placeholder tells the model to ask for a resend instead of a Read");

// 压缩那套「尾部预算占位」默认不动顶层用户图（S-275 方案 C 的边界没被顺手改掉）。
var soloUserImage = Json(UserImageWire("u-9", png));
Check(ContextCompression.PlaceholdWireMessageImages(soloUserImage).GetRawText() == soloUserImage.GetRawText(),
    "T-627: PlaceholdWireMessageImages keeps its old scope unless explicitly widened");

// 没有 user 消息的异常结构：一条都不动，宁可多带图也不能把模型正在用的图抽走。
var noUser = new List<JsonElement> { Json(ToolResultWire("only", png)) };
var noUserBefore = noUser[0].GetRawText();
InlineImageBudget.PlaceholdHistoryImages(noUser);
Check(noUser[0].GetRawText() == noUserBefore,
    "T-627: without a user message the pass does nothing (no blind stripping)");

Console.WriteLine($"passed: {passed}, failed: {failed}");
return failed == 0 ? 0 : 1;
