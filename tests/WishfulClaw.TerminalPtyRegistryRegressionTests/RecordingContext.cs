using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// 接住 worker 本该发出去的反向帧。
/// </summary>
/// <remarks>
/// 不连 IPC 的理由：这一层要验的是「终端域该不该发、发什么」，而不是管道本身。
/// 管道侧（`WriteEventFrameAsync` + 壳的 `peek_event_name`）早已在现网跑着，
/// 再搭一个真管道只会多一个会拦的地方。
///
/// 2026-12-03 从 `Program.cs` 搬出来（500 行门禁）：Program 那边加完
/// `terminal/read` 的契约断言就顶到 554 行了，而这个类是纯记录器，和断言没有耦合。
/// </remarks>
internal sealed class RecordingContext : IWorkerRequestContext
{
    private readonly List<CapturedEvent> _events = [];
    private readonly List<TerminalTaskEndEvent> _taskEndEvents = [];
    private readonly object _gate = new();

    public sealed record CapturedEvent(string Name, string? SessionId, long Seq, string Data);

    public IReadOnlyList<CapturedEvent> Events
    {
        get
        {
            lock (_gate) return [.. _events];
        }
    }

    public IReadOnlyList<TerminalTaskEndEvent> TaskEndEvents
    {
        get
        {
            lock (_gate) return [.. _taskEndEvents];
        }
    }

    public int? LastExitCode { get; private set; }

    public CancellationToken CancellationToken => CancellationToken.None;

    public CancellationToken ConnectionCancellationToken => CancellationToken.None;

    public IWorkerRequestContext ForBackgroundOperation() => this;

    public ValueTask EmitEventAsync<T>(string eventName, T parameters, JsonTypeInfo<T> typeInfo)
        => RecordAsync(eventName, parameters);

    public ValueTask EmitEventIgnoringCancellationAsync<T>(string eventName, T parameters, JsonTypeInfo<T> typeInfo)
        => RecordAsync(eventName, parameters);

    public ValueTask EmitMessagePackEventAsync(string eventName, ReadOnlyMemory<byte> payload)
    {
        lock (_gate) _events.Add(new CapturedEvent(eventName, null, 0, string.Empty));
        return ValueTask.CompletedTask;
    }

    public bool WaitForOutput(string marker, TimeSpan timeout)
        => WaitUntil(marker, timeout, requireExit: false);

    public bool WaitForEvent(string name, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (Events.Any(e => e.Name == name)) return true;
            Thread.Sleep(25);
        }

        return Events.Any(e => e.Name == name);
    }

    private bool WaitUntil(string marker, TimeSpan timeout, bool requireExit)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            var text = string.Concat(Events.Where(e => e.Name == "terminal:output").Select(e => e.Data));
            if (text.Contains(marker, StringComparison.Ordinal)) return true;
            Thread.Sleep(25);
        }

        return false;
    }

    private ValueTask RecordAsync<T>(string eventName, T parameters)
    {
        switch (parameters)
        {
            case TerminalOutputEvent output:
                lock (_gate) _events.Add(new CapturedEvent(eventName, output.Id, output.Seq, output.Data));
                break;
            case TerminalExitEvent exit:
                lock (_gate)
                {
                    LastExitCode = exit.ExitCode;
                    _events.Add(new CapturedEvent(eventName, exit.Id, 0, string.Empty));
                }

                break;
            case TerminalTaskEndEvent taskEnd:
                lock (_gate)
                {
                    _taskEndEvents.Add(taskEnd);
                    _events.Add(new CapturedEvent(eventName, taskEnd.TerminalId, 0, taskEnd.Tail));
                }

                break;
            default:
                lock (_gate) _events.Add(new CapturedEvent(eventName, null, 0, string.Empty));
                break;
        }

        return ValueTask.CompletedTask;
    }
}
