using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.Worker.Modules;

internal sealed partial class TerminalModule
{
    /// <summary>T-656：agent 的 Terminal 工具 `action: "watch"` —— 登记一次性结束回执。</summary>
    private static WorkerResponse TerminalWatch(JsonElement parameters, IWorkerRequestContext context)
    {
        var id = GetString(parameters, "terminalId") ?? GetString(parameters, "id");
        if (string.IsNullOrWhiteSpace(id))
        {
            return WatchFail("terminalId is required");
        }

        var until = (GetString(parameters, "until") ?? string.Empty).Trim().ToLowerInvariant();
        if (until is not ("exit" or "idle"))
        {
            return WatchFail("until must be 'exit' or 'idle'");
        }

        int? idleMs = null;
        if (parameters.ValueKind == JsonValueKind.Object &&
            parameters.TryGetProperty("idleMs", out var idleElement) &&
            idleElement.ValueKind != JsonValueKind.Null)
        {
            if (idleElement.ValueKind != JsonValueKind.Number || !idleElement.TryGetInt32(out var parsed))
            {
                return WatchFail("idleMs must be an integer");
            }

            idleMs = parsed;
        }

        // 只有 until=idle 才会用到 idleMs：until=exit 时模型顺手给个 10 不该莫名失败。
        if (until == "idle"
            && idleMs is < TerminalWatchLimits.MinIdleMs or > TerminalWatchLimits.MaxIdleMs)
        {
            return WatchFail(
                $"idleMs must be between {TerminalWatchLimits.MinIdleMs} and {TerminalWatchLimits.MaxIdleMs}");
        }

        var result = Manager.Watch(id, until, idleMs, context);
        return WorkerResponse.Json(result, WishfulClawJsonContext.Default.TerminalWatchResult);
    }

    internal static WorkerResponse InvokeWatch(JsonElement parameters, IWorkerRequestContext context)
        => TerminalWatch(parameters, context);

    private static WorkerResponse WatchFail(string error)
        => WorkerResponse.Json(
            new TerminalWatchResult(false, null, null, null, false, error),
            WishfulClawJsonContext.Default.TerminalWatchResult);
}
