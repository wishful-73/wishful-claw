/*
 * T-498 刀 2b：C# 与 sidecar `plugin-llm/*` 之间的线上形状。
 *
 * ## 为什么单独一个文件
 *
 * 这一层只有「转换」：把我们的会话消息、工具定义折成 sidecar 认的 JSON，
 * 再把 sidecar 回来的 chunk 折回我们的类型。它不 await、不发网络、不碰状态，
 * 所以能单独读、单独测；`PluginLlmProvider.cs` 只负责拉流与发事件。
 *
 * ## 字段名以 2a 为准
 *
 * `src/host/extensions/plugin-llm-stream.ts` 的 `PluginLlmChunk` 是唯一契约：
 * `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish`。
 * 那边加字段，这边必须同步 —— 两边注释里都写了这一句。
 */

using System.Buffers;
using System.Text;
using System.Text.Json;
using WishfulClaw.Core.Tools;

namespace WishfulClaw.Agent;

internal static class PluginLlmWire
{
    /// <summary>一条上行消息。`role` 只有 user / assistant / tool 三种。</summary>
    internal sealed record WireMessage(
        string Role,
        string Text,
        IReadOnlyList<WireToolCall> ToolCalls,
        string? ToolCallId,
        bool IsError);

    internal sealed record WireToolCall(string Id, string Name, string Arguments);

    /// <summary>
    /// 会话里的 system 消息合成一条请求级 `system`。
    ///
    /// 合成而不是拆成多条 system 消息：dsh 的 `GenerateOptions.system` 本来就是一个字段，
    /// 拆开只会让「后来者覆盖前者」这种事故有地方发生。
    /// </summary>
    internal static string CollectSystem(IReadOnlyList<AgentRuntimeChatMessage> conversation)
    {
        var builder = new StringBuilder();
        foreach (var message in conversation)
        {
            if (!string.Equals(message.Role, "system", StringComparison.Ordinal))
            {
                continue;
            }

            if (string.IsNullOrWhiteSpace(message.Text))
            {
                continue;
            }

            if (builder.Length > 0)
            {
                builder.Append("\n\n");
            }

            builder.Append(message.Text);
        }

        return builder.ToString();
    }

    /// <summary>
    /// 把会话消息摊平成 dsh 认的三色消息。
    ///
    /// 工具结果必须**单独成条**（`role: "tool"` + `toolCallId`），不能挂在 user 消息里：
    /// dsh 的 `createToolResultMessage` 是独立消息类型，塞进 user 会被 adapter 拒掉。
    /// 一条 user 消息里既有正文又有工具结果时，正文先发、结果随后 —— 顺序就是模型看到的顺序。
    /// </summary>
    internal static List<WireMessage> BuildMessages(IReadOnlyList<AgentRuntimeChatMessage> conversation)
    {
        var messages = new List<WireMessage>(conversation.Count);
        foreach (var message in conversation)
        {
            var role = message.Role;
            if (string.Equals(role, "system", StringComparison.Ordinal))
            {
                continue;
            }

            if (string.Equals(role, "assistant", StringComparison.Ordinal))
            {
                var calls = message.ToolUses
                    .Select(call => new WireToolCall(call.Id, call.Name, call.Input.GetRawText()))
                    .ToList();
                messages.Add(new WireMessage(
                    "assistant",
                    message.Text,
                    calls,
                    null,
                    false));
                continue;
            }

            // user 与「工具结果」共用一条会话消息：有正文先出正文，再逐条出工具结果。
            if (!string.IsNullOrEmpty(message.Text))
            {
                messages.Add(new WireMessage("user", message.Text, [], null, false));
            }

            foreach (var result in message.ToolResults)
            {
                messages.Add(new WireMessage(
                    "tool",
                    ContentToText(result.Content),
                    [],
                    result.ToolUseId,
                    result.IsError ?? false));
            }
        }

        return messages;
    }

    /// <summary>工具结果的内容可能是字符串、块数组或对象 —— 统一取人读的文本。</summary>
    internal static string ContentToText(JsonElement content)
    {
        switch (content.ValueKind)
        {
            case JsonValueKind.String:
                return content.GetString() ?? string.Empty;
            case JsonValueKind.Array:
            {
                var builder = new StringBuilder();
                foreach (var item in content.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.Object &&
                        item.TryGetProperty("text", out var text) &&
                        text.ValueKind == JsonValueKind.String)
                    {
                        builder.Append(text.GetString());
                    }
                }

                return builder.ToString();
            }
            case JsonValueKind.Object:
                if (content.TryGetProperty("text", out var single) && single.ValueKind == JsonValueKind.String)
                {
                    return single.GetString() ?? string.Empty;
                }

                return content.GetRawText();
            case JsonValueKind.Undefined:
            case JsonValueKind.Null:
                return string.Empty;
            default:
                return content.GetRawText();
        }
    }

    internal static JsonElement BuildStartParams(
        string provider,
        string model,
        IReadOnlyList<WireMessage> messages,
        string system,
        IReadOnlyList<ToolDefinition> toolDefs,
        int? maxTokens,
        double? temperature)
    {
        return Write(writer =>
        {
            writer.WriteString("provider", provider);
            writer.WriteString("model", model);
            if (!string.IsNullOrEmpty(system))
            {
                writer.WriteString("system", system);
            }

            writer.WriteStartArray("messages");
            foreach (var message in messages)
            {
                writer.WriteStartObject();
                writer.WriteString("role", message.Role);
                if (message.Text.Length > 0)
                {
                    writer.WriteString("text", message.Text);
                }

                if (message.ToolCalls.Count > 0)
                {
                    writer.WriteStartArray("toolCalls");
                    foreach (var call in message.ToolCalls)
                    {
                        writer.WriteStartObject();
                        writer.WriteString("id", call.Id);
                        writer.WriteString("name", call.Name);
                        writer.WriteString("arguments", call.Arguments);
                        writer.WriteEndObject();
                    }

                    writer.WriteEndArray();
                }

                if (message.ToolCallId is { Length: > 0 } toolCallId)
                {
                    writer.WriteString("toolCallId", toolCallId);
                }

                if (message.IsError)
                {
                    writer.WriteBoolean("isError", true);
                }

                writer.WriteEndObject();
            }

            writer.WriteEndArray();

            if (toolDefs.Count > 0)
            {
                writer.WriteStartArray("tools");
                foreach (var tool in toolDefs)
                {
                    writer.WriteStartObject();
                    writer.WriteString("name", tool.Name);
                    writer.WriteString("description", tool.Description);
                    writer.WritePropertyName("parameters");
                    if (tool.InputSchema.ValueKind == JsonValueKind.Object || tool.InputSchema.ValueKind == JsonValueKind.Array)
                    {
                        tool.InputSchema.WriteTo(writer);
                    }
                    else
                    {
                        writer.WriteStartObject();
                        writer.WriteEndObject();
                    }

                    writer.WriteEndObject();
                }

                writer.WriteEndArray();
            }

            if (maxTokens is { } limit)
            {
                writer.WriteNumber("maxTokens", limit);
            }

            if (temperature is { } heat)
            {
                writer.WriteNumber("temperature", heat);
            }
        });
    }

    internal static JsonElement BuildPullParams(string streamId, int cursor)
    {
        return Write(writer =>
        {
            writer.WriteString("streamId", streamId);
            writer.WriteNumber("cursor", cursor);
        });
    }

    internal static JsonElement BuildCancelParams(string streamId)
    {
        return Write(writer => writer.WriteString("streamId", streamId));
    }

    /// <summary>整轮拉完后从响应里读 `chunks`。不是数组时返回空 —— 空批次是合法的（还没产出）。</summary>
    internal static JsonElement[] ReadChunks(JsonElement page)
    {
        if (page.ValueKind != JsonValueKind.Object ||
            !page.TryGetProperty("chunks", out var chunks) ||
            chunks.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        return chunks.EnumerateArray().Select(item => item.Clone()).ToArray();
    }

    private static JsonElement Write(Action<Utf8JsonWriter> body)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            body(writer);
            writer.WriteEndObject();
        }

        using var document = JsonDocument.Parse(buffer.WrittenMemory);
        return document.RootElement.Clone();
    }
}
