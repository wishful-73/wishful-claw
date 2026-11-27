// 500 行豁免（2026-11-10，行数以实际为准）：AGENTS.md §大文件拆分 第 5 条「拆得动，但代价大于收益」。
//
// 本文件是**对外语义的单一事实源**：status 只查存在性不重算哈希、download 重复调用复用同一
// 进行中的任务、取消不删 .part、校验不过绝不落 ready。这四条判据分散在 Status / Download /
// Cancel / VerifyAsync 四个入口里，而它们各自要读同一组 `_active` / `_failures` / `_gate`。
// 拆开这些入口就得把四份字典变成跨文件共享状态 —— 正是第 5 条说的「拆完要新增共享可变状态」。
//
// 已按职责拆出的部分：下载链路（并发闸、多源回退、流式落盘）与文件/哈希助手
// → PluginAssetManager.Download.cs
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

public sealed partial class PluginAssetManager
{
    /// <summary>单源内最多重试次数（指数退避）。</summary>
    private const int RetryPerSource = 3;
    /// <summary>并发上限缺省值（需求 §4.4）。</summary>
    private const int DefaultMaxConcurrent = 2;
    /// <summary>进度节流：≥200 ms 或 ≥5% 才推一次，避免刷爆 IPC。</summary>
    private const long ProgressMinIntervalMs = 200;
    private const double ProgressMinDelta = 0.05;

    private readonly string _rootDir;
    /// <summary>
    /// 目录提供者。**null 表示走全局目录**（内置表 ∪ 插件清单，T-186）；
    /// 测试注入固定表时就走注入的那份，不碰磁盘。
    /// </summary>
    private readonly IReadOnlyList<PluginAssetCatalogEntry>? _injectedCatalog;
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
        // 不注入时走 PluginAssetCatalog.Resolve()：内置表 ∪ 已装插件声明（T-186）。
        _injectedCatalog = catalog;
        _http = http ?? new HttpClient();
        _maxConcurrent = Math.Max(1, maxConcurrent);
    }

    /// <summary>绝对落盘路径（不论是否就绪）。</summary>
    public string AbsolutePath(string id) => Path.Combine(_rootDir, PluginAssetCatalog.ResolveRelativePath(id));

    private string PartPath(string id) => $"{AbsolutePath(id)}.part";

    /// <summary>
    /// 查目录表。**只认注入的那份或全局目录** —— 回退到内置表会让测试用的 id
    /// 查不到、一律返回 unknown，而现场表现就是「什么都不下载」。
    /// </summary>
    private PluginAssetCatalogEntry? EntryOf(string? id)
    {
        var key = (id ?? string.Empty).Trim();
        if (key.Length == 0) return null;
        var catalog = _injectedCatalog ?? PluginAssetCatalog.Resolve();
        return catalog.FirstOrDefault(e => e.Id == key);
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

}
