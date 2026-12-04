# T-560: end-to-end verification of the grey ring fix on the REAL user flow.
# Launches the packaged setup.exe plainly (no /D=, exactly like the user does), clicks the
# "install now" button so the stop-the-app confirmation popup appears, measures the installer's
# edges (a) at rest, (b) with the popup up, (c) after a manual WM_NCACTIVATE(TRUE) while the
# popup is up -- the moment the old build painted the persistent #F0F0F0 band -- then answers
# the popup with NO so the installer quits without installing anything.
# Safety: the popup is only answered after its button texts are read and a NO-looking button
# ("否" / "No") is found; otherwise the script aborts without touching anything.
# ASCII only (NSIS/makensis toolchain chokes on UTF-8 BOM in .cmd).
[CmdletBinding()]
param(
  [string]$Setup = "",
  [string]$OutDir = ""
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
if (-not $Setup) { $Setup = Join-Path $repo 'release\WishfulWork-2.0.13-x64-setup.exe' }
if (-not $OutDir) { $OutDir = Join-Path $repo '.wishful-work\notes\frame-probe' }

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class RealFlow {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, int m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, int m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint rel);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
}
'@
[RealFlow]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
function Shoot([IntPtr]$h, [string]$name) {
  $r = New-Object RealFlow+R
  [RealFlow]::GetWindowRect($h, [ref]$r) | Out-Null
  $w = $r.Rt - $r.L; $ht = $r.B - $r.T; $pad = 24
  [RealFlow]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null
  Start-Sleep -Milliseconds 250
  $bmp = New-Object System.Drawing.Bitmap -ArgumentList ($w + 2 * $pad), ($ht + 2 * $pad), ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen(($r.L - $pad), ($r.T - $pad), 0, 0, (New-Object System.Drawing.Size -ArgumentList ($w + 2 * $pad), ($ht + 2 * $pad)))
  $g.Dispose()
  $bmp.Save((Join-Path $OutDir ("{0}-{1}.png" -f $name, $stamp)), [System.Drawing.Imaging.ImageFormat]::Png)
  [RealFlow]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
  return $bmp
}
function EdgeCross([System.Drawing.Bitmap]$b) {
  $pad = 24
  $w = $b.Width - 2 * $pad; $ht = $b.Height - 2 * $pad
  $my = [int]($ht / 2); $mx = [int]($w / 2)
  foreach ($e in @(
      @('left  ', $pad, ($pad + $my), 1, 0),
      @('right ', ($pad + $w - 1), ($pad + $my), -1, 0),
      @('top   ', ($pad + $mx), $pad, 0, 1),
      @('bottom', ($pad + $mx), ($pad + $ht - 1), 0, -1))) {
    $vals = @()
    for ($i = 0; $i -le 11; $i++) {
      $c = $b.GetPixel(($e[1] + $i * $e[3]), ($e[2] + $i * $e[4]))
      $vals += ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B)
    }
    ("  {0} px0..11: {1}" -f $e[0], ($vals -join ' '))
  }
}

"== [1] launch the packaged setup, plainly =="
$proc = Start-Process -FilePath $Setup -PassThru
$hwnd = [IntPtr]::Zero
foreach ($i in 1..60) {
  Start-Sleep -Milliseconds 250
  $proc.Refresh()
  if ($proc.HasExited) { throw "setup exited during launch" }
  if ($proc.MainWindowHandle -ne [IntPtr]::Zero) { $hwnd = $proc.MainWindowHandle; break }
}
if ($hwnd -eq [IntPtr]::Zero) { throw "no main window after 15s" }
"hwnd: 0x{0:X}  pid: {1}" -f $hwnd.ToInt64(), $proc.Id
Start-Sleep -Milliseconds 1500   # let the welcome page paint

"== [2] baseline edges (just launched) =="
$b = Shoot $hwnd 'realflow-baseline'
EdgeCross $b | ForEach-Object { $_ }
$b.Dispose()

"== [3] click the install button (id 0x4B9), popup should appear =="
$button = [RealFlow]::GetDlgItem($hwnd, 0x4B9)
if ($button -eq [IntPtr]::Zero) { throw "install button not found" }
[RealFlow]::PostMessageW($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null   # BM_CLICK
$popup = [IntPtr]::Zero
foreach ($i in 1..40) {
  Start-Sleep -Milliseconds 100
  $found = [IntPtr]::Zero
  $cb = [RealFlow+EnumProc] { param($h, $lp)
    $cls = New-Object System.Text.StringBuilder 64
    [RealFlow]::GetClassNameW($h, $cls, 64) | Out-Null
    if ($cls.ToString() -eq '#32770') {
      $pid2 = 0
      [RealFlow]::GetWindowThreadProcessId($h, [ref]$pid2) | Out-Null
      if ($pid2 -eq $proc.Id) { $script:found = $h; return $false }
    }
    return $true
  }
  [RealFlow]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  if ($found -ne [IntPtr]::Zero) { $popup = $found; break }
}
if ($popup -eq [IntPtr]::Zero) { throw "confirmation popup did not appear" }
$text = New-Object System.Text.StringBuilder 512
[RealFlow]::GetWindowTextW($popup, $text, 512) | Out-Null
"popup: 0x{0:X}  title: {1}" -f $popup.ToInt64(), $text.ToString()
$owner = [RealFlow]::GetWindow($popup, 4)   # GW_OWNER
"popup owner is the installer: {0}   installer enabled: {1}" -f ($owner -eq $hwnd), [RealFlow]::IsWindowEnabled($hwnd)

"== [4] edges with the popup up (owner disabled + deactivated) =="
$b = Shoot $hwnd 'realflow-popup-up'
EdgeCross $b | ForEach-Object { $_ }
$b.Dispose()

"== [5] THE CRITICAL SAMPLE: manual WM_NCACTIVATE(TRUE) while the popup is up =="
# The old build painted the persistent #F0F0F0 band exactly here. Expect all white now.
[RealFlow]::SendMessageW($hwnd, 0x0086, [IntPtr]1, [IntPtr]::Zero) | Out-Null
Start-Sleep -Milliseconds 400
$b = Shoot $hwnd 'realflow-ncactivate-true'
EdgeCross $b | ForEach-Object { $_ }
$b.Dispose()

"== [6] answer the popup with NO (installer quits, nothing is installed) =="
$noButton = [IntPtr]::Zero
$btnTexts = @()
$enumBtn = [RealFlow+EnumProc] { param($h, $lp)
  $cls = New-Object System.Text.StringBuilder 64
  [RealFlow]::GetClassNameW($h, $cls, 64) | Out-Null
  if ($cls.ToString() -eq 'Button') {
    $t = New-Object System.Text.StringBuilder 128
    [RealFlow]::GetWindowTextW($h, $t, 128) | Out-Null
    $script:btnTexts += $t.ToString()
    if ($t.ToString() -match '^(否|No)') { $script:noButton = $h }
  }
  return $true
}
[RealFlow]::EnumChildWindows($popup, $enumBtn, [IntPtr]::Zero) | Out-Null
"popup buttons: " + ($btnTexts -join ' | ')
if ($noButton -eq [IntPtr]::Zero) { throw "NO button not found -- aborting without answering, close the popup by hand" }
[RealFlow]::PostMessageW($noButton, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null   # BM_CLICK
Start-Sleep -Milliseconds 600
"installer still running after NO: {0}" -f (-not $proc.HasExited)
Start-Sleep -Seconds 2
"installer exited: {0}" -f $proc.HasExited

"== [7] the user's running app must still be alive =="
$app = Get-Process -Name 'wishful-work' -ErrorAction SilentlyContinue
"app processes: " + (($app | ForEach-Object { "$($_.Id) $($_.Path)" }) -join '; ')
"done."
