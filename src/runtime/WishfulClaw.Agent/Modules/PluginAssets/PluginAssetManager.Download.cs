// 下载链路与落盘助手。从 PluginAssetManager.cs 拆出来的。
//
// 拆的理由：主文件管**对外语义**（status 查什么、cancel 留不留 .part、verify 何时落 ready），
// 本文件管**字节怎么搬**（并发槽位、多源回退、Range 续传、流式落盘、sha256 算一遍）。
// 两半的改动动机完全不同：语义跟着需求走，搬字节跟着网络和磁盘的边界条件走。
//
// 用 partial：下载链路要读主文件的 `_active` / `_failures` / `_gate` / `_maxConcurrent`，
// 这些是同一台状态机的内部零件，分开就得以参数或属性把它们全暴露出去。
using System.Buffers;
using System.Security.Cryptography;
using WishfulClaw.Contracts;

namespace WishfulClaw.Agent.Modules.PluginAssets;

public sealed partial class PluginAssetManager
{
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
