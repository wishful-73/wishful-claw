param(
  [Parameter(Mandatory = $true)][int]$Hwnd,
  [Parameter(Mandatory = $true)][string]$Out
)

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$h = [IntPtr]$Hwnd
$TOP = [IntPtr](-1)
$NOTOP = [IntPtr](-2)
$flags = 0x0001 -bor 0x0002 -bor 0x0040   # NOSIZE | NOMOVE | SHOWWINDOW
[void][W]::SetWindowPos($h, $TOP, 0, 0, 0, 0, $flags)
[void][W]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 900

$r = New-Object W+RECT
[void][W]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left
$hgt = $r.Bottom - $r.Top
$bmp = New-Object System.Drawing.Bitmap $w, $hgt
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
[void][W]::SetWindowPos($h, $NOTOP, 0, 0, 0, 0, 0x0001 -bor 0x0002)
Write-Output "saved $Out ($w x $hgt) at $($r.Left),$($r.Top)"
