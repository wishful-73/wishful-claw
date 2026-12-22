using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Modules;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.TerminalPtyRegistryRegressionTests;

/// <summary>
/// T-656：终端长任务结束回执（`Terminal { action: "watch" }`）。
/// 覆盖参数校验、一次性/替换语义、exit/idle/stop 触发、tail 不破坏游标。
/// </summary>
internal static class TerminalWatchChecks
{
    public static void Run()
    {
        AssertValidation();
        AssertExitReceiptIsOneShotAndKeepsTail();
        AssertIdleReceiptFiresOnceAndExitDoesNotRepeat();
        AssertReplacedWatchReturnsReplacedFlag();
        AssertStoppedReasonIsReported();
        AssertTailTruncation();
        AssertRealPtyWatchPath();
        AssertReadCursorIsNotAdvancedByWatch();
    }

    private static void AssertValidation()
    {
        var missing = ResultOf(TerminalModule.InvokeWatch(Parse("{}"), new RecordingContext()));
        Assert("watch without terminalId fails", !missing.GetProperty("success").GetBoolean());

        var badUntil = ResultOf(TerminalModule.InvokeWatch(
            Parse("""{"terminalId":"term-x","until":"later"}"""), new RecordingContext()));
        Assert("watch with invalid until fails", !badUntil.GetProperty("success").GetBoolean());

        var badIdle = ResultOf(TerminalModule.InvokeWatch(
            Parse("""{"terminalId":"term-x","until":"idle","idleMs":10}"""), new RecordingContext()));
        Assert("watch with idleMs below minimum fails", !badIdle.GetProperty("success").GetBoolean());

        // idleMs 只在 until=idle 时才有意义：until=exit 时模型顺手给出超范围值不该莫名失败。
        var exitWithTinyIdle = ResultOf(TerminalModule.InvokeWatch(
            Parse("""{"terminalId":"term-x","until":"exit","idleMs":10}"""), new RecordingContext()));
        Assert(
            "watch until=exit ignores the idleMs range",
            !(exitWithTinyIdle.GetProperty("error").GetString() ?? string.Empty).Contains("idleMs"));

        var missingTerminal = ResultOf(TerminalModule.InvokeWatch(
            Parse("""{"terminalId":"term-does-not-exist","until":"exit"}"""), new RecordingContext()));
        Assert("watch on unknown terminal fails", !missingTerminal.GetProperty("success").GetBoolean());
        Assert(
            "unknown terminal error names the terminal",
            (missingTerminal.GetProperty("error").GetString() ?? string.Empty).Contains("Terminal not found"));
    }

    private static void AssertExitReceiptIsOneShotAndKeepsTail()
    {
        var session = NewSession("sess-watch-exit");
        var sink = new RecordingContext();
        var snapshot = new TerminalWatchSnapshot(session.SessionId, "exit-watch", 7, "watch-tail-marker");
        using var registry = new TerminalWatchRegistry(
            id => id == session.Id ? snapshot : null,
            TimeProvider.System);

        var registered = registry.Register(session, "exit", null, sink);
        Assert("watch exit registers", registered.Success && !registered.Replaced);
        Assert("watch exit leaves idleMs null when not idle", registered.IdleMs is null);

        registry.NotifyExitAsync(session.Id, 7).GetAwaiter().GetResult();
        var events = sink.TaskEndEvents;
        Assert("watch exit emits exactly one receipt", events.Count == 1);
        Assert("receipt carries the terminal id", events[0].TerminalId == session.Id);
        Assert("receipt carries the owning session", events[0].SessionId == session.SessionId);
        Assert("receipt reason is exited", events[0].Reason == TerminalTaskEndReasons.Exited);
        Assert("receipt carries the exit code", events[0].ExitCode == 7);
        Assert("receipt carries the non-destructive tail", events[0].Tail == "watch-tail-marker");

        registry.NotifyExitAsync(session.Id, 7).GetAwaiter().GetResult();
        registry.NotifyEndAsync(session.Id, TerminalTaskEndReasons.Closed, snapshot, 7).GetAwaiter().GetResult();
        Assert("a completed watch never emits a second receipt", sink.TaskEndEvents.Count == 1);
    }

    private static void AssertIdleReceiptFiresOnceAndExitDoesNotRepeat()
    {
        var session = NewSession("sess-watch-idle");
        var sink = new RecordingContext();
        var snapshot = new TerminalWatchSnapshot(session.SessionId, "idle-watch", null, "idle-tail");
        using var registry = new TerminalWatchRegistry(
            id => id == session.Id ? snapshot : null,
            TimeProvider.System);

        var registered = registry.Register(session, "idle", 200, sink);
        Assert("watch idle registers with effective idleMs", registered.Success && registered.IdleMs == 200);

        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline && sink.TaskEndEvents.Count == 0) Thread.Sleep(20);

        var events = sink.TaskEndEvents;
        Assert("idle watch emits a receipt after idleMs", events.Count == 1);
        Assert("idle receipt reason is idle", events[0].Reason == TerminalTaskEndReasons.Idle);
        Assert("idle receipt carries tail", events[0].Tail == "idle-tail");

        registry.NotifyExitAsync(session.Id, 0).GetAwaiter().GetResult();
        Assert("exit after idle receipt does not emit a duplicate", sink.TaskEndEvents.Count == 1);
    }

    private static void AssertReplacedWatchReturnsReplacedFlag()
    {
        var session = NewSession("sess-watch-replace");
        var sink = new RecordingContext();
        var snapshot = new TerminalWatchSnapshot(session.SessionId, "replace-watch", null, "replace-tail");
        using var registry = new TerminalWatchRegistry(
            id => id == session.Id ? snapshot : null,
            TimeProvider.System);

        var first = registry.Register(session, "exit", null, sink);
        var second = registry.Register(session, "exit", null, sink);
        Assert("first watch is not a replacement", first.Success && !first.Replaced);
        Assert("re-watching the same terminal reports replaced", second.Success && second.Replaced);

        registry.NotifyExitAsync(session.Id, 0).GetAwaiter().GetResult();
        Assert("replacement leaves only one active subscription", sink.TaskEndEvents.Count == 1);
    }

    private static void AssertStoppedReasonIsReported()
    {
        var session = NewSession("sess-watch-stop");
        var sink = new RecordingContext();
        var snapshot = new TerminalWatchSnapshot(session.SessionId, "stop-watch", null, "stop-tail");
        using var registry = new TerminalWatchRegistry(
            id => id == session.Id ? snapshot : null,
            TimeProvider.System);

        registry.Register(session, "exit", null, sink);
        registry.NotifyEndAsync(
            session.Id,
            TerminalTaskEndReasons.Stopped,
            snapshot,
            null).GetAwaiter().GetResult();

        Assert("stopped watch emits a receipt", sink.TaskEndEvents.Count == 1);
        Assert("stopped receipt keeps the stop reason", sink.TaskEndEvents[0].Reason == TerminalTaskEndReasons.Stopped);
    }

    private static void AssertTailTruncation()
    {
        var longTail = new string('a', TerminalWatchRegistry.TailLimit) + "END";
        var truncated = TerminalWatchRegistry.TruncateTail(longTail);
        Assert("tail truncation keeps the tail limit", truncated.Length == TerminalWatchRegistry.TailLimit);
        Assert("tail truncation keeps the newest end", truncated.EndsWith("END", StringComparison.Ordinal));
    }

    private static void AssertRealPtyWatchPath()
    {
        if (!PtyBackend.IsSupported)
        {
            Console.WriteLine("[skip] ConPTY unavailable — terminal watch pty path not exercised.");
            return;
        }

        var manager = new TerminalManager();
        var sink = new RecordingContext();
        var session = manager.Create(
            new PtySessionSpec(
                Shell: "cmd.exe",
                Cwd: Path.GetTempPath(),
                Title: "watch-pty-exit",
                SessionId: "sess-watch-pty"),
            sink,
            out var error) ?? throw new InvalidOperationException($"pty session could not start: {error}");

        try
        {
            var watched = manager.Watch(session.Id, "exit", null, sink);
            Assert("manager watch registers on a live pty", watched.Success && !watched.Replaced);

            manager.WriteAsync(session.Id, "echo T656WATCH\r").AsTask().Wait(TimeSpan.FromSeconds(10));
            Assert("watch pty emits marker output", sink.WaitForOutput("T656WATCH", TimeSpan.FromSeconds(20)));

            manager.WriteAsync(session.Id, "exit\r").AsTask().Wait(TimeSpan.FromSeconds(10));
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(20);
            while (DateTime.UtcNow < deadline && sink.TaskEndEvents.Count == 0) Thread.Sleep(25);

            var events = sink.TaskEndEvents;
            Assert("live pty exit emits a terminal watch receipt", events.Count == 1);
            Assert("live pty receipt reason is exited", events[0].Reason == TerminalTaskEndReasons.Exited);
            Assert("live pty receipt has the exit code", events[0].ExitCode == 0);
            Assert(
                "live pty receipt tail contains command output",
                events[0].Tail.Contains("T656WATCH", StringComparison.Ordinal));
        }
        finally
        {
            manager.KillAsync(session.Id).GetAwaiter().GetResult();
            manager.DisposeAsync().AsTask().GetAwaiter().GetResult();
        }
    }

    private static void AssertReadCursorIsNotAdvancedByWatch()
    {
        var session = NewSession("sess-watch-cursor");
        var sink = new RecordingContext();
        var snapshot = new TerminalWatchSnapshot(session.SessionId, "cursor-watch", null, "cursor-tail");
        using var registry = new TerminalWatchRegistry(
            id => id == session.Id ? snapshot : null,
            TimeProvider.System);

        registry.Register(session, "exit", null, sink);
        registry.NotifyExitAsync(session.Id, 0).GetAwaiter().GetResult();
        Assert("the watch receipt was produced", sink.TaskEndEvents.Count == 1);
        Assert("the session read cursor stays untouched", session.LastReadSeq == 0);
    }

    private static PtySession NewSession(string sessionId)
    {
        var next = 0;
        var registry = new PtySessionRegistry(clock: () => 1_000_000L, idFactory: () => $"term-{next++}");
        return registry.TryCreate(
            new PtySessionSpec(
                Shell: "pwsh",
                Cwd: Path.GetTempPath(),
                Title: "watch-test",
                SessionId: sessionId),
            out var error) ?? throw new InvalidOperationException(error);
    }

    private static JsonElement Parse(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static JsonElement ResultOf(WorkerResponse response)
        => JsonDocument.Parse(response.ToJsonBytes(null)).RootElement.GetProperty("result");

    private static void Assert(string name, bool ok) => Program.Assert(name, ok);
}
