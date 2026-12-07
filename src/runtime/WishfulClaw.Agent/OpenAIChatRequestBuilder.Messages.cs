// 消息段与内容段的写出（OpenAI chat 协议）。从 OpenAIChatRequestBuilder.cs 拆出来的。
//
// 拆的理由：这块是「把一条消息写成 JSON」的全套 —— WriteMessages（含 reasoning、tool_calls、
// 图片分歧）、WriteOpenAIContentBlocks、BuildBase64ImageUrl、WriteToolImageCarrierMessage、WriteTools。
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

        // T-537 刀 2：本轮所有图的预算账本。挂在 `WriteMessages` 上是因为它一轮只跑一次，
        // 天然就是「单次请求」的边界。
        var imageBudget = new ImageUploadBudget();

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
            // T-536：tool 结果里的图不再写进 content（见下面分支的注释），先攒起来，
            // 等这一批 tool 消息全写完，再补一条 user 消息把图递过去。
            List<ProviderContentHelpers.SendableImage>? toolImages = null;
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
                    // T-536（2026-12-01）改掉了下游的分支形状：`tool` 消息的 content
                    // **恒为字符串**，图不再写进这里。
                    //
                    // S-145 当年把图写成 tool.content 的 parts 数组，理由是「否则 GetRawText
                    // 会把 base64 当纯文本塞进上下文（既看不见图，又撑爆 token）」—— 那个理由
                    // 仍然成立，但写法踩了规范：OpenAI 的 tool.content 是 string，parts 分支
                    // 最多容 text，图片从来就不属于这个位置。我们靠上游的宽容度活着，
                    // OpenCode Go 一收紧，长会话（第 241 条）立刻 422 `tool.content.str`，
                    // run 当场断 —— 这是 2026-12-01 全局 pm 派单/回执断线的根因。
                    //
                    // 现在：文字照旧走 content（`ToolResultToString` 只取 text 块，不带 base64），
                    // 图片攒进 `toolImages`，本批 tool 消息之后补一条 user 消息以 image_url 递过去。
                    // 判据仍只判一次 —— 列表非空才攒，写入侧不再二次校验。
                    writer.WriteStringValue(ProviderContentHelpers.ToolResultToString(toolResult.Content));

                    var images = ProviderContentHelpers.BuildSendableImages(toolResult.Content);
                    if (images.Count > 0)
                    {
                        (toolImages ??= []).AddRange(images);
                    }
                }
                writer.WriteEndObject();
            }

            if (toolImages is { Count: > 0 })
            {
                WriteToolImageCarrierMessage(writer, toolImages, imageBudget);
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
                    WriteOpenAIContentBlocks(writer, message.ContentBlocks!, messageImages, imageBudget);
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
        IReadOnlyList<ProviderContentHelpers.SendableImage> images,
        ImageUploadBudget budget)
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
                // T-537 刀 2：超预算的图不发，但也不能默默消失 ——
                // 换成一行文字，模型才知道「这张图你没看见」。
                var image = images[imageIndex];
                if (budget.TryAdmit(image.Data.Length, out var reason))
                {
                    writer.WriteStartObject();
                    writer.WriteString("type", "image_url");
                    writer.WritePropertyName("image_url");
                    writer.WriteStartObject();
                    writer.WritePropertyName("url");
                    ProviderContentHelpers.WriteDataUrlUtf8(writer, image);
                    writer.WriteEndObject();
                    writer.WriteEndObject();
                }
                else
                {
                    WorkerLog.Warn($"message image skipped before provider turn: {reason}");
                    // T-596：文案抽到 `DescribeSkippedMessageImage`，有路径给路径、没落盘就明说。
                    writer.WriteStartObject();
                    writer.WriteString("type", "text");
                    writer.WriteString(
                        "text",
                        ProviderContentHelpers.DescribeSkippedMessageImage(reason, image.FilePath));
                    writer.WriteEndObject();
                }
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
        // 为什么必须有：调用方的探测（`BuildSendableImages`）与这里写入是**两个调用点**，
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
    /// T-536：把一批 tool 结果里的图**单独**用一条 user 消息递过去。
    ///
    /// 为什么不塞回 tool 消息：OpenAI 规范里 <c>tool.content</c> 是 string（parts 也只容 text），
    /// 图片不在那个位置，硬塞就是靠上游宽容度活着（422 的来源）。
    ///
    /// 为什么不逐条紧跟各自的 tool：一批 tool 结果可能有好几条，逐条插 user 会把
    /// tool 序列切碎；集中在整批之后只插一条，形状是稳定的 <c>tool…tool, user</c>，
    /// 而且图与它的工具结果在上下文里仍然相邻，模型不会对不上。
    /// </summary>
    private static void WriteToolImageCarrierMessage(
        Utf8JsonWriter writer,
        IReadOnlyList<ProviderContentHelpers.SendableImage> images,
        ImageUploadBudget budget)
    {
        // T-537 刀 2：先过预算账本，再决定要不要插这条消息 ——
        // 一张都发不了就不插（空 parts 数组上游报 400）。
        var admitted = new List<ProviderContentHelpers.SendableImage>(images.Count);
        var skipped = 0;
        // T-596：被拦下的图如果有盘上路径，一并写进提示 —— 「已落盘，可 Read 回看」这句话
        // 不附路径等于没说，模型只能去猜。
        var skippedPaths = new List<string>();
        foreach (var image in images)
        {
            if (budget.TryAdmit(image.Data.Length, out var reason))
            {
                admitted.Add(image);
                continue;
            }

            skipped++;
            if (!string.IsNullOrWhiteSpace(image.FilePath))
            {
                skippedPaths.Add(image.FilePath!);
            }
            WorkerLog.Warn($"tool result image skipped before provider turn: {reason}");
        }

        if (admitted.Count == 0) return;

        writer.WriteStartObject();
        writer.WriteString("role", "user");
        writer.WritePropertyName("content");
        writer.WriteStartArray();

        writer.WriteStartObject();
        writer.WriteString("type", "text");
        writer.WriteString(
            "text",
            ProviderContentHelpers.DescribeSkippedToolImages(admitted.Count, skipped, skippedPaths));
        writer.WriteEndObject();

        foreach (var image in admitted)
        {
            writer.WriteStartObject();
            writer.WriteString("type", "image_url");
            writer.WritePropertyName("image_url");
            writer.WriteStartObject();
            writer.WritePropertyName("url");
            // 字节层直接拼 data URL：不预拼 UTF-16 字符串，不产生转码副本（T-045 的老账）。
            ProviderContentHelpers.WriteDataUrlUtf8(writer, image);
            writer.WriteEndObject();
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
        writer.WriteEndObject();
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
