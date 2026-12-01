// 500 行豁免（2026-11-10，行数以实际为准）：AGENTS.md §大文件拆分 第 5 条「拆得动，但代价大于收益」。
//
// 本文件现在是**拼装顺序的单一事实源** —— body 字段谁先谁后（temperature、thinking、
// reasoning_effort、tools 的相对位置）是协议契约，而且它对**每一家上游都不同**
// （OpenRouter 要多写 reasoning.details，Anthropic 兼容层不认 reasoning_effort ……）。
// 这些顺序判断被拆散到多个文件后，改一处忘了另一处就是「模型直接拒收整个请求」，
// 而症状是 HTTP 400 + 无人看得懂的 provider 报错。
//
// 已按职责拆出的部分：消息段与内容段（WriteMessages / WriteOpenAIContentBlocks /
// WriteToolImageCarrierMessage / WriteTools）→ OpenAIChatRequestBuilder.Messages.cs。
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
