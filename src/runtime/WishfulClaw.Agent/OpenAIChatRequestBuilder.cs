// 超标待拆分（2026-11-10，行数以实际为准，AGENTS.md §大文件拆分 第 7 条）。`WriteMessages` 一个方法就约 154 行，另有 `WriteOpenAIContentBlocks` / `WriteToolImageParts` / `WriteThinkingConfig` / `WriteTools` —— 全是「往 Utf8JsonWriter 上按段写」。
// 拆分方向：`OpenAIChatRequestBuilder.Messages.cs`、`...Content.cs`（内容块与图片）、`...Tools.cs`、`...Thinking.cs`，本文件只留 `BuildRequestBodyCore` 的拼装顺序。
// 未拆原因：各段写出的字段顺序是协议契约（同一段拼错位置模型就拒收），搬迁必须逐段对着快照测。
using System.Buffers;
using System.Net.Http;
using System.Text.Json;
using WishfulClaw.Agent.Tools.FileTools;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

/// <summary>
/// OpenAI-compatible chat provider — request body building.
/// </summary>
internal static partial class OpenAIChatProvider
{
    internal static string BuildRequestBodyForTests(
        JsonElement parameters,
        JsonElement provider,
        IReadOnlyList<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state) =>
        BuildRequestBody(parameters, provider, conversation, toolDefs, state);

    /// <summary>
    /// T-045（2026-11-05）：直接产出 **UTF-8 字节**的组包入口。
    ///
    /// 为什么必须有一条字节版：`Utf8JsonWriter` 写出来的本来就是 UTF-8，而原路径
    /// `Encoding.UTF8.GetString(buffer.WrittenSpan)` 把它转成 UTF-16 string，
    /// 调用方 `new StringContent(body, Encoding.UTF8, ...)` **又转回 UTF-8** ——
    /// 同一份数据往返两趟。会话里攒了二十张截图时往返一次就是 12 MB 量级。
    ///
    /// 返回的是 `ArrayBufferWriter` 内部**已写满的那段**视图，不是副本 ——
    /// 调用方拿它直接 `new ByteArrayContent(...)` 就不会再多一份。
    /// （写成 `ToArray()` 会白复制一整份，实测只省 9.8% 而不是预期的一半，
    /// 就是因为漏了这一层。）
    /// </summary>
    internal static ArrayBufferWriter<byte> BuildRequestBodyBuffer(
        JsonElement parameters,
        JsonElement provider,
        IReadOnlyList<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state) =>
        BuildRequestBodyCore(parameters, provider, conversation, toolDefs, state);

    private static string BuildRequestBody(
        JsonElement parameters,
        JsonElement provider,
        IReadOnlyList<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state) =>
        System.Text.Encoding.UTF8.GetString(
            BuildRequestBodyCore(parameters, provider, conversation, toolDefs, state).WrittenSpan);

    private static ArrayBufferWriter<byte> BuildRequestBodyCore(
        JsonElement parameters,
        JsonElement provider,
        IReadOnlyList<AgentRuntimeChatMessage> conversation,
        IReadOnlyList<ToolDefinition> toolDefs,
        AgentRuntimeRunState state)
    {
        var buffer = new ArrayBufferWriter<byte>();
        var omitted = ProviderRequestOverrides.GetOmittedBodyKeys(provider);
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();

            // Field order aligned with Reasonix chatRequest struct:
            // model → messages → tools → stream → stream_options → temperature → max_tokens → ...
            if (!omitted.Contains("model"))
            {
                writer.WriteString("model", JsonHelpers.GetString(provider, "model") ?? string.Empty);
            }

            if (!omitted.Contains("messages"))
            {
                writer.WritePropertyName("messages");
                WriteMessages(writer, conversation, provider, state);
            }

            if (!omitted.Contains("tools"))
            {
                WriteTools(writer, toolDefs);
            }

            if (!omitted.Contains("stream"))
            {
                writer.WriteBoolean("stream", true);
            }

            if (!omitted.Contains("stream_options"))
            {
                writer.WritePropertyName("stream_options");
                writer.WriteStartObject();
                writer.WriteBoolean("include_usage", true);
                writer.WriteEndObject();
            }

            if (!omitted.Contains("temperature") &&
                JsonHelpers.GetDoubleNullable(provider, "temperature") is { } temperature)
            {
                writer.WriteNumber("temperature", temperature);
            }

            if (JsonHelpers.GetIntNullable(provider, "maxTokens") is { } maxTokens && maxTokens > 0)
            {
                var modelStr = JsonHelpers.GetString(provider, "model") ?? string.Empty;
                var maxTokensKey = AgentLoop.IsReasoningModel(modelStr) ? "max_completion_tokens" : "max_tokens";
                if (!omitted.Contains(maxTokensKey))
                {
                    writer.WriteNumber(maxTokensKey, maxTokens);
                }
            }

            WriteThinkingConfig(writer, provider, omitted);
            ProviderRequestOverrides.WriteBodyOverrides(writer, provider, omitted);

            writer.WriteEndObject();
        }

        return buffer;
    }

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

    private static void WriteOpenRouterReasoningDetails(
        Utf8JsonWriter writer,
        AgentRuntimeChatMessage message,
        JsonElement provider)
    {
        if (!IsOpenRouterProvider(provider) ||
            message.ReasoningDetails is not { } reasoningDetails ||
            reasoningDetails.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        writer.WritePropertyName("reasoning_details");
        reasoningDetails.WriteTo(writer);
    }

    private static bool IsOpenRouterProvider(JsonElement provider)
    {
        var baseUrl = JsonHelpers.GetString(provider, "baseUrl");
        return Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri) &&
            (uri.Host.Equals("openrouter.ai", StringComparison.OrdinalIgnoreCase) ||
             uri.Host.EndsWith(".openrouter.ai", StringComparison.OrdinalIgnoreCase));
    }

    private static void WriteThinkingConfig(Utf8JsonWriter writer, JsonElement provider, HashSet<string> omitted)
    {
        if (!provider.TryGetProperty("thinkingConfig", out var thinkingConfig) ||
            thinkingConfig.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        if (!provider.TryGetProperty("thinkingEnabled", out var thinkingEnabledValue) ||
            thinkingEnabledValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return;
        }

        var thinkingEnabled = thinkingEnabledValue.GetBoolean();

        // When thinking is enabled, merge bodyParams from thinkingConfig into the request body.
        // This writes provider-specific fields like { "thinking": { "type": "enabled" } } or
        // { "enable_thinking": true } depending on the model's configuration.
        var isOpenRouter = IsOpenRouterProvider(provider);
        var reasoningEffort = thinkingEnabled
            ? JsonHelpers.GetString(provider, "reasoningEffort") ??
              JsonHelpers.GetString(thinkingConfig, "defaultReasoningEffort")
            : null;
        var effectiveEffort = !string.IsNullOrEmpty(reasoningEffort)
            ? JsonHelpers.ResolveEffectiveReasoningEffort(reasoningEffort, thinkingConfig)
            : null;

        if (thinkingEnabled &&
            thinkingConfig.TryGetProperty("bodyParams", out var bodyParams) &&
            bodyParams.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in bodyParams.EnumerateObject())
            {
                if (isOpenRouter && prop.Name == "reasoning")
                {
                    continue;
                }
                if (!omitted.Contains(prop.Name))
                {
                    prop.WriteTo(writer);
                }
            }

            if (isOpenRouter && !omitted.Contains("reasoning"))
            {
                writer.WritePropertyName("reasoning");
                writer.WriteStartObject();
                if (bodyParams.TryGetProperty("reasoning", out var reasoning) &&
                    reasoning.ValueKind == JsonValueKind.Object)
                {
                    foreach (var prop in reasoning.EnumerateObject())
                    {
                        if (prop.Name != "effort")
                        {
                            prop.WriteTo(writer);
                        }
                    }
                }
                if (!string.IsNullOrEmpty(effectiveEffort))
                {
                    writer.WriteString("effort", effectiveEffort);
                }
                writer.WriteEndObject();
            }
        }
        else if (!thinkingEnabled &&
                 thinkingConfig.TryGetProperty("disabledBodyParams", out var disabledParams) &&
                 disabledParams.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in disabledParams.EnumerateObject())
            {
                if (!omitted.Contains(prop.Name))
                {
                    prop.WriteTo(writer);
                }
            }
        }

        // OpenRouter accepts reasoning.effort as the canonical form. Keep the
        // legacy top-level shorthand for other OpenAI-compatible providers.
        if (!isOpenRouter && !string.IsNullOrEmpty(effectiveEffort) &&
            !omitted.Contains("reasoning_effort"))
        {
            writer.WriteString("reasoning_effort", effectiveEffort);
        }
    }
}
