param(
    [Parameter(Mandatory = $true)][int]$ProcId,
    [Parameter(Mandatory = $true)][int]$Cmd
)

$sig = @'
using System;
using System.Runtime.InteropServices;
public class W {
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr h, int c);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

$p = Get-Process -Id $ProcId -ErrorAction Stop
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) {
    Write-Error "process $ProcId has no main window handle"
    exit 1
}
[void][W]::ShowWindow($h, $Cmd)
Write-Output "ShowWindow($Cmd) -> pid=$ProcId handle=$h"
