using MiniPty;
using WishfulClaw.Core.Protocol;

// 名字撞车：本文件所在的 `WishfulClaw.Worker.Terminal` 里也有一个 `PtySession`（刀 2a 的账本类型），
// 不写别名的话 `_session.Output` 会被解析到账本上去（编译报「PtyOutputBuffer 没有 ReadAsync」）。
using MiniPtySession = MiniPty.PtySession;

namespace WishfulClaw.Worker.Terminal;

/// <summary>
/// MiniPty 的薄封装：<b>只负责「起一个真 shell，把字节原样交出来」</b>，不记账、不解析、不发事件。
/// </summary>
/// <remarks>
/// <para>
/// 记账在 <see cref="PtySessionRegistry"/>（刀 2a），事件与 IPC 在 <c>TerminalModule</c>。
/// 分开的理由：这一层是唯一**必须真 spawn** 才能测的部分，把它压到最小，
/// 上面两层就能在不起进程的情况下断言（见 <c>tests/WishfulClaw.TerminalPtyRegistryRegressionTests</c>）。
/// </para>
/// <para>
/// **走 in-box ConPTY**：`PtyStartInfo.ConPty` 不设。out-of-band 那条路要额外带
/// `conpty.dll` + `OpenConsole.exe` 两个原生文件，而老大 16:58 定的是「先两个都在、
/// 确定可用再弃旧的」—— 多带两个原生文件对双轨期没有任何帮助。
/// </para>
/// </remarks>
public sealed class PtyBackend : IAsyncDisposable
{
    /// <summary>单次 read 的上限。与刀 0 探针一致；ConPTY 自己会把大块输出切成若干次给。</summary>
    private const int ReadBufferSize = 8 * 1024;

    private readonly MiniPtySession _session;
    private Task _pump = Task.CompletedTask;
    private int _disposed;

    private PtyBackend(MiniPtySession session)
    {
        _session = session;
    }

    /// <summary>本机能不能开 ConPTY（Windows 10 1809 以下不行）。</summary>
    public static bool IsSupported => Pty.IsSupported;

    /// <summary>子进程 pid。日志与排障用，不参与任何判据。</summary>
    public int ProcessId => _session.ProcessId;

    /// <summary>
    /// 起一个 shell。<paramref name="onOutput"/> 与 <paramref name="onExit"/> 都在**泵线程**上按序调用，
    /// 回调里不要做长阻塞 —— 它会顶住读，pty 的管道满了子进程就写不出来。
    /// </summary>
    /// <exception cref="InvalidOperationException">候选链全部起不来时抛出，消息里带每个候选的失败原因。</exception>
    public static PtyBackend Start(
        PtySessionSpec spec,
        Func<ReadOnlyMemory<byte>, ValueTask> onOutput,
        Func<int, ValueTask> onExit)
    {
        ArgumentNullException.ThrowIfNull(onOutput);
        ArgumentNullException.ThrowIfNull(onExit);

        var failures = new List<string>();
        foreach (var candidate in LaunchCandidates(spec.Shell))
        {
            try
            {
                var session = Pty.Start(new PtyStartInfo
                {
                    FileName = candidate,
                    // T-607：agent 起的 PowerShell 多带一句「关掉行内预测」（见 PtyLaunchArgs 的说明）。
                    // `-NoLogo` 仍然不许加 —— 那会改首屏输出，让两条轨道的 `tail` 不一致。
                    Arguments = [.. ResolveLaunchArgs(spec.Owner, candidate)],
                    WorkingDirectory = string.IsNullOrWhiteSpace(spec.Cwd) ? null : spec.Cwd,
                    Size = new PtySize(spec.Cols, spec.Rows),
                });

                var backend = new PtyBackend(session);
                // 泵在读端先挂上再返回：调用方拿到句柄时，第一批输出已经开始回调了。
                backend._pump = backend.PumpAsync(onOutput, onExit);
                return backend;
            }
            catch (Exception ex)
            {
                failures.Add($"{candidate}: {ex.GetType().Name}: {ex.Message}");
            }
        }

        throw new InvalidOperationException(
            "No terminal shell could be started. " + string.Join(" | ", failures));
    }

    /// <summary>把文本写进 pty 的 stdin（用户按键、agent 的命令都走这条）。</summary>
    public ValueTask WriteAsync(string data, CancellationToken cancellationToken = default)
        => _session.WriteInputAsync(data, System.Text.Encoding.UTF8, cancellationToken);

    /// <summary>改窗口尺寸。子进程已退出时是空操作，不抛（渲染层 resize 与退出天然会打架）。</summary>
    public void Resize(int cols, int rows) => _session.Resize(new PtySize(cols, rows));

    /// <summary>杀子进程（连带进程树，与 TS 侧 `pty.kill()` 的口径一致）。</summary>
    public void Kill()
    {
        try
        {
            _session.Kill();
        }
        catch (Exception ex)
        {
            // 已经退出的会话再 kill 会抛 —— 用户连点两次「关闭」就是常态，不是错误。
            WorkerLog.Debug($"pty kill on exited session ignored: {ex.GetType().Name}: {ex.Message}");
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

        try
        {
            _session.Kill();
        }
        catch
        {
            // 同上：退出竞态不报。
        }

        try
        {
            await _session.DisposeAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            WorkerLog.Warn($"pty dispose failed: {ex.GetType().Name}: {ex.Message}");
        }

        try
        {
            await _pump.ConfigureAwait(false);
        }
        catch
        {
            // 泵在 dispose 时被打断是正常的。
        }
    }

    private async Task PumpAsync(
        Func<ReadOnlyMemory<byte>, ValueTask> onOutput,
        Func<int, ValueTask> onExit)
    {
        var buffer = new byte[ReadBufferSize];
        try
        {
            while (true)
            {
                var read = await _session.Output.ReadAsync(buffer).ConfigureAwait(false);
                if (read <= 0) break;

                // 必须复制：下一轮 read 会覆盖 buffer，而回调可能把它交给缓冲/事件队列。
                await onOutput(buffer.AsMemory(0, read).ToArray()).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            // 会话结束时读会抛，MiniPty 与探针里都这么表现 —— 不是异常路径。
            WorkerLog.Debug($"pty read ended: {ex.GetType().Name}: {ex.Message}");
        }

        var exitCode = -1;
        try
        {
            await _session.WaitForExitAsync(CancellationToken.None).ConfigureAwait(false);
            exitCode = _session.ExitCode ?? -1;
        }
        catch (Exception ex)
        {
            WorkerLog.Debug($"pty wait-for-exit failed: {ex.GetType().Name}: {ex.Message}");
            if (_session.HasExited && _session.ExitCode is { } code) exitCode = code;
        }

        await onExit(exitCode).ConfigureAwait(false);
    }

    /// <summary>
    /// 起这一条候选时要带的参数（T-607）。
    /// </summary>
    /// <remarks>
    /// 归属（`Owner`）在建会话那一刻就是已知事实（见 <see cref="TerminalOwners"/>），
    /// 所以这里不猜 —— 只有 agent 起的 PowerShell tab 才多带「关掉行内预测」那一句。
    /// 候选链上某个候选不是 PowerShell（例如兜底到 `cmd.exe`）时自动退回空参数。
    /// </remarks>
    private static IReadOnlyList<string> ResolveLaunchArgs(string? owner, string candidate)
        => TerminalOwners.Normalize(owner) == TerminalOwners.Agent
            ? PtyLaunchArgs.ForAgentStarted(candidate)
            : PtyLaunchArgs.ForUserStarted();

    /// <summary>
    /// 启动候选链，逐项对齐 TS 侧 `getShellLaunchCandidates` 的 Windows 分支：
    /// 用户选的那个排第一，然后 `powershell.exe`、`pwsh.exe`、`ComSpec` 兜底。
    /// </summary>
    /// <remarks>
    /// T-567：`shell` 在进来之前已经由 <see cref="TerminalShellPreference.Resolve"/> 定过
    /// （没指定就取壳侧注入的 `WISHFUL_SHELL`），所以这里的首项通常是绝对路径。
    /// 它为空只说明「用户没选、壳侧也没注入」，那时从 `powershell.exe` 起步是既定行为。
    /// </remarks>
    private static IReadOnlyList<string> LaunchCandidates(string shell)
    {
        var candidates = new List<string>(4);
        void Add(string? value)
        {
            if (string.IsNullOrWhiteSpace(value)) return;
            var trimmed = value.Trim();
            if (!candidates.Contains(trimmed, StringComparer.OrdinalIgnoreCase)) candidates.Add(trimmed);
        }

        Add(shell);
        Add("powershell.exe");
        Add("pwsh.exe");
        Add(Environment.GetEnvironmentVariable("ComSpec"));
        Add("cmd.exe");
        return candidates;
    }
}
