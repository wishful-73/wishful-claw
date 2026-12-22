using System.Buffers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using WishfulClaw.Contracts;
using WishfulClaw.Core.Protocol;

namespace WishfulClaw.Agent;

// 超标待拆分（2026-12-03，行数以实际为准）：按「请求组」拆 ——
//   start / read / stop / list 四组各一个文件（partial class），
//   `TryGetSessions` 与 `adapt()` 形状兼容层单独一份（T-569 两种回执形状）。
// 拆不动的原因：四个请求组共用 `SendReverseAsync` 请求-回执脚手架与
// 同一套错误文案（模型看到的话术必须一致），搬走就得把脚手架也拆成共享类型，
// 而共享类型一旦同步漂移，就会重演 T-569「一头改一头没改」。
// 本轮（T-571）不碰这个文件的结构，只登记欠账。

/// <summary>
/// Terminal tool executor: start / read / stop a long-lived process in the user's bottom terminal dock.
///
/// Routed through the Main process as a reverse-request (terminal:start / read / stop) rather than
/// spawned here, because the point of the tool is a process the user can see and touch: the shell
/// forwards it to the worker's C# ConPTY sessions behind the dock (T-632 removed the old Node
/// backend), so the agent's process lands in the same list as the user's own terminals — same buffer,
/// same tab, same kill path.
///
/// Unlike <see cref="AgentRuntimeSshToolExecutor"/> this is always local. A remote PTY would be a
/// second, invisible session type; SSH projects keep their own terminal story untouched.
/// </summary>
public static class AgentRuntimeTerminalExecutor
{
    private static readonly HashSet<string> TerminalToolNames = new(StringComparer.Ordinal)
    {
        "Terminal"
    };

    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    // ── Detection ──

    /// <summary>
    /// Checks if the tool name is the terminal tool.
    /// </summary>
    public static bool IsTerminalTool(string toolName)
    {
        return TerminalToolNames.Contains(toolName);
    }

    // ── Execution ──

    /// <summary>
    /// Dispatches on the requested action. Each action is a separate Main-process reverse-request.
    /// </summary>
    public static async Task<(string Output, bool IsError)> ExecuteAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var action = JsonHelpers.GetString(call.Input, "action")?.Trim().ToLowerInvariant();

        return action switch
        {
            // T-568：`write` 与 `start` 同一个实现 —— 同一条命令已在跑就 attach、跑完了就往
            // 同一个 shell 里重敲。「start」在复用时词不达意（明明没启动任何东西），
            // 所以对外主推 `write`；`start` 留作别名，不打断已有调用与旧会话。
            "start" or "write" => await StartAsync(call, runParameters, context, cancellationToken),
            "read" => await ReadAsync(call, context, cancellationToken),
            "stop" => await StopAsync(call, context, cancellationToken),
            // T-569：查询。默认只看本会话，`all: true` 看全部；`owner` 区分谁开的。
            "list" => await ListAsync(call, runParameters, context, cancellationToken),
            "get" => await GetAsync(call, context, cancellationToken),
            // T-587：把底部面板抬起来（用户说「我想看看」时）。不碰进程、不新建 tab。
            "show" => await ShowAsync(call, runParameters, context, cancellationToken),
            // T-656：一次性登记终端结束回执，立即返回，不阻塞本轮。
            "watch" => await WatchAsync(call, runParameters, context, cancellationToken),
            _ => (EncodeError("Missing or invalid 'action'. Use 'write', 'read', 'stop', 'list', 'get', 'show', or 'watch'."), true)
        };
    }

    private static async Task<(string Output, bool IsError)> StartAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var input = call.Input;
        var command = JsonHelpers.GetString(input, "command")?.Trim();
        if (string.IsNullOrWhiteSpace(command))
        {
            return (EncodeError("Missing 'command' field — it is required when action is 'write'."), true);
        }

        // The bottom dock filters tabs by session, so a terminal started without a session id would
        // run with nothing pointing at it. Same rule the goal tools already enforce.
        var sessionId = JsonHelpers.GetString(runParameters, "sessionId")?.Trim();
        if (string.IsNullOrWhiteSpace(sessionId))
        {
            return (EncodeError("No active session — a terminal belongs to a session and cannot be written to outside one."), true);
        }

        // Working directory: explicit cwd, else the session's working folder.
        var cwd = JsonHelpers.GetString(input, "cwd")?.Trim();
        if (string.IsNullOrWhiteSpace(cwd))
        {
            cwd = JsonHelpers.GetString(runParameters, "workingFolder")?.Trim();
        }

        var shell = JsonHelpers.GetString(input, "shell")?.Trim();
        var title = JsonHelpers.GetString(input, "title")?.Trim();
        var projectId = JsonHelpers.GetString(runParameters, "projectId")?.Trim();

        // T-573 刀 6（老大 2026-12-03 17:48）：**是否复用由这个参数决定**，不猜命令在不在跑。
        // 带了就写进那个 tab，没带就新建 —— 不能在这里吞掉，否则 handler 永远只会新建。
        var targetTerminalId = JsonHelpers.GetString(input, "terminalId")?.Trim();

        var request = CreateJsonObject(writer =>
        {
            writer.WriteString("command", command);
            writer.WriteString("sessionId", sessionId);
            if (!string.IsNullOrWhiteSpace(targetTerminalId))
                writer.WriteString("terminalId", targetTerminalId);
            if (!string.IsNullOrWhiteSpace(cwd))
                writer.WriteString("cwd", cwd);
            if (!string.IsNullOrWhiteSpace(shell))
                writer.WriteString("shell", shell);
            if (!string.IsNullOrWhiteSpace(title))
                writer.WriteString("title", title);
            if (!string.IsNullOrWhiteSpace(projectId))
                writer.WriteString("projectId", projectId);

            // env passes through as written: Main owns sanitizing the override names and filtering
            // undefined values, so there is no second opinion to hold here.
            if (input.ValueKind == JsonValueKind.Object
                && input.TryGetProperty("env", out var env)
                && env.ValueKind == JsonValueKind.Object)
            {
                writer.WritePropertyName("env");
                env.WriteTo(writer);
            }
        });

        WorkerLog.Debug($"agent terminal start session={MaskId(sessionId)} commandLen={command.Length}");

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:start", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal start failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to start terminal: {ex.Message}"), true);
        }

        if (!JsonHelpers.GetBool(response, "success", false))
        {
            return (EncodeError(JsonHelpers.GetString(response, "error") ?? "Failed to start terminal."), true);
        }

        var terminalId = JsonHelpers.GetString(response, "terminalId") ?? string.Empty;
        var status = JsonHelpers.GetString(response, "status") ?? "running";
        var reused = JsonHelpers.GetBool(response, "reused", false);

        WorkerLog.Debug($"agent terminal start done terminal={MaskId(terminalId)} reused={reused} status={status}");

        if (string.IsNullOrEmpty(terminalId))
        {
            return (EncodeError("Terminal start returned no terminalId."), true);
        }

        var output = ProjectStartResult(response, command);

        // A process that has already exited is not an error: the output is the answer, and the
        // caller reads 'status' to tell the two apart.
        return (output, false);
    }

    private static async Task<(string Output, bool IsError)> ReadAsync(
        AgentRuntimeNativeToolCall call,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var terminalId = JsonHelpers.GetString(call.Input, "terminalId")?.Trim();
        if (string.IsNullOrWhiteSpace(terminalId))
        {
            return (EncodeError("Missing 'terminalId' field — it is required when action is 'read'."), true);
        }

        var request = CreateJsonObject(writer => writer.WriteString("terminalId", terminalId));

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:read", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal read failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to read terminal: {ex.Message}"), true);
        }

        if (!JsonHelpers.GetBool(response, "success", false))
        {
            return (EncodeError(JsonHelpers.GetString(response, "error") ?? "Failed to read terminal."), true);
        }

        var status = JsonHelpers.GetString(response, "status") ?? "running";
        var text = JsonHelpers.GetString(response, "text") ?? string.Empty;
        var exitCode = JsonHelpers.GetInt(response, "exitCode", -1);
        // 同 start：`commandExitCode` 是 T-304 的判据，read 不报等于判据断在半路。
        var commandExitCode = JsonHelpers.GetIntNullable(response, "commandExitCode");

        var output = EncodeJsonObject(writer =>
        {
            writer.WriteString("terminalId", terminalId);
            writer.WriteString("status", status);
            if (exitCode >= 0)
                writer.WriteNumber("exitCode", exitCode);
            if (commandExitCode.HasValue)
                writer.WriteNumber("commandExitCode", commandExitCode.Value);
            writer.WriteString("text", text);
        });

        return (output, false);
    }

    /// <summary>
    /// `list`：枚举终端会话（T-569）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// **默认只列本会话**，与 dock 的 tab 过滤口径一致；`all: true` 才列全部。
    /// 为什么默认要限：不分会话时，多开几个会话的 agent 会互相看到对方的 tab，
    /// 而它看不到那些 tab 的上下文，很容易拿错 id。
    /// </para>
    /// <para>
    /// **不返回 buffer**：`terminal/list` 底层是带上百 KB 的，一个 tab 就可能把上下文打爆。
    /// 要看输出用 `read` 或 `get`。
    /// </para>
    /// </summary>
    private static async Task<(string Output, bool IsError)> ListAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var all = JsonHelpers.GetBool(call.Input, "all", false);

        // 会话归谁看：**`call.Input` 上看不到它** —— schema 不暴露 `sessionId`，模型不会传。
        // 曾经这里只读 `call.Input`，于是该值恒空 → 过滤条件永假 → 一行都不过滤，
        // `all: true` 形同虚设（T-570 缺陷 1，2026-12-03 真机取证）。
        // 与 `StartAsync` 对齐：模型显式给了就用它的（保留跨会话查看的能力），否则回落本轮运行参数。
        var sessionId = JsonHelpers.GetString(call.Input, "sessionId")?.Trim();
        if (string.IsNullOrEmpty(sessionId))
        {
            sessionId = JsonHelpers.GetString(runParameters, "sessionId")?.Trim();
        }

        var request = CreateJsonObject(writer =>
        {
            if (!string.IsNullOrEmpty(sessionId))
            {
                writer.WriteString("sessionId", sessionId);
            }
        });

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:list", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal list failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to list terminals: {ex.Message}"), true);
        }

        if (!TryGetSessions(response, out var sessionsElement, out var shapeReason))
        {
            // 这条以前是静默的，真出问题时日志里什么都看不到。形状对不上属于契约漂移，必须留痕。
            WorkerLog.Warn($"agent terminal list unexpected shape: kind={response.ValueKind} reason={shapeReason}");
            return (EncodeError(shapeReason), true);
        }

        var total = sessionsElement.GetArrayLength();
        var listed = 0;
        var output = EncodeJsonObject(writer =>
        {
            writer.WriteNumber("total", total);
            writer.WriteStartArray("sessions");
            foreach (var session in sessionsElement.EnumerateArray())
            {
                var owner = JsonHelpers.GetString(session, "owner") ?? "unknown";
                if (!ShouldListSession(session, all, sessionId))
                {
                    continue;
                }

                listed += 1;
                writer.WriteStartObject();
                writer.WriteString("terminalId", JsonHelpers.GetString(session, "id") ?? string.Empty);
                writer.WriteString("title", JsonHelpers.GetString(session, "title") ?? string.Empty);
                writer.WriteString("owner", owner);
                writer.WriteString("status",
                    JsonHelpers.GetBool(session, "isRunning", false) ? "running" : "exited");
                var cwd = JsonHelpers.GetString(session, "cwd");
                if (!string.IsNullOrEmpty(cwd))
                {
                    writer.WriteString("cwd", cwd);
                }

                var sid = JsonHelpers.GetString(session, "sessionId");
                if (!string.IsNullOrEmpty(sid))
                {
                    writer.WriteString("sessionId", sid);
                }

                writer.WriteEndObject();
            }

            writer.WriteEndArray();
            writer.WriteNumber("listed", listed);
        });

        return (output, false);
    }

    /// <summary>
    /// `list` 是否该把这个会话列出来（T-570 缺陷 1）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 三条规则，顺序有意义：
    /// </para>
    /// <list type="number">
    /// <item>`all: true` → 全列；</item>
    /// <item>没有会话 id 可依据 → 全列（**不静默返回空**：宁多勿漏，漏了就是「工具凭空看不见东西」）；</item>
    /// <item>否则只列归属本会话的。注：**不按 `owner` 筛** —— `owner` 是「谁开的」，
    /// 不是「属于哪个会话」，混用会让用户在面板里开的 tab 对 agent 隐形（T-569 判据 4）。</item>
    /// </list>
    /// <para>
    /// 抽成纯函数是因为旧的错误在这里是**静默的**：`sessionId` 恒空导致过滤条件永假，
    /// 一行都不过滤，而回执看起来完全正常 —— 只有直接喂参数才能断言。
    /// </para>
    /// </remarks>
    internal static bool ShouldListSession(JsonElement session, bool all, string? sessionId)
    {
        if (all) return true;
        if (string.IsNullOrEmpty(sessionId)) return true;

        return string.Equals(
            JsonHelpers.GetString(session, "sessionId"), sessionId, StringComparison.Ordinal);
    }

    /// <summary>
    /// 从 `terminal:list` 的回执里取出会话数组（T-569）。
    /// </summary>
    /// <remarks>
    /// <para>
    /// 同一条 method 在两条通道上**形状不同**，必须都收：
    /// </para>
    /// <list type="number">
    /// <item>worker 自己的 `terminal/list` 回 `{sessions: [...]}`；</item>
    /// <item>壳侧 `terminal::handle` 会过 `adapt()`，为对齐渲染层（TS 的 `terminal:list` 直接回
    /// 数组）把结果拍成**裸数组**。</item>
    /// </list>
    /// <para>
    /// 只认对象时发生过什么（2026-12-03）：壳把裸数组塞进 `result` 回来，这里判成「不是
    /// `{sessions}`」→ 直接返回兜底句 `Failed to list terminals.`，**既没抛也没打日志**。
    /// 现场表现就是「壳收到请求后一片空白，只说列表失败」。
    /// </para>
    /// <para>
    /// 抽成纯函数是为了能直接喂两种形状断言 —— 这类缺陷不抛异常、不改状态，只让工具静默变空，
    /// 只有钉住形状才防得住第二次。
    /// </para>
    /// </remarks>
    internal static bool TryGetSessions(
        JsonElement response,
        out JsonElement sessions,
        out string reason)
    {
        if (response.ValueKind == JsonValueKind.Array)
        {
            sessions = response;
            reason = string.Empty;
            return true;
        }

        if (response.ValueKind == JsonValueKind.Object)
        {
            if (response.TryGetProperty("sessions", out var inner) &&
                inner.ValueKind == JsonValueKind.Array)
            {
                sessions = inner;
                reason = string.Empty;
                return true;
            }

            reason = JsonHelpers.GetString(response, "error") ?? "Failed to list terminals.";
            sessions = default;
            return false;
        }

        reason = "Failed to list terminals.";
        sessions = default;
        return false;
    }

    /// <summary>
    /// `get`：按 id 取一个会话现在的状态（T-569）。**只读**，不敲任何命令。
    /// </summary>
    /// <remarks>
    /// 参数名要翻译：agent 侧一贯叫 `terminalId`，而底层 `terminal/get` 读的是 `id`。
    /// 这种差异不往模型身上推 —— 模型不该记两套名字。
    /// </remarks>
    private static async Task<(string Output, bool IsError)> GetAsync(
        AgentRuntimeNativeToolCall call,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var terminalId = JsonHelpers.GetString(call.Input, "terminalId")?.Trim();
        if (string.IsNullOrWhiteSpace(terminalId))
        {
            return (EncodeError("Missing 'terminalId' field — it is required when action is 'get'."), true);
        }

        // 底层 `terminal/get` 与 `terminal/create` 同一个 handler，字段名是 `id`。
        var request = CreateJsonObject(writer => writer.WriteString("id", terminalId));

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:get", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal get failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to get terminal: {ex.Message}"), true);
        }

        // 两个后端的形状不一样：worker 回 `{session, error}`，sidecar 回 `{success, session}`。
        // 这里两条都认 —— 否则切一次后端工具就空回。
        var error = JsonHelpers.GetString(response, "error");
        // 先看 `success:false`（sidecar 侧的形状）。worker 不写这个字段，所以只判它"存在且为 false"。
        if (response.ValueKind == JsonValueKind.Object &&
            response.TryGetProperty("success", out var successElement) &&
            successElement.ValueKind == JsonValueKind.False)
        {
            return (EncodeError(error ?? "Failed to get terminal."), true);
        }

        if (!response.TryGetProperty("session", out var session) ||
            session.ValueKind != JsonValueKind.Object)
        {
            return (EncodeError(error ?? "Terminal not found"), true);
        }

        var owner = JsonHelpers.GetString(session, "owner") ?? "unknown";
        var output = EncodeJsonObject(writer =>
        {
            writer.WriteString("terminalId", JsonHelpers.GetString(session, "id") ?? terminalId);
            writer.WriteString("title", JsonHelpers.GetString(session, "title") ?? string.Empty);
            writer.WriteString("owner", owner);
            writer.WriteString("status",
                JsonHelpers.GetBool(session, "isRunning", false) ? "running" : "exited");
            var cwd = JsonHelpers.GetString(session, "cwd");
            if (!string.IsNullOrEmpty(cwd))
            {
                writer.WriteString("cwd", cwd);
            }

            var exitCode = JsonHelpers.GetInt(session, "exitCode", -1);
            if (exitCode >= 0)
            {
                writer.WriteNumber("exitCode", exitCode);
            }
        });

        return (output, false);
    }

    /// <summary>
    /// `watch`：给一个终端登记一次性结束回执（T-656）。立即返回，不等待任务结束。
    /// </summary>
    private static async Task<(string Output, bool IsError)> WatchAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var input = call.Input;
        var terminalId = JsonHelpers.GetString(input, "terminalId")?.Trim();
        if (string.IsNullOrWhiteSpace(terminalId))
        {
            return (EncodeError("Missing 'terminalId' field — it is required when action is 'watch'."), true);
        }

        var until = JsonHelpers.GetString(input, "until")?.Trim().ToLowerInvariant();
        if (until is not ("exit" or "idle"))
        {
            return (EncodeError("Missing or invalid 'until' field — use 'exit' or 'idle' when action is 'watch'."), true);
        }

        int? idleMs = null;
        if (input.ValueKind == JsonValueKind.Object
            && input.TryGetProperty("idleMs", out var idleElement)
            && idleElement.ValueKind != JsonValueKind.Null)
        {
            if (idleElement.ValueKind != JsonValueKind.Number || !idleElement.TryGetInt32(out var parsed))
            {
                return (EncodeError("'idleMs' must be an integer."), true);
            }

            if (until == "idle"
                && parsed is < TerminalWatchLimits.MinIdleMs or > TerminalWatchLimits.MaxIdleMs)
            {
                return (EncodeError(
                    $"'idleMs' must be between {TerminalWatchLimits.MinIdleMs} and {TerminalWatchLimits.MaxIdleMs}."), true);
            }

            idleMs = parsed;
        }

        var sessionId = JsonHelpers.GetString(runParameters, "sessionId")?.Trim();
        var request = CreateJsonObject(writer =>
        {
            writer.WriteString("terminalId", terminalId);
            if (!string.IsNullOrWhiteSpace(sessionId))
                writer.WriteString("sessionId", sessionId);
            writer.WriteString("until", until);
            if (idleMs.HasValue)
                writer.WriteNumber("idleMs", idleMs.Value);
        });

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:watch", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal watch failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to watch terminal: {ex.Message}"), true);
        }

        if (!JsonHelpers.GetBool(response, "success", false))
        {
            return (EncodeError(JsonHelpers.GetString(response, "error") ?? "Failed to watch terminal."), true);
        }

        var replaced = JsonHelpers.GetBool(response, "replaced", false);
        var effectiveIdleMs = JsonHelpers.GetIntNullable(response, "idleMs");
        WorkerLog.Debug($"agent terminal watch registered terminal={MaskId(terminalId)} until={until} replaced={replaced}");

        var output = EncodeJsonObject(writer =>
        {
            writer.WriteBoolean("watching", true);
            writer.WriteString("terminalId", terminalId);
            writer.WriteString("until", until);
            if (effectiveIdleMs.HasValue)
                writer.WriteNumber("idleMs", effectiveIdleMs.Value);
            writer.WriteBoolean("replaced", replaced);
            writer.WriteString(
                "note",
                "Watching in the background. End this turn normally; a terminal task receipt will wake this session when the watch condition fires.");
        });

        return (output, false);
    }

    /// <summary>
    /// `show`：把底部终端面板显示出来（T-587）。**只显示，不新建、不改状态**。
    /// </summary>
    /// <remarks>
    /// 存在的理由：面板改成默认不自动弹出后，「用户在哪儿看」就成了个需要回答的问题。
    /// 而用户往往不知道有这个面板 —— 他说「我想看看」，这句话就是授权，
    /// 由它触发一次显式显示，而不是让每个 `terminal:created` 无条件抢注意力。
    /// </remarks>
    private static async Task<(string Output, bool IsError)> ShowAsync(
        AgentRuntimeNativeToolCall call,
        JsonElement runParameters,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var terminalId = JsonHelpers.GetString(call.Input, "terminalId")?.Trim();
        var sessionId = JsonHelpers.GetString(runParameters, "sessionId")?.Trim();

        var request = CreateJsonObject(writer =>
        {
            if (!string.IsNullOrWhiteSpace(terminalId))
                writer.WriteString("terminalId", terminalId);
            if (!string.IsNullOrWhiteSpace(sessionId))
                writer.WriteString("sessionId", sessionId);
        });

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:show", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal show failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to show terminal panel: {ex.Message}"), true);
        }

        var output = EncodeJsonObject(writer =>
        {
            writer.WriteBoolean("shown", JsonHelpers.GetBool(response, "shown", false));
            var id = JsonHelpers.GetString(response, "terminalId");
            if (!string.IsNullOrEmpty(id)) writer.WriteString("terminalId", id);
            writer.WriteString("note", "Bottom terminal panel is now open. No process was started or touched.");
        });

        return (output, false);
    }

    /// <summary>
    /// 把宿主 `terminal/start` 的回执投影成模型看到的那一小块（T-304 / T-343 / T-584）。
    ///
    /// 为什么单独抽出来：这一层已经丢过两次字段 —— T-304 丢了 `commandExitCode` 与 `commandRunning`，
    /// 然后 `EncodeJsonObject` 里没有对应的 `Write`。抽成纯函数才能直接喂一份宿主回执去断言。
    ///
    /// `reused` 必须**总是**写（true / false 都写）：缺省会让模型去猜自己是拿到了一个新 shell
    /// 还是接回了上一个，而这两种情形下 `tail` 的含义不同（复用时可能接着上一轮没读到的输出）。
    /// </summary>
    public static string ProjectStartResult(JsonElement response, string command)
    {
        var terminalId = JsonHelpers.GetString(response, "terminalId") ?? string.Empty;
        var status = JsonHelpers.GetString(response, "status") ?? "running";
        var reused = JsonHelpers.GetBool(response, "reused", false);
        var tail = JsonHelpers.GetString(response, "tail") ?? string.Empty;
        var exitCode = JsonHelpers.GetInt(response, "exitCode", -1);
        // Main owns the wording because it owns the reason: "attached to the running process" and
        // "typed it in again after an interrupt" are different answers to the same call.
        var note = JsonHelpers.GetString(response, "note") ?? string.Empty;

        // T-304：命令自己的退出码与 shell 的 exitCode 是两件事。
        // T-584（2026-12-04）：`commandRunning` 已整个退役，两边都不再产生它。
        var commandExitCode = JsonHelpers.GetIntNullable(response, "commandExitCode");

        return EncodeJsonObject(writer =>
        {
            writer.WriteString("terminalId", terminalId);
            writer.WriteString("status", status);
            writer.WriteBoolean("reused", reused);
            if (exitCode >= 0)
                writer.WriteNumber("exitCode", exitCode);
            if (commandExitCode.HasValue)
                writer.WriteNumber("commandExitCode", commandExitCode.Value);
            writer.WriteString("command", command);
            writer.WriteString("tail", tail);
            if (!string.IsNullOrEmpty(note))
            {
                writer.WriteString("note", note);
            }
        });
    }

    private static async Task<(string Output, bool IsError)> StopAsync(
        AgentRuntimeNativeToolCall call,
        IWorkerRequestContext context,
        CancellationToken cancellationToken)
    {
        var terminalId = JsonHelpers.GetString(call.Input, "terminalId")?.Trim();
        if (string.IsNullOrWhiteSpace(terminalId))
        {
            return (EncodeError("Missing 'terminalId' field — it is required when action is 'stop'."), true);
        }

        var request = CreateJsonObject(writer => writer.WriteString("terminalId", terminalId));

        // T-569：先问一眼归属再停 —— `terminal:stop` 的回执里没有 owner（两个后端都没有），
        // 不先查的话，模型停完也不知道自己碰的是用户的 tab 还是自己开的。
        // 这一步失败不当阻塞：查不到也照停，只是回执里不带 owner。
        var owner = await TryGetOwnerAsync(context, terminalId, cancellationToken);

        JsonElement response;
        try
        {
            response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:stop", request, cancellationToken);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"agent terminal stop failed: {ex.GetType().Name}: {ex.Message}");
            return (EncodeError($"Failed to stop terminal: {ex.Message}"), true);
        }

        if (!JsonHelpers.GetBool(response, "success", false))
        {
            return (EncodeError(JsonHelpers.GetString(response, "error") ?? "Failed to stop terminal."), true);
        }

        WorkerLog.Debug($"agent terminal stop done terminal={MaskId(terminalId)} owner={owner ?? "?"}");

        return (EncodeJsonObject(writer =>
        {
            writer.WriteString("terminalId", terminalId);
            writer.WriteString("status", "stopped");
            if (!string.IsNullOrEmpty(owner))
            {
                writer.WriteString("owner", owner);
            }
        }), false);
    }

    /// <summary>
    /// 取一个会话的 `owner`（T-569）。任何一步失败都返回 null —— 这是**锦上添花**，
    /// 不能因为查归属失败就把 `stop` 本身搅黄了。
    /// </summary>
    private static async Task<string?> TryGetOwnerAsync(
        IWorkerRequestContext context,
        string terminalId,
        CancellationToken cancellationToken)
    {
        try
        {
            var request = CreateJsonObject(writer => writer.WriteString("id", terminalId));
            var response = await AgentRuntimeReverseRequests.RequestAsync(
                context, "terminal:get", request, cancellationToken);
            if (response.ValueKind != JsonValueKind.Object ||
                !response.TryGetProperty("session", out var session) ||
                session.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            return JsonHelpers.GetString(session, "owner");
        }
        catch (Exception ex)
        {
            WorkerLog.Debug($"agent terminal owner lookup failed terminal={MaskId(terminalId)}: {ex.GetType().Name}");
            return null;
        }
    }

    // ── Helpers ──

    private static string EncodeError(string message)
    {
        return EncodeJsonObject(writer => writer.WriteString("error", message));
    }

    private static string EncodeJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writeProperties(writer);
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static JsonElement CreateJsonObject(Action<Utf8JsonWriter> writeProperties)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writeProperties(writer);
            writer.WriteEndObject();
        }
        using var document = JsonDocument.Parse(buffer.WrittenMemory);
        return document.RootElement.Clone();
    }

    private static string MaskId(string? id)
    {
        if (string.IsNullOrEmpty(id))
            return "(none)";
        if (id.Length <= 8)
            return id[..4] + "****";
        return id[..4] + "****" + id[^4..];
    }
}
