// T-627 §4.3：图像块的 token 口径。
//
// ## 问题
//
// `EstimateMessageTokens` 把 `tool_result` 的整段 `GetRawText()` 交给 `EstimateTextTokens`，
// 而后者是「每字符 ≈ 1 token」（`Math.Max(len/4, len)` 恒等于 `len`）。
// 一张 2 MB 的截图 = ≈2.7 M 个 base64 字符 → 被判成 270 万 token，
// 远超 `TailBudgetTokens`（16384），于是刚读到的图立刻被判「超大」占位 ——
// 模型下一轮就看不见了，而真实 token 只有一千出头。
//
// ## 做法
//
// 图像块按**长边像素**归档给固定值（视觉接口的实际量级）：
// 长边 ≤768 → 500，≤1568 → 1200，更大 → 1600 封顶。
//
// 尺寸不额外传：base64 头部自带（PNG 的 IHDR、GIF 的逻辑屏、WebP 的 VP8X、JPEG 的 SOFn）。
// 只解前 ~1 KB —— 既够 JPEG 走到 SOFn 段，又不会为估算多分配一份大字符串。
using System;
using System.Text.Json;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

public static partial class ContextCompression
{
    internal const int ImageTokensSmall = 500;    // 长边 ≤ 768
    internal const int ImageTokensMedium = 1200;  // 长边 ≤ 1568
    internal const int ImageTokensLarge = 1600;   // 更大 —— 封顶

    /// <summary>
    /// base64 头部最多解这么多字符（≈1 KB 二进制）。
    /// JPEG 的 SOFn 段一般在 SOS 之前几百字节内，1 KB 够用；解不出来就按封顶值算。
    /// </summary>
    private const int MaxBase64HeadChars = 1400;

    /// <summary>一个 image 块值多少 token。认不出尺寸时按封顶值算（宁高不低）。</summary>
    internal static int EstimateImageTokens(JsonElement imageBlock)
    {
        if (imageBlock.ValueKind != JsonValueKind.Object) return ImageTokensLarge;
        if (!imageBlock.TryGetProperty("source", out var source) ||
            source.ValueKind != JsonValueKind.Object)
        {
            return ImageTokensLarge;
        }

        // 部分 provider 的回包结构直接带尺寸，省得去解 base64。
        if (TryGetDeclaredSize(source, out var declaredWidth, out var declaredHeight))
        {
            return CostFor(declaredWidth, declaredHeight);
        }

        if (JsonHelpers.GetString(source, "type") != "base64") return ImageTokensLarge;
        if (!source.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.String)
        {
            return ImageTokensLarge;
        }

        return TryReadBase64Size(data, out var width, out var height)
            ? CostFor(width, height)
            : ImageTokensLarge;
    }

    private static int CostFor(int width, int height)
    {
        var longest = Math.Max(width, height);
        if (longest <= 768) return ImageTokensSmall;
        if (longest <= 1568) return ImageTokensMedium;
        return ImageTokensLarge;
    }

    private static bool TryGetDeclaredSize(JsonElement source, out int width, out int height)
    {
        width = height = 0;
        if (!source.TryGetProperty("width", out var w) || w.ValueKind != JsonValueKind.Number) return false;
        if (!source.TryGetProperty("height", out var h) || h.ValueKind != JsonValueKind.Number) return false;
        if (!w.TryGetInt32(out width) || !h.TryGetInt32(out height)) return false;
        return width > 0 && height > 0;
    }

    /// <summary>
    /// 从 base64 头部解出图像尺寸。全程栈分配，不建大字符串、不复制整张图。
    /// </summary>
    private static bool TryReadBase64Size(JsonElement data, out int width, out int height)
    {
        width = height = 0;
        try
        {
            // `GetRawUtf8Value` 给的是**带两头引号**的原始切片。
            var raw = System.Runtime.InteropServices.JsonMarshal.GetRawUtf8Value(data);
            if (raw.Length <= 2) return false;

            var body = raw[1..^1];
            var take = Math.Min(body.Length, MaxBase64HeadChars);
            // 只取整 4 字符组，尾巴不补 '=' 也不影响前面的解码结果。
            take -= take % 4;
            if (take < 16) return false;

            Span<byte> head = stackalloc byte[MaxBase64HeadChars / 4 * 3];
            var written = DecodeBase64Ascii(body[..take], head);
            if (written < 16) return false;

            return TryReadImageHeaderSize(head[..written], out width, out height);
        }
        catch (Exception)
        {
            // 拿不到头不是致命错误：按封顶值算，最多是多算几百 token。
            return false;
        }
    }

    /// <summary>
    /// 只认 ASCII base64 的解码器。非法字符直接判失败（真实 base64 不会出现）。
    /// </summary>
    private static int DecodeBase64Ascii(ReadOnlySpan<byte> chars, Span<byte> output)
    {
        var written = 0;
        for (var i = 0; i + 3 < chars.Length; i += 4)
        {
            var a = Base64Value(chars[i]);
            var b = Base64Value(chars[i + 1]);
            var c = Base64Value(chars[i + 2]);
            var d = Base64Value(chars[i + 3]);
            if (a < 0 || b < 0) return written;
            if (written + 3 > output.Length) break;

            output[written++] = (byte)((a << 2) | (b >> 4));
            if (c < 0) break;
            output[written++] = (byte)(((b & 0x0F) << 4) | (c >> 2));
            if (d < 0) break;
            output[written++] = (byte)(((c & 0x03) << 6) | d);
        }
        return written;
    }

    private static int Base64Value(byte ch) => ch switch
    {
        >= (byte)'A' and <= (byte)'Z' => ch - 'A',
        >= (byte)'a' and <= (byte)'z' => ch - 'a' + 26,
        >= (byte)'0' and <= (byte)'9' => ch - '0' + 52,
        (byte)'+' => 62,
        (byte)'/' => 63,
        _ => -1,   // '=' 或非法字符：本组到此为止
    };

    /// <summary>
    /// 从文件头读尺寸。认不出格式返回 false —— 调用方按封顶值算。
    /// </summary>
    private static bool TryReadImageHeaderSize(ReadOnlySpan<byte> head, out int width, out int height)
    {
        width = height = 0;
        if (head.Length < 16) return false;

        // PNG：8 字节签名 + IHDR，宽高是 16..24 的大端 32 位。
        if (head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4E && head[3] == 0x47)
        {
            width = ReadInt32BigEndian(head[16..20]);
            height = ReadInt32BigEndian(head[20..24]);
            return width > 0 && height > 0;
        }

        // GIF：逻辑屏宽高是 6..10 的小端 16 位。
        if (head[0] == (byte)'G' && head[1] == (byte)'I' && head[2] == (byte)'F')
        {
            width = head[6] | (head[7] << 8);
            height = head[8] | (head[9] << 8);
            return width > 0 && height > 0;
        }

        // WebP：RIFF 容器，三种编码各自的尺寸位置不同。
        if (head[0] == (byte)'R' && head[1] == (byte)'I' && head[2] == (byte)'F' && head[3] == (byte)'F' &&
            head[8] == (byte)'W' && head[9] == (byte)'E' && head[10] == (byte)'B' && head[11] == (byte)'P')
        {
            return TryReadWebpSize(head, out width, out height);
        }

        // JPEG：从第一个段扫到 SOFn。
        if (head[0] == 0xFF && head[1] == 0xD8) return TryReadJpegSize(head, out width, out height);

        return false;
    }

    private static bool TryReadWebpSize(ReadOnlySpan<byte> head, out int width, out int height)
    {
        width = height = 0;
        if (head.Length < 30) return false;

        var chunk = head[12..16];
        if (chunk[0] == (byte)'V' && chunk[1] == (byte)'P' && chunk[2] == (byte)'8')
        {
            if (chunk[3] == (byte)'X')
            {
                // 12..16 是 "VP8X"，16..20 是块大小，20..24 是 flags + 3 字节保留区长度，
                // 画布宽高（各 3 字节小端，存的是减 1 后的值）在 24..30。
                width = (head[24] | (head[25] << 8) | (head[26] << 16)) + 1;
                height = (head[27] | (head[28] << 8) | (head[29] << 16)) + 1;
                return true;
            }

            if (chunk[3] == (byte)'L')
            {
                // 20 是签名字节 0x2F，21..25 是 14 位宽 + 14 位高的位流。
                if (head.Length < 25 || head[20] != 0x2F) return false;
                var bits = head[21] | (head[22] << 8) | (head[23] << 16) | (head[24] << 24);
                width = (bits & 0x3FFF) + 1;
                height = ((bits >> 14) & 0x3FFF) + 1;
                return true;
            }

            if (chunk[3] == (byte)' ')
            {
                // 20..23 是帧标签，23..26 是起始码 0x9D 0x01 0x2A，宽高在 26..30。
                if (head.Length < 30) return false;
                if (head[23] != 0x9D || head[24] != 0x01 || head[25] != 0x2A) return false;
                width = (head[26] | (head[27] << 8)) & 0x3FFF;
                height = (head[28] | (head[29] << 8)) & 0x3FFF;
                return width > 0 && height > 0;
            }
        }

        return false;
    }

    private static bool TryReadJpegSize(ReadOnlySpan<byte> head, out int width, out int height)
    {
        width = height = 0;
        var i = 2;
        while (i + 9 < head.Length)
        {
            if (head[i] != 0xFF) return false;   // 段标记错位，说明这不是正常的 JPEG 头
            var marker = head[i + 1];
            i += 2;

            // 无长度的独立标记（RSTn / SOI / EOI / TEM）。
            if (marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7))
            {
                continue;
            }

            // 起始扫描段：图像数据已开始，不会再有 SOF 了。
            if (marker == 0xDA) return false;

            var length = (head[i] << 8) | head[i + 1];
            if (length < 2) return false;

            // SOF0..3 / 5..7 / 9..11 / 13..15 都带尺寸；C4 / C8 / CC 是 DHT / JPG / DAC，要排除。
            if (marker >= 0xC0 && marker <= 0xCF &&
                marker != 0xC4 && marker != 0xC8 && marker != 0xCC)
            {
                // 段内：长度 2 字节、精度 1 字节、高 2 字节、宽 2 字节。
                height = (head[i + 3] << 8) | head[i + 4];
                width = (head[i + 5] << 8) | head[i + 6];
                return width > 0 && height > 0;
            }

            i += length;
        }
        return false;
    }

    private static int ReadInt32BigEndian(ReadOnlySpan<byte> bytes) =>
        (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
}
