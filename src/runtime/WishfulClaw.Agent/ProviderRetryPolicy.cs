/*
 * Ported from OpenCowork.
 * Original: Copyright 2026 AIDotNet
 * Licensed under the Apache License, Version 2.0 (the "License");
 * Modified by the Wishful 心相 team for Wishful Claw.
 */

using System.Collections.Frozen;
using System.Net;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

/// <summary>
/// Exception thrown by providers when an HTTP request fails.
/// Carries status code and Retry-After header for the retry policy.
/// Ported from WishfulClaw's AgentRuntimeProviderRetryPolicy.
/// </summary>
public sealed class ProviderHttpException : InvalidOperationException
{
    public ProviderHttpException(
        string providerName,
        HttpStatusCode statusCode,
        string responseBody,
        TimeSpan? retryAfter)
        : base($"{providerName} request failed HTTP {(int)statusCode}: {responseBody}")
    {
        StatusCode = (int)statusCode;
        RetryAfter = retryAfter;
    }

    public int StatusCode { get; }

    public TimeSpan? RetryAfter { get; }

    public static async Task<ProviderHttpException> CreateAsync(
        string providerName,
        HttpResponseMessage response,
        CancellationToken cancellationToken)
    {
        var responseBody = await response.Content.ReadAsStringAsync(cancellationToken);
        return new ProviderHttpException(
            providerName,
            response.StatusCode,
            responseBody,
            response.Headers.RetryAfter?.Delta);
    }
}

/// <summary>
/// Retry policy for transient AI provider failures (429, 5xx).
/// Implements exponential backoff with jitter and Retry-After header support.
/// Design aligned with Reasonix's backoffDelay: exponential + jitter to avoid
/// thundering-herd cascading 429s that destroy prefix cache locality.
/// </summary>
public static partial class ProviderRetryPolicy
{
    private const int DefaultMaxRetryAttempts = 10;

    /// <summary>T-674: 合法 HTTP 状态码范围（含端点）。</summary>
    internal const int MinRetryableStatusCode = 100;
    internal const int MaxRetryableStatusCode = 599;

    /// <summary>
    /// T-674: 500..599 固定始终重试（含端点），用户不可关闭；配置只编辑 500 以下的额外码。
    /// </summary>
    internal static readonly FrozenSet<int> FixedRetryableStatusCodes = CreateFixedRetryableStatusCodes();

    /// <summary>
    /// T-674: 默认可重试状态码清单 —— 429 与 500..599（含端点）。
    /// 单参 <see cref="IsRetryableStatus(int)"/> 与缺省/无效配置都回落这一份。
    /// </summary>
    internal static readonly FrozenSet<int> DefaultRetryableStatusCodes = CreateDefaultRetryableStatusCodes();

    private static FrozenSet<int> CreateFixedRetryableStatusCodes()
    {
        var codes = new HashSet<int>();
        for (var code = 500; code <= 599; code++)
        {
            codes.Add(code);
        }
        return codes.ToFrozenSet();
    }

    private static FrozenSet<int> CreateDefaultRetryableStatusCodes()
    {
        var codes = new HashSet<int>(FixedRetryableStatusCodes) { 429 };
        return codes.ToFrozenSet();
    }

    /// <summary>
    /// Retries beyond this attempt use a fixed 60s interval — by then the provider
    /// is rate-limiting at its own pace (per-minute quota), so exponential backoff
    /// adds nothing but user-visible dead time.
    /// </summary>
    private const int SlowRetryThreshold = 10;
    private const int SlowRetryDelayMs = 60_000;
    private const int BaseDelayMs = 500;
    private const int MaxBackoffMs = 15_000;
    private const int MaxRetryAfterMs = 60_000;
    private const int JitterMs = 250;

    private static readonly Random JitterRng = new();

    /// <summary>
    /// Wraps a provider turn execution with automatic retry on retryable HTTP statuses
    /// (default 429/5xx) plus timeout/empty-response/transport failures.
    /// Emits request_retry stream events so the UI can show retry status.
    /// The optional provider payload carries the user-configured
    /// requestMaxRetries: null/missing → 10 (default); 0 → unlimited; &gt;0 → that count,
    /// and requestRetryableStatusCodes (T-674): the HTTP statuses that trigger a retry.
    /// </summary>
    public static async Task<AgentRuntimeProviderTurnResult> ExecuteAsync(
        Func<Task<AgentRuntimeProviderTurnResult>> execute,
        AgentRuntimeRunState state,
        IWorkerRequestContext context,
        JsonElement? provider = null)
    {
        var maxAttempts = ResolveMaxRetryAttempts(provider);
        var isUnlimited = maxAttempts == 0;
        var retryableStatusCodes = ResolveRetryableStatusCodes(provider);

        for (var retryAttempt = 0; ; retryAttempt++)
        {
            // Usage log row for THIS attempt (#1, iteration 28). One row per HTTP
            // request — success or failure — so retry counts stay observable.
            var logRow = CreateRequestLogRow(state, provider, retryAttempt + 1);
            try
            {
                var result = await execute();
                logRow.TotalAttempts = retryAttempt + 1;
                LogRequestAttempt(state, provider, logRow, success: true, error: null, turn: result, unexpected: null);
                return result;
            }
            catch (TimeoutException ex) when (
                (isUnlimited || retryAttempt < maxAttempts) &&
                !state.IsCancellationRequested)
            {
                // Idle/TTFB timeout from AgentRuntimeRequestTimeout — treat as
                // transient and let the same backoff schedule handle it. The
                // attempt guard matches the HTTP branch: without it a provider
                // that keeps timing out retries forever, ignoring the user's
                // requestMaxRetries setting.
                var attempt = retryAttempt + 1;
                var delayMs = ComputeDelayMs(attempt, null);
                WorkerLog.Warn(
                    $"provider request timed out ({ex.Message}); retrying in {delayMs}ms " +
                    $"attempt={attempt}{(isUnlimited ? "/unlimited" : $"/{maxAttempts}")}");
                // This attempt failed but WILL be retried — record it without a
                // terminal attempt count yet. Written BEFORE the stream emit:
                // LogRequestAttempt cannot throw, whereas emitting can (dropped
                // transport), and a lost usage row is worse than a lost event.
                LogRequestAttempt(state, provider, logRow, success: false, error: null, turn: null, unexpected: ex);
                await AgentRuntimeTools.EmitAsync(
                    state,
                    context,
                    new AgentRuntimeStreamEvent(
                        "request_retry",
                        Reason: "timeout",
                        Attempt: attempt,
                        MaxAttempts: isUnlimited ? 0 : maxAttempts,
                        DelayMs: delayMs));
                await Task.Delay(delayMs, state.CancellationToken);
            }
            catch (ProviderHttpException ex) when (
                IsRetryableStatus(ex.StatusCode, retryableStatusCodes) &&
                !ContextCompression.IsContextWindowExceededError(ex) &&
                // 配对错不走这里：会话数据一个字没变，重试只会拿到同一个 400，
                // 白白烧掉几次往返。它交给 AgentLoop 的错误驱动分支 —— 先修配对，
                // 再重发同一请求，那一次重试才是有意义的。
                !ToolPairingErrors.IsToolPairingError(ex) &&
                // S-236（档 2）同理：上游说「不吃图像输入」时，原样重试只会把同一批图
                // 再送 N 次、再被拒 N 次 —— 纯烧钱烧延迟。剥掉图之后那一次重发才有意义，
                // 所以它交给 AgentLoop 的图像降级分支（剥图 → 记住 → 重发）。
                !ImageInputErrors.IsImageUnsupportedError(ex) &&
                (isUnlimited || retryAttempt < maxAttempts) &&
                !state.IsCancellationRequested)
            {
                var attempt = retryAttempt + 1;
                var delayMs = ComputeDelayMs(attempt, ex.RetryAfter);
                WorkerLog.Warn(
                    $"provider request failed ({ex.Message}); retrying in {delayMs}ms " +
                    $"attempt={attempt}{(isUnlimited ? "/unlimited" : $"/{maxAttempts}")}");
                LogRequestAttempt(state, provider, logRow, success: false, error: ex, turn: null, unexpected: null);
                await AgentRuntimeTools.EmitAsync(
                    state,
                    context,
                    new AgentRuntimeStreamEvent(
                        "request_retry",
                        Reason: $"HTTP {ex.StatusCode}",
                        Attempt: attempt,
                        // 0 signals "unlimited" to the renderer.
                        MaxAttempts: isUnlimited ? 0 : maxAttempts,
                        DelayMs: delayMs,
                        StatusCode: ex.StatusCode));
                await Task.Delay(delayMs, state.CancellationToken);
            }
            catch (ProviderEmptyResponseException ex) when (
                (isUnlimited || retryAttempt < maxAttempts) &&
                !state.IsCancellationRequested)
            {
                // T-12: the provider answered 200 but with nothing usable (empty
                // stream / overloaded free tier). Same shape as a timeout: transient,
                // and an immediate resend usually works. Retry on the shared backoff
                // schedule instead of failing the run.
                var attempt = retryAttempt + 1;
                var delayMs = ComputeDelayMs(attempt, null);
                WorkerLog.Warn(
                    $"provider returned an empty response ({ex.Message}); retrying in {delayMs}ms " +
                    $"attempt={attempt}{(isUnlimited ? "/unlimited" : $"/{maxAttempts}")}");
                LogRequestAttempt(state, provider, logRow, success: false, error: null, turn: null, unexpected: ex);
                await AgentRuntimeTools.EmitAsync(
                    state,
                    context,
                    new AgentRuntimeStreamEvent(
                        "request_retry",
                        Reason: "empty response",
                        Attempt: attempt,
                        MaxAttempts: isUnlimited ? 0 : maxAttempts,
                        DelayMs: delayMs));
                await Task.Delay(delayMs, state.CancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // Terminal attempt: retries exhausted, status not retryable, or
                // context-window overflow (which AgentLoop handles separately).
                // This is the most important row to keep — it is the one that
                // explains why the request ultimately failed.
                logRow.TotalAttempts = retryAttempt + 1;
                LogRequestAttempt(
                    state, provider, logRow,
                    success: false,
                    error: ex as ProviderHttpException,
                    turn: null,
                    unexpected: ex);
                throw;
            }
        }
    }

    /// <summary>
    /// Reads the user-configured max retry count from the provider payload.
    /// requestMaxRetries: null/missing → 10 (default); 0 → unlimited; &gt;0 → that count.
    /// </summary>
    internal static int ResolveMaxRetryAttempts(JsonElement? provider)
    {
        if (provider is not { } p)
        {
            return DefaultMaxRetryAttempts;
        }

        var configured = JsonHelpers.GetIntNullable(p, "requestMaxRetries");
        if (configured is null || configured < 0)
        {
            return DefaultMaxRetryAttempts;
        }

        return configured.Value;
    }

    /// <summary>
    /// S-304: transport-layer failures worth retrying. Two <b>unrelated</b> exception
    /// types cover them — <see cref="HttpRequestException"/> (send / connect failures)
    /// and <see cref="HttpIOException"/> ("the response ended prematurely", i.e.
    /// <c>HttpRequestError.ResponseEnded</c>). HttpIOException derives from
    /// <see cref="IOException"/>, NOT from HttpRequestException.
    ///
    /// Kept in one place on purpose: the three call sites (both streaming providers and
    /// <c>ProviderCompletionService</c>) each used to spell out HttpRequestException
    /// only, which is exactly how a mid-stream disconnect slipped past every retry path
    /// and killed a run that had been working for twenty minutes.
    /// </summary>
    internal static bool IsRetryableTransportError(Exception ex) =>
        ex is HttpRequestException or HttpIOException;

    /// <summary>
    /// T-674: 从 provider payload 读取 requestRetryableStatusCodes。
    /// 合法元素为 100..599 的 JSON 整数；重复项去重。
    /// 缺字段 / 非数组 / 非空但没有任何合法元素 → 回落默认清单；
    /// 其余情况始终并入固定的 500..599（用户不可关闭 5xx 重试）；空数组 = 仅保留固定的 500..599。
    /// 超时、空响应、传输层异常的重试不受影响。
    /// </summary>
    internal static IReadOnlySet<int> ResolveRetryableStatusCodes(JsonElement? provider)
    {
        if (provider is not { } p || p.ValueKind != JsonValueKind.Object ||
            !p.TryGetProperty("requestRetryableStatusCodes", out var raw) ||
            raw.ValueKind != JsonValueKind.Array)
        {
            return DefaultRetryableStatusCodes;
        }

        var codes = new HashSet<int>();
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.Number &&
                item.TryGetInt32(out var code) &&
                code is >= MinRetryableStatusCode and <= MaxRetryableStatusCode)
            {
                codes.Add(code);
            }
        }

        // 非空但全是无效项 = 配置写坏了，回落默认，避免一个畸形字段静默把 HTTP 重试全关掉。
        if (codes.Count == 0 && raw.GetArrayLength() > 0)
        {
            return DefaultRetryableStatusCodes;
        }

        codes.UnionWith(FixedRetryableStatusCodes);
        return codes.ToFrozenSet();
    }

    /// <summary>
    /// 单参形式 = 默认清单（429 与 500..599），保留给既有调用与测试。
    /// </summary>
    internal static bool IsRetryableStatus(int statusCode) =>
        IsRetryableStatus(statusCode, DefaultRetryableStatusCodes);

    /// <summary>
    /// T-674: 按给定清单判定 HTTP 状态码是否可重试；清单为 null 时回落默认。
    /// 默认清单不收 400 的理由见下（S-237）：
    /// 400 曾经是可重试的（audit M30，2026-08-28 撤销收紧）：当时有服务商把「过载 /
    /// 隐式限流」报成 400，靠盲目重试救回来过几次。
    ///
    /// 2026-10-27 老大推翻了这个决定 —— 两个事实把它否掉了：
    ///   1. 现在的渠道限流一律回 429。商汤 token plan 实测（body code:"8" /
    ///      "429003"，HTTP 429），并发 10 个撞出来的 13 次限流全是 429，一次 400 都没有。
    ///   2. 日志里 74 条 400 全是真错误，且一直在白烧：MissingSessionID 从
    ///      attempt=1/20 一路烧到 20/20、后段每次间隔 60 秒；`unknown field "thinking"`
    ///      重试 6 次、请求体一个字没变；reasoning_content 缺回传也是同样的错重发。
    ///      每次都是十几分钟 + 十几次请求费，最后还是同样的失败。
    ///
    /// 400 里真正值得「修完再发一次」的几种情形，本来就不走这条盲目重试路径，
    /// 各有专项处置，由 AgentLoop 的错误驱动分支接：
    ///   · 上下文超限       → ContextCompression（压缩后重发）
    ///   · 工具配对错       → ToolPairingErrors（先修配对，再重发）
    ///   · 不吃图像输入     → ImageInputErrors（剥掉图，再重发）
    /// 所以收紧到这里不会误伤它们。要加回 400，先看这三条是不是又长出了第四种。
    /// </summary>
    internal static bool IsRetryableStatus(int statusCode, IReadOnlyCollection<int>? retryableStatusCodes)
    {
        IReadOnlyCollection<int> codes = retryableStatusCodes ?? DefaultRetryableStatusCodes;
        if (codes is IReadOnlySet<int> set)
        {
            return set.Contains(statusCode);
        }

        foreach (var code in codes)
        {
            if (code == statusCode)
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Exponential backoff with jitter, honoring Retry-After.
    /// Attempt 1: 500ms + jitter(0-250ms) = 500-750ms
    /// Attempt 2: 1000ms + jitter = 1000-1250ms
    /// Attempt 3: 2000ms + jitter = 2000-2250ms
    /// ...capped at <paramref name="maxBackoffMs"/> (default MaxBackoffMs = 15s).
    /// If Retry-After is provided, it takes precedence (capped at MaxRetryAfterMs,
    /// then again at <paramref name="maxBackoffMs"/>).
    /// Attempts beyond SlowRetryThreshold retry at a fixed 1-minute interval.
    /// </summary>
    /// <remarks>
    /// S-269: the ceiling is a parameter because the 15 s default is tuned for the
    /// main provider turn (10 attempts, so clamping a 29 s Retry-After to 15 s still
    /// gets several shots). The summarizer only gets 3 attempts — clamping there
    /// means every retry lands inside the same admission window and the whole pass
    /// degrades to a mechanical fold. Pass a larger ceiling when the caller has few
    /// attempts to spend.
    /// </remarks>
    internal static int ComputeDelayMs(int attempt, TimeSpan? retryAfter, int maxBackoffMs = MaxBackoffMs)
    {
        // Honor Retry-After header if present
        if (retryAfter is { } ra)
        {
            var raMs = (int)Math.Clamp(ra.TotalMilliseconds, 0, MaxRetryAfterMs);
            if (raMs > 0) return Math.Min(raMs, maxBackoffMs);
        }

        // Beyond SlowRetryThreshold the provider is rate-limiting on its own
        // schedule (e.g. per-minute quota) — retry at a fixed 1-minute interval.
        if (attempt > SlowRetryThreshold)
        {
            return SlowRetryDelayMs;
        }

        // Exponential backoff: 500ms * 2^(attempt-1)
        var exponentialMs = BaseDelayMs * (1 << Math.Min(attempt - 1, 20));
        var cappedMs = Math.Min(exponentialMs, MaxBackoffMs);

        // Add jitter to avoid thundering-herd cascading 429s
        var jitter = JitterRng.Next(0, JitterMs);
        return cappedMs + jitter;
    }
}
