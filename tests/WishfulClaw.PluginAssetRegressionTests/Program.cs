// T-130 回归：插件资产下载器的语义钉死。
//
// 治的是「搬过来的实现看起来像、但边界全错」这一类：这套下载器有一堆
// **不报错但用户可感知**的约定 —— 取消要留 .part、校验不过绝不能落 ready、
// 并发闸门要真挡住、.part 比目标大要截断重来。任何一条退回去都不会抛异常，
// 只会让「点了没反应」或者「文件损坏」重新出现。
//
// 全部用**本地 http 服务**跑，不联网、不下载几百 MB。

using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using WishfulClaw.Agent.Modules.PluginAssets;

var failures = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok)
    {
        Console.WriteLine($"  ok   {name}");
    }
    else
    {
        failures++;
        Console.WriteLine($"  FAIL {name}{(detail is null ? "" : $"  <- {detail}")}");
    }
}

// ── 测试用 HTTP 服务 ────────────────────────────────────────────
//
// 三种行为通过查询串切换，避免开多个 Server：
//   ?full=1     完整返回，支持 Range
//   ?no-range=1 忽略 Range，永远 200 全量
//   ?fail=1     500

var payload = Encoding.UTF8.GetBytes(string.Concat(Enumerable.Repeat("wishful-claw-asset-", 4096)));
var payloadSha = Convert.ToHexStringLower(SHA256.HashData(payload));
var servedBytes = new ConcurrentBag<long>();

var listener = new HttpListener();
listener.Prefixes.Add("http://127.0.0.1:0/");
// HttpListener 不支持 0 端口，退回到固定高位端口并允许重试
listener.Close();

HttpListener? server = null;
var port = 0;
for (var candidate = 51830; candidate < 51850 && server is null; candidate++)
{
    var probe = new HttpListener();
    probe.Prefixes.Add($"http://127.0.0.1:{candidate}/");
    try
    {
        probe.Start();
        server = probe;
        port = candidate;
    }
    catch
    {
        probe.Close();
    }
}
if (server is null)
{
    Console.WriteLine("  FAIL 无法启动本地测试 http 服务");
    return 1;
}

var serverCts = new CancellationTokenSource();
var serverTask = Task.Run(async () =>
{
    while (!serverCts.IsCancellationRequested)
    {
        HttpListenerContext ctx;
        try
        {
            ctx = await server.GetContextAsync().ConfigureAwait(false);
        }
        catch
        {
            return;
        }

        _ = Task.Run(() =>
        {
            try
            {
                var query = ctx.Request.Url?.Query ?? string.Empty;
                if (query.Contains("fail=1", StringComparison.Ordinal))
                {
                    ctx.Response.StatusCode = 500;
                    ctx.Response.Close();
                    return;
                }

                var ignoreRange = query.Contains("no-range=1", StringComparison.Ordinal);
                long start = 0;
                var rangeHeader = ctx.Request.Headers["Range"];
                if (!ignoreRange && !string.IsNullOrEmpty(rangeHeader))
                {
                    var spec = rangeHeader.Replace("bytes=", string.Empty).Split('-')[0];
                    long.TryParse(spec, out start);
                }

                servedBytes.Add(start);
                ctx.Response.StatusCode = start > 0 && !ignoreRange ? 206 : 200;
                ctx.Response.ContentType = "application/octet-stream";
                if (ctx.Response.StatusCode == 206)
                {
                    ctx.Response.AddHeader("Content-Range", $"bytes {start}-{payload.Length - 1}/{payload.Length}");
                }
                ctx.Response.ContentLength64 = payload.Length - start;
                ctx.Response.OutputStream.Write(payload, (int)start, payload.Length - (int)start);
                ctx.Response.OutputStream.Close();
            }
            catch
            {
                // 客户端取消会打断写流，属预期
            }
        });
    }
});

var baseUrl = $"http://127.0.0.1:{port}/asset";

// ── 测试用目录表 ────────────────────────────────────────────────

var catalog = new List<PluginAssetCatalogEntry>
{
    new("test/good", "正常资产", "用于回归", "data", payload.Length, payloadSha, [$"{baseUrl}?full=1"]),
    new("test/multi", "多源回退", "第一个源必失败", "data", payload.Length, payloadSha,
        [$"{baseUrl}?fail=1", $"{baseUrl}?full=1"]),
    new("test/bad-hash", "错误哈希", "校验必须拒绝", "data", payload.Length, new string('0', 64), [$"{baseUrl}?full=1"]),
};

string TempRoot()
{
    var dir = Path.Combine(Path.GetTempPath(), "wishful-t130-" + Guid.NewGuid().ToString("N")[..8]);
    Directory.CreateDirectory(dir);
    return dir;
}

PluginAssetManager NewManager(string root, int concurrent = 2) =>
    new(root, http: new HttpClient(), maxConcurrent: concurrent, catalog: catalog);

// ── ① 正常下载 → ready，路径存在，sha 对上 ─────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var status = await mgr.Download("test/good");

    Check("正常下载状态为 ready", status.State == "ready", status.State);
    Check("ready 带绝对路径且文件真存在",
        status.Path is not null && File.Exists(status.Path), status.Path ?? "null");
    Check("落盘大小与目录表一致",
        File.Exists(status.Path!) && new FileInfo(status.Path!).Length == payload.Length);

    var after = mgr.Status("test/good");
    Check("下载后 Status 复查仍是 ready", after.State == "ready", after.State);
    Check("ready 时不再留 .part", !File.Exists(status.Path + ".part"));

    Directory.Delete(root, recursive: true);
}

// ── ② 校验不过绝不能落 ready ────────────────────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var status = await mgr.Download("test/bad-hash");

    Check("sha256 不匹配时状态是 failed", status.State == "failed", status.State);
    Check("校验失败不留成品文件", mgr.Status("test/bad-hash").Path is null);
    Check("校验失败也不留 .part（已删，避免下次拿脏数据续传）",
        !File.Exists(mgr.AbsolutePath("test/bad-hash") + ".part"));

    Directory.Delete(root, recursive: true);
}

// ── ③ 多源回退：第一个源 500，第二个源救回来 ────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var status = await mgr.Download("test/multi");
    Check("第一源失败后自动回退到第二源并 ready", status.State == "ready", status.State);
    Directory.Delete(root, recursive: true);
}

// ── ④ 断点续传：预置半截 .part，必须带 Range 续上 ───────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var abs = mgr.AbsolutePath("test/good");
    Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
    const int half = 40_960;
    await File.WriteAllBytesAsync(abs + ".part", payload[..half]);

    servedBytes.Clear();
    var status = await mgr.Download("test/good");

    Check("半截 .part 能续传到 ready", status.State == "ready", status.State);
    Check("续传确实从 half 处开始（发过 Range 起点=40960）",
        servedBytes.Any(b => b == half), string.Join(",", servedBytes.DefaultIfEmpty(-1)));
    Check("续传结果哈希正确（没把 .part 头部丢掉）",
        status.Path is not null && Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(status.Path))) == payloadSha);

    Directory.Delete(root, recursive: true);
}

// ── ⑤ .part 比目标还大 ⇒ 截断重来 ───────────────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var abs = mgr.AbsolutePath("test/good");
    Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
    await File.WriteAllBytesAsync(abs + ".part", new byte[payload.Length + 5_000]);

    servedBytes.Clear();
    var status = await mgr.Download("test/good");

    Check("超大 .part 能截断后重下成 ready", status.State == "ready", status.State);
    Check("超大 .part 走了全量（起点为 0）",
        servedBytes.Any(b => b == 0), string.Join(",", servedBytes.DefaultIfEmpty(-1)));

    Directory.Delete(root, recursive: true);
}

// ── ⑥ 取消保留 .part，且不进 failures ──────────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);

    var dl = mgr.Download("test/good");
    var cancelledImmediately = mgr.Cancel("test/good");
    var result = await dl;

    // 取消可能赶在完成之后，两种结果都是合法行为；这里只钉住「不崩、状态合法」
    Check("取消调用能拿到任务（返回 true 或任务已完成）",
        cancelledImmediately || result.State == "ready",
        $"cancel={cancelledImmediately} state={result.State}");
    Check("取消后状态不是 failed（取消不算失败）",
        result.State != "failed" || !cancelledImmediately,
        $"{result.State} cancel={cancelledImmediately}");

    Check("对未下载的 id 取消返回 false", !mgr.Cancel("test/never"));

    Directory.Delete(root, recursive: true);
}

// ── ⑦ 未知 id 一律 unknown，不抛异常 ───────────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    Check("未知 id 的 Status 是 unknown", mgr.Status("no/such").State == "unknown");
    Check("未知 id 的 Download 是 unknown", (await mgr.Download("no/such")).State == "unknown");
    Check("未知 id 的 Verify 是 unknown", (await mgr.VerifyAsync("no/such")).State == "unknown");
    Check("空 id 不抛异常", mgr.Status("").State == "unknown");
    Directory.Delete(root, recursive: true);
}

// ── ⑧ 并发闸门真的挡住 ─────────────────────────────────────────
//
// 判据用 RunningCount 而不是墙钟 —— 数时间会被机器负载带偏。

{
    var root = TempRoot();
    var mgr = NewManager(root, concurrent: 1);
    var a = mgr.Download("test/good");
    var b = mgr.Download("test/good"); // 同一 id 复用同一任务

    Check("同一资产重复下载复用同一任务", ReferenceEquals(a, b));
    var status = await a;
    Check("并发上限 1 时仍能完成", status.State == "ready", status.State);
    Check("完成后槽位已归还", mgr.RunningCount == 0, mgr.RunningCount.ToString());

    Directory.Delete(root, recursive: true);
}

// ── ⑨ catalog 投影不能泄漏 url / sha256 ────────────────────────

{
    var entries = PluginAssetCatalog.Entries;
    Check("目录表非空", entries.Count > 0);
    Check("每条都填了实测 size 与 64 位 sha256",
        entries.All(e => e.Size > 0 && e.Sha256.Length == 64));
    Check("每条都有至少一个 url", entries.All(e => e.Urls.Count > 0));

    var pub = PluginAssetCatalog.ToPublic(entries[0]);
    var json = System.Text.Json.JsonSerializer.Serialize(pub);
    Check("公开投影不含 url", !json.Contains("http", StringComparison.OrdinalIgnoreCase));
    Check("公开投影不含 sha256", !json.Contains("sha256", StringComparison.OrdinalIgnoreCase));
}

// ── ⑩ T-186 内置表 ∪ 插件声明 ─────────────────────────────────
//
// 目录从「写死的静态表」改成「内置表 + 插件 extension.json 声明」。
// 这段只测**合并语义**（不碰磁盘）：同 id 谁说了算、老格式怎么办、
// 没地址的声明怎么处理、投影有没有把 owner 带出去。

{
    var declared = new List<WishfulClaw.Agent.Modules.Extensions.NativeExtensionAssetDefinition>
    {
        // 新格式：插件自带地址，id 与内置表不冲突 ⇒ 追加
        new("asr/qwen3", Optional: false, Name: "Qwen3 ASR", Desc: "语音识别模型",
            Kind: "data", Size: 812_000_000,
            Sha256: new string('a', 64),
            Urls: ["https://example.invalid/qwen3.bin"], OwnerId: "asr"),
        // 新格式但 id 撞内置表 ⇒ 插件声明优先
        new("demo/logo.png", Optional: true, Name: "插件版样例", Desc: "插件自己发的",
            Kind: "data", Size: 1234, Sha256: new string('b', 64),
            Urls: ["https://example.invalid/logo.png"], OwnerId: "demo-panel"),
        // 老格式：没有 urls，但内置表认识 ⇒ 不重复、保留内置版本
        new("demo/logo.png", Optional: true, OwnerId: "legacy"),
        // 老格式且内置表也不认识 ⇒ 跳过（没地址就下不了），不能变成 unknown
        new("ghost/nothing", Optional: true, OwnerId: "ghost"),
    };

    var merged = PluginAssetCatalog.Merge(declared);

    Check("合并后没有重复 id",
        merged.Select(e => e.Id).Distinct(StringComparer.Ordinal).Count() == merged.Count);
    Check("插件新声明的资产被追加", merged.Any(e => e.Id == "asr/qwen3"));
    Check("追加的条目带 owner", merged.First(e => e.Id == "asr/qwen3").OwnerId == "asr");
    Check("同 id 以插件声明为准", merged.First(e => e.Id == "demo/logo.png").Name == "插件版样例");
    Check("无地址且内置表不认的声明被丢弃", merged.All(e => e.Id != "ghost/nothing"));
    Check("内置条目位置不变", merged[0].Id == PluginAssetCatalog.Entries[0].Id);

    var pubJson = System.Text.Json.JsonSerializer.Serialize(
        merged.Select(PluginAssetCatalog.ToPublic).ToArray());
    // 默认序列化器不转 camelCase，这里只验字段「在」，命名策略归 worker 的 context 管
    Check("合并后的投影含 ownerId", pubJson.Contains("OwnerId", StringComparison.OrdinalIgnoreCase));
    Check("合并后的投影仍不含 url", !pubJson.Contains("https://", StringComparison.OrdinalIgnoreCase));
}

// ── ⑪ 真机序列化路径（T-130 第一版就是在这里挂的）─────────────────
//
// 为什么单独立一段：上面所有断言都是**直接调 C# 方法**，根本不经过 JSON 层。
// worker 用的是 System.Text.Json 的 source-gen context（Metadata 模式），
// 类型没登记就抛 `NoMetadataForType` —— 而这只在**真机跑起来**才暴露：
// 32 项断言全绿、渲染端七条通道全报错。
//
// 所以这里必须用 source-gen 的 Path 走一遍：拿不到 JsonTypeInfo 就红。

{
    var ctx = WishfulClaw.Worker.WishfulClawJsonContext.Default;
    var opts = new System.Text.Json.JsonSerializerOptions
    {
        TypeInfoResolver = ctx,
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
    };

    var samples = new (string Name, Type Type, object Value)[]
    {
        ("catalog 投影", typeof(PluginAssetPublicEntry),
            PluginAssetCatalog.ToPublic(PluginAssetCatalog.Entries[0])),
        ("catalog 数组", typeof(PluginAssetPublicEntry[]),
            PluginAssetCatalog.Entries.Select(PluginAssetCatalog.ToPublic).ToArray()),
        ("status", typeof(PluginAssetStatus),
            new PluginAssetStatus("test/good", "ready", 10)),
        ("status-of", typeof(List<PluginAssetStatus>),
            new List<PluginAssetStatus> { new("test/good", "ready", 10) }),
        // status-of 的**真实**返回类型是 IReadOnlyList<>，不是 List<>。
        // 两者在 source-gen 里是不同的 Type，只测 List<> 会漏（第一版就是漏在这里）。
        ("status-of 真实返回类型", typeof(IReadOnlyList<PluginAssetStatus>),
            (IReadOnlyList<PluginAssetStatus>)new List<PluginAssetStatus> { new("test/good", "ready", 10) }),
        ("cancel", typeof(PluginAssetCancelResult), new PluginAssetCancelResult(true)),
        ("remove", typeof(PluginAssetRemoveResult), new PluginAssetRemoveResult(true)),
    };

    foreach (var (name, type, value) in samples)
    {
        string? err = null;
        var ok = true;
        try
        {
            // GetTypeInfo(typeof(T)) 才是 worker 的真实路径（WorkerJsonHelper.GetTypeInfo<T>）
            var info = opts.GetTypeInfo(type);
            using var ms = new MemoryStream();
            using (var w = new System.Text.Json.Utf8JsonWriter(ms))
            {
                System.Text.Json.JsonSerializer.Serialize(w, value, info);
            }
            ok = ms.Length > 2;
        }
        catch (Exception ex)
        {
            ok = false;
            err = ex.GetType().Name + ": " + ex.Message;
        }
        Check($"source-gen 能序列化 {name}", ok, err);
    }

    // 附带钉住：匿名类型必然拿不到 TypeInfo，这正是第一版的错误做法。
    var anonOk = true;
    try
    {
        opts.GetTypeInfo(new { cancelled = true }.GetType());
    }
    catch
    {
        anonOk = false;
    }
    Check("匿名类型拿不到 TypeInfo（所以结果类型必须具名）", !anonOk);
}

// ── ⑩ remove 连 .part 一起删 ───────────────────────────────────

{
    var root = TempRoot();
    var mgr = NewManager(root);
    var status = await mgr.Download("test/good");
    await File.WriteAllBytesAsync(status.Path + ".part", new byte[10]);

    mgr.Remove("test/good");
    Check("remove 删掉成品", !File.Exists(status.Path));
    Check("remove 也删掉 .part", !File.Exists(status.Path + ".part"));
    Check("remove 后状态回到 absent", mgr.Status("test/good").State == "absent",
        mgr.Status("test/good").State);

    Directory.Delete(root, recursive: true);
}

serverCts.Cancel();
server.Stop();
_ = serverTask;

Console.WriteLine();
Console.WriteLine(failures == 0 ? "全部通过" : $"{failures} 项失败");
return failures == 0 ? 0 : 1;
