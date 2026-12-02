using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Worker.Terminal;

namespace WishfulClaw.Worker.Modules;

/// <summary>
/// `terminal/*` 的 IPC 面：把 <see cref="TerminalManager"/> 挂到 worker 命令表上。
/// </summary>
/// <remarks>
/// <para>
/// 刀 2b（2026-12-02）。方法名用 `/`（worker 内部口径，与 `worker/ping`、`memory/read` 一致）；
/// 事件名用 `:`（`terminal:output` / `terminal:exit`），因为壳侧 `events.rs` 的白名单按渲染层名字写。
/// </para>
/// <para>
/// **注册了不等于接线了**：渲染层现在调的是 `terminal:create` 这一套（走壳 → sidecar），
/// 没有任何人会调到这里。刀 2c 才会把壳侧 `terminal:*` 按开关分流过来 ——
/// 也就是说「一个 shell 都不起」是双轨期的默认状态，不是漏接线。
/// </para>
/// </remarks>
internal sealed class TerminalModule : IWorkerModule
{
    /// <summary>
    /// 进程内唯一的管理器。模块本身由 <c>WorkerModuleCatalog</c> 持有一份实例，
    /// 但 `InitializeAsync` 之后再取会话也必须打到同一张表，所以放静态字段（与 TS 侧一致：全局一份）。
    /// </summary>
    private static readonly TerminalManager Manager = new();

    public string Name => "terminal";

    public void Register(IWorkerModuleContext context)
    {
        context.Register("terminal/create", TerminalCreate);
        context.Register("terminal/input", TerminalInput);
        context.Register("terminal/resize", TerminalResize);
        context.Register("terminal/kill", TerminalKill);
        context.Register("terminal/get", TerminalGet);
        context.Register("terminal/read", TerminalRead);
        context.Register("terminal/list", TerminalList);
    }

    // ── Handlers ──

    private static WorkerResponse TerminalCreate(JsonElement parameters, IWorkerRequestContext context)
    {
        var spec = new PtySessionSpec(
            Shell: GetString(parameters, "shell") ?? string.Empty,
            Cwd: GetString(parameters, "cwd") ?? string.Empty,
            Cols: GetInt(parameters, "cols", 80),
            Rows: GetInt(parameters, "rows", 24),
            Title: GetString(parameters, "title"),
            Command: GetString(parameters, "command"),
            SessionId: GetString(parameters, "sessionId"),
            ProjectId: GetString(parameters, "projectId"));

        var session = Manager.Create(spec, context, out var error);
        return session is null
            ? WorkerResponse.Json(
                new TerminalSessionResult(null, error),
                WishfulClawJsonContext.Default.TerminalSessionResult)
            : WorkerResponse.Json(
                new TerminalSessionResult(ToRecord(session), null),
                WishfulClawJsonContext.Default.TerminalSessionResult);
    }

    private static async Task<WorkerResponse> TerminalInput(JsonElement parameters, IWorkerRequestContext context)
    {
        var id = GetString(parameters, "id");
        var data = GetString(parameters, "data") ?? string.Empty;
        if (string.IsNullOrEmpty(id))
        {
            return Fail("id is required");
        }

        if (!Manager.TryGet(id, out var session))
        {
            return Fail("Terminal not found");
        }

        // TS 侧在这里就把「已退出的会话拒绝再写」判掉了，别让写入落在已死的 pty 上。
        if (!session.IsRunning)
        {
            return Fail("Terminal already exited");
        }

        var written = await Manager.WriteAsync(id, data, context.CancellationToken).ConfigureAwait(false);
        return written ? Ok() : Fail("Terminal not found");
    }

    private static WorkerResponse TerminalResize(JsonElement parameters)
    {
        var id = GetString(parameters, "id");
        if (string.IsNullOrEmpty(id))
        {
            return WorkerResponse.Json(
                new TerminalResizeResult(false, false, "id is required"),
                WishfulClawJsonContext.Default.TerminalResizeResult);
        }

        var result = Manager.Resize(id, GetInt(parameters, "cols", 80), GetInt(parameters, "rows", 24));
        return WorkerResponse.Json(result, WishfulClawJsonContext.Default.TerminalResizeResult);
    }

    private static async Task<WorkerResponse> TerminalKill(JsonElement parameters)
    {
        var id = GetString(parameters, "id");
        if (string.IsNullOrEmpty(id))
        {
            return Fail("id is required");
        }

        var existed = await Manager.KillAsync(id).ConfigureAwait(false);
        return existed ? Ok() : Fail("Terminal not found");
    }

    private static WorkerResponse TerminalGet(JsonElement parameters)
    {
        var id = GetString(parameters, "id");
        if (string.IsNullOrEmpty(id) || !Manager.TryGet(id, out var session))
        {
            return WorkerResponse.Json(
                new TerminalSessionResult(null, "Session not found"),
                WishfulClawJsonContext.Default.TerminalSessionResult);
        }

        return WorkerResponse.Json(
            new TerminalSessionResult(ToRecord(session), null),
            WishfulClawJsonContext.Default.TerminalSessionResult);
    }

    /// <summary>
    /// 取「上次读过之后」的新输出，并把游标推到当前 seq。
    /// 缓冲里是原始字节（刀 2a 口径），**在出口这一处**才解码成 UTF-8 文本给调用方。
    /// </summary>
    private static WorkerResponse TerminalRead(JsonElement parameters)
    {
        var id = GetString(parameters, "id");
        var chunks = string.IsNullOrEmpty(id) ? null : Manager.ReadFresh(id);
        if (chunks is null)
        {
            return WorkerResponse.Json(
                new TerminalReadResult(id ?? string.Empty, []),
                WishfulClawJsonContext.Default.TerminalReadResult);
        }

        var records = new List<TerminalChunkRecord>(chunks.Count);
        // 逐片解码必须**串一个有状态的 Decoder**：一片的尾巴可能是半个 UTF-8 序列，
        // 下一片的头部才是另一半。每片各自 `GetString` 会在裂口处分一个 U+FFFD。
        var decoder = System.Text.Encoding.UTF8.GetDecoder();
        foreach (var chunk in chunks)
        {
            var count = decoder.GetCharCount(chunk.Data, flush: false);
            var text = string.Empty;
            if (count > 0)
            {
                var chars = new char[count];
                decoder.GetChars(chunk.Data, chars, flush: false);
                text = new string(chars);
            }

            records.Add(new TerminalChunkRecord(chunk.Seq, text));
        }

        return WorkerResponse.Json(
            new TerminalReadResult(id!, records),
            WishfulClawJsonContext.Default.TerminalReadResult);
    }

    private static WorkerResponse TerminalList(JsonElement parameters)
    {
        var sessions = new List<TerminalSessionRecord>();
        foreach (var session in Manager.Sessions)
        {
            sessions.Add(ToRecord(session));
        }

        return WorkerResponse.Json(
            new TerminalListResult(sessions),
            WishfulClawJsonContext.Default.TerminalListResult);
    }

    // ── Helpers ──

    /// <summary>
    /// TS 侧这几个 handler 失败时回的是 `{ error }`，成功回的是 `{ success: true }`。
    /// 这里用 <see cref="SimpleSuccessResult"/> 对齐：形状同为 `{success, error}`，
    /// 只是失败时会多一个 `success:false`（TS 不写）—— 消费方只查 `error` 在不在，多一个布尔无害。
    /// </summary>
    private static WorkerResponse Ok()
        => WorkerResponse.Json(new SimpleSuccessResult(true), WishfulClawJsonContext.Default.SimpleSuccessResult);

    private static WorkerResponse Fail(string error)
        => WorkerResponse.Json(new SimpleSuccessResult(false, error), WishfulClawJsonContext.Default.SimpleSuccessResult);

    private static TerminalSessionRecord ToRecord(PtySession session) => TerminalManager.ToRecord(session);

    private static string? GetString(JsonElement element, string name)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }

        return null;
    }

    private static int GetInt(JsonElement element, string name, int defaultValue)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.Number &&
            prop.TryGetInt32(out var value))
        {
            return value;
        }

        return defaultValue;
    }
}
