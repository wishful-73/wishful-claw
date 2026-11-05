using System.Text.Json;

namespace WishfulClaw.Agent;

/// <summary>
/// `request_debug` 事件的载荷裁剪（T-049）。
///
/// ## 为什么要裁
///
/// 每次 provider 请求都会发一条 `request_debug`，里面带**整份请求体**。会话里攒了
/// 二十张截图之后，这份 body 是十几 MB —— 而它是**每一轮**、**每次重试**都发一遍的：
///
///   组包（5.13x 放大）→ MessagePack 序列化（再一份）→ pipe → 壳重编码
///   → base64（4/3）→ JSON → WebView 里再解回来
///
/// 渲染层的 `debug-store.ts` 本来就把非 dev 模式的 body 整个剥掉、dev 模式也只留
/// 最新一条。也就是说这条链路里**没有消费者需要完整 body**，却每轮都在付全额带宽。
///
/// ## 裁法
///
/// 不是截断字符串（那会把 JSON 截成非法形态，面板 `JSON.parse` 直接失败），
/// 而是**结构化裁剪**：解析 → 把超长的 base64 载荷换成占位说明 → 重新序列化。
/// 面板看到的仍是合法 JSON，只是一张图显示成
/// `"data": "[omitted 599,036 base64 chars — see T-049]"`。
///
/// 阈值取 8 KB：正常文本请求体远小于它，只有图片 / 文件载荷会触发。
/// </summary>
internal static class RequestDebugBodyTrimmer
{
    /// <summary>单个字符串值超过这个长度就换成占位。图片 base64 是 600 KB 量级，远超它。</summary>
    private const int MaxStringValueChars = 8 * 1024;

    /// <summary>
    /// 把 body 里超过 <see cref="MaxStringValueChars"/> 的字符串值换成占位。
    ///
    /// 解析失败（body 不是合法 JSON）时**退回硬截断** —— 调试信息宁可短，也不该
    /// 把十几 MB 原样推给渲染层。
    /// </summary>
    public static string Trim(string? body)
    {
        if (string.IsNullOrEmpty(body)) return body ?? string.Empty;

        // 快速路径：短 body 直接放行，不为几十字节的请求付一次解析 + 重新序列化的代价。
        if (body.Length <= MaxStringValueChars) return body;

        try
        {
            using var doc = JsonDocument.Parse(body);
            var buffer = new System.Buffers.ArrayBufferWriter<byte>(Math.Min(body.Length, 64 * 1024));
            using (var writer = new Utf8JsonWriter(buffer))
            {
                WriteTrimmed(writer, doc.RootElement);
            }
            return System.Text.Encoding.UTF8.GetString(buffer.WrittenSpan);
        }
        catch (JsonException)
        {
            // 非法 JSON：硬截断到阈值，并留一句说明，别让面板以为是完整内容。
            return body[..MaxStringValueChars] + $"\n... [truncated, {body.Length:N0} chars total]";
        }
    }

    private static void WriteTrimmed(Utf8JsonWriter writer, JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                foreach (var property in element.EnumerateObject())
                {
                    writer.WritePropertyName(property.Name);
                    WriteTrimmed(writer, property.Value);
                }
                writer.WriteEndObject();
                break;

            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in element.EnumerateArray())
                {
                    WriteTrimmed(writer, item);
                }
                writer.WriteEndArray();
                break;

            case JsonValueKind.String:
                var value = element.GetString() ?? string.Empty;
                if (value.Length > MaxStringValueChars)
                {
                    writer.WriteStringValue($"[omitted {value.Length:N0} chars — T-049]");
                }
                else
                {
                    writer.WriteStringValue(value);
                }
                break;

            default:
                element.WriteTo(writer);
                break;
        }
    }
}
