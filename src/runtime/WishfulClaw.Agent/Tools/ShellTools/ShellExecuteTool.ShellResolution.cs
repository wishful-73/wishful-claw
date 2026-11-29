using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using WishfulClaw.Core.Tools;
using static WishfulClaw.Agent.Tools.ToolHelpers;

namespace WishfulClaw.Agent.Tools.ShellTools;

public sealed partial class ShellExecuteTool
{
    // ── Shell resolution (adapted from WishfulClaw ShellTools.ResolveLaunch) ──



    private static ShellLaunch ResolveLaunch(string? preferredShell)

    {

        // Priority: per-call 'shell' param > env WISHFUL_SHELL > platform default

        var envShell = Environment.GetEnvironmentVariable("WISHFUL_SHELL")?.Trim();

        var effective = !string.IsNullOrEmpty(preferredShell) ? preferredShell : envShell;



        foreach (var launch in GetShellLaunchCandidates(effective))

        {

            if (OperatingSystem.IsWindows())

            {

                // T-527 刀 1：只认「真的存在」的 shell。旧实现见 PowerShell 名字就放行、不查在不在，
                // 机器上没有 pwsh 时会拿一个不存在的解释器硬跑，报错还不可读。
                if (ShellExists(launch.Shell))

                    return launch;

            }

            else if (File.Exists(launch.Shell))

            {

                return launch;

            }

        }



        return OperatingSystem.IsWindows()

            ? new ShellLaunch("powershell.exe", [])

            : new ShellLaunch("/bin/sh", []);

    }



    private static IEnumerable<ShellLaunch> GetShellLaunchCandidates(string? preferredShell)

    {

        var preferred = preferredShell?.Trim();



        if (OperatingSystem.IsWindows())

        {

            // User-specified shell first

            if (!string.IsNullOrEmpty(preferred))

            {

                yield return new ShellLaunch(preferred, []);

            }

            // Windows default: PowerShell (most capable for scripting)

            yield return new ShellLaunch("powershell.exe", []);

            // pwsh (PowerShell 7+)

            yield return new ShellLaunch("pwsh.exe", []);

            // cmd.exe as last-resort fallback

            yield return new ShellLaunch(

                Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe", []);

            yield break;

        }



        // Unix: try preferred → $SHELL → zsh → bash → sh

        foreach (var shell in new[]

        {

            preferred,

            Environment.GetEnvironmentVariable("SHELL"),

            "/bin/zsh",

            "/bin/bash",

            "/bin/sh"

        })

        {

            if (string.IsNullOrWhiteSpace(shell))

            {

                continue;

            }



            yield return new ShellLaunch(shell, shell == "/bin/sh" ? [] : ["-i"]);

        }

    }



    private static IEnumerable<string> GetLaunchArgs(ShellLaunch launch, string command)

    {

        if (OperatingSystem.IsWindows())

        {

            if (IsPowerShell(launch.Shell))

            {

                // Prepend chcp 65001 to force UTF-8 console output,

                // then set OutputEncoding so PowerShell pipes UTF-8 too.

                var wrappedCommand =

                    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +

                    "$OutputEncoding = [System.Text.Encoding]::UTF8; " +

                    command;

                return ["-NoLogo", "-NoProfile", "-Command", wrappedCommand];

            }

            // cmd.exe — read output with system ANSI code page (GBK/936)

            // instead of trying to force UTF-8, which is unreliable for piped

            // output from legacy programs. No chcp needed.

            return ["/d", "/s", "/c", command];

        }



        // Unix: interactive flags from launch + -lc command

        return launch.Args.Concat(["-lc", command]);

    }



    private static Encoding? _systemEncoding;



    /// <summary>

    /// Get the system ANSI code page encoding (e.g. GBK/936 on Chinese Windows).

    /// Falls back to UTF-8 if the code page is not available.

    /// </summary>

    private static Encoding GetSystemEncoding()

    {

        if (_systemEncoding is not null) return _systemEncoding;



        // Ensure code page providers are registered (needed on .NET Core/.NET 5+)

        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);



        try

        {

            // GetACP() returns the system ANSI code page (936 for Chinese)

            var codePage = GetSystemCodePage();

            _systemEncoding = Encoding.GetEncoding(codePage);

        }

        catch

        {

            _systemEncoding = Encoding.UTF8;

        }



        return _systemEncoding;

    }



    [System.Runtime.InteropServices.DllImport("kernel32.dll")]

    private static extern uint GetACP();



    private static int GetSystemCodePage()

    {

        try { return (int)GetACP(); }

        catch { return 0; }

    }



    /// <summary>
    /// T-527 刀 1：判断一个候选 shell 是否真的能用。
    /// 裸名（powershell.exe / pwsh.exe / cmd.exe）去 PATH 里逐个找；带目录的（数据目录里的 pwsh、
    /// 用户自填的 custom）按文件系统判。旧实现对 PowerShell 名字一律放行、不查存在，
    /// 于是「选 pwsh 只在终端生效」的另一半根就在这里 —— 机器上没有 pwsh 也不会回落，直接拿死路径去跑。
    /// </summary>
    private static bool ShellExists(string shell)

    {

        if (string.IsNullOrWhiteSpace(shell)) return false;

        var isPath = shell.Contains(Path.DirectorySeparatorChar)

                     || shell.Contains(Path.AltDirectorySeparatorChar)

                     || (OperatingSystem.IsWindows() && shell.Contains(':'));

        if (isPath) return File.Exists(shell);



        // 裸名：Windows 上无扩展就补 .exe，逐个 PATH 目录找
        var names = OperatingSystem.IsWindows()

            ? (Path.HasExtension(shell) ? new[] { shell } : new[] { shell, shell + ".exe" })

            : new[] { shell };



        var pathVar = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;

        foreach (var dir in pathVar.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))

        {

            foreach (var name in names)

            {

                try

                {

                    if (File.Exists(Path.Combine(dir.Trim(), name))) return true;

                }

                catch { /* 非法路径片段跳过 */ }

            }

        }



        return false;

    }



    private static bool IsPowerShell(string shell)

    {

        var name = Path.GetFileName(shell).ToLowerInvariant();

        return name is "powershell.exe" or "powershell" or "pwsh.exe" or "pwsh";

    }


}
