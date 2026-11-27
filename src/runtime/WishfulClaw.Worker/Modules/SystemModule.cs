using System.Diagnostics;
using System.Text.Json.Serialization.Metadata;
using WishfulClaw.Agent;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Worker.Modules;

public sealed class SystemModule : IWorkerModule
{
    public string Name => "system";

    public void Register(IWorkerModuleContext context)
    {
        context.Register("worker/ping", _ =>
            WorkerResponse.Json(new StatusResult(true, Environment.ProcessId), WishfulClawJsonContext.Default.StatusResult));
        context.Register("worker/routes", _ =>
            WorkerResponse.Json(new WorkerRoutesResult(context.GetRegisteredMethods()), WishfulClawJsonContext.Default.WorkerRoutesResult));
        context.Register("worker/memory", _ =>
            WorkerResponse.Json(SystemMemorySnapshot.Capture(), WishfulClawJsonContext.Default.SystemMemorySnapshot));
        // T-039：会话缓存驻留规模（见 SessionCacheSnapshot 注释）
        context.Register("worker/session-cache", _ =>
            WorkerResponse.Json(SessionCacheSnapshot.Capture(), WishfulClawJsonContext.Default.SessionCacheSnapshot));
    }
}

public sealed record SystemMemorySnapshot(
    bool Success,
    int Pid,
    long ManagedBytes,
    long HeapBytes,
    long FragmentedBytes,
    long WorkingSetBytes,
    string? Error,
    // T-047（2026-11-05）：LOH 字节数 + 累计分配字节数。
    //
    // 存在的理由：`ManagedBytes` / `HeapBytes` 都是**快照**，只看它们分不清两种完全
    // 不同的病 —— ① 老对象一直活着（真泄漏，堆只涨不落）；② 每次操作都分配一大块、
    // 用完就死（分配风暴，堆在 GC 后能落回去，但 LOH 被反复撑大，working set 不还）。
    //
    // 反复截图暴涨是第 ② 种的典型形状：一张图 670 KB 直接进 LOH，组包时再拼一份
    // `data:` 串又进 LOH。GC 收得掉，但两次 GC 之间能把进程顶到 GB。
    //
    // `TotalAllocatedBytes` 是**累计**，只增不减 —— 两次采样相减就是这段时间真实分配了
    // 多少。这个数一旦是「每张图 × 数倍」，就能直接指认分配点，不必再猜。
    long LargeObjectHeapBytes,
    long TotalAllocatedBytes)
{
    public static SystemMemorySnapshot Capture()
    {
        try
        {
            var gcInfo = GC.GetGCMemoryInfo();
            using var process = Process.GetCurrentProcess();
            return new SystemMemorySnapshot(
                true,
                Environment.ProcessId,
                GC.GetTotalMemory(forceFullCollection: false),
                gcInfo.HeapSizeBytes,
                gcInfo.FragmentedBytes,
                process.WorkingSet64,
                null,
                gcInfo.GenerationInfo.Length > 3 ? gcInfo.GenerationInfo[3].SizeAfterBytes : 0,
                GC.GetTotalAllocatedBytes(precise: false));
        }
        catch (Exception ex)
        {
            return new SystemMemorySnapshot(
                false,
                Environment.ProcessId,
                0,
                0,
                0,
                0,
                ex.Message,
                0,
                0);
        }
    }
}

/// <summary>
/// T-039（2026-11-05）：把 <see cref="SessionConversationManager"/> 的驻留规模暴露出来。
///
/// 那个注册表是 `static ConcurrentDictionary`，注释写着「Lives for the process lifetime;
/// entries are removed on session switch or explicit clear」—— 但 `Remove` 实际只在
/// **会话被删除** 和 **subagent/goal 结束** 两处调用，**普通切换会话不会释放**。
/// 用户来回切 124 个会话时，每个会话的解析后对象 + wire JSON 两份都留在进程里，
/// 这是「worker 只涨不降」里最结构性的一块。
///
/// 先能观测，再谈淘汰策略 —— 没有这组数就只能猜。
/// </summary>
public sealed record SessionCacheSnapshot(
    bool Success,
    int SessionCount,
    long TotalWireMessages,
    string[] TopSessions,
    long TotalImagePayloadBytes,
    string[] ImageHeavySessions,
    string? Error)
{
    public static SessionCacheSnapshot Capture()
    {
        try
        {
            var entries = SessionConversationManager.SnapshotSizes();
            var top = entries
                .OrderByDescending(e => e.Value)
                .Take(5)
                .Select(e => $"{e.Key}={e.Value}")
                .ToArray();

            // T-043：图片 base64 的驻留量。`TopSessions` 按消息条数排，
            // 看不出「20 条消息却压着 300 MB 图」的会话 —— 这一项补上那个盲区。
            var imageChars = SessionConversationManager.SnapshotImagePayloadChars();
            var imageHeavy = imageChars
                .Where(e => e.Value > 0)
                .OrderByDescending(e => e.Value)
                .Take(5)
                .Select(e => $"{e.Key}={e.Value / 1024 / 1024}MB")
                .ToArray();

            return new SessionCacheSnapshot(
                true,
                entries.Count,
                entries.Values.Sum(),
                top,
                imageChars.Values.Sum(),
                imageHeavy,
                null);
        }
        catch (Exception ex)
        {
            return new SessionCacheSnapshot(false, 0, 0, [], 0, [], ex.Message);
        }
    }
}
