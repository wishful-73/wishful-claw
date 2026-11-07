param(
    [Parameter(Mandatory = $true)][int]$ProcId
)

# Send WM_SYSCOMMAND + SC_MINIMIZE to the top-level window.
# This goes through the system-menu command path, which is closer to
# clicking the taskbar button than ShowWindow(SW_MINIMIZE) is.
# Used to check whether both paths behave the same.
$sig = @'
using System;
using System.Runtime.InteropServices;
public class WM {
    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

$p = Get-Process -Id $ProcId -ErrorAction Stop
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) {
    Write-Error "process $ProcId has no main window handle"
    exit 1
}
# WM_SYSCOMMAND = 0x0112, SC_MINIMIZE = 0xF020
[void][WM]::SendMessage($h, 0x0112, [IntPtr]0xF020, [IntPtr]::Zero)
Write-Output "WM_SYSCOMMAND/SC_MINIMIZE -> pid=$ProcId"
