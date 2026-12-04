# T-560: live measurement of the ring on the user's actually-running installer
# (PID passed with -Pid). No sandbox, no launch, no click -- the window is already
# up and the ring is (per the user's screenshot) visible right now. Three steps:
#   [1] state     : rect / enabled / foreground / DWM extended frame bounds
#   [2] ring      : screen capture, cross-boundary colors, ring width per edge
#   [3] attribute : set 34 = NONE on the live window, re-shoot, compare
# The window is left with 34 = NONE (the desired state) and NOT topmost.
# ASCII only, same reason as installer-frame-probe.ps1.
[CmdletBinding()]
param(
  [int]$Pid0 = 0,
  [string]$OutDir = ""
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
if (-not $OutDir) { $OutDir = Join-Path $repo '.wishful-work\notes\frame-probe' }

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class LiveRing {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr h, IntPtr rc, IntPtr rgn, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, int msg, IntPtr wp, IntPtr lp);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out R v, int s);
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
}
'@
[LiveRing]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

$proc = Get-Process -Id $Pid0
$h = $proc.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "pid $Pid0 has no main window" }
"hwnd    : 0x{0:X}  ({1})" -f $h.ToInt64(), $proc.ProcessName

$r = New-Object LiveRing+R
[LiveRing]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Rt - $r.L; $ht = $r.B - $r.T
"rect    : {0},{1} {2}x{3}" -f $r.L, $r.T, $w, $ht
"style   : 0x{0:X8}  WS_THICKFRAME={1}" -f [LiveRing]::GetWindowLongW($h, -16), [bool]([LiveRing]::GetWindowLongW($h, -16) -band 0x00040000)
"enabled : {0}   visible: {1}" -f [LiveRing]::IsWindowEnabled($h), [LiveRing]::IsWindowVisible($h)
$fg = [LiveRing]::GetForegroundWindow()
"foreground: 0x{0:X}  (installer is foreground: {1})" -f $fg.ToInt64(), ($fg -eq $h)
$fb = New-Object LiveRing+R
$hrFb = [LiveRing]::DwmGetWindowAttribute($h, 9, [ref]$fb, 16)
if ($hrFb -eq 0) {
  "extframe: {0},{1} {2}x{3}  (thickness L={4} T={5} R={6} B={7})" -f $fb.L, $fb.T, ($fb.Rt - $fb.L), ($fb.B - $fb.T), ($r.L - $fb.L), ($r.T - $fb.T), ($fb.Rt - $r.Rt), ($fb.B - $r.B)
} else {
  "extframe: unavailable (hr=0x{0:X8})" -f $hrFb
}

# Bring to top without activating (the ring must be visible for the shot).
[LiveRing]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null   # HWND_TOPMOST, SWP_NOACTIVATE
Start-Sleep -Milliseconds 300

$pad = 24
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$cw = $w + 2 * $pad
$ch = $ht + 2 * $pad
$shotSize = New-Object System.Drawing.Size -ArgumentList $cw, $ch
function Shoot([string]$name) {
  $bmp = New-Object System.Drawing.Bitmap -ArgumentList $cw, $ch, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen(($r.L - $pad), ($r.T - $pad), 0, 0, $shotSize)
  $g.Dispose()
  $path = Join-Path $OutDir ("{0}-{1}.png" -f $name, $stamp)
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  return $bmp
}
function HexC([System.Drawing.Color]$c) { '#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B }
function RingScan([System.Drawing.Bitmap]$b) {
  # walk inward from the window edge at mid-edge, up to 20 px; report the run of
  # non-white pixels (the ring) and its color.
  $my = [int]($ht / 2); $mx = [int]($w / 2)
  $edges = @(
    @('left  ', $pad, ($pad + $my), 1, 0),
    @('right ', ($pad + $w - 1), ($pad + $my), -1, 0),
    @('top   ', ($pad + $mx), $pad, 0, 1),
    @('bottom', ($pad + $mx), ($pad + $ht - 1), 0, -1))
  foreach ($e in $edges) {
    $run = 0; $first = ''
    for ($i = 0; $i -lt 20; $i++) {
      $px = $e[1] + $i * $e[3]; $py = $e[2] + $i * $e[4]
      $c = $b.GetPixel($px, $py)
      if ($i -eq 0) { $first = HexC $c }
      if ($c.ToArgb() -ne [System.Drawing.Color]::White.ToArgb()) { $run++ } else { break }
    }
    ("  {0} : ring={1}px first={2}" -f $e[0], $run, $first)
  }
}
function CrossLine([System.Drawing.Bitmap]$b) {
  $my = [int]($ht / 2)
  $vals = @()
  for ($d = -8; $d -le 8; $d++) { $vals += (HexC $b.GetPixel(($pad + $d), ($pad + $my))) }
  "  left cross (-8 outside .. +8 inside): " + ($vals -join ' ')
}

"== [2] ring, as the user sees it =="
$b1 = Shoot 'live-ring-before'
RingScan $b1 | ForEach-Object { $_ }
CrossLine $b1 | ForEach-Object { $_ }
$b1.Dispose()

"== [3] set 34 = COLOR_NONE on the live window, re-shoot =="
$none = -2   # DWMWA_COLOR_NONE as signed int
$hrNone = [LiveRing]::DwmSetWindowAttribute($h, 34, [ref]$none, 4)
"set 34 = NONE : hr=0x{0:X8}" -f $hrNone
Start-Sleep -Milliseconds 400
$b2 = Shoot 'live-ring-after-none'
RingScan $b2 | ForEach-Object { $_ }
$b2.Dispose()

"== [4] set 34 = DEFAULT (ring should come back if the attribute still rules) =="
$def = -1   # DWMWA_COLOR_DEFAULT
$hrDef = [LiveRing]::DwmSetWindowAttribute($h, 34, [ref]$def, 4)
"set 34 = DEFAULT : hr=0x{0:X8}" -f $hrDef
Start-Sleep -Milliseconds 400
$b3 = Shoot 'live-ring-after-default'
RingScan $b3 | ForEach-Object { $_ }
$b3.Dispose()

"== [5] deep: child geometry + full edge crosses + repaint tests =="
[LiveRing]::DwmSetWindowAttribute($h, 34, [ref]$none, 4) | Out-Null
Start-Sleep -Milliseconds 400
$child = [LiveRing]::FindWindowExW($h, [IntPtr]::Zero, "#32770", $null)
if ($child -ne [IntPtr]::Zero) {
  $cr = New-Object LiveRing+R
  [LiveRing]::GetWindowRect($child, [ref]$cr) | Out-Null
  $cs = [LiveRing]::GetWindowLongW($child, -16); $cex = [LiveRing]::GetWindowLongW($child, -20)
  "child   : 0x{0:X} screen=({1},{2}) {3}x{4}  rel=({5},{6})  style=0x{7:X8} ex=0x{8:X8}" -f $child.ToInt64(), $cr.L, $cr.T, ($cr.Rt - $cr.L), ($cr.B - $cr.T), ($cr.L - $r.L), ($cr.T - $r.T), $cs, $cex
  $cc = [LiveRing]::FindWindowExW($child, [IntPtr]::Zero, $null, $null)
  $n = 0
  while ($cc -ne [IntPtr]::Zero -and $n -lt 3) { $cc = [LiveRing]::FindWindowExW($child, $cc, $null, $null); $n++ }
  "child grandchildren beyond first: $n"
} else { "child   : none" }

function EdgeCross([System.Drawing.Bitmap]$b) {
  $my = [int]($ht / 2); $mx = [int]($w / 2)
  foreach ($e in @(
      @('left  ', $pad, ($pad + $my), 1, 0),
      @('right ', ($pad + $w - 1), ($pad + $my), -1, 0),
      @('top   ', ($pad + $mx), $pad, 0, 1),
      @('bottom', ($pad + $mx), ($pad + $ht - 1), 0, -1))) {
    $vals = @()
    for ($i = 0; $i -le 15; $i++) { $vals += (HexC $b.GetPixel(($e[1] + $i * $e[3]), ($e[2] + $i * $e[4]))) }
    "  {0} px0..15: {1}" -f $e[0], ($vals -join ' ')
  }
}

$b4 = Shoot 'live-deep-current'
EdgeCross $b4 | ForEach-Object { $_ }
$b4.Dispose()

"-- force full repaint (RDW_INVALIDATE|ERASE|FRAME|ALLCHILDREN), re-shoot --"
[LiveRing]::RedrawWindow($h, [IntPtr]::Zero, [IntPtr]::Zero, 0x5) | Out-Null   # RDW_INVALIDATE|RDW_ERASE
[LiveRing]::RedrawWindow($h, [IntPtr]::Zero, [IntPtr]::Zero, 0x91) | Out-Null  # RDW_FRAME|RDW_ALLCHILDREN|RDW_UPDATENOW
Start-Sleep -Milliseconds 400
$b5 = Shoot 'live-deep-after-rdw'
EdgeCross $b5 | ForEach-Object { $_ }
$b5.Dispose()

"-- send WM_NCACTIVATE(TRUE) like a refocus would, re-shoot --"
[LiveRing]::SendMessageW($h, 0x0086, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null  # wParam=0: DefDlgProc paints NC in inactive colors
Start-Sleep -Milliseconds 200
[LiveRing]::SendMessageW($h, 0x0086, [IntPtr]1, [IntPtr]::Zero) | Out-Null
Start-Sleep -Milliseconds 400
$b6 = Shoot 'live-deep-after-ncact'
EdgeCross $b6 | ForEach-Object { $_ }
$b6.Dispose()

"== [6] leave the window in the fixed state (34 = NONE), drop topmost =="
[LiveRing]::DwmSetWindowAttribute($h, 34, [ref]$none, 4) | Out-Null
[LiveRing]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
"done. window left with 34 = NONE (hr=0x{0:X8})" -f $hrNone
