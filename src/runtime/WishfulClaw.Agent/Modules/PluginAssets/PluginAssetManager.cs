/*
 * 插件资产下载器（T-130）—— 从 Electron 主进程整块搬到 worker。
 *
 * 为什么搬到 worker 而不是写进 Rust 壳：
 *   `src/main/plugins/plugin-assets.ts`（436 行）本身就是**刻意不 import electron**
 *   的纯 Node 实现 —— 数据根由调用方传入、fetch 可注入。它是一台独立状态机：
 *   并发闸门 / 多源回退 / 断点续传 / sha256 校验 / 取消 / 进度节流。
 *   用 Rust 重写这 436 行要重新趟一遍字节流的边界，收益不划算；
 *   worker 侧已有一套 HTTP（`WorkerHttpClientFactory`）与回归测试基建。
 *
 * 语义逐条对齐 Electron 版（不是「大致照抄」）：
 *   - `status` **只查存在性与大小，不重算 sha256**（需求 §4.4：每次开面板全量校验
 *     用户看到的是几秒卡顿）
 *   - `download` 同一资产重复调用返回同一个进行中的任务，不重复占槽位
 *   - 取消不算失败：`.part` 留着，下次接着续
 *   - 校验不过**绝不落 ready**：宁可报损坏，也不能让投毒文件冒充就绪
 *   - `.part` 比目标还大 ⇒ 上次的表写错了或文件换版了，截断重来
 *   - 进度节流：≥200 ms 或 ≥5%（写状态类事件除外，那类强制推）
 *
 * 落盘位置是**主程序共享资产区** `{dataRoot}/plugin-assets`，不是插件目录。
 * 插件更新一版目录一换，几百 MB 就白下；两个插件要同一个模型时各存一份，磁盘翻倍；
 * 卸载插件时又不敢删（可能是别人还在用的）。按资产 id 存，这三个问题一起消失。
 */

using System.Buffers;
using System.Security.Cryptography;
using System.Text.Json;
using WishfulClaw.Contracts;

namespace WishfulClaw.Agent.Modules.PluginAssets;

/// <summary>内置资产目录的一条。**内置，不做远端热更** —— 路径过期了改表发版。</summary>
public sealed record PluginAssetCatalogEntry(
    string Id,
    string Name,
    string Desc,
    string Kind,
    long Size,
    string Sha256,
    IReadOnlyList<string> Urls);

/// <summary>
/// 内置资产表。与 `src/main/plugins/plugin-asset-catalog.ts` 逐字段一致。
///
/// ⚠️ 填表纪律：**size 与 sha256 必须实测**，不许先填估算值。
/// 假哈希比没有哈希更危险 —— 校验永远失败，用户看到的是「文件损坏」，实际是表的错。
/// </summary>
public static class PluginAssetCatalog
{
    public static IReadOnlyList<PluginAssetCatalogEntry> Entries { get; } =
    [
        new PluginAssetCatalogEntry(
            Id: "demo/logo.png",
            Name: "示例资产（基座验收）",
            Desc: "插件基座验收用的示例文件：点一次就能跑通下载、校验、就绪全程，随时可删。",
            Kind: "data",
            Size: 472158,
            Sha256: "e1c78216baed078fe5507bf3b350b93a0cb9546768c0da3405020752c05999cd",
            Urls: ["https://wishful-claw.work/logo.png"]),
        new PluginAssetCatalogEntry(
            Id: "codegraph/win-x64.zip",
            Name: "代码图谱",
            Desc: "代码图谱引擎与语言包（18 种语言），装完即可索引项目、做符号导航与影响分析。",
            Kind: "binary",
            Size: 10133006,
            Sha256: "90c4babfb020408fb5098f6a1b010c85c058ae19a034ea06542a8a791d510ff8",
            Urls: ["https://github.com/wishful-73/wishful-claw-codegraph/releases/download/codegraph-v1/codegraph-win-x64.zip"]),
    ];

    /// <summary>目录表 → 渲染端可见投影（**去掉 url / sha256**，插件看不见地址）。</summary>
    public static PluginAssetPublicEntry ToPublic(PluginAssetCatalogEntry entry) =>
        new(entry.Id, entry.Name, entry.Desc, entry.Kind, entry.Size);

    public static PluginAssetCatalogEntry? Find(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        if (key.Length == 0) return null;
        return Entries.FirstOrDefault(e => e.Id == key);
    }

    /// <summary>
    /// 资产 id → 落盘相对路径。按命名空间建目录：`asr/qwen3-asr` → `asr/qwen3-asr`。
    /// 空段丢弃，避免 `a//b` 这种 id 在 Windows 上造出意外层级。
    /// </summary>
    public static string ResolveRelativePath(string id) =>
        string.Join(Path.DirectorySeparatorChar,
            id.Split('/')
              .Select(s => s.Trim())
              .Where(s => s.Length > 0));
}

/// <summary>目录表对渲染端的投影。**不含 url 与 sha256** —— 插件不该看见真实地址。</summary>
public sealed record PluginAssetPublicEntry(
    string Id,
    string Name,
    string Desc,
    string Kind,
    long Size);

/// <summary>一个资产的状态（形状对齐 `shared/plugin-asset-types.ts`）。</summary>
public sealed record PluginAssetStatus(
    string Id,
    string State,
    long ReceivedBytes,
    string? Name = null,
    long? Size = null,
    string? Path = null,
    string? Error = null);

/// <summary>进度事件的载荷（形状对齐 `PluginAssetProgressEvent`）。</summary>
public sealed record PluginAssetProgressEvent(
    string Id,
    string State,
    long ReceivedBytes,
    long TotalBytes,
    double Percent,
    string? Error);

public sealed class PluginAssetManager
{
    /// <summary>单源内最多重试次数（指数退避）。</summary>
    private const int RetryPerSource = 3;
    /// <summary>并发上限缺省值（需求 §4.4）。</summary>
    private const int DefaultMaxConcurrent = 2;
    /// <summary>进度节流：≥200 ms 或 ≥5% 才推一次，避免刷爆 IPC。</summary>
    private const long ProgressMinIntervalMs = 200;
    private const double ProgressMinDelta = 0.05;

    private readonly string _rootDir;
    private readonly IReadOnlyList<PluginAssetCatalogEntry> _catalog;
    private readonly HttpClient _http;
    private readonly int _maxConcurrent;

    private readonly Dictionary<string, ActiveDownload> _active = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _failures = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> _lastProgressAt = new(StringComparer.Ordinal);
    private readonly Dictionary<string, double> _lastProgressPercent = new(StringComparer.Ordinal);
    private readonly Lock _gate = new();
    private int _running;
    private readonly Queue<TaskCompletionSource<bool>> _waiting = new();

    /// <summary>进度出口。壳侧接这里转发 IPC 事件。</summary>
    public Action<PluginAssetProgressEvent>? Emit { get; set; }

    private sealed record ActiveDownload(CancellationTokenSource Cts, Task<PluginAssetStatus> Promise);

    public PluginAssetManager(
        string rootDir,
        HttpClient? http = null,
        int maxConcurrent = DefaultMaxConcurrent,
        IReadOnlyList<PluginAssetCatalogEntry>? catalog = null)
    {
        _rootDir = rootDir;
        // 目录表可注入（回归测试用本地表，不联网）。
        // Electron 版也开了这个口子，否则整条下载链路根本没法离线测。
        _catalog = catalog ?? PluginAssetCatalog.Entries;
        _http = http ?? new HttpClient();
        _maxConcurrent = Math.Max(1, maxConcurrent);
    }

    /// <summary>绝对落盘路径（不论是否就绪）。</summary>
    public string AbsolutePath(string id) => Path.Combine(_rootDir, PluginAssetCatalog.ResolveRelativePath(id));

    private string PartPath(string id) => $"{AbsolutePath(id)}.part";

    /// <summary>
    /// 查目录表。**只认注入的那份** —— 回退到内置表会让测试用的 id
    /// 查不到、一律返回 unknown，而现场表现就是「什么都不下载」。
    /// </summary>
    private PluginAssetCatalogEntry? EntryOf(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        if (key.Length == 0) return null;
        return _catalog.FirstOrDefault(e => e.Id == key);
    }

    /// <summary>正在占着下载槽位的资产数（≤ maxConcurrent）。</summary>
    public int RunningCount
    {
        get { lock (_gate) return _running; }
    }

    private void EmitProgress(string id, string state, long received, long total, string? error = null, bool force = false)
    {
        var percent = total > 0 ? Math.Min(1d, (double)received / total) : 0d;
        var now = Environment.TickCount64;

        bool due;
        lock (_gate)
        {
            var lastAt = _lastProgressAt.TryGetValue(id, out var a) ? a : 0;
            var lastPercent = _lastProgressPercent.TryGetValue(id, out var p) ? p : 0d;
            due = force
                  || now - lastAt >= ProgressMinIntervalMs
                  || Math.Abs(percent - lastPercent) >= ProgressMinDelta
                  || state != "downloading";
            if (due)
            {
                _lastProgressAt[id] = now;
                _lastProgressPercent[id] = percent;
            }
        }
        if (!due) return;

        try
        {
            Emit?.Invoke(new PluginAssetProgressEvent(id, state, received, total, percent, error));
        }
        catch
        {
            // 广播失败不能影响下载本身
        }
    }

    /// <summary>
    /// 轻量状态：**只查存在性与大小，不重算 sha256**。
    /// 每次开面板都全量校验，用户看到的是几秒卡顿（需求 §4.4）。
    /// </summary>
    public PluginAssetStatus Status(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        var entry = EntryOf(key);
        if (entry is null) return new PluginAssetStatus(key, "unknown", 0);

        bool active;
        string? failure;
        lock (_gate)
        {
            active = _active.ContainsKey(key);
            _failures.TryGetValue(key, out failure);
        }

        if (active)
        {
            var received = SizeOf(PartPath(key)) ?? 0;
            return new PluginAssetStatus(key, "downloading", received, entry.Name, entry.Size);
        }

        var full = SizeOf(AbsolutePath(key));
        if (full is not null && full == entry.Size)
        {
            return new PluginAssetStatus(key, "ready", full.Value, entry.Name, entry.Size, AbsolutePath(key));
        }

        var partial = SizeOf(PartPath(key)) ?? 0;
        if (failure is not null)
        {
            return new PluginAssetStatus(key, "failed", partial, entry.Name, entry.Size, Error: failure);
        }

        return new PluginAssetStatus(key, "absent", partial, entry.Name, entry.Size);
    }

    /// <summary>一批资产的状态（未知 id 也如实返回 unknown）。</summary>
    public IReadOnlyList<PluginAssetStatus> StatusOf(IEnumerable<string>? ids) =>
        (ids ?? []).Select(Status).ToArray();

    /// <summary>就绪则返回绝对路径，否则 null。插件只该用这个拿路径。</summary>
    public string? PathOf(string? id)
    {
        var status = Status(id);
        return status.State == "ready" ? status.Path : null;
    }

    /// <summary>开始下载；同一资产重复调用返回同一任务。</summary>
    public Task<PluginAssetStatus> Download(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        var entry = EntryOf(key);
        if (entry is null)
        {
            return Task.FromResult(new PluginAssetStatus(key, "unknown", 0));
        }

        lock (_gate)
        {
            if (_active.TryGetValue(key, out var existing)) return existing.Promise;

            var cts = new CancellationTokenSource();
            var promise = DownloadCoreAsync(key, entry, cts);
            _active[key] = new ActiveDownload(cts, promise);
            return promise;
        }
    }

    /// <summary>
    /// 下载主链：排队 → 拉流 → 校验 → 落盘，**任何异常都收敛成 failed 状态**。
    ///
    /// 取消是特例：`.part` 要留着给下次续传，所以回 `absent` 而不是 `failed`，
    /// 且不能进 `_failures`（进了的话下次打开面板会显示上次的「取消」为错误）。
    /// </summary>
    private async Task<PluginAssetStatus> DownloadCoreAsync(
        string key,
        PluginAssetCatalogEntry entry,
        CancellationTokenSource cts)
    {
        try
        {
            return await RunQueuedAsync(key, entry, cts).ConfigureAwait(false);
        }
        catch (AssetCancelledException)
        {
            lock (_gate) _failures.Remove(key);
            return new PluginAssetStatus(key, "absent", 0);
        }
        catch (Exception ex)
        {
            var message = ex.Message;
            lock (_gate) _failures[key] = message;
            EmitProgress(key, "failed", 0, entry.Size, message, force: true);
            return new PluginAssetStatus(key, "failed", 0, entry.Name, entry.Size, Error: message);
        }
        finally
        {
            lock (_gate)
            {
                _active.Remove(key);
                _lastProgressAt.Remove(key);
                _lastProgressPercent.Remove(key);
            }
        }
    }

    /// <summary>取消下载 —— 保留 `.part`，下次接着来。返回是否真的取消到了一个进行中的任务。</summary>
    public bool Cancel(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        ActiveDownload? active;
        lock (_gate) _active.TryGetValue(key, out active);
        if (active is null) return false;
        try { active.Cts.Cancel(); } catch { /* 已释放 */ }
        return true;
    }

    /// <summary>显式全量校验（下载完成时自动跑；这里是给「我怀疑文件坏了」用的）。</summary>
    public async Task<PluginAssetStatus> VerifyAsync(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        var entry = EntryOf(key);
        if (entry is null) return new PluginAssetStatus(key, "unknown", 0);

        var abs = AbsolutePath(key);
        var size = SizeOf(abs);
        if (size is null)
        {
            return new PluginAssetStatus(key, "absent", 0, entry.Name, entry.Size);
        }

        EmitProgress(key, "verifying", size.Value, entry.Size, force: true);
        var digest = await HashFileAsync(abs).ConfigureAwait(false);
        if (size.Value != entry.Size || !string.Equals(digest, entry.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            var error = size.Value != entry.Size
                ? $"size mismatch: got {size.Value}, expected {entry.Size}"
                : "sha256 mismatch";
            lock (_gate) _failures[key] = error;
            TryDelete(abs);
            EmitProgress(key, "failed", 0, entry.Size, error, force: true);
            return new PluginAssetStatus(key, "failed", 0, entry.Name, entry.Size, Error: error);
        }

        lock (_gate) _failures.Remove(key);
        EmitProgress(key, "ready", size.Value, entry.Size, force: true);
        return new PluginAssetStatus(key, "ready", size.Value, entry.Name, entry.Size, abs);
    }

    /// <summary>删除资产（连 `.part` 一起）。插件卸载**不**调用它（见独立清理入口）。</summary>
    public void Remove(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        if (key.Length == 0) return;
        Cancel(key);
        TryDelete(AbsolutePath(key));
        TryDelete(PartPath(key));
        lock (_gate) _failures.Remove(key);
    }

    // ─── 内部 ───

    private async Task<PluginAssetStatus> RunQueuedAsync(
        string id,
        PluginAssetCatalogEntry entry,
        CancellationTokenSource cts)
    {
        await AcquireSlotAsync(cts.Token).ConfigureAwait(false);
        try
        {
            // 排队期间用户可能已经点了取消 —— 别白占一个槽位
            cts.Token.ThrowIfCancellationRequested();
            return await RunDownloadAsync(id, entry, cts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            throw new AssetCancelledException();
        }
        finally
        {
            ReleaseSlot();
        }
    }

    private Task AcquireSlotAsync(CancellationToken token)
    {
        TaskCompletionSource<bool> tcs;
        lock (_gate)
        {
            if (_running < _maxConcurrent)
            {
                _running += 1;
                return Task.CompletedTask;
            }
            tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            _waiting.Enqueue(tcs);
        }
        // 排队中取消：把 tcs 标成已取消，ReleaseSlot 拿走时自然跳过
        return tcs.Task.WaitAsync(token);
    }

    private void ReleaseSlot()
    {
        TaskCompletionSource<bool>? next;
        lock (_gate)
        {
            _running = Math.Max(0, _running - 1);
            next = _waiting.Count > 0 ? _waiting.Dequeue() : null;
            if (next is not null) _running += 1;
        }
        next?.TrySetResult(true);
    }

    private async Task<PluginAssetStatus> RunDownloadAsync(
        string id,
        PluginAssetCatalogEntry entry,
        CancellationToken token)
    {
        var abs = AbsolutePath(id);
        var part = PartPath(id);
        Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
        lock (_gate) _failures.Remove(id);

        var lastError = "no usable source";
        foreach (var url in entry.Urls)
        {
            try
            {
                await DownloadFromUrlAsync(id, entry, url, part, token).ConfigureAwait(false);
                EmitProgress(id, "verifying", entry.Size, entry.Size, force: true);
                var hash = await HashFileAsync(part).ConfigureAwait(false);
                if (!string.Equals(hash, entry.Sha256, StringComparison.OrdinalIgnoreCase))
                {
                    // 校验不过绝不落 ready：宁可报损坏，也不能让投毒文件冒充就绪
                    TryDelete(part);
                    throw new InvalidOperationException($"sha256 mismatch from {url}");
                }
                TryDelete(abs);
                File.Move(part, abs, overwrite: true);
                lock (_gate) _failures.Remove(id);
                EmitProgress(id, "ready", entry.Size, entry.Size, force: true);
                return new PluginAssetStatus(id, "ready", entry.Size, entry.Name, entry.Size, abs);
            }
            catch (OperationCanceledException)
            {
                throw new AssetCancelledException();
            }
            catch (Exception ex)
            {
                lastError = ex.Message;
            }
        }

        throw new InvalidOperationException(lastError);
    }

    private async Task DownloadFromUrlAsync(
        string id,
        PluginAssetCatalogEntry entry,
        string url,
        string part,
        CancellationToken token)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await StreamOnceAsync(id, entry, url, part, token).ConfigureAwait(false);
                return;
            }
            catch (OperationCanceledException)
            {
                throw new AssetCancelledException();
            }
            catch when (attempt < RetryPerSource)
            {
                // 指数退避：0.5s / 1s —— 用户看得见的等待，别让他以为卡死
                await Task.Delay(500 * attempt, token).ConfigureAwait(false);
            }
        }
    }

    private async Task StreamOnceAsync(
        string id,
        PluginAssetCatalogEntry entry,
        string url,
        string part,
        CancellationToken token)
    {
        var existing = SizeOf(part) ?? 0;
        if (existing > entry.Size)
        {
            // `.part` 比目标还大 ⇒ 上次的表写错了或文件换版了，重来
            TruncateTo(part, 0);
            existing = 0;
        }
        var offset = Math.Min(existing, entry.Size);

        if (offset >= entry.Size && offset > 0)
        {
            // 已经下满，交给调用方去校验
            EmitProgress(id, "verifying", offset, entry.Size, force: true);
            return;
        }

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        if (offset > 0) request.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(offset, null);

        using var response = await _http
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token)
            .ConfigureAwait(false);

        if ((int)response.StatusCode == 416 && offset > 0)
        {
            // 服务端认为我们已经拿全了
            EmitProgress(id, "verifying", offset, entry.Size, force: true);
            return;
        }
        if (!response.IsSuccessStatusCode)
        {
            throw new HttpRequestException($"HTTP {(int)response.StatusCode} from {url}");
        }

        var supportResume = (int)response.StatusCode == 206;
        long written = supportResume ? offset : 0;
        if (!supportResume && offset > 0) TruncateTo(part, 0);

        await using var sink = new FileStream(
            part,
            supportResume ? FileMode.Append : FileMode.Create,
            FileAccess.Write,
            FileShare.None,
            bufferSize: 81_920,
            useAsync: true);

        await using var body = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);

        EmitProgress(id, "downloading", written, entry.Size, force: true);

        var buffer = ArrayPool<byte>.Shared.Rent(81_920);
        try
        {
            for (;;)
            {
                var read = await body.ReadAsync(buffer, token).ConfigureAwait(false);
                if (read <= 0) break;
                token.ThrowIfCancellationRequested();
                await sink.WriteAsync(buffer.AsMemory(0, read), token).ConfigureAwait(false);
                written += read;
                EmitProgress(id, "downloading", written, entry.Size);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        if (written != entry.Size)
        {
            throw new InvalidOperationException($"incomplete: got {written} of {entry.Size} bytes from {url}");
        }
    }

    private static long? SizeOf(string path)
    {
        try
        {
            var info = new FileInfo(path);
            return info.Exists ? info.Length : null;
        }
        catch
        {
            return null;
        }
    }

    private static void TruncateTo(string path, long length)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
            fs.SetLength(length);
        }
        catch
        {
            // 截断失败就交给后续读取报错，别在这里吞掉下载本身
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // 删除失败（被占用等）不阻断流程；下次下载会覆盖
        }
    }

    /// <summary>
    /// 流式算 sha256 —— 十几 MB 的资产整个读进内存没必要，
    /// 和 T-045 那条「组包放大」是同一类教训。
    /// </summary>
    private static async Task<string> HashFileAsync(string path)
    {
        await using var fs = new FileStream(
            path, FileMode.Open, FileAccess.Read, FileShare.Read,
            bufferSize: 81_920, useAsync: true);
        using var sha = SHA256.Create();
        var hash = await sha.ComputeHashAsync(fs).ConfigureAwait(false);
        return Convert.ToHexStringLower(hash);
    }

    /// <summary>
    /// 取消信号。**必须继承 <see cref="OperationCanceledException"/>**。
    ///
    /// 早先继承 Exception，结果被多源回退循环里的 `catch (Exception ex)` 吞掉：
    /// 取消被记成 `lastError = "cancelled"`，循环继续试下一个源，全部试完
    /// 抛 `InvalidOperationException` ⇒ 用户点取消，面板显示「下载失败」。
    /// 继承 OperationCanceledException 后，各层的 `catch (OperationCanceledException)`
    /// 都能正确拦住它，不会再漏进通用异常分支。
    /// </summary>
    private sealed class AssetCancelledException : OperationCanceledException
    {
        public AssetCancelledException() : base("cancelled") { }
    }
}
