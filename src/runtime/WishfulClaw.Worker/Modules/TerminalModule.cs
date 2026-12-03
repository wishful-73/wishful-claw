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
    /// <remarks>
    /// `internal`（不是 private）：回归测试要直接调 handler 验返回形状 ——
    /// `terminal/read` 曾经回错形状且不报错（2026-12-03），没有断言就守不住。
    /// </remarks>
    internal static readonly TerminalManager Manager = new();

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
        // 反向三条里的两条（`read` 上面那条复用）：agent 的 Terminal 工具在 worker 里发的是
        // `terminal:start` / `terminal:read` / `terminal:stop`（`AgentRuntimeTerminalExecutor`），
        // 以前它们只会打到 sidecar 的 node-pty。刀 2c 把壳侧按开关分流后，这两条必须也落在
        // worker 上 —— 否则「dock 里看到 agent 开的 tab」这一条就断了。
        context.Register("terminal/start", TerminalStart);
        context.Register("terminal/stop", TerminalStop);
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
            ProjectId: GetString(parameters, "projectId"),
            // T-569：这条入口只有渲染层 dock 会打，所以归属是「用户」。
            Owner: TerminalOwners.User);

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

        // TS 侧 `terminal:get` 走 `getTerminalSessionSnapshot` —— 恒带 buffer（刀 2c 对齐）。
        var record = WithBuffer(id, ToRecord(session));
        return WorkerResponse.Json(
            new TerminalSessionResult(record, null),
            WishfulClawJsonContext.Default.TerminalSessionResult);
    }

    /// <summary>
    /// agent 的 `Terminal` 工具：`action: "read"` —— 取「上次读过之后」的新输出。
    /// </summary>
    /// <remarks>
    /// <para>
    /// ## 两个错误曾叠加在这一个 handler 上（2026-12-03 修）
    /// </para>
    /// <para>
    /// 1. **参数名**：executor 发的是 `terminalId`（`AgentRuntimeTerminalExecutor.ReadAsync`），
    ///    这里原来只读 `id` —— 于是 id 永远为空，读不到任何会话。
    /// 2. **返回形状**：原来回 `{ id, chunks }`，而 executor 读 `success` / `text` / `status`。
    ///    形状不对不报错，只会恒回「Failed to read terminal.」—— 两个错误叠在一起时
    ///    从日志上看起来就只是「读失败」，没有告状声。
    /// </para>
    /// <para>
    /// 现在按 TS 侧 `handleTerminalRead` 逐字段对齐：`{ success, terminalId, status, text, exitCode?, note? }` /
    /// `{ success: false, error }`。空文本是「静默终端」的正常答案，用 `note` 明说，
    /// 免得模型把空串当成读坏了（TS 同一句）。
    /// </para>
    /// <para>
    /// `internal`（不是 private）：同上，给回归测试直调用。
    /// </para>
    /// </remarks>
    internal static WorkerResponse TerminalRead(JsonElement parameters)
    {
        // 反向（agent）用 `terminalId`，正向/旧调用方可能用 `id`：两个都认，空则报错。
        var id = GetString(parameters, "terminalId") ?? GetString(parameters, "id");
        if (string.IsNullOrWhiteSpace(id))
        {
            return ReadFail("terminalId is required");
        }

        if (!Manager.TryGet(id, out var session))
        {
            // 与 TS 同文案：把 id 带回去，模型能自己核对是不是用错了 tab。
            return ReadFail($"Terminal not found: {id}");
        }

        // 先确认会话在、再抽增量：`DrainFreshText` 在会话不存在时也回空串，
        // 那是「没输出」还是「没这个终端」，只有上面那次 TryGet 分得清。
        var text = DrainFreshText(id);

        // 锚点行（`__WC_DONE_…`）是我们塞进 shell 的脚手架，不是命令输出（T-570 第五节）。
        // T-571：按**写入时登记的原样文本**剥，不再按形态泛剥。
        // T-573：改成**按区间切** —— 把我们写下去的那一段（回显 + 锚点）整段拿掉，
        // 区间外一个字节不动（含提示符后的 `\u001B[?25h` 与用户自己的输出）。
        // 这不是「清洗得更准」，而是不再需要有「清洗」这个动作：
        // 判据从「这行像不像回声」变成「这段是不是我发的」。
        text = session.Transcript.AgentView(text);
        return WorkerResponse.Json(
            new TerminalReadResult(
                true,
                id,
                session.IsRunning ? "running" : "exited",
                text,
                session.ExitCode,
                text.Length == 0 ? "No new output since the previous read." : null,
                null),
            WishfulClawJsonContext.Default.TerminalReadResult);
    }

    private static WorkerResponse ReadFail(string error)
        => WorkerResponse.Json(
            new TerminalReadResult(false, null, null, null, null, null, error),
            WishfulClawJsonContext.Default.TerminalReadResult);

    /// <summary>
    /// agent 的 `Terminal` 工具：`action: "write"`（旧名 `start` 仍接受）。开一个会话并把命令敲进去，
    /// 回给模型「提示符 + 命令回显」那一屏。
    /// </summary>
    /// <remarks>
    /// <para>
    /// ## 复用（T-568，2026-12-03）
    /// </para>
    /// <para>
    /// 原来这里**一律新开**且 `Reused` 硬编码为 false —— 那是刀 2c 当时因为 C# 侧还没有
    /// 「命令跑完没」的判据而做的取舍（plan §四 #6）。但刀 2c 把默认后端改成了 `worker`，
    /// 于是老大每天走的就是不复用那条：同一条命令连发两次就多两个 tab。
    /// 现在判据补上了（<see cref="TerminalCommandLifecycle"/>），两条复用分支按 TS 口径接回来：
    /// 正在跑就 attach、跑完了就往同一个 shell 里重敲。
    /// </para>
    /// <para>
    /// ## 为什么 tail 要占掉一次增量游标
    /// </para>
    /// <para>
    /// TS 侧一样：start 先 `readTerminalOutput` 再把结果当 tail 返回，所以第一次 `read`
    /// 不会把同一段再报一遍。占游标是为了让「start 的 tail + 后面 read 的 text」拼起来
    /// 正好是完整输出，不重不漏。
    /// </para>
    /// <para>
    /// 锚点行（`__WC_DONE_…`）是我们塞进 shell 的脚手架，不是命令输出，给模型看之前剥掉。
    /// </para>
    /// </remarks>
    private static async Task<WorkerResponse> TerminalStart(JsonElement parameters, IWorkerRequestContext context)
    {
        var command = GetString(parameters, "command");
        if (string.IsNullOrWhiteSpace(command))
        {
            return StartFail("command is required");
        }

        // dock 的 tab 按 session 过滤：没有 sessionId 的终端跑起来了也没人看得到，
        // 与 TS 侧「宁可拒绝也不建一个没有 pane 指着的会话」同口径。
        var sessionId = GetString(parameters, "sessionId");
        if (string.IsNullOrWhiteSpace(sessionId))
        {
            return StartFail("sessionId is required");
        }

        var spec = new PtySessionSpec(
            Shell: GetString(parameters, "shell") ?? string.Empty,
            Cwd: GetString(parameters, "cwd") ?? string.Empty,
            Cols: GetInt(parameters, "cols", 80),
            Rows: GetInt(parameters, "rows", 24),
            Title: GetString(parameters, "title"),
            Command: command,
            SessionId: sessionId,
            ProjectId: GetString(parameters, "projectId"),
            // T-569：这条入口只有 agent 的 `Terminal` 工具会打（T-568 之后对外的动作名叫 `write`）。
            Owner: TerminalOwners.Agent);

        // 先看能不能复用：同 session 里同一条命令已经在跑 / 刚跑完，都不该再花一个 pty。
        var (reusedSession, reused, wasRunning) = await Manager.TryReuseAsync(spec).ConfigureAwait(false);
        if (reusedSession is not null)
        {
            // 文案只能依据 `wasRunning`（复用那一刻的事实），不能回头读 `CommandRunning` ——
            // idle 分支刚重敲过，那个字段已经变 true 了（T-570 缺陷 2）。
            return StartOk(reusedSession, reused: true, note: wasRunning
                ? "Attached to the terminal already running this command in this session. " +
                  "The tail is everything since your last read."
                : "The command had finished in this terminal, so it was typed into the existing shell again. " +
                  "The tail starts where your last read stopped, so it may begin with output from the earlier run.",
                commandRunning: wasRunning);
        }

        var (session, error) = await Manager.CreateWithCommandAsync(spec, context).ConfigureAwait(false);
        if (session is null)
        {
            return StartFail(error ?? "Failed to start terminal");
        }

        return StartOk(session, reused: false, note: null);
    }

    /// <summary>把一条 start 回执按 executor 读的字段组装出来（新建与复用共用）。</summary>
    /// <param name="commandRunning">
    /// 复用时**由 `TryReuseAsync` 给出的当时事实**，不能让本函数回头读 `session.CommandRunning`：
    /// idle 分支刚重敲过，那个字段已变 true，回执会因此报错状态（T-570 缺陷 2）。
    /// </param>
    private static WorkerResponse StartOk(PtySession session, bool reused, string? note, bool? commandRunning = null)
    {
        // T-571：与 `terminal/read` 同一个出口函数，不各自记着剥。
        // T-573：改成按区间切（与 read 完全同一份视图，不各自决定）。
        var tail = session.Transcript.AgentView(DrainFreshText(session.Id));
        return WorkerResponse.Json(
            new TerminalStartResult(
                Success: true,
                TerminalId: session.Id,
                Status: session.IsRunning ? "running" : "exited",
                Reused: reused,
                Tail: tail,
                ExitCode: session.ExitCode,
                Error: null,
                CommandRunning: reused ? commandRunning : null,
                Note: note),
            WishfulClawJsonContext.Default.TerminalStartResult);
    }

    /// <summary>agent 的 `Terminal` 工具：`action: "stop"`。</summary>
    private static async Task<WorkerResponse> TerminalStop(JsonElement parameters)
    {
        var id = GetString(parameters, "terminalId");
        if (string.IsNullOrWhiteSpace(id))
        {
            return WorkerResponse.Json(
                new TerminalStopResult(false, null, null, "terminalId is required"),
                WishfulClawJsonContext.Default.TerminalStopResult);
        }

        var existed = await Manager.KillAsync(id).ConfigureAwait(false);
        return existed
            ? WorkerResponse.Json(
                new TerminalStopResult(true, id, "stopped", null),
                WishfulClawJsonContext.Default.TerminalStopResult)
            : WorkerResponse.Json(
                new TerminalStopResult(false, null, null, "Terminal not found"),
                WishfulClawJsonContext.Default.TerminalStopResult);
    }

    /// <summary>
    /// 回归测试专用入口（T-568）：`TerminalStart` 本体是 private，而坏的就是它，
    /// 所以必须有一条能直调的边 —— 拿渲染层的 `terminal:create` 验会测到一个从没坏过的东西。
    /// </summary>
    internal static Task<WorkerResponse> InvokeStart(JsonElement parameters, IWorkerRequestContext context)
        => TerminalStart(parameters, context);

    /// <summary>
    /// 回归测试专用入口（T-569）：验「用户开的 tab 归属是 user」。
    /// </summary>
    /// <remarks>
    /// 跟 <see cref="InvokeStart"/> 同一个理由：归属是在 handler 里赋的，
    /// 只测注册表等于测一个自己给自己写的字段。
    /// </remarks>
    internal static Task<WorkerResponse> InvokeCreate(JsonElement parameters, IWorkerRequestContext context)
        => Task.FromResult(TerminalCreate(parameters, context));

    private static WorkerResponse StartFail(string error)
        => WorkerResponse.Json(
            new TerminalStartResult(false, null, null, null, null, null, error),
            WishfulClawJsonContext.Default.TerminalStartResult);

    /// <summary>
    /// 取「上次读过之后」的新输出并推进游标，**只要文本**（`terminal/start` 的 tail）。
    /// 解码口径与 `terminal/read` 逐字一致：一个有状态的 Decoder 串起所有分片。
    /// </summary>
    private static string DrainFreshText(string id)
    {
        var chunks = Manager.ReadFresh(id);
        if (chunks is null || chunks.Count == 0)
        {
            return string.Empty;
        }

        var decoder = System.Text.Encoding.UTF8.GetDecoder();
        var text = new System.Text.StringBuilder();
        foreach (var chunk in chunks)
        {
            var count = decoder.GetCharCount(chunk.Data, flush: false);
            if (count == 0) continue;
            var chars = new char[count];
            decoder.GetChars(chunk.Data, chars, flush: false);
            text.Append(chars);
        }

        return text.ToString();
    }

    private static WorkerResponse TerminalList(JsonElement parameters)
    {
        var sessions = new List<TerminalSessionRecord>();
        foreach (var session in Manager.Sessions)
        {
            // TS 的 `terminal:list` 是 `listTerminalSessionRecords(true)` —— 同样带 buffer。
            sessions.Add(WithBuffer(session.Id, ToRecord(session)));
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

    /// <summary>把一段会话记录接上 buffer 文本（取不到就原样返回，不带这个字段）。</summary>
    private static TerminalSessionRecord WithBuffer(string id, TerminalSessionRecord record)
    {
        var buffer = Manager.SnapshotText(id);
        return buffer is null ? record : record with { Buffer = buffer };
    }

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
