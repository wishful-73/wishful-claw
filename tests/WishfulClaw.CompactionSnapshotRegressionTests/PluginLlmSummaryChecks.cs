using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.CompactionSnapshotRegressionTests;

/// <summary>
/// T-659：修复后补充的回归 —— 插件模型（plugin-llm）既要能触发自动压缩（usage 已单测），
/// 也要能在摘要器分派里真正走到 plugin-llm 的 start/pull 流，而不是落到默认分支抛
/// "Unsupported provider for summarization" 后退回机械摘要。
/// </summary>
internal static class PluginLlmSummaryChecks
{
    private static int _passed;
    private const string SummaryText = "PLUGIN-LLM-SUMMARY";

    public static void Run()
    {
        SummaryDispatchUsesPluginLlm();
        PluginLlmErrorFinishCancelsStream();

        Console.WriteLine($"Plugin-llm summary checks passed: {_passed}");
    }

    private static void SummaryDispatchUsesPluginLlm()
    {
        var methods = new List<string>();
        var startParams = default(JsonElement);
        var context = new ScriptedContext((method, parameters) =>
        {
            methods.Add(method);
            switch (method)
            {
                case "plugin-llm:start":
                    startParams = parameters.Clone();
                    return Success(writer =>
                    {
                        writer.WriteBoolean("success", true);
                        writer.WriteString("streamId", "stream-summary");
                    });
                case "plugin-llm:pull":
                    return Success(writer =>
                    {
                        writer.WriteBoolean("success", true);
                        writer.WriteStartArray("chunks");
                        writer.WriteStartObject();
                        writer.WriteString("type", "text-delta");
                        writer.WriteString("text", SummaryText);
                        writer.WriteEndObject();
                        writer.WriteStartObject();
                        writer.WriteString("type", "finish");
                        writer.WriteString("kind", "stop");
                        writer.WriteEndObject();
                        writer.WriteEndArray();
                        writer.WriteBoolean("finished", true);
                        writer.WriteNumber("nextCursor", 2);
                    });
                default:
                    throw new InvalidOperationException($"unexpected reverse request: {method}");
            }
        });

        var conversation = new List<AgentRuntimeChatMessage>
        {
            new("system", "system prompt", [], []),
            AgentRuntimeChatMessage.User("first question"),
            new("assistant", new string('a', 2_000), [], []),
            new("assistant", new string('b', 2_000), [], []),
        };
        using var empty = JsonDocument.Parse("{}");
        var wire = conversation.Select(_ => empty.RootElement.Clone()).ToList();
        var provider = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("type", "plugin-llm");
            writer.WriteString("pluginProvider", "acme");
            writer.WriteString("model", "acme-model");
            writer.WriteEndObject();
        });

        var outcome = ContextCompression.CompactAsync(
            conversation,
            wire,
            provider,
            context,
            CancellationToken.None,
            preserveTail: false).GetAwaiter().GetResult();

        Assert(outcome.Compacted, "plugin-llm summary: compaction happens");
        if (outcome.SummarizerFailed)
        {
            Console.WriteLine($"plugin-llm summary failure: reason={outcome.SummarizerFailureReason} detail={outcome.SummarizerFailureDetail}");
        }

        Assert(!outcome.SummarizerFailed, "plugin-llm summary: does not fall back to mechanical digest");
        AssertEqual(null!, outcome.SummarizerFailureReason, "plugin-llm summary: no failure reason");
        AssertEqual(2, methods.Count, "plugin-llm summary: start + pull only");
        AssertEqual("plugin-llm:start", methods[0], "plugin-llm summary: dispatched through plugin-llm:start");
        AssertEqual("plugin-llm:pull", methods[1], "plugin-llm summary: stream read through plugin-llm:pull");
        AssertEqual("acme", startParams.GetProperty("provider").GetString(), "plugin-llm summary: provider id forwarded");
        AssertEqual("acme-model", startParams.GetProperty("model").GetString(), "plugin-llm summary: model forwarded");
        Assert(
            startParams.GetProperty("system").GetString()?.Contains("compacting", StringComparison.Ordinal) == true,
            "plugin-llm summary: summary system prompt forwarded");
        Assert(
            startParams.GetProperty("messages")[0].GetProperty("text").GetString()?.Contains("aaaa", StringComparison.Ordinal) == true,
            "plugin-llm summary: transcript forwarded as user message");
    }

    private static void PluginLlmErrorFinishCancelsStream()
    {
        var methods = new List<string>();
        var context = new ScriptedContext((method, _) =>
        {
            methods.Add(method);
            return method switch
            {
                "plugin-llm:start" => Success(writer =>
                {
                    writer.WriteBoolean("success", true);
                    writer.WriteString("streamId", "stream-error");
                }),
                "plugin-llm:pull" => Success(writer =>
                {
                    writer.WriteBoolean("success", true);
                    writer.WriteStartArray("chunks");
                    writer.WriteStartObject();
                    writer.WriteString("type", "text-delta");
                    writer.WriteString("text", "partial");
                    writer.WriteEndObject();
                    writer.WriteStartObject();
                    writer.WriteString("type", "finish");
                    writer.WriteString("kind", "error");
                    writer.WriteString("error", "boom");
                    writer.WriteEndObject();
                    writer.WriteEndArray();
                    writer.WriteBoolean("finished", true);
                    writer.WriteNumber("nextCursor", 2);
                }),
                "plugin-llm:cancel" => Success(writer => writer.WriteBoolean("success", true)),
                _ => throw new InvalidOperationException($"unexpected reverse request: {method}"),
            };
        });

        var provider = WorkerJsonHelper.BuildJsonElement(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("type", "plugin-llm");
            writer.WriteString("pluginProvider", "acme");
            writer.WriteString("model", "acme-model");
            writer.WriteEndObject();
        });

        var error = RecordException(() => PluginLlmProvider.CompleteTextAsync(
            provider,
            [new PluginLlmWire.WireMessage("user", "hi", [], null, false)],
            "system",
            128,
            context,
            CancellationToken.None).GetAwaiter().GetResult());

        Assert(error is InvalidOperationException, "plugin-llm error finish: throws InvalidOperationException");
        Assert(
            error?.Message.Contains("boom", StringComparison.Ordinal) == true,
            "plugin-llm error finish: carries upstream error text");
        AssertEqual(3, methods.Count, "plugin-llm error finish: start + pull + cancel");
        AssertEqual("plugin-llm:cancel", methods[2], "plugin-llm error finish: cancels sidecar queue");
    }

    private static JsonElement Success(Action<Utf8JsonWriter> writePage)
        => WorkerJsonHelper.BuildJsonElement(root =>
        {
            root.WriteStartObject();
            writePage(root);
            root.WriteEndObject();
        });

    private static Exception? RecordException(Action action)
    {
        try
        {
            action();
            return null;
        }
        catch (Exception ex)
        {
            return ex;
        }
    }

    private static void Assert(bool condition, string name)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"Plugin-llm summary check failed: {name}");
        }

        _passed++;
        Console.WriteLine($"PASS: {name}");
    }

    private static void AssertEqual<T>(T expected, T actual, string name)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
        {
            throw new InvalidOperationException($"Plugin-llm summary check failed: {name}: expected={expected}, actual={actual}");
        }

        Assert(true, name);
    }

    /// <summary>每个反向请求都在 EmitEventAsync 内同步回包；handler 返回该请求的 result 对象。</summary>
    private sealed class ScriptedContext(Func<string, JsonElement, JsonElement> handler) : IWorkerRequestContext
    {
        public CancellationToken CancellationToken => CancellationToken.None;
        public CancellationToken ConnectionCancellationToken => CancellationToken.None;

        public IWorkerRequestContext ForBackgroundOperation() => this;

        public ValueTask EmitEventAsync<T>(
            string eventName,
            T parameters,
            JsonTypeInfo<T> typeInfo)
        {
            if (eventName == "agent/reverse-request"
                && parameters is AgentRuntimeReverseRequestEnvelope request)
            {
                var response = handler(request.Method, request.Params);
                AgentRuntimeReverseRequests.Complete(WorkerJsonHelper.BuildJsonElement(writer =>
                {
                    writer.WriteStartObject();
                    writer.WriteString("id", request.Id);
                    writer.WritePropertyName("result");
                    response.WriteTo(writer);
                    writer.WriteEndObject();
                }));
            }

            return ValueTask.CompletedTask;
        }

        public ValueTask EmitEventIgnoringCancellationAsync<T>(
            string eventName,
            T parameters,
            JsonTypeInfo<T> typeInfo)
            => ValueTask.CompletedTask;

        public ValueTask EmitMessagePackEventAsync(
            string eventName,
            ReadOnlyMemory<byte> payload)
            => ValueTask.CompletedTask;
    }
}
