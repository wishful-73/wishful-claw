// T-539 刀 0：常驻终端双轨探针（只量数，不接产品链路）
//
// 用法（在 scripts/probes/minpty-probe 下）：
//   dotnet run -- latency 30       敲键往返，30 次取 P50/P95
//   dotnet run -- behavior          PSReadLine / 历史 / Ctrl+C / 中文 四项语义
//   dotnet run -- all              上面两件一起跑
//
// 为什么要有这个文件：单据 §七 写死「探针不迁移」。没有一条可重复的命令，
// 结论就只能靠「我这台机器上看起来还行」—— 那是 T-553 那轮已经吃过亏的判断方式。
//
// 刻意不碰 src/host/terminal/terminal-handlers.ts 与 src/tauri/src/terminal.rs：
// 双轨期间旧终端是基准，探针一旦连进去就不叫基准了。

using System.Diagnostics;
using System.Text;
using MiniPty;

var mode = args.Length > 0 ? args[0] : "all";
var count = args.Length > 1 && int.TryParse(args[1], out var n) ? n : 30;

var shell = ResolveShell();
Console.WriteLine($"[probe] shell = {shell}");
Console.WriteLine($"[probe] os    = {Environment.OSVersion.VersionString}  arch={System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture}");
Console.WriteLine($"[probe] ConPTY in-box（不加载 conpty.dll，打包增量为 0 的前提）");

if (!Pty.IsSupported)
{
    Console.WriteLine("[probe] 本机不支持 ConPTY（Windows 10 1809 以下），探针中止");
    return 2;
}

await using var session = Pty.Start(new PtyStartInfo
{
    FileName = shell,
    Arguments = ["-NoLogo", "-NoProfile"],
    Size = new PtySize(120, 30),
    // 不设 ConPty：走 in-box。out-of-band 要 conpty.dll + OpenConsole.exe（打包多两个原生文件），
    // 本轮老大定的是「先两个都在」，不引入额外二进制。
});

var output = new OutputBuffer();
var reader = Task.Run(async () =>
{
    var buf = new byte[8192];
    try
    {
        while (true)
        {
            var read = await session.Output.ReadAsync(buf).ConfigureAwait(false);
            if (read <= 0) break;
            output.Append(buf.AsSpan(0, read));
        }
    }
    catch { /* 会话结束时读会抛，正常 */ }
});

await WaitQuiet(output, TimeSpan.FromMilliseconds(250), TimeSpan.FromSeconds(15));
Console.WriteLine($"[probe] 首个提示符到位，启动耗时 {output.LastChangeMs():F0} ms");

if (mode is "latency" or "all")
{
    await RunLatency(session, output, count);
}

if (mode is "behavior" or "all")
{
    await RunBehavior(session, output);
}

try { await session.WriteInputAsync("exit\r"); } catch { }
try { await session.WaitForExitAsync(new CancellationTokenSource(TimeSpan.FromSeconds(5)).Token); } catch { }
reader.Wait(TimeSpan.FromSeconds(2));
return 0;

// ---------------------------------------------------------------- latency

static async Task RunLatency(PtySession session, OutputBuffer output, int count)
{
    var samples = new List<double>(count);
    for (var i = 0; i < count; i++)
    {
        var marker = $"MK{7000 + i}";
        // 用拼接表达式，保证「完整 marker 字符串」不出现在回显里 ——
        // 否则量到的是「输入回显」而不是「命令执行结果送达」，数字会偏小一大截。
        var expr = "Write-Output ('M'+'K'+'" + (7000 + i) + "')";
        var sw = Stopwatch.StartNew();
        await session.WriteInputAsync(expr + "\r");
        var got = await output.WaitForAsync(marker, TimeSpan.FromSeconds(10));
        sw.Stop();
        if (!got)
        {
            Console.WriteLine($"[latency] 第 {i + 1} 次超时（10 秒没等到 {marker}）");
            continue;
        }
        samples.Add(sw.Elapsed.TotalMilliseconds);
    }

    if (samples.Count == 0)
    {
        Console.WriteLine("[latency] 没有有效样本");
        return;
    }

    samples.Sort();
    double Pct(double p) => samples[Math.Min(samples.Count - 1, (int)Math.Round(p / 100.0 * (samples.Count - 1)))];
    Console.WriteLine();
    Console.WriteLine($"[latency] n={samples.Count}  最慢={samples[^1]:F1}  最快={samples[0]:F1}");
    Console.WriteLine($"[latency] P50={Pct(50):F1} ms  P90={Pct(90):F1} ms  P95={Pct(95):F1} ms");
    Console.WriteLine("[latency] 参照 MiniPty README（同机不可比，只看量级）：in-box ≈ 11.8 ms / out-of-band ≈ 0.22 ms");
    Console.WriteLine("[latency] 注意：in-box 的往返由 ConPTY 自己的重绘帧调度决定，换库改不了它 —— 能改的只有 out-of-band");
}

// --------------------------------------------------------------- behavior

static async Task RunBehavior(PtySession session, OutputBuffer output)
{
    Console.WriteLine();
    Console.WriteLine("[behavior] 四项语义对照（判据：与现终端一致；不一致即迁移否决项）");

    // 1. 中文输出
    await session.WriteInputAsync("Write-Output ('中'+'文'+'测试')\r");
    var cnOk = await output.WaitForAsync("中文测试", TimeSpan.FromSeconds(10));
    Console.WriteLine($"[behavior] 1 中文输出      {(cnOk ? "ok" : "FAIL")}（期待「中文测试」）");

    // 2. PSReadLine / Tab 补全
    output.Clear();
    await session.WriteInputAsync("Get-Chi");
    await Task.Delay(300);
    await session.WriteInputAsync("\t");
    var tabOk = await output.WaitForAsync("Get-ChildItem", TimeSpan.FromSeconds(5));
    Console.WriteLine($"[behavior] 2 Tab 补全      {(tabOk ? "ok" : "FAIL")}（Get-Chi + Tab → Get-ChildItem）");
    // 清掉这一行
    await session.WriteInputAsync("\u001b");
    await Task.Delay(200);
    await session.WriteInputAsync("\r");
    await WaitQuiet(output, TimeSpan.FromMilliseconds(300), TimeSpan.FromSeconds(5));

    // 3. 历史回溯：↑ 后回车重跑 —— 判据是「输出里第二次出现 HIST9」，
    // 而不是「回显里含 HIST9」。回显受 ANSI 重绘影响，测的是 PSReadLine 的画法；
    // 重跑测的是「历史条目真的被取出来了」，那才是迁移要在意的语义。
    output.Clear();
    await session.WriteInputAsync("Write-Output ('H'+'I'+'ST9')\r");
    await output.WaitForAsync("HIST9", TimeSpan.FromSeconds(10));
    await WaitQuiet(output, TimeSpan.FromMilliseconds(200), TimeSpan.FromSeconds(5));
    output.Clear();
    await session.WriteInputAsync("\u001b[A");   // ↑
    await Task.Delay(400);
    await session.WriteInputAsync("\r");          // 回车重跑
    var histOk = await output.WaitForAsync("HIST9", TimeSpan.FromSeconds(5));
    Console.WriteLine($"[behavior] 3 历史回溯      {(histOk ? "ok" : "FAIL")}（↑ + 回车应重跑上一条命令）");
    await WaitQuiet(output, TimeSpan.FromMilliseconds(300), TimeSpan.FromSeconds(5));

    // 4. Ctrl+C 只取消当前行，shell 还活着
    //    判据是「中断后 3 秒内能跑通新命令」—— 中断没生效的话，ALIVE1 要等
    //    Start-Sleep 的 30 秒才可能出来，3 秒超时必 FAIL。
    //    ^C / Cancel 文本只作附带信息：ConPTY 下 PSReadLine 经常不把它写回输出。
    output.Clear();
    await session.WriteInputAsync("Start-Sleep -Seconds 30\r");
    await Task.Delay(500);
    var sw = Stopwatch.StartNew();
    await session.WriteInputAsync("\u0003");     // Ctrl+C
    await Task.Delay(200);
    var sawMarker = output.Contains("^C") || output.Contains("Cancel");
    output.Clear();
    await session.WriteInputAsync("Write-Output ('A'+'L'+'IVE1')\r");
    var alive = await output.WaitForAsync("ALIVE1", TimeSpan.FromSeconds(3));
    sw.Stop();
    Console.WriteLine($"[behavior] 4 Ctrl+C        {(alive ? "ok" : "FAIL")}（中断后 {sw.ElapsedMilliseconds} ms 内新命令可跑；输出里有 ^C/Cancel：{sawMarker}）");
}

// ------------------------------------------------------------------ utils

static string ResolveShell()
{
    if (!OperatingSystem.IsWindows()) return "/bin/sh";
    var pwsh7 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "PowerShell", "7", "pwsh.exe");
    return File.Exists(pwsh7) ? pwsh7 : "powershell.exe";
}

static async Task WaitQuiet(OutputBuffer output, TimeSpan quiet, TimeSpan timeout)
{
    var sw = Stopwatch.StartNew();
    while (sw.Elapsed < timeout)
    {
        if (output.HasAny() && output.SinceLastChange() >= quiet.TotalMilliseconds) return;
        await Task.Delay(25);
    }
}

/// <summary>输出缓冲：探针只看「某段字符串到了没有」「多久没新字节」。</summary>
sealed class OutputBuffer
{
    private readonly StringBuilder _sb = new();
    private readonly object _lock = new();
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private double _lastChangeMs;

    public void Append(ReadOnlySpan<byte> bytes)
    {
        var text = Encoding.UTF8.GetString(bytes);
        lock (_lock)
        {
            _sb.Append(text);
            _lastChangeMs = _clock.Elapsed.TotalMilliseconds;
        }
    }

    public void Clear()
    {
        lock (_lock) _sb.Clear();
    }

    public bool HasAny()
    {
        lock (_lock) return _sb.Length > 0;
    }

    public double LastChangeMs()
    {
        lock (_lock) return _lastChangeMs;
    }

    public double SinceLastChange() => _clock.Elapsed.TotalMilliseconds - LastChangeMs();

    public bool Contains(string needle)
    {
        lock (_lock) return _sb.ToString().Contains(needle, StringComparison.Ordinal);
    }

    /// <summary>等到 needle 出现；返回是否等到（探针里超时是结论，不是异常）。</summary>
    public async Task<bool> WaitForAsync(string needle, TimeSpan timeout)
    {
        var sw = Stopwatch.StartNew();
        while (sw.Elapsed < timeout)
        {
            if (Contains(needle)) return true;
            await Task.Delay(2);
        }
        return Contains(needle);
    }
}
