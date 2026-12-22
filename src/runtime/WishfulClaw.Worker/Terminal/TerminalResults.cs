namespace WishfulClaw.Worker.Terminal;

// 终端域的**对外形状**（回执 record）。从 `TerminalManager.cs` 原样搬出，成员一个没改 ——
// 2026-12-03 拆的，唯一原因是那边撞了 500 行门禁（T-573 刀 5 的注释把它推过去）。
// 边界取「纯声明 vs 有行为」：这些 record 没有一个方法，而 manager 那一半全是方法。

/// <summary>`terminal:output` 的载荷：与 TS 侧 <c>TerminalOutputEvent</c> 同名同义。</summary>
public sealed record TerminalOutputEvent(string Id, string Data, long Seq);

/// <summary>`terminal:exit` 的载荷。C# 侧没有信号概念（ConPTY 只给退出码），`signal` 恒缺省。</summary>
public sealed record TerminalExitEvent(string Id, int ExitCode);

/// <summary>一个会话的对外记录，字段对着 TS 侧 <c>toSessionRecord</c>。</summary>
/// <remarks>
/// <c>Buffer</c> 是刀 2c 补的：TS 侧 <c>terminal:get</c> 恒带 buffer（<c>getTerminalSessionSnapshot</c>），
/// 渲染层重载窗口后靠它把 xterm 画回原样。<b>默认 null ⇒ 不进 JSON</b>（源生成器的
/// <c>WhenWritingNull</c>），所以不带 buffer 的调用方形状不变。
/// </remarks>
public sealed record TerminalSessionRecord(
    string Id,
    string Shell,
    string Cwd,
    int Cols,
    int Rows,
    long CreatedAt,
    bool IsRunning,
    string Title,
    string? SessionId,
    string? ProjectId,
    int? ExitCode,
    string? Owner = null,
    string? Buffer = null);

/// <summary>
/// `terminal/read` 的返回 —— 形状对着 TS 侧 `handleTerminalRead` 的回执，不是对着 `terminal/get`。
/// </summary>
/// <remarks>
/// <para>
/// 读它的是 worker 里的 agent executor（`AgentRuntimeTerminalExecutor.ReadAsync`），
/// 它按 `success` / `terminalId` / `status` / `text` 投影给模型。刀 2c 里这里曾回
/// `{ id, chunks }` —— 形状不对不会报错，只会**恒**回「Failed to read terminal.」，
/// 因为 executor 读不到 `success` 就走了失败分支（2026-12-03 老大在 dev 实测到）。
/// </para>
/// <para>
/// `CommandExitCode` 双轨期不报（与 `TerminalStartResult` 同口径）：
/// C# 侧没有哨兵判据，报 `false` 会让模型以为命令没在跑。
/// T-584（2026-12-04）：`CommandRunning` 已整个退役，两边都不再产生它。
/// </para>
/// </remarks>
public sealed record TerminalReadResult(
    bool Success,
    string? TerminalId,
    string? Status,
    string? Text,
    int? ExitCode,
    string? Note,
    string? Error);

/// <summary>
/// `terminal/resize` 的返回。字段对着 TS 侧 resize handler：`{ success, unchanged? }` / `{ error }`。
/// </summary>
/// <remarks>
/// `unchanged` 不是装饰：TS 侧同一尺寸就不碰 pty（T-274 §5.5），因为 Windows 上
/// PSReadLine 收到 resize 会把当前输入行整个重画一遍，而重画是纯增量写进 pty 流的 ——
/// 多余的一次 resize 就会让缓冲里多一份「prompt + 已输入命令」。
/// </remarks>
public sealed record TerminalResizeResult(bool Success, bool Unchanged, string? Error);

/// <summary>`terminal/list` 的返回。</summary>
public sealed record TerminalListResult(IReadOnlyList<TerminalSessionRecord> Sessions);

/// <summary>
/// `terminal/create` / `terminal/get` 的返回。失败时 `session` 为空、`error` 带原因 ——
/// 与 TS 侧「返回 `{ error }` 而不是抛」一致，调用方要把它变成一句给用户看的话。
/// </summary>
public sealed record TerminalSessionResult(TerminalSessionRecord? Session, string? Error);

/// <summary>
/// `terminal/start` 的返回 —— 形状对着 TS 侧 `handleTerminalStart` 的回执，因为读它的是
/// worker 里的 agent executor（`AgentRuntimeTerminalExecutor.ProjectStartResult`），
/// 它按 `success` / `terminalId` / `status` / `reused` / `tail` / `note` 投影给模型。
/// </summary>
/// <remarks>
/// `Reused` 是 `bool?`：失败时 TS 不写这个字段，而 `false` 与「没有这个字段」对模型是两句话
/// （一个是新 shell，一个是根本没起）。`WhenWritingNull` 会把 null 略掉，形状正好对上。
/// <para>
/// T-568 补了 `Note`：executor 的 <c>ProjectStartResult</c> 会读它（「tail 可能接着上一轮没读到的输出」
/// 与「这就是刚起的 shell」对模型是两句话），原来 C# 侧不发 —— 又一个「读得到、写不出」的坑。
/// </para>
/// <para>
/// T-584（2026-12-04）：`CommandRunning` 退役。它是一个靠沉默窗口猜的「命令还在跑吗」，
/// 猜错就是同一条命令多跑一遍；退役后模型要看命令结没结束，只能读 `read` 的尾部输出。
/// </para>
/// </remarks>
public sealed record TerminalStartResult(
    bool Success,
    string? TerminalId,
    string? Status,
    bool? Reused,
    string? Tail,
    int? ExitCode,
    string? Error,
    string? Note = null);

/// <summary>`terminal/stop` 的返回 —— TS 侧是 `{ success, terminalId, status: 'stopped' }`。</summary>
public sealed record TerminalStopResult(bool Success, string? TerminalId, string? Status, string? Error);

/// <summary>终端长任务订阅（T-656）的一次性回执。</summary>
public sealed record TerminalWatchResult(
    bool Success,
    string? TerminalId,
    string? Until,
    int? IdleMs,
    bool Replaced,
    string? Error);

/// <summary>`terminal:task-end` 的载荷：订阅的一次性结束回执（T-656）。</summary>
public sealed record TerminalTaskEndEvent(
    string TerminalId,
    string? SessionId,
    string Title,
    string Reason,
    int? ExitCode,
    string Tail,
    string Until,
    long At);

/// <summary>`terminal:task-end.reason` 的取值，跨 C# / TS / 测试同口径。</summary>
public static class TerminalTaskEndReasons
{
    public const string Exited = "exited";
    public const string Idle = "idle";
    public const string Stopped = "stopped";
    public const string Closed = "closed";
}

