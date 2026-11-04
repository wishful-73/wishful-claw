param([Parameter(Mandatory = $true)][int]$TargetPid)

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class E {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$results = New-Object System.Collections.ArrayList
$cb = [E+EnumProc]{
  param($h, $l)
  $pid2 = 0
  [void][E]::GetWindowThreadProcessId($h, [ref]$pid2)
  if ($pid2 -eq $TargetPid) {
    $r = New-Object E+RECT
    [void][E]::GetWindowRect($h, [ref]$r)
    $cls = New-Object System.Text.StringBuilder 256
    [void][E]::GetClassName($h, $cls, 256)
    $txt = New-Object System.Text.StringBuilder 256
    [void][E]::GetWindowText($h, $txt, 256)
    [void]$results.Add([pscustomobject]@{
      Hwnd = $h; Class = $cls.ToString(); Title = $txt.ToString();
      Visible = [E]::IsWindowVisible($h);
      W = $r.Right - $r.Left; H = $r.Bottom - $r.Top; X = $r.Left; Y = $r.Top
    })
  }
  return $true
}
[void][E]::EnumWindows($cb, [IntPtr]::Zero)
$results | Sort-Object -Property W -Descending | Format-Table -AutoSize
