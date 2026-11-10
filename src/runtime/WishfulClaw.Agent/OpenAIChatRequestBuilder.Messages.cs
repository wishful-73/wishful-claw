// 消息段与内容段的写出（OpenAI chat 协议）。从 OpenAIChatRequestBuilder.cs 拆出来的。
//
// 拆的理由：这块是「把一条消息写成 JSON」的全套 —— WriteMessages（含 reasoning、tool_calls、
// 图片分歧）、WriteOpenAIContentBlocks、BuildBase64ImageUrl、WriteToolImageParts、WriteTools。
// 它们互相调用成环，而与外面的 BuildRequestBodyCore 只靠一次 `WriteMessages(...)` 相连，
// 边界天然。主文件留的是「拼装顺序」：body 的字段先后、thinking 配置、provider 判别。
//
// 写出的字段顺序是协议契约（段落错位模型直接拒收），所以搬迁是逐段对位搬的，
// 一行内容没改；BuildRequestBodyForTests 的快照测试盯着这一条。
using System.Buffers;
using System.Text.Json;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

internal static partial class OpenAIChatProvider
{
    private static void WriteMessages(
        Utf8JsonWriter writer,
        IReadOnlyList<AgentRuntimeChatMessage> messages,
        JsonElement provider,
        AgentRuntimeRunState? state)
    {
        writer.WriteStartArray();

        if (JsonHelpers.GetString(provider, "systemPrompt") is { Length: > 0 } systemPrompt)
        {
            writer.WriteStartObject();
            writer.WriteString("role", "system");
            writer.WriteString("content", systemPrompt);
            writer.WriteEndObject();
        }

        for (var i = 0; i < messages.Count; i++)
        {
            var message = messages[i];
            if (message.Role == "system") continue;

            // Tool results → role: tool messages
            foreach (var toolResult in message.ToolResults)
            {
                writer.WriteStartObject();
                writer.WriteString("role", "tool");
                writer.WriteString("tool_call_id", toolResult.ToolUseId);
                writer.WritePropertyName("content");
                if (toolResult.Content.ValueKind == JsonValueKind.String)
                {
                    writer.WriteStringValue(toolResult.Content.GetString() ?? string.Empty);
                }
                else
                {
                    // T-045（2026-11-05）：**先判据，再分支；判据只判一次**。
                    //
                    // 原写法是 `if (HasImageBlock(content)) WriteToolImageParts(...) else 纯文本`，
                    // 同一张图每轮验两遍、取两遍 data。
                    //
                    // 现在 `BuildSendableImages` 一遍给出「全部能出门的块」（判据失败的不在
                    // 列表里），非空 ⇔ 走 parts 分支。列表元素是 `SendableImage`（载荷+媒体类型），
                    // 不再预拼 1.2 MB 的 UTF-16 URL —— 写入时由 `WriteDataUrlUtf8` 在 UTF-8
                    // 字节层直接拼进请求缓冲，中间的 URL 字符串与转码副本全部消失。
                    //
                    // 为什么不会退化成空 parts：空列表就整体走纯文本分支，不可能写出空数组。
                    var images = ProviderContentHelpers.BuildSendableImages(toolResult.Content);
                    if (images.Count > 0)
                    {
                        // S-145: tool 消息的 content 也接受 parts 数组。图像必须走 image_url ——
                        // 否则 GetRawText 会把 base64 当纯文本塞进上下文（既看不见图，又撑爆 token）。
                        WriteToolImageParts(writer, toolResult.Content, images);
                    }
                    else
                    {
                        writer.WriteStringValue(ProviderContentHelpers.ToolResultToString(toolResult.Content));
                    }
                }
                writer.WriteEndObject();
            }

            if (message.Role == "user")
            {
                if (message.ToolResults.Count > 0 && string.IsNullOrEmpty(message.Text) && message.ToolUses.Count == 0)
                {
                    continue; // Already written as tool messages
                }

                // Memory recall, memory-update notes, and timestamp are already
                // appended to the TAIL of the conversation message by
                // InjectTransientPrefix and TryInjectMemoryRecallAsync (called
                // before/at iteration 1 of the agent loop). No write-time suffix
                // injection here - doing so would double-inject memory content and
                // break byte consistency between the stored conversation and the
                // API request. (S-231: tail since 2026-10-26, was head before.)

                writer.WriteStartObject();
                writer.WriteString("role", "user");
                // T-045：探测与写入合并 —— 判据只走一遍，元素是 SendableImage（不预拼 URL）。
                // 列表非空 ⇔ 至少有一块能出门 ⇔ 该走 parts；否则整条消息按纯文本写。
                var messageImages = HasImageContent(message.ContentBlocks)
                    ? ProviderContentHelpers.BuildSendableImages(message.ContentBlocks!)
                    : [];
                if (messageImages.Count > 0)
                {
                    writer.WritePropertyName("content");
                    WriteOpenAIContentBlocks(writer, message.ContentBlocks!, messageImages);
                }
                else
                {
                    writer.WriteString("content", message.Text);
                }
                writer.WriteEndObject();
                continue;
            }

            if (message.Role == "assistant")
            {
                writer.WriteStartObject();
                writer.WriteString("role", "assistant");
                if (message.ToolUses.Count > 0)
                {
                    if (!string.IsNullOrEmpty(message.Text))
                    {
                        writer.WriteString("content", message.Text);
                    }
                    // DeepSeek thinking mode requires reasoning_content key on
                    // assistant tool_calls messages. Write it when available
                    // (matches Reasonix behavior for prefix cache stability).
                    if (message.ReasoningContent is not null)
                    {
                        writer.WriteString("reasoning_content", message.ReasoningContent);
                    }
                    WriteOpenRouterReasoningDetails(writer, message, provider);
                    writer.WritePropertyName("tool_calls");
                    writer.WriteStartArray();
                    foreach (var toolUse in message.ToolUses)
                    {
                        writer.WriteStartObject();
                        writer.WriteString("id", toolUse.Id);
                        writer.WriteString("type", "function");
                        writer.WritePropertyName("function");
                        writer.WriteStartObject();
                        writer.WriteString("name", toolUse.Name);
                        writer.WriteString("arguments", toolUse.Input.GetRawText());
                        writer.WriteEndObject();
                        writer.WriteEndObject();
                    }
                    writer.WriteEndArray();
                }
                else
                {
                    writer.WriteString("content", message.Text);
                    WriteOpenRouterReasoningDetails(writer, message, provider);
                }
                writer.WriteEndObject();
                continue;
            }
        }

        writer.WriteEndArray();
    }

    /// <summary>
    /// 消息里**形态上**有没有图像块 —— 只看 JSON 形状，不读载荷（T-045）。
    ///
    /// 修前这里对 `source.data` / `source.url` 调了 <c>GetString</c> 只为判个「非空」，
    /// 而 <c>GetString</c> 会把 1.2 MB 的 base64 从 JSON 里**完整解出一份 string**。
    /// 更糟的是它后面紧跟的物化又会取一次 ⇒ 同一张图光在「判有没有」这一步就白烧一份。
    ///
    /// 现在只判 `ValueKind == String`：空串照样返回 true，由真正的闸门
    /// <see cref="ProviderContentHelpers.BuildSendableImageUrls(IReadOnlyList{JsonElement}, bool)"/>
    /// 负责筛掉——那条路径本来就返回「能出门的列表」，空列表会退回纯文本分支。
    /// 所以这里放宽**不会**产生空 parts 数组。
    /// </summary>
    private static bool HasImageContent(IReadOnlyList<JsonElement>? contentBlocks)
    {
        if (contentBlocks is null) return false;
        foreach (var block in contentBlocks)
        {
            if (JsonHelpers.GetString(block, "type") != "image") continue;
            if (!block.TryGetProperty("source", out var source) ||
                source.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            foreach (var name in ImageSourcePayloadNames)
            {
                if (source.TryGetProperty(name, out var payload) &&
                    payload.ValueKind == JsonValueKind.String)
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static readonly string[] ImageSourcePayloadNames = ["url", "data"];

    private static void WriteOpenAIContentBlocks(
        Utf8JsonWriter writer,
        IReadOnlyList<JsonElement> contentBlocks,
        IReadOnlyList<ProviderContentHelpers.SendableImage> images)
    {
        writer.WriteStartArray();

        // T-045：图像块由调用方判过（`images` 就是判据结果），这里只按顺序配对写入；
        // URL 由 `WriteDataUrlUtf8` 在 UTF-8 字节层直接写进请求缓冲，中间零大字符串。
        var imageIndex = 0;
        foreach (var block in contentBlocks)
        {
            var type = JsonHelpers.GetString(block, "type");
            if (type == "text")
            {
                writer.WriteStartObject();
                writer.WriteString("type", "text");
                writer.WriteString("text", JsonHelpers.GetString(block, "text") ?? string.Empty);
                writer.WriteEndObject();
                continue;
            }

            if (type != "image") continue;

            if (imageIndex < images.Count)
            {
                writer.WriteStartObject();
                writer.WriteString("type", "image_url");
                writer.WritePropertyName("image_url");
                writer.WriteStartObject();
                writer.WritePropertyName("url");
                ProviderContentHelpers.WriteDataUrlUtf8(writer, images[imageIndex]);
                writer.WriteEndObject();
                writer.WriteEndObject();
            }
            imageIndex++;
        }

        writer.WriteEndArray();
    }

    /// <summary>
    /// 把 base64 图像块拼成 <c>data:</c> URL；**上游收不了的格式返回 null，块被丢掉**（S-246）。
    ///
    /// 修复前这里的取法是 `mediaType ?? 嗅探 ?? "image/png"` —— 声明永远优先，
    /// 嗅探只是兜底，且兜不住 gif。于是 bmp / svg 这类块被原样发出去，上游回
    /// 400 `unsupported image`，而那个块在会话历史里每轮重发 ⇒ 会话永久不可用。
    /// 现在换成 <see cref="ProviderContentHelpers.ResolveSupportedImageMediaType"/>：
    /// 嗅探优先，白名单收口，出不去就丢块（<c>ReadImage</c> 的文本行还在，模型不瞎）。
    /// </summary>
    private static string? BuildBase64ImageUrl(JsonElement source)
    {
        var data = JsonHelpers.GetString(source, "data");
        if (string.IsNullOrWhiteSpace(data)) return null;

        var declared = JsonHelpers.GetString(source, "mediaType");
        var mediaType = ProviderContentHelpers.ResolveSupportedImageMediaType(data, declared);
        if (mediaType is null)
        {
            WorkerLog.Warn(
                $"image block dropped before provider turn: unsupported media type " +
                $"(declared={declared ?? "?"}, detected={ProviderContentHelpers.DetectImageMediaTypeFromBase64(data) ?? "unknown"})");
            return null;
        }

        // T-045：容器完整性（S-264）在这里补一档，而不是只靠调用方的探测。
        //
        // 为什么必须有：`HasImageBlock` 的探测与这里写入是**两个调用点**，
        // 理论上结果一致，但一旦探测放行、这里又换了判据，坏图就会漏出去换成 400。
        // 把判据钉在唯一的出口上，两个调用点就不存在「谁更松」的问题。
        //
        // 代价：这一档要 `GetString(data)` 已经取到手了才做，不额外复制；
        // 头部 16 + 尾部 64 字节都是栈上解码，实际分配为 0。
        if (!ImageFileProbe.HasCompleteContainerInBase64(data, mediaType))
        {
            WorkerLog.Warn(
                $"image block dropped before provider turn: container incomplete " +
                $"(media={mediaType}, base64Chars={data.Length})");
            return null;
        }

        // T-045：拼 URL 只分配**一份** —— 前缀用 `string.Concat(3 段)` 直接定长分配，
        // 不走插值（插值会先建 `DefaultInterpolatedStringHandler` 再 ToString，
        // 大字符串场景实测多一份）。`StripDataUrlPrefix` 在已是纯 base64 时返回原引用。
        var payload = ProviderContentHelpers.StripDataUrlPrefix(data);
        return string.Concat("data:", mediaType, ";base64,", payload);
    }

    /// <summary>
    /// content 数组里有没有**真能出门**的图像块（S-145 / S-246）。
    ///
    /// 判据必须是「放得出去」而不是「有 image 形状」：只看 `data` 非空的话，一张被
    /// 闸门丢掉的脏图会让调用方以为「有图」而走 parts 分支，写出一个只有 text 的
    /// parts 数组 —— 上游对空 parts 同样报 400，等于把「图不合法」换成「内容不合法」。
    ///
    /// T-045 曾打算把它降级成「只判形态」以省掉这次全量校验，**评估后放弃**：
    /// 那样会把上面那个 400 重新引回来。真正该省的是「同一张图每轮验两遍」，
    /// 解法在 <see cref="WriteToolImageParts"/> 与 <see cref="BuildBase64ImageUrl"/>
    /// —— 让写入侧复用一次即可，不能靠削判据。
    /// </summary>
    private static bool HasImageBlock(JsonElement content) =>
        ProviderContentHelpers.HasUsableImageBlock(content);

    /// <summary>
    /// Writes a tool result's content array as OpenAI chat parts (text + image_url), dropping
    /// everything else — the tool_result block is not a place to hand unknown shapes to the API.
    /// </summary>
    private static void WriteToolImageParts(
        Utf8JsonWriter writer, JsonElement content, IReadOnlyList<ProviderContentHelpers.SendableImage> images)
    {
        writer.WriteStartArray();

        // T-045：图像块由调用方判过（`images` 就是判据结果），这里只按顺序配对写入。
        // URL 不再预拼 UTF-16 字符串 —— `WriteDataUrlUtf8` 直接在 UTF-8 字节层把
        // `data:...;base64,` 前缀与载荷写进请求缓冲，中间零大字符串。
        var imageIndex = 0;
        foreach (var block in content.EnumerateArray())
        {
            var type = JsonHelpers.GetString(block, "type");
            if (type == "text")
            {
                writer.WriteStartObject();
                writer.WriteString("type", "text");
                writer.WriteString("text", JsonHelpers.GetString(block, "text") ?? string.Empty);
                writer.WriteEndObject();
                continue;
            }

            if (type != "image") continue;

            // 只有「能出门」的 image 块才会在 `images` 里占一格，按顺序配对即可。
            if (imageIndex < images.Count)
            {
                writer.WriteStartObject();
                writer.WriteString("type", "image_url");
                writer.WritePropertyName("image_url");
                writer.WriteStartObject();
                writer.WritePropertyName("url");
                ProviderContentHelpers.WriteDataUrlUtf8(writer, images[imageIndex]);
                writer.WriteEndObject();
                writer.WriteEndObject();
            }
            imageIndex++;
        }

        writer.WriteEndArray();
    }

    private static void WriteTools(Utf8JsonWriter writer, IReadOnlyList<ToolDefinition> toolDefs)
    {
        if (toolDefs.Count == 0) return;

        // Keep the registry's workflow ordering while retaining deterministic
        // ordering for callers that provide their own definitions.
        var sorted = new List<ToolDefinition>(toolDefs);
        sorted.Sort((a, b) =>
        {
            var byPriority = a.Priority.CompareTo(b.Priority);
            return byPriority != 0
                ? byPriority
                : string.Compare(a.Name, b.Name, StringComparison.Ordinal);
        });

        writer.WritePropertyName("tools");
        writer.WriteStartArray();
        foreach (var def in sorted)
        {
            // OpenAI format: { type: "function", function: { name, description, parameters } }
            writer.WriteStartObject();
            writer.WriteString("type", "function");
            writer.WritePropertyName("function");
            writer.WriteStartObject();
            writer.WriteString("name", def.Name);
            writer.WriteString("description", def.Description);
            writer.WritePropertyName("parameters");
            def.InputSchema.WriteTo(writer);
            writer.WriteEndObject(); // function
            writer.WriteEndObject(); // tool
        }
        writer.WriteEndArray();
    }

}
