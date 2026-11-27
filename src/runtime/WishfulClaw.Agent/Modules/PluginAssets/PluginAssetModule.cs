/*
 * 插件资产 IPC 模块（T-130）。
 *
 * 六条方法对齐 Electron 的 `registerPluginAssetHandlers()`：
 *   catalog / status / status-of / download / cancel / verify / remove
 *
 * 参数形态**两种都认**：渲染端历史上既传裸 id（`"demo/logo.png"`），
 * 也传对象（`{ id }` 或 `{ ids: [] }`）。Electron 版用 `readId()` 做了归一，
 * 这里照抄那个判据 —— 少认一种，另一边就会静默拿到 `unknown`。
 */

using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;
using WishfulClaw.Infrastructure.Storage;

namespace WishfulClaw.Agent.Modules.PluginAssets;

/// <summary>`plugin-asset/cancel` 的返回。</summary>
/// <remarks>
/// 必须**具名**：worker 的 source-gen JSON context 是 Metadata 模式，
/// 匿名类型注册不进去，`WorkerResponse.Json(new { ... })` 会在真机上报
/// `NoMetadataForType`（T-130 第一版就是这么挂的，32 项单测全绿也照样挂）。
/// </remarks>
public sealed record PluginAssetCancelResult(bool Cancelled);

/// <summary>`plugin-asset/remove` 的返回。</summary>
public sealed record PluginAssetRemoveResult(bool Removed);

/// <summary>
/// 插件资产下载器模块。
///
/// 为什么资产根从 `WishfulClawDataDir` 取而不是由调用方传：
/// 这是 T-052 定的身份边界（dev / prod 必须解析到不同目录）。
/// 由渲染端传路径等于把数据目录隔离拆掉了。
/// </summary>
public sealed class PluginAssetModule : IWorkerModule
{
    public string Name => "plugin-asset";

    private static readonly Lock InitSync = new();
    private static PluginAssetManager? _manager;

    /// <summary>
    /// 懒建单例：共享资产根是 `{dataRoot}/plugin-assets`。
    ///
    /// 必须**共用**同一个 manager：续传、多源、并发闸门全在实例内。
    /// 每次调用新建一个实例，同一个 `.part` 会被并发的两个流互相踩。
    /// </summary>
    public static PluginAssetManager Manager
    {
        get
        {
            lock (InitSync)
            {
                if (_manager is null)
                {
                    _manager = new PluginAssetManager(
                        WishfulClawDataDir.Resolve("plugin-assets"));

                    // 进度推送（T-131）。事件名 `plugin-asset:progress` 早在壳的
                    // `MESSAGEPACK_EVENTS` 名单里（`src/tauri/src/events.rs:70`），
                    // 渲染端也订阅了（`codegraph-asset-section.tsx:71`）——
                    // 缺的只是 worker 这边**从来没有真发过**。
                    //
                    // Emit 的回调是同步的，而事件发送是异步的。这里不阻塞下载线程：
                    // 把推送丢进队列，由一个后台泵顺序发出去。无序并发推会让渲染端
                    // 看到百分比来回跳。
                    _manager.Emit = evt =>
                    {
                        lock (EmitSync)
                        {
                            _pending.Enqueue(evt);
                            if (_pumpRunning) return;
                            _pumpRunning = true;
                        }
                        _ = PumpAsync();
                    };
                }
                return _manager;
            }
        }
    }

    private static readonly Lock EmitSync = new();
    private static readonly Queue<PluginAssetProgressEvent> _pending = new();
    private static bool _pumpRunning;
    /// <summary>最近一次 `plugin-asset/download` 的请求上下文，事件从它发出去。</summary>
    private static IWorkerRequestContext? _emitContext;

    private static async Task PumpAsync()
    {
        while (true)
        {
            PluginAssetProgressEvent evt;
            lock (EmitSync)
            {
                if (_pending.Count == 0)
                {
                    _pumpRunning = false;
                    return;
                }
                evt = _pending.Dequeue();
            }

            var ctx = _emitContext;
            if (ctx is null) continue;

            try
            {
                // 必须 IgnoringCancellation：用户取消下载后仍要把那条
                // `state=cancelled` 推出去，否则界面停在最后一帧不动。
                await ctx.EmitEventIgnoringCancellationAsync(
                    "plugin-asset/progress",
                    evt,
                    AgentRuntimeJsonContext.Default.PluginAssetProgressEvent).ConfigureAwait(false);
            }
            catch
            {
                // 推送失败不影响下载本身
            }
        }
    }

    public void Register(IWorkerModuleContext context)
    {
        context.Register("plugin-asset/catalog", Catalog);
        context.Register("plugin-asset/status", Status);
        context.Register("plugin-asset/status-of", StatusOf);
        context.Register("plugin-asset/download", Download);
        context.Register("plugin-asset/cancel", Cancel);
        context.Register("plugin-asset/verify", Verify);
        context.Register("plugin-asset/remove", Remove);
    }

    // ─── 参数归一（照抄 Electron 的 readId）───

    private static string ReadId(JsonElement parameters)
    {
        // 裸字符串：`invoke('plugin-asset:status', 'demo/logo.png')`
        if (parameters.ValueKind == JsonValueKind.String)
        {
            return (parameters.GetString() ?? string.Empty).Trim();
        }
        if (parameters.ValueKind != JsonValueKind.Object)
        {
            return string.Empty;
        }

        var id = JsonHelpers.GetString(parameters, "id");
        if (!string.IsNullOrWhiteSpace(id)) return id.Trim();

        var assetId = JsonHelpers.GetString(parameters, "assetId");
        return assetId?.Trim() ?? string.Empty;
    }

    private static string[] ReadIds(JsonElement parameters)
    {
        if (parameters.ValueKind == JsonValueKind.Array)
        {
            return parameters.EnumerateArray()
                .Select(e => e.ValueKind == JsonValueKind.String ? (e.GetString() ?? string.Empty).Trim() : string.Empty)
                .Where(s => s.Length > 0)
                .ToArray();
        }
        if (parameters.ValueKind == JsonValueKind.Object)
        {
            var ids = JsonHelpers.GetStringArray(parameters, "ids");
            if (ids.Length > 0) return ids;
        }
        return [];
    }

    // ─── 方法实现 ───

    private static WorkerResponse Catalog(JsonElement _) =>
        WorkerResponse.Json(PluginAssetCatalog.Resolve().Select(PluginAssetCatalog.ToPublic).ToArray());

    private static WorkerResponse Status(JsonElement parameters) =>
        WorkerResponse.Json(Manager.Status(ReadId(parameters)));

    private static WorkerResponse StatusOf(JsonElement parameters) =>
        WorkerResponse.Json(Manager.StatusOf(ReadIds(parameters)));

    private static Task<WorkerResponse> Download(JsonElement parameters, IWorkerRequestContext ctx)
    {
        // 记下这次请求的上下文：进度事件要从**发起下载的那条连接**推回去。
        // `ForBackgroundOperation()` 让它在请求返回后仍能发事件 —— 下载本来就是长活，
        // 原上下文一返回就作废。
        _emitContext = ctx.ForBackgroundOperation();
        return RunAsync(() => Manager.Download(ReadId(parameters)));
    }

    private static WorkerResponse Cancel(JsonElement parameters) =>
        WorkerResponse.Json(new PluginAssetCancelResult(Manager.Cancel(ReadId(parameters))));

    private static Task<WorkerResponse> Verify(JsonElement parameters) =>
        RunAsync(() => Manager.VerifyAsync(ReadId(parameters)));

    private static WorkerResponse Remove(JsonElement parameters)
    {
        Manager.Remove(ReadId(parameters));
        return WorkerResponse.Json(new PluginAssetRemoveResult(true));
    }

    private static async Task<WorkerResponse> RunAsync(Func<Task<PluginAssetStatus>> action)
    {
        try
        {
            return WorkerResponse.Json(await action().ConfigureAwait(false));
        }
        catch (Exception ex)
        {
            // 下载失败已经在 manager 里落进 failures 表、也会推 failed 事件；
            // 这里仍要回一个结构化错误，否则渲染端拿到的是管道层异常、看不出原因。
            return WorkerResponse.Json(new PluginAssetStatus(string.Empty, "failed", 0, Error: ex.Message));
        }
    }
}
