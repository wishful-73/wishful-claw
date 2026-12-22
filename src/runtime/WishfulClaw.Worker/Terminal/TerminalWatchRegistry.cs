using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Terminal;

/// <summary>输出快照的简写，供订阅回执使用。</summary>
internal sealed record TerminalWatchSnapshot(string? SessionId, string Title, int? ExitCode, string Tail);

/// <summary>
/// T-656：终端长任务的一次性订阅表。只关心「什么时候该通知主会话」，
/// 不碰 pty；客户端断开只影响投递，不影响 shell。
/// </summary>
internal sealed class TerminalWatchRegistry : IDisposable
{
    public const int TailLimit = 4000;

    private readonly object _gate = new();
    private readonly Dictionary<string, WatchSubscription> _watches = new(StringComparer.Ordinal);
    private readonly Func<string, TerminalWatchSnapshot?> _readSnapshot;
    private readonly TimeProvider _timeProvider;
    private readonly Func<long> _clock;
    private int _disposed;

    public TerminalWatchRegistry(
        Func<string, TerminalWatchSnapshot?> readSnapshot,
        TimeProvider? timeProvider = null,
        Func<long>? clock = null)
    {
        _readSnapshot = readSnapshot;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    public TerminalWatchResult Register(
        PtySession session,
        string until,
        int? idleMs,
        IWorkerRequestContext context)
    {
        if (Volatile.Read(ref _disposed) != 0)
        {
            return Fail(session.Id, until, "Terminal manager is disposed");
        }

        var effectiveIdle = idleMs ?? TerminalWatchLimits.DefaultIdleMs;
        if (until == "idle" && (effectiveIdle < TerminalWatchLimits.MinIdleMs || effectiveIdle > TerminalWatchLimits.MaxIdleMs))
        {
            return Fail(session.Id, until,
                $"idleMs must be between {TerminalWatchLimits.MinIdleMs} and {TerminalWatchLimits.MaxIdleMs}");
        }

        if (string.IsNullOrWhiteSpace(session.SessionId))
        {
            return Fail(session.Id, until, "Terminal has no owning session");
        }

        var subscription = new WatchSubscription(
            session.Id,
            session.SessionId,
            session.Title,
            until,
            effectiveIdle,
            context.ForBackgroundOperation());

        bool replaced;
        lock (_gate)
        {
            if (Volatile.Read(ref _disposed) != 0)
            {
                return Fail(session.Id, until, "Terminal manager is disposed");
            }

            replaced = _watches.Remove(session.Id, out var old);
            old?.DisposeTimer();

            _watches[session.Id] = subscription;
            if (until == "idle") ArmIdleTimerLocked(subscription);
        }

        return new TerminalWatchResult(
            true,
            session.Id,
            until,
            until == "idle" ? effectiveIdle : null,
            replaced,
            null);
    }

    public void NotifyOutput(string terminalId)
    {
        lock (_gate)
        {
            if (!_watches.TryGetValue(terminalId, out var subscription)) return;
            if (subscription.Until != "idle") return;
            ArmIdleTimerLocked(subscription);
        }
    }

    public Task NotifyExitAsync(string terminalId, int exitCode)
        => NotifyEndAsync(terminalId, TerminalTaskEndReasons.Exited, null, exitCode);

    public Task NotifyEndAsync(
        string terminalId,
        string reason,
        TerminalWatchSnapshot? snapshotOverride = null,
        int? exitCodeOverride = null)
    {
        WatchSubscription? subscription;
        lock (_gate)
        {
            if (!_watches.Remove(terminalId, out subscription)) return Task.CompletedTask;
        }

        subscription.DisposeTimer();
        return EmitEndAsync(subscription, reason, exitCodeOverride, snapshotOverride);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

        List<WatchSubscription> all;
        lock (_gate)
        {
            all = [.. _watches.Values];
            _watches.Clear();
        }

        foreach (var subscription in all) subscription.DisposeTimer();
    }

    private void ArmIdleTimerLocked(WatchSubscription subscription)
    {
        subscription.ArmedAtTimestamp = _timeProvider.GetTimestamp();
        var idle = TimeSpan.FromMilliseconds(subscription.IdleMs);
        // 高频输出（刷屏的构建日志）会把这里打成每分片一次：只建一次 ITimer，
        // 后续靠 Change 重排，不再每次 Dispose + CreateTimer。
        if (subscription.Timer is { } timer)
        {
            timer.Change(idle, Timeout.InfiniteTimeSpan);
            return;
        }

        subscription.Timer = _timeProvider.CreateTimer(
            _ => OnIdleTimer(subscription),
            null,
            idle,
            Timeout.InfiniteTimeSpan);
    }

    private void OnIdleTimer(WatchSubscription subscription)
    {
        if (Volatile.Read(ref _disposed) != 0) return;

        lock (_gate)
        {
            if (!_watches.TryGetValue(subscription.TerminalId, out var current)) return;
            if (!ReferenceEquals(current, subscription)) return;

            // 复用定时器后不再有「旧回调带旧 generation」可认：改看「离上次重排过了多久」。
            // 输出刚好在这拍的回调排队之后又顶上来时，按剩余空闲时间重排，不提前发回执。
            var elapsedMs = _timeProvider.GetElapsedTime(subscription.ArmedAtTimestamp).TotalMilliseconds;
            if (elapsedMs < subscription.IdleMs)
            {
                subscription.Timer?.Change(
                    TimeSpan.FromMilliseconds(subscription.IdleMs - elapsedMs),
                    Timeout.InfiniteTimeSpan);
                return;
            }

            _watches.Remove(subscription.TerminalId);
        }

        subscription.DisposeTimer();
        _ = EmitEndAsync(subscription, TerminalTaskEndReasons.Idle, null, null);
    }

    private async Task EmitEndAsync(
        WatchSubscription subscription,
        string reason,
        int? exitCodeOverride,
        TerminalWatchSnapshot? snapshotOverride)
    {
        try
        {
            var snapshot = snapshotOverride ?? _readSnapshot(subscription.TerminalId);
            var sessionId = snapshot?.SessionId ?? subscription.SessionId;
            var title = string.IsNullOrWhiteSpace(snapshot?.Title)
                ? subscription.Title
                : snapshot!.Title;
            var exitCode = exitCodeOverride ?? snapshot?.ExitCode;
            var payload = new TerminalTaskEndEvent(
                subscription.TerminalId,
                sessionId,
                title ?? string.Empty,
                reason,
                exitCode,
                TruncateTail(snapshot?.Tail),
                subscription.Until,
                _clock());

            await subscription.Context
                .EmitEventIgnoringCancellationAsync(
                    "terminal:task-end",
                    payload,
                    WishfulClawJsonContext.Default.TerminalTaskEndEvent)
                .ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn(
                $"terminal watch emit failed id={subscription.TerminalId} reason={reason} " +
                $"error={ex.GetType().Name}: {ex.Message}");
        }
    }

    internal static string TruncateTail(string? text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        if (text.Length <= TailLimit) return text;
        return text[^TailLimit..];
    }

    private static TerminalWatchResult Fail(string? terminalId, string? until, string error)
        => new(false, terminalId, until, null, false, error);

    private sealed class WatchSubscription
    {
        public WatchSubscription(
            string terminalId,
            string sessionId,
            string title,
            string until,
            int idleMs,
            IWorkerRequestContext context)
        {
            TerminalId = terminalId;
            SessionId = sessionId;
            Title = title ?? string.Empty;
            Until = until;
            IdleMs = idleMs;
            Context = context;
        }

        public string TerminalId { get; }
        public string SessionId { get; }
        public string Title { get; }
        public string Until { get; }
        public int IdleMs { get; }
        public IWorkerRequestContext Context { get; }
        public ITimer? Timer { get; set; }
        public long ArmedAtTimestamp { get; set; }

        public void DisposeTimer()
        {
            var timer = Timer;
            Timer = null;
            timer?.Dispose();
        }
    }
}
