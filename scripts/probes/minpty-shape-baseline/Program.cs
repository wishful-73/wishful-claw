// 「同形状」AOT 基线：结构照着 minpty-probe 写，只是把 Pty 换成 Process。
// 用它和 minpty-probe 的 exe 相减，才是 MiniPty 真正带进来的体积。
using System.Diagnostics;
using System.Text;

var sb = new StringBuilder();
var sw = Stopwatch.StartNew();

using var proc = Process.Start(new ProcessStartInfo
{
    FileName = OperatingSystem.IsWindows() ? "powershell.exe" : "/bin/sh",
    Arguments = OperatingSystem.IsWindows() ? "-NoLogo -NoProfile -Command \"Write-Output ('M'+'K'+'1')\"" : "-c 'echo MK1'",
    RedirectStandardOutput = true,
    RedirectStandardError = true,
    UseShellExecute = false,
})!;

var text = await proc.StandardOutput.ReadToEndAsync();
sb.Append(text);
await proc.WaitForExitAsync();
sw.Stop();

Console.WriteLine($"{sb.Length} chars in {sw.ElapsedMilliseconds} ms");
