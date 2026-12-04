using System.Text.Json;
using WishfulClaw.Agent;

namespace WishfulClaw.ImageVisionMemoryAotRegressionTests;

/// <summary>
/// ImageVisionMemory 的落盘/读取必须在**禁反射**的环境里也能跑 —— 那才是用户机器上的环境。
///
/// 背景（2026-12-02）：这份记忆原来用 `JsonSerializer.Deserialize&lt;Dictionary&lt;string, DateTimeOffset&gt;&gt;(raw)`
/// 与 `JsonSerializer.Serialize(obj, new JsonSerializerOptions{...})`，两条都是反射路径。
/// worker 的 csproj 里写着 `JsonSerializerIsReflectionEnabledByDefault=false`（会落进
/// `wishful-work-worker.runtimeconfig.json`，进程级生效），于是**发布出去的那个进程**里这两条必抛
/// `InvalidOperationException: Reflection-based serialization has been disabled`。
/// 而原来的回归测试跑在没这个开关的测试进程里，一路绿 —— 这类「测试环境比生产环境宽松」的坑，
/// 靠加断言是防不住的，只能让测试进程**和 worker 用同一套开关**。
///
/// 所以本项目的第一条断言就是「这个进程确实禁了反射」，否则下面的绿全是假绿。
/// </summary>
internal static class Program
{
    private static int _passed;
    private static int _failed;

    public static int Main()
    {
        var tempDataDir = Path.Combine(Path.GetTempPath(), "wc-image-vision-aot-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDataDir);
        Environment.SetEnvironmentVariable("WISHFULCLAW_DATA_DIR", tempDataDir);

        try
        {
            AssertReflectionReallyIsDisabled();
            AssertRememberingSurvivesWithoutReflection(tempDataDir);
            AssertPersistedFileRoundTripsThroughTheGeneratedContext(tempDataDir);
        }
        finally
        {
            try { Directory.Delete(tempDataDir, recursive: true); } catch (IOException) { /* 清理失败不影响判据 */ }
        }

        if (_failed > 0)
        {
            Console.Error.WriteLine($"ImageVisionMemory AOT checks failed: {_failed} failed, {_passed} passed.");
            return 1;
        }

        Console.WriteLine($"ImageVisionMemory AOT checks passed ({_passed} assertions).");
        return 0;
    }

    /// <summary>先证明「这个进程真的禁了反射」，否则后面三条断言证明不了任何事。</summary>
    private static void AssertReflectionReallyIsDisabled()
    {
        var threw = false;
        try
        {
            // 匿名类型没有源生成元数据，只能走反射 —— 这里成功就说明开关没生效。
            JsonSerializer.Serialize(new { probe = 1 });
        }
        catch (InvalidOperationException)
        {
            threw = true;
        }

        Check(threw, "the test process runs with reflection-based serialization disabled (same as the worker)");
    }

    /// <summary>记住一次必须不抛：写盘走源生成元数据。</summary>
    private static void AssertRememberingSurvivesWithoutReflection(string tempDataDir)
    {
        Exception? thrown = null;
        try
        {
            ImageVisionMemory.RememberUnsupported("openai", "gpt-4o");
        }
        catch (Exception ex)
        {
            thrown = ex;
        }

        Check(thrown is null, $"remembering a pair does not throw (got {thrown?.GetType().Name}: {thrown?.Message})");
        Check(ImageVisionMemory.IsKnownUnsupported("openai", "gpt-4o"), "the remembered pair is queryable right away");

        var file = Path.Combine(tempDataDir, "image-vision-unsupported.json");
        Check(File.Exists(file), "the memory file was written");
        var raw = File.Exists(file) ? File.ReadAllText(file) : string.Empty;
        Check(raw.Contains("openai:gpt-4o", StringComparison.Ordinal), "the file carries the provider:model key");
    }

    /// <summary>落盘内容必须能被源生成上下文原样读回（下次启动走的就是这条）。</summary>
    private static void AssertPersistedFileRoundTripsThroughTheGeneratedContext(string tempDataDir)
    {
        var file = Path.Combine(tempDataDir, "image-vision-unsupported.json");
        if (!File.Exists(file))
        {
            Check(false, "the persisted file is missing, so the round trip cannot be checked");
            return;
        }

        var raw = File.ReadAllText(file);
        Dictionary<string, DateTimeOffset>? parsed = null;
        Exception? thrown = null;
        try
        {
            // 这条属性是源生成器给的：删掉 JsonSerializable 特性会直接编译不过，
            // 所以它同时充当「元数据注册还在」的结构性护栏。
            parsed = JsonSerializer.Deserialize(raw, AgentRuntimeJsonContext.Default.DictionaryStringDateTimeOffset);
        }
        catch (Exception ex)
        {
            thrown = ex;
        }

        Check(thrown is null, $"the file deserializes through the generated context (got {thrown?.GetType().Name}: {thrown?.Message})");
        Check(parsed is { Count: 1 }, "exactly one entry came back");
        Check(
            parsed is not null && parsed.ContainsKey("openai:gpt-4o"),
            "the entry keeps its provider:model key");
        Check(
            parsed is not null && parsed["openai:gpt-4o"].Year > 2000,
            "the timestamp came back as a real date, not a default value");
    }

    private static void Check(bool condition, string label)
    {
        if (condition)
        {
            _passed++;
            return;
        }

        _failed++;
        Console.WriteLine($"FAIL {label}");
    }
}
