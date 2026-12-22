using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.ProviderHeaderRegressionTests;

/// <summary>
/// S-237（2026-10-27）：400 退出盲目重试。
///
/// 之前的判据是 "400 / 429 / 5xx 都可重试"，理由是「有服务商把过载报成 400」。
/// 现在两件事把它否掉了：
///   1. 渠道限流一律回 429（商汤 token plan 实测 13 次限流全是 429，一次 400 都没有）；
///   2. 日志里 74 条 400 全是真错误，重试只是把同一个错误重发十几遍、烧掉十几分钟。
///
/// 400 里真正值得「修完再发一次」的三类（上下文超限 / 工具配对错 / 不吃图像输入）
/// 走 AgentLoop 的错误驱动分支，不经过这里 —— 所以下面同时断言「别再退回去」。
///
/// T-674（2026-12-18）：状态码清单改为可通过 provider payload 的
/// <c>requestRetryableStatusCodes</c> 配置；默认仍是 429 与 500..599（含端点）。
/// 合法元素是 100..599 的整数并去重；缺字段 / 非数组 / 非空但全无效 → 回落默认；
/// 500..599 固定始终重试（用户不可关闭）；空数组 = 仅保留 500..599。
/// </summary>
internal static class RetryStatusChecks
{
    public static void Run()
    {
        AssertSingleArgDefaultSurface();
        AssertDefaultListFromPayload();
        AssertMissingOrNonArrayFallsBackToDefault();
        AssertAllInvalidNonEmptyFallsBackToDefault();
        AssertCustomListRemoves429();
        AssertCustomListCanAdd408();
        AssertEmptyListKeepsFixed5xx();
        AssertMixedInvalidAndValidKeepsValidOnly();
        AssertValidRangeAndDedup();

        Console.WriteLine("Retry status checks passed (S-237, T-674).");
    }

    /// <summary>Single-argument overload keeps meaning "default list" for existing callers.</summary>
    private static void AssertSingleArgDefaultSurface()
    {
        // 收紧面：400 一律不重试。
        Assert(!ProviderRetryPolicy.IsRetryableStatus(400), "HTTP 400 is no longer retryable (S-237)");

        // 保留面：限流与上游故障照旧重试。
        Assert(ProviderRetryPolicy.IsRetryableStatus(429), "HTTP 429 rate limit stays retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(500), "HTTP 500 stays retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(502), "HTTP 502 stays retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(503), "HTTP 503 stays retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(504), "HTTP 504 stays retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(599), "HTTP 599 (end of 5xx range) stays retryable");

        // 其余 4xx 也是真错误 —— 请求体一个字没变，重发只是再拿一次同样的拒绝。
        Assert(!ProviderRetryPolicy.IsRetryableStatus(408), "HTTP 408 is not retryable by default (T-674)");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(401), "HTTP 401 (bad key) is not retryable");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(403), "HTTP 403 is not retryable");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(404), "HTTP 404 (unknown model) is not retryable");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(422), "HTTP 422 is not retryable");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(499), "HTTP 499 is outside the default list");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(600), "HTTP 600 is outside the default list");
    }

    private static void AssertDefaultListFromPayload()
    {
        // Missing field → default list: 429 + 500..599 inclusive (101 codes).
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(Payload());
        Assert(codes.Count == 101,
            $"default requestRetryableStatusCodes list has 101 codes (429 + 500..599), actual={codes.Count}");
        Assert(codes.Contains(429), "default list contains 429");
        for (var code = 500; code <= 599; code++)
        {
            Assert(codes.Contains(code), $"default list contains HTTP {code}");
        }
        Assert(!codes.Contains(408), "default list excludes 408");
        Assert(!codes.Contains(499), "default list excludes 499");
        Assert(!codes.Contains(600), "default list excludes 600");

        // No payload at all → default.
        var noProvider = ProviderRetryPolicy.ResolveRetryableStatusCodes(null);
        Assert(noProvider.Contains(429) && noProvider.Contains(500) && noProvider.Contains(599),
            "missing provider payload falls back to the default list");
        Assert(!noProvider.Contains(408) && !noProvider.Contains(400),
            "missing provider payload keeps 408/400 non-retryable");

        // Null list parameter → default.
        Assert(ProviderRetryPolicy.IsRetryableStatus(429, null), "null list falls back to default (429 retryable)");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(408, null), "null list falls back to default (408 not retryable)");
    }

    private static void AssertMissingOrNonArrayFallsBackToDefault()
    {
        var payloads = new[]
        {
            Payload(),
            ProviderWithRawJson("""{"requestRetryableStatusCodes":429}"""),
            ProviderWithRawJson("""{"requestRetryableStatusCodes":"429,500"}"""),
            ProviderWithRawJson("""{"requestRetryableStatusCodes":{"429":true}}"""),
            ProviderWithRawJson("""{"requestRetryableStatusCodes":null}""")
        };

        foreach (var payload in payloads)
        {
            var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(payload);
            Assert(codes.Contains(429) && codes.Contains(500) && codes.Contains(503) && codes.Contains(599),
                "missing or non-array requestRetryableStatusCodes falls back to default");
            Assert(!codes.Contains(408) && !codes.Contains(400),
                "missing or non-array requestRetryableStatusCodes keeps 408/400 non-retryable");
        }
    }

    private static void AssertAllInvalidNonEmptyFallsBackToDefault()
    {
        var payload = ProviderWithRawJson(
            """{"requestRetryableStatusCodes":[99,600,0,-1,"429",429.5,null,true]}""");
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(payload);

        Assert(codes.Contains(429) && codes.Contains(500) && codes.Contains(503) && codes.Contains(599),
            "non-empty list with no valid element falls back to default");
        Assert(!codes.Contains(408) && !codes.Contains(400),
            "non-empty all-invalid list keeps 408/400 non-retryable");
    }

    private static void AssertCustomListRemoves429()
    {
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(Payload(
            Enumerable.Range(500, 100).ToArray()));

        Assert(!codes.Contains(429), "custom list without 429 makes 429 non-retryable");
        Assert(codes.Contains(500), "custom list without 429 still retries 500");
        Assert(codes.Contains(599), "custom list without 429 still retries 599");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(429, codes), "429 is rejected by the custom list");
        Assert(ProviderRetryPolicy.IsRetryableStatus(500, codes), "500 is accepted by the custom list");
    }

    private static void AssertCustomListCanAdd408()
    {
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(Payload(new[] { 408, 429, 500, 503 }));

        Assert(ProviderRetryPolicy.IsRetryableStatus(408, codes), "custom list can make 408 retryable");
        Assert(ProviderRetryPolicy.IsRetryableStatus(429, codes), "custom list keeps 429 when included");
        Assert(ProviderRetryPolicy.IsRetryableStatus(502, codes), "fixed 500..599 stay included even if omitted from config");
        Assert(ProviderRetryPolicy.IsRetryableStatus(599, codes), "fixed 599 stays included even if omitted from config");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(404, codes), "custom list still excludes 404");
        Assert(!ProviderRetryPolicy.IsRetryableStatus(400, codes), "custom list still excludes 400");
    }

    private static void AssertEmptyListKeepsFixed5xx()
    {
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(Payload(Array.Empty<int>()));

        Assert(codes.Count == 100, $"empty extra list resolves to the fixed 500..599 list, actual={codes.Count}");
        for (var status = 500; status <= 599; status++)
        {
            Assert(codes.Contains(status), $"empty extra list keeps fixed HTTP {status} retry");
        }
        foreach (var status in new[] { 408, 429, 400 })
        {
            Assert(!ProviderRetryPolicy.IsRetryableStatus(status, codes),
                $"empty extra list keeps optional HTTP {status} non-retryable");
        }

        // Only the optional HTTP status codes are cleared; transport retries are unaffected.
        Assert(ProviderRetryPolicy.IsRetryableTransportError(new HttpRequestException("reset")),
            "empty extra list does not disable transport retries");
    }

    private static void AssertMixedInvalidAndValidKeepsValidOnly()
    {
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(
            ProviderWithRawJson("""{"requestRetryableStatusCodes":[99,408,"429",503,600,429.5,null]}"""));

        Assert(codes.Count == 101, $"mixed list keeps valid extras plus fixed 500..599, actual={codes.Count}");
        Assert(codes.Contains(408) && codes.Contains(503), "mixed list keeps valid 408 and 503");
        Assert(codes.Contains(500) && codes.Contains(599), "mixed list keeps fixed 500..599");
        Assert(!codes.Contains(429), "invalid string entry does not add 429; no default fallback when valid entries exist");
        Assert(!codes.Contains(99) && !codes.Contains(600), "out-of-range entries are filtered out");
    }

    private static void AssertValidRangeAndDedup()
    {
        var payload = ProviderWithRawJson("""{"requestRetryableStatusCodes":[100,599,100,429,429]}""");
        var codes = ProviderRetryPolicy.ResolveRetryableStatusCodes(payload);

        Assert(codes.Count == 102, $"duplicate extras collapse and fixed 500..599 is merged, actual={codes.Count}");
        Assert(codes.Contains(100) && codes.Contains(429) && codes.Contains(599),
            "range boundaries 100 and 599 are valid");
        Assert(codes.Contains(500), "fixed 500..599 is merged even when custom extras omit it");
        Assert(!codes.Contains(400), "400 stays excluded from custom extras");
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    private static JsonElement Payload() =>
        JsonSerializer.SerializeToElement(new Dictionary<string, object?>());

    private static JsonElement Payload(object? statusCodes) =>
        JsonSerializer.SerializeToElement(new Dictionary<string, object?>
        {
            ["requestRetryableStatusCodes"] = statusCodes
        });

    private static JsonElement ProviderWithRawJson(string json)
    {
        using var document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"Assertion failed: {message}");
        }
    }
}
