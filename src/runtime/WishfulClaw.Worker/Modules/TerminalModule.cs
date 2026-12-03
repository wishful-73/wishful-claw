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

    /// <summary>
    /// 往已有 tab 写完命令后等回显的时间（与 TS 侧 `COMMAND_ECHO_WAIT_MS` 同值）。
    /// </summary>
    /// <remarks>
    /// 不等就会回一个空 tail —— 调用方分不清是「写进去了但还没吐字」还是「根本没写进去」。
    /// 而这段等待同时也让新输出落进游标，tail 与后续 read 才能拼成完整一圈（不重不漏）。
    /// 副作用：静默窗口可能刚好被这段时间刷过，所以回执里的 `commandRunning` 会偏保守，
    /// 它本来就只用于告知，不参与决策（T-573 刀 6）。
    /// </remarks>
    private const int CommandEchoWaitMs = 150;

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

        // T-573 刀 5（老大 2026-12-03 16:12）：**出口不做任何文本处理**。
        // 命令与反馈都原样交给模型；我们自己的参数（sessionId / 状态 / 退出码）走结构化字段，
        // 不进文本，所以也就不存在「从文本里剔除」这个动作。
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
    /// ## 复用规则（老大 2026-12-03 17:48 定 —— 取代 T-568 那套“猜命令在不在跑”）
    /// </para>
    /// <para>
    /// > 「是否复用旧 tab 由参数决定：首次写入没带终端标识就创建终端并返回标识；
    /// > 二次写入如果带旧终端标识，就往旧终端写。至于能不能写进去 —— 正在跑的站点只能写
    /// > ctrl+c，正常命令写不进去，该报错就报错。」
    /// </para>
    /// <para>
    /// 所以这里**不再猜“命令还在不在跑”**：带 `terminalId` 就往那个 tab 的 stdin 写，
    /// 不带就新建一个。上一版靠「静默窗口 + 同命令文本」推断是否复用，
    /// 结果一条 `Start-Sleep 15` 在模型往返一次后就被当成已完成，**同一条命令真跑了两遍**
    /// （2026-12-03 17:45 dev 实测）。根因不是窗口调窄了，而是这个判断本身就是猜。
    /// </para>
    /// <para>
    /// 判错也不会造成重复执行：shell 自己就是唯一真相 —— 命令跑着时写进去的行会排到它后面，
    /// 人在某站点里敲 ctrl+c 同理。我们报错、报 tail，不替 shell 断言。
    /// </para>
    /// <para>
    /// ## 为什么 tail 要占掉一次增量游标
    /// </para>
    /// <para>
    /// TS 侧一样：start 先 `readTerminalOutput` 再把结果当 tail 返回，所以第一次 `read`
    /// 不会把同一段再报一遍。占游标是为了让「start 的 tail + 后面 read 的 text」拼起来
    /// 正好是完整输出，不重不漏。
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

        // 老大 2026-12-03 17:48：**是否复用由参数决定，不猜命令在不在跑。**
        // 带了 terminalId 就往那个 tab 写（写不进去就是 shell 自己的事，如实报错），
        // 不带就新建一个。同步给调用方之前那三套推断全删了 ——
        // `Start-Sleep 15` 那种命令被当成已完成、真的重跑一遍，就是推断猜出来的。
        var targetId = GetString(parameters, "terminalId");
        if (!string.IsNullOrWhiteSpace(targetId))
        {
            return await WriteIntoExistingAsync(targetId, spec, context).ConfigureAwait(false);
        }

        var (session, error) = await Manager.CreateWithCommandAsync(spec, context).ConfigureAwait(false);
        if (session is null)
        {
            return StartFail(error ?? "Failed to start terminal");
        }

        return StartOk(session, reused: false, note: null, commandRunning: Manager.CommandRunningOf(session.Id));
    }

    /// <summary>
    /// 往一个**已有的** tab 里写（老大 17:48 定的复用规则里那半条）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 这里不判断“它是否在跑”：那个判断只能靠猜（锚点已退役、静默窗口已证不可靠）。
    /// 写进去之后 shell 会自己排队 —— 正在跑的命令不让位，用户看到的和模型看到的一致。
    /// </para>
    /// <para>
    /// 三种失败必须如实报，不静默新建（那会让调用方以为写进了旧 tab，实际另开了一个）：
    /// ① 账本里没有这个 id；② 这条 tab 的 shell 已退出；③ 写入抛异常 / 返回 false。
    /// </para>
    /// </remarks>
    private static async Task<WorkerResponse> WriteIntoExistingAsync(
        string terminalId, PtySessionSpec spec, IWorkerRequestContext context)
    {
        if (!Manager.TryGet(terminalId, out var session))
        {
            return StartFail($"Terminal not found: {terminalId}");
        }

        if (!session.IsRunning)
        {
            return StartFail($"Terminal has exited: {terminalId}");
        }

        // spec.Command 在上面已经判过非空了（TerminalStart 开头），这里只是让编译器也接受。
        var written = await Manager.SubmitIntoAsync(terminalId, spec.Command!, context.CancellationToken)
            .ConfigureAwait(false);
        if (!written)
        {
            return StartFail($"Failed to write into terminal: {terminalId}");
        }

        // 写进去之后给 shell 一点时间回显。不给就会回一个空 tail，
        // 调用方分不清是“写进去了但还没吐字”还是“根本没写进去”（T-570 第五节同型）。
        await Task.Delay(CommandEchoWaitMs).ConfigureAwait(false);

        // T-573 刀 5：tail 原样，不做任何文本处理。
        //
        // 文案要求（T-573 刀 6 §8.2）：**不能断言「已经跑完」**。我们不知道那个 tab 里刚才
        // 是什么状态 —— shell 自己是唯一真相，而我们只做了一件事：把命令写进去。
        return StartOk(session, reused: true, note:
            "Typed into the terminal you named. Whether anything was still running there was not " +
            "checked — the shell decides what happens next. The tail starts where your last read " +
            "stopped, so it may begin with output from what was already running there.",
            commandRunning: Manager.CommandRunningOf(terminalId));
    }

    /// <summary>把一条 start 回执按 executor 读的字段组装出来（新建与复用共用）。</summary>
    /// <param name="commandRunning">
    /// 这条 tab 最近提交的命令看着还在跑吗。**它是启发式，不是事实**：
    /// 沉默窗口过了就当跑完了，`Start-Sleep 120` 中途会被算成完成。
    /// 老大 2026-12-03 17:45 实测到「同一条命令跑了两遍」就是拿它当决策依据的结果，
    /// 所以它只出现在回执里告诉模型一声，**不再驱动 attach / 重敲**（T-573 刀 6）。
    /// </param>
    private static WorkerResponse StartOk(PtySession session, bool reused, string? note, bool? commandRunning = null)
    {
        // T-573 刀 5（老大 2026-12-03 16:12）：tail 就是这一屏原样输出，不出手处理。
        var tail = DrainFreshText(session.Id);
        return WorkerResponse.Json(
            new TerminalStartResult(
                Success: true,
                TerminalId: session.Id,
                Status: session.IsRunning ? "running" : "exited",
                Reused: reused,
                Tail: tail,
                ExitCode: session.ExitCode,
                Error: null,
                CommandRunning: commandRunning,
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

    private static TerminalSessionRecord ToRecord(PtySession session) => Manager.ToRecord(session);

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
