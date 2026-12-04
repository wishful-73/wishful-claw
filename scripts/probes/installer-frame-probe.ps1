# T-560: forensics for the grey ring around the installer's first page.
#
# The doc (docs/plans/t3-iter-15/requirements/T-560.md) forbids guessing: four
# previous attempts at this same band (T-326 / T-372) all assumed "system
# hairline" and the band came back. So this probe measures instead:
#
#   1. window rect / client rect / dpi            -- is the client area bigger
#                                                    than the page that fills it?
#   2. every child window's rect                  -- where the page (nsDialogs
#                                                    child dialog) actually ends
#   3. GCLP_HBRBACKGROUND of both windows         -- non-zero means WM_ERASEBKGND
#                                                    falls through to a class brush,
#                                                    and that brush is COLOR_3DFACE
#                                                    (#F0F0F0) = "uniform light grey"
#   4. a PrintWindow capture (PNG, kept)          -- the pixels themselves
#   5. a scan of the first N px from each edge    -- ring width + exact colour
#
# The judgement is written down, not eyeballed: the ring is "the class brush" only
# if the sampled colour equals COLOR_3DFACE and the brush is non-zero. If instead
# the ring is white-but-not-#FFFFFF or matches the brand artwork, the cause is a
# different one and the doc has to change -- do not "fix" it by guessing.
#
# The installer is launched with /D= into a sandbox directory, and the registry /
# shortcut state is snapshotted + restored by scripts/probe-install-sandbox.mjs,
# so a probe run can never leave the real machine's uninstall entry or Start-menu
# shortcut pointing at a temp directory (that is exactly T-561).
#
# NOTE: this file is intentionally pure ASCII. PowerShell 5.1 decodes .ps1 files
# without BOM as the system ANSI code page (GBK here); CJK bytes would break the
# parse. Chinese notes live in the requirement doc.
#
# Usage:
#   pwsh -NoProfile -File scripts/probes/installer-frame-probe.ps1
#   ... -Exe src\tauri\target\release\nsis\x64\nsis-output.exe -EdgePx 12
#   ... -KeepOpen          # leave the window up for a human to look at
#   ... -SkipSnapshot      # only if a snapshot was already taken this session

[CmdletBinding()]
param(
  [string]$Exe = "",
  [string]$OutDir = "",
  [int]$EdgePx = 10,
  [int]$SettleMs = 1200,
  [int]$TimeoutSec = 90,
  [switch]$KeepOpen,
  [switch]$SkipSnapshot
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))

if (-not $Exe) {
  $Exe = Join-Path $repo 'src\tauri\target\release\nsis\x64\nsis-output.exe'
}
if (-not $OutDir) {
  $OutDir = Join-Path $repo '.wishful-work\notes\frame-probe'
}
if (-not (Test-Path -LiteralPath $Exe)) {
  throw "installer not found: $Exe  (build it with: npm run build:tauri:bundle)"
}
if (-not (Test-Path -LiteralPath $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$reportPath = Join-Path $OutDir "frame-$stamp.txt"
$pngPath = Join-Path $OutDir "frame-$stamp.png"
$log = New-Object System.Collections.Generic.List[string]
function Emit([string]$s) {
  $script:log.Add($s) | Out-Null
  Write-Host $s
}

# ---- native ---------------------------------------------------------------
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class FrameProbe {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetClassLongPtr(IntPtr h, int index);
  [DllImport("user32.dll")] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int index);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr h, IntPtr rect, IntPtr region, uint flags);
  [DllImport("user32.dll")] public static extern bool EnableWindow(IntPtr h, bool enable);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  // Separate method name on purpose: PowerShell cannot disambiguate two overloads
  // that differ only in the type behind [ref].
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
  public static extern int DwmGetWindowAttributeDword(IntPtr h, int attr, out int value, int size);
  // 6f: attribute 34 is write-only, so the SET path is the only way to talk to it.
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  public const int GCLP_HBRBACKGROUND = -10;
  public const int DWMWA_BORDER_COLOR = 34;
  public const int DWMWA_COLOR_NONE = unchecked((int)0xFFFFFFFE);
  public const int DWMWA_COLOR_DEFAULT = unchecked((int)0xFFFFFFFF);

  // T-560: hand focus to somebody else and the ring shows up. Pick a real visible
  // top-level window that is not the installer -- the probe's own console may be
  // hidden, so assuming "my own window" is not good enough.
  public static IntPtr FirstVisibleOther(IntPtr exclude, int minSide) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      if (h == exclude) return true;
      if (!IsWindowVisible(h)) return true;
      if (GetWindowLongW(h, -16) == 0) return true;              // GWL_STYLE == 0: not a real window
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      if ((r.Right - r.Left) < minSide || (r.Bottom - r.Top) < minSide) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  // SetForegroundWindow is refused unless the caller owns the foreground. Attaching
  // to the current foreground thread is the documented way around that lock.
  public static bool ForceForeground(IntPtr h) {
    IntPtr fg = GetForegroundWindow();
    uint fgThread = 0;
    if (fg != IntPtr.Zero) { uint pid; fgThread = (uint)GetWindowThreadProcessId(fg, out pid); }
    uint self = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != self) { attached = AttachThreadInput(self, fgThread, true); }
    try { return SetForegroundWindow(h); }
    finally { if (attached) AttachThreadInput(self, fgThread, false); }
  }

  public static List<IntPtr> Children(IntPtr parent) {
    List<IntPtr> found = new List<IntPtr>();
    EnumChildWindows(parent, delegate(IntPtr h, IntPtr lp) { found.Add(h); return true; }, IntPtr.Zero);
    return found;
  }

  public static string ClassName(IntPtr h) {
    StringBuilder sb = new StringBuilder(256);
    GetClassNameW(h, sb, sb.Capacity);
    return sb.ToString();
  }
}
'@

# Without this the process stays DPI-virtualised: GetWindowRect reports 600x540 for a
# window that is really 900x810 at 150%, PrintWindow then renders the window into a
# too-small bitmap and silently CROPS it -- the first version of this probe "found"
# the grey band purely because the capture ended in the middle of the path pill.
$awareSettable = [FrameProbe]::SetProcessDpiAwarenessContext([IntPtr](-4))
$script:dpiAwareness = if ($awareSettable) { 'per-monitor-v2 (set by this probe)' } else { 'PRE-SET by the host -> coordinates stay virtualised' }

# COLOR_3DFACE, the dialog class background every frameless page here inherits.
$classFace = [System.Drawing.Color]::FromArgb(255, 240, 240, 240).ToArgb()
$white = [System.Drawing.Color]::White.ToArgb()

function Hex([System.Drawing.Color]$c) { return ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B) }

# ---- 1. registry / shortcut guard ----------------------------------------
$sandboxGuard = Join-Path $repo 'scripts\probe-install-sandbox.mjs'
$guardReady = $false
if (-not $SkipSnapshot) {
  Emit '[1/6] snapshot registry + shortcuts (so the probe cannot leave damage behind)'
  & node $sandboxGuard --snapshot
  if ($LASTEXITCODE -ne 0) { throw "guard snapshot failed: EXIT=$LASTEXITCODE" }
  $guardReady = $true
} else {
  Emit '[1/6] snapshot SKIPPED (-SkipSnapshot)'
}

$sandbox = Join-Path $env:TEMP ("ww-frame-" + $stamp)
New-Item -ItemType Directory -Path $sandbox -Force | Out-Null

$proc = $null
$closed = $false
try {
  # ---- 2. launch into the sandbox ----------------------------------------
  Emit ''
  Emit '[2/6] launch'
  Emit ("  exe     : " + $Exe)
  Emit ("  sandbox : " + $sandbox)
  # /D= must be the LAST argument and unquoted -- NSIS rule (docs/tauri-build-guide.md:158).
  $proc = Start-Process -FilePath $Exe -ArgumentList "/D=$sandbox" -PassThru
  Emit ("  pid     : " + $proc.Id)

  $hwnd = [IntPtr]::Zero
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 200
    $proc.Refresh()
    if ($proc.HasExited) { throw ("installer exited early: code=" + $proc.ExitCode) }
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
      # The NSIS wizard window is the top-level #32770; MainWindowHandle can land on
      # an inner control while the page is still being built, so wait for visibility.
      if ([FrameProbe]::IsWindowVisible($proc.MainWindowHandle)) {
        $hwnd = $proc.MainWindowHandle
        break
      }
    }
  }
  if ($hwnd -eq [IntPtr]::Zero) { throw "no visible installer window within ${TimeoutSec}s" }
  Emit ("  hwnd    : 0x{0:X}" -f $hwnd.ToInt64())

  # ---- 2b. catch the transient frame ------------------------------------
  # The report is "sometimes", and T-372's comment says the band came from DWM
  # being applied while the window was still hidden. If what the user sees is a
  # first-frame artefact, sampling once after a settle delay (what the first
  # version of this probe did) is guaranteed to miss it. So measure the edges at
  # the moment of visibility and twice on the way in, before the detailed pass.
  function EdgeReport([IntPtr]$h, [string]$tag) {
    $r = New-Object FrameProbe+RECT
    [FrameProbe]::GetWindowRect($h, [ref]$r) | Out-Null
    $w = $r.Right - $r.Left
    $ht = $r.Bottom - $r.Top
    if ($w -le 0 -or $ht -le 0) { Emit ("  {0,-8} : no rect" -f $tag); return }
    $b = New-Object System.Drawing.Bitmap($w, $ht, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($b)
    $d = $g.GetHdc()
    $okNow = [FrameProbe]::PrintWindow($h, $d, 2)
    $g.ReleaseHdc($d)
    $g.Dispose()
    if (-not $okNow) { Emit ("  {0,-8} : PrintWindow failed" -f $tag); $b.Dispose(); return }
    $mx = [int]($w / 2); $my = [int]($ht / 2)
    $parts = @()
    foreach ($e in @('left', 'right', 'top', 'bottom')) {
      $colors = @()
      for ($i = 0; $i -lt 6; $i++) {
        switch ($e) {
          'left' { $c = $b.GetPixel($i, $my) }
          'right' { $c = $b.GetPixel($w - 1 - $i, $my) }
          'top' { $c = $b.GetPixel($mx, $i) }
          'bottom' { $c = $b.GetPixel($mx, $ht - 1 - $i) }
        }
        $colors += (Hex $c)
      }
      $uniq = ($colors | Select-Object -Unique) -join '/'
      $parts += ("{0}={1}" -f $e, $uniq)
    }
    Emit ("  {0,-8} : {1}" -f $tag, ($parts -join '  '))
    $b.Dispose()
  }

  Emit ''
  Emit '[2b] transient sweep (first visible frame, then 120ms / 400ms)'
  EdgeReport $hwnd 't=0'
  Start-Sleep -Milliseconds 120
  EdgeReport $hwnd 't=120ms'
  Start-Sleep -Milliseconds 280
  EdgeReport $hwnd 't=400ms'

  # The page is built by nsDialogs inside WM_INITDIALOG and the first WM_PAINT lands
  # after InstallerPresentWelcome; sampling too early catches the pre-DWM state.
  Start-Sleep -Milliseconds $SettleMs

  Add-Type -AssemblyName System.Drawing

  # ---- 3. geometry -------------------------------------------------------
  Emit ''
  Emit '[3/6] geometry'
  $wr = New-Object FrameProbe+RECT
  $cr = New-Object FrameProbe+RECT
  [FrameProbe]::GetWindowRect($hwnd, [ref]$wr) | Out-Null
  [FrameProbe]::GetClientRect($hwnd, [ref]$cr) | Out-Null
  $winW = $wr.Right - $wr.Left
  $winH = $wr.Bottom - $wr.Top
  $dpi = [FrameProbe]::GetDpiForWindow($hwnd)
  $style = [FrameProbe]::GetWindowLongW($hwnd, -16)
  Emit ("  window rect : {0},{1} {2}x{3}" -f $wr.Left, $wr.Top, $winW, $winH)
  Emit ("  client rect : {0}x{1}" -f $cr.Right, $cr.Bottom)
  Emit ("  dpi         : {0} (scale {1:N0}%)" -f $dpi, ($dpi * 100.0 / 96.0))
  Emit ("  awareness   : " + $script:dpiAwareness)
  # Physical size the design implies; a mismatch means the capture is not 1:1.
  $expectW = [int][Math]::Round(600 * $dpi / 96.0)
  $expectH = [int][Math]::Round(540 * $dpi / 96.0)
  Emit ("  expected    : {0}x{1} physical for a 600x540 design at this dpi" -f $expectW, $expectH)
  if ($awareSettable -and $winW -ne $expectW) {
    Emit ("  WARNING     : window is {0}x{1}, design says {2}x{3} -- the page is NOT laid out at this dpi" -f $winW, $winH, $expectW, $expectH)
  }
  Emit ("  style       : 0x{0:X8}  WS_THICKFRAME={1}" -f $style, [bool]($style -band 0x00040000))

  $brush = [FrameProbe]::GetClassLongPtr($hwnd, [FrameProbe]::GCLP_HBRBACKGROUND)
  Emit ("  class brush (top-level) : 0x{0:X}  {1}" -f $brush.ToInt64(), $(if ($brush -eq [IntPtr]::Zero) { 'none -> DefWindowProc erases with nothing' } else { 'SET -> WM_ERASEBKGND falls through to a real brush' }))

  Emit ''
  Emit '  child windows (page geometry; the ring shows where the page stops short):'
  $children = [FrameProbe]::Children($hwnd)
  foreach ($child in $children) {
    $rc = New-Object FrameProbe+RECT
    [FrameProbe]::GetWindowRect($child, [ref]$rc) | Out-Null
    $cls = [FrameProbe]::ClassName($child)
    $vis = [FrameProbe]::IsWindowVisible($child)
    $cb = [FrameProbe]::GetClassLongPtr($child, [FrameProbe]::GCLP_HBRBACKGROUND)
    Emit ("    {0,-16} id=0x{1:X4} {2},{3} {4}x{5} visible={6} brush=0x{7:X}" -f `
      $cls, [FrameProbe]::GetWindowLongW($child, -12), ($rc.Left - $wr.Left), ($rc.Top - $wr.Top), `
      ($rc.Right - $rc.Left), ($rc.Bottom - $rc.Top), $vis, $cb.ToInt64())
  }

  # ---- 4. capture --------------------------------------------------------
  Emit ''
  Emit '[4/6] capture (PrintWindow PW_RENDERFULLCONTENT)'
  $bmp = New-Object System.Drawing.Bitmap($winW, $winH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $gfx.GetHdc()
  $ok = [FrameProbe]::PrintWindow($hwnd, $hdc, 2)
  $gfx.ReleaseHdc($hdc)
  $gfx.Dispose()
  Emit ("  PrintWindow returned {0}" -f $ok)
  if (-not $ok) { throw 'PrintWindow failed -- the capture would be all black, refusing to judge on it' }
  $bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
  Emit ("  png : " + $pngPath)
  Emit ("  size: {0}x{1}" -f $bmp.Width, $bmp.Height)

  # ---- 5. edge scan ------------------------------------------------------
  Emit ''
  Emit ("[5/6] edge scan -- first {0}px inward from each side, middle row/column" -f $EdgePx)
  $midX = [int]($winW / 2)
  $midY = [int]($winH / 2)

  # $varAxis = the coordinate that walks inward, $fixedAxis = the other one.
  function ScanEdge([System.Drawing.Bitmap]$b, [string]$name, [bool]$walkX, [int]$fixedAxis, [bool]$fromFar, [int]$limit) {
    $first = $null
    $ring = 0
    $allWhite = $true
    $colors = @()
    $extent = if ($walkX) { $b.Width } else { $b.Height }
    for ($i = 0; $i -lt $limit; $i++) {
      $pos = if ($fromFar) { $extent - 1 - $i } else { $i }
      $c = if ($walkX) { $b.GetPixel($pos, $fixedAxis) } else { $b.GetPixel($fixedAxis, $pos) }
      $colors += (Hex $c)
      if ($null -eq $first) { $first = $c.ToArgb() }
      if ($c.ToArgb() -eq $first) { $ring = $i + 1 }
      if ($c.ToArgb() -ne $white) { $allWhite = $false }
    }
    return [pscustomobject]@{
      Edge = $name; Ring = $ring; First = $colors[0]; AllWhite = $allWhite
      Colors = ($colors -join ' ')
    }
  }

  # left/right walk x along the middle row; top/bottom walk y along the middle column.
  $scans = @(
    (ScanEdge $bmp 'left  ' $true $midY $false $EdgePx),
    (ScanEdge $bmp 'right ' $true $midY $true $EdgePx),
    (ScanEdge $bmp 'top   ' $false $midX $false $EdgePx),
    (ScanEdge $bmp 'bottom' $false $midX $true $EdgePx)
  )
  foreach ($s in $scans) {
    Emit ("  {0} : first={1} uniform-run={2}px all-white={3}" -f $s.Edge, $s.First, $s.Ring, $s.AllWhite)
    Emit ("           {0}" -f $s.Colors)
  }

  # ---- 6. verdict --------------------------------------------------------
  Emit ''
  Emit '[6/6] verdict'
  $grey = $scans | Where-Object { $_.First -ne '#FFFFFF' }
  if ($grey.Count -eq 0) {
    Emit '  no ring at all: every sampled edge pixel is #FFFFFF on this machine.'
    Emit '  -> the report is NOT reproducible here (see T-560 doc: 150% dpi / Win11 may be required).'
  } else {
    $faces = $scans | Where-Object { $_.First -eq (Hex ([System.Drawing.Color]::FromArgb(255, 240, 240, 240))) }
    Emit ("  edges not white : " + (($grey | ForEach-Object { $_.Edge.Trim() + '=' + $_.First }) -join ', '))
    Emit ("  edges == #F0F0F0 (COLOR_3DFACE): " + $faces.Count + ' / 4')
    if ($faces.Count -gt 0 -and $brush -ne [IntPtr]::Zero) {
      Emit '  => verdict: class brush. The ring colour IS the dialog background and the'
      Emit '     top-level window still carries a background brush, so WM_ERASEBKGND is'
      Emit '     not intercepted on this page (ProgressProc intercepts it, FrameProc does not).'
    } elseif ($faces.Count -gt 0) {
      Emit '  => colour matches COLOR_3DFACE but no class brush is set: the page itself'
      Emit '     paints it (nsDialogs page background), not the erase path.'
    } else {
      Emit '  => neither white nor COLOR_3DFACE: this is NOT the class-brush hypothesis.'
      Emit '     Look at the artwork / DWM path before changing window-frame.cpp.'
    }
  }

  # Corners matter on their own: with a rounded window the four corner pixels are the
  # first place "outside the page" shows up, and mid-edge scans walk right past them.
  Emit ''
  Emit '  corner pixels (rounded-corner reveal shows up here first):'
  $corners = @(
    [pscustomobject]@{ Name = 'top-left    '; X = 0; Y = 0 },
    [pscustomobject]@{ Name = 'top-right   '; X = $bmp.Width - 1; Y = 0 },
    [pscustomobject]@{ Name = 'bottom-left '; X = 0; Y = $bmp.Height - 1 },
    [pscustomobject]@{ Name = 'bottom-right'; X = $bmp.Width - 1; Y = $bmp.Height - 1 }
  )
  foreach ($cnr in $corners) {
    $c = $bmp.GetPixel($cnr.X, $cnr.Y)
    Emit ("    {0} : {1}" -f $cnr.Name, (Hex $c))
  }

  # ---- 6b. what the USER sees: the compositor, not PrintWindow ----------------
  # WM_NCCALCSIZE returns 0, so window rect == client rect and PrintWindow shows
  # nothing outside it. Anything DWM paints for the frame (hairline, shadow, the
  # rounded corner reveal) exists only on screen, which is exactly the layer the
  # installers' four previous "fixes" were aimed at. So grab the screen too.
  Emit ''
  Emit '  screen capture (pad = 16px around the window rect, includes the DWM frame):'
  # CopyFromScreen captures whatever is on top at those pixels, so the installer has to
  # be the foreground window first -- otherwise the shot is of the app behind it and
  # every colour around the edge is a lie. InstallerPresentWelcome deliberately does
  # NOT take focus (it only flashes the taskbar), so this has to be done here.
  $wasForeground = [FrameProbe]::GetForegroundWindow() -eq $hwnd
  if (-not $wasForeground) { [FrameProbe]::BringWindowToTop($hwnd) | Out-Null; [FrameProbe]::SetForegroundWindow($hwnd) | Out-Null }
  Start-Sleep -Milliseconds 300
  # SetForegroundWindow is refused for a process that does not own the foreground
  # (the installer page never takes focus on purpose). Topmost is the one z-order
  # change Windows will let a background process make, so use it for the capture
  # and drop it again immediately after.
  $topmost = $false
  if ([FrameProbe]::GetForegroundWindow() -ne $hwnd) {
    # HWND_TOPMOST = -1, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE = 0x2|0x1|0x10
    $topmost = [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13)
    Start-Sleep -Milliseconds 300
  }
  $srcW = New-Object FrameProbe+RECT
  [FrameProbe]::GetWindowRect($hwnd, [ref]$srcW) | Out-Null
  $pad = 16
  $shotW = $winW + $pad * 2
  $shotH = $winH + $pad * 2
  $shotPath = Join-Path $OutDir ("screen-" + $stamp + ".png")
  $shot = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $sg = [System.Drawing.Graphics]::FromImage($shot)
  $sg.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
  $sg.Dispose()
  $shot.Save($shotPath, [System.Drawing.Imaging.ImageFormat]::Png)
  Emit ("  png : " + $shotPath)

  # Self-check: 4px inside the top-left corner must be the page fill (white). If it is
  # not, the installer is covered and the outer colours describe somebody else's window.
  $probeC = $shot.GetPixel($pad + 4, $pad + 4)
  Emit ("  foreground at capture: {0}; topmost applied: {1}; pixel inside the corner = {2}" -f [bool]($wasForeground -or $topmost -or ([FrameProbe]::GetForegroundWindow() -eq $hwnd)), [bool]($topmost -or $wasForeground), (Hex $probeC))
  if ($topmost) {
    # HWND_NOTOPMOST = -2
    [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
  }
  if ($probeC.ToArgb() -ne $white) {
    Emit '  WARNING     : the window content is not at the expected place in this shot --'
    Emit '                the installer was covered or moved. Do not trust the outer colours.'
  }

  # The frame DWM claims for the window, independent of what got captured.
  $frameBounds = New-Object FrameProbe+RECT
  $hrFrame = [FrameProbe]::DwmGetWindowAttribute($hwnd, 9, [ref]$frameBounds, 16)  # DWMWA_EXTENDED_FRAME_BOUNDS
  if ($hrFrame -eq 0) {
    Emit ("  DWM extended frame bounds: {0},{1} {2}x{3} (window rect {4},{5} {6}x{7})" -f `
      $frameBounds.Left, $frameBounds.Top, ($frameBounds.Right - $frameBounds.Left), ($frameBounds.Bottom - $frameBounds.Top), `
      $srcW.Left, $srcW.Top, $winW, $winH)
    Emit ("  frame thickness : left={0} top={1} right={2} bottom={3} px" -f `
      ($srcW.Left - $frameBounds.Left), ($srcW.Top - $frameBounds.Top), ($frameBounds.Right - $srcW.Right), ($frameBounds.Bottom - $srcW.Bottom))
  } else {
    Emit ("  DWM extended frame bounds unavailable (hr=0x{0:X8})" -f $hrFrame)
  }

  # Walk across each boundary of the window (the window edge sits at $pad inside
  # the shot) and print the colours on both sides. A hairline is 1-2 px of one
  # solid colour; a shadow is a long monotonic ramp; a page bleed is #FFFFFF.
  function CrossBoundary([System.Drawing.Bitmap]$b, [string]$name, [bool]$walkX, [int]$fixedAxis, [int]$edgeAt, [int]$span) {
    $colors = @()
    for ($d = -$span; $d -le $span; $d++) {
      $pos = $edgeAt + $d
      if ($pos -lt 0 -or $pos -ge $(if ($walkX) { $b.Width } else { $b.Height })) { $colors += '-----'; continue }
      $c = if ($walkX) { $b.GetPixel($pos, $fixedAxis) } else { $b.GetPixel($fixedAxis, $pos) }
      $colors += (Hex $c)
    }
    return [pscustomobject]@{ Name = $name; Colors = ($colors -join ' ') }
  }
  $midSX = [int]($shotW / 2)
  $midSY = [int]($shotH / 2)
  $cross = @(
    (CrossBoundary $shot 'left  ' $true $midSY $pad 6),
    (CrossBoundary $shot 'right ' $true $midSY ($pad + $winW - 1) 6),
    (CrossBoundary $shot 'top   ' $false $midSX $pad 6),
    (CrossBoundary $shot 'bottom' $false $midSX ($pad + $winH - 1) 6)
  )
  foreach ($x in $cross) { Emit ("  {0} : {1}" -f $x.Name, $x.Colors) }
  Emit '    (the 7th value on each line is the window edge pixel; everything left of it is outside)'
  $shot.Dispose()

  $bmp.Dispose()

  # ---- 6c. inactive-state sample (T-560 §8.2) --------------------------------
  # The report is: the ring is absent while the window is active and appears the
  # moment it loses focus once. Every earlier pass measured the ACTIVE state only,
  # which is how four "fixes" got signed off while the ring kept coming back.
  # So: steal focus, then re-measure the exact same edges with the exact same code.
  Emit ''
  Emit '[6c] inactive-state sample (hand focus away, then measure the same edges)'

  function ReadBorderColor([IntPtr]$h) {
    $v = 0
    $hr = [FrameProbe]::DwmGetWindowAttributeDword($h, [FrameProbe]::DWMWA_BORDER_COLOR, [ref]$v, 4)
    if ($hr -ne 0) { return ('unavailable (hr=0x{0:X8})' -f $hr) }
    if ($v -eq [FrameProbe]::DWMWA_COLOR_NONE) { return 'COLOR_NONE (DWM told not to draw one)' }
    if ($v -eq [FrameProbe]::DWMWA_COLOR_DEFAULT) { return 'COLOR_DEFAULT (system decides per state)' }
    return ('0x{0:X8}' -f $v)
  }

  $activeBorder = ReadBorderColor $hwnd
  Emit ('  DWMWA_BORDER_COLOR active   : ' + $activeBorder)

  $other = [FrameProbe]::FirstVisibleOther($hwnd, 200)
  if ($other -eq [IntPtr]::Zero) {
    Emit '  WARNING: no other visible top-level window to hand focus to -- sample SKIPPED.'
    Emit '           (This probe cannot prove absence in that case; say so, do not claim green.)'
  } else {
    Emit ('  handing focus to 0x{0:X}' -f $other.ToInt64())
    [FrameProbe]::ForceForeground($other) | Out-Null
    Start-Sleep -Milliseconds 250
    $fgNow = [FrameProbe]::GetForegroundWindow()
    $lost = ($fgNow -ne $hwnd)
    Emit ('  foreground now 0x{0:X}  -> installer lost focus = {1}' -f $fgNow.ToInt64(), $lost)
    if (-not $lost) {
      Emit '  WARNING: focus could not be taken away; the numbers below still describe the ACTIVE state.'
    }

    $inactiveBorder = ReadBorderColor $hwnd
    Emit ('  DWMWA_BORDER_COLOR inactive : ' + $inactiveBorder)
    if ($inactiveBorder -ne $activeBorder) {
      Emit '  => the DWM border colour CHANGED on focus loss -> candidate B is live: DWM repaints'
      Emit '     the extended frame with the inactive border colour. Re-apply or drop the extension.'
    } else {
      Emit '  => DWM border colour read back identical -> candidate B not confirmed by this readback'
      Emit '     (still possible: the repaint happens below this attribute, e.g. NC area by DefDlgProc).'
    }

    $ib = New-Object System.Drawing.Bitmap($winW, $winH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $ig = [System.Drawing.Graphics]::FromImage($ib)
    $ihdc = $ig.GetHdc()
    $iok = [FrameProbe]::PrintWindow($hwnd, $ihdc, 2)
    $ig.ReleaseHdc($ihdc)
    $ig.Dispose()
    if (-not $iok) {
      Emit '  WARNING: PrintWindow failed while inactive -- no pixel evidence from this path.'
    } else {
      $iPath = Join-Path $OutDir ('inactive-' + $stamp + '.png')
      $ib.Save($iPath, [System.Drawing.Imaging.ImageFormat]::Png)
      Emit ('  png : ' + $iPath)
      $iScans = @(
        (ScanEdge $ib 'left  ' $true $midY $false $EdgePx),
        (ScanEdge $ib 'right ' $true $midY $true $EdgePx),
        (ScanEdge $ib 'top   ' $false $midX $false $EdgePx),
        (ScanEdge $ib 'bottom' $false $midX $true $EdgePx)
      )
      foreach ($s in $iScans) {
        Emit ('  {0} : first={1} uniform-run={2}px all-white={3}' -f $s.Edge, $s.First, $s.Ring, $s.AllWhite)
      }
      foreach ($cnr in $corners) {
        Emit ('    {0} : {1}' -f $cnr.Name, (Hex $ib.GetPixel($cnr.X, $cnr.Y)))
      }
      $iGrey = $iScans | Where-Object { $_.First -ne '#FFFFFF' }
      if ($iGrey.Count -eq 0) {
        Emit '  => inactive edges are #FFFFFF too: this capture path shows no ring.'
        Emit '     (A DWM-drawn frame lives OUTSIDE the window rect, where PrintWindow is blind --'
        Emit '      the screen shot below is the authority for that layer, not this table.)'
      } else {
        Emit ('  => edges NOT white after focus loss: ' + (($iGrey | ForEach-Object { $_.Edge.Trim() + '=' + $_.First }) -join ', '))
        Emit '     The difference against the ACTIVE table in [5/6] is the bug itself.'
      }
    }
    $ib.Dispose()

    # Compositor layer, still inactive. HWND_TOPMOST with SWP_NOACTIVATE so the
    # window is visible without becoming active again (that would defeat the test).
    $iTopmost = [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13)
    Start-Sleep -Milliseconds 250
    $iShotPath = Join-Path $OutDir ('screen-inactive-' + $stamp + '.png')
    $iShot = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $isg = [System.Drawing.Graphics]::FromImage($iShot)
    $isg.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
    $isg.Dispose()
    $iShot.Save($iShotPath, [System.Drawing.Imaging.ImageFormat]::Png)
    if ($iTopmost) { [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null }
    Emit ('  png : ' + $iShotPath)
    if ($iShot.GetPixel($pad + 4, $pad + 4).ToArgb() -ne $white) {
      Emit '  WARNING: the inactive screen shot is covered or off-position -- outer colours are not trustworthy.'
    }
    $iCross = @(
      (CrossBoundary $iShot 'left  ' $true $midSY $pad 6),
      (CrossBoundary $iShot 'right ' $true $midSY ($pad + $winW - 1) 6),
      (CrossBoundary $iShot 'top   ' $false $midSX $pad 6),
      (CrossBoundary $iShot 'bottom' $false $midSX ($pad + $winH - 1) 6)
    )
    foreach ($x in $iCross) { Emit ('  {0} : {1}' -f $x.Name, $x.Colors) }
    $iShot.Dispose()
    Emit '    (7th value on each line = the window edge pixel; left of it is outside the window)'
  }

  # ---- 6d. message-level activation (isolate candidate A) ---------------------
  # 6c hands focus away the way a user would, and on this machine that does NOT bring
  # the ring back. So drive the one message 8.1-A names: the subclass runs
  # DefSubclassProc(WM_NCACTIVATE) and only THEN returns TRUE, which cannot un-paint
  # what the default has already drawn. Sending the message ourselves separates two
  # different claims: "losing focus paints a frame" vs "the default handler paints one
  # when the window deactivates". Pixels only; no interpretation in here.
  Emit ''
  Emit '[6d] message-level activation: send WM_NCACTIVATE ourselves (candidate A)'
  $WM_NCACTIVATE = 0x0086
  $RDW_FLAGS = 0x0400 + 0x0001 + 0x0100 + 0x0080   # FRAME|INVALIDATE|UPDATENOW|ALLCHILDREN

  function SampleEdges([string]$tag) {
    $sb = New-Object System.Drawing.Bitmap($winW, $winH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg2 = [System.Drawing.Graphics]::FromImage($sb)
    $shdc = $sg2.GetHdc()
    $sok = [FrameProbe]::PrintWindow($hwnd, $shdc, 2)
    $sg2.ReleaseHdc($shdc)
    $sg2.Dispose()
    if (-not $sok) { Emit ('  [' + $tag + '] PrintWindow failed -- no evidence'); $sb.Dispose(); return }
    $sx = [int]($winW / 2)
    $sy = [int]($winH / 2)
    $s = @(
      (ScanEdge $sb 'left  ' $true $sy $false $EdgePx),
      (ScanEdge $sb 'right ' $true $sy $true $EdgePx),
      (ScanEdge $sb 'top   ' $false $sx $false $EdgePx),
      (ScanEdge $sb 'bottom' $false $sx $true $EdgePx)
    )
    $bad = @($s | Where-Object { $_.First -ne '#FFFFFF' })
    Emit ('  [' + $tag + '] ' + (($s | ForEach-Object { $_.Edge.Trim() + '=' + $_.First }) -join '  ') + '   non-white edges: ' + $bad.Count)
    $sb.Dispose()
  }

  SampleEdges 'before                     '
  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 200
  SampleEdges 'NCACTIVATE(FALSE)          '
  [FrameProbe]::RedrawWindow($hwnd, [IntPtr]::Zero, [IntPtr]::Zero, $RDW_FLAGS) | Out-Null
  Start-Sleep -Milliseconds 200
  SampleEdges 'FALSE + RDW_FRAME          '

  # The DWM layer lives outside the window rect, where PrintWindow is blind. Shoot the
  # screen now (still inactive) so a compositor-drawn band shows up if it exists.
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null
  Start-Sleep -Milliseconds 250
  $nPath = Join-Path $OutDir ('ncactive-false-' + $stamp + '.png')
  $ns = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $ng = [System.Drawing.Graphics]::FromImage($ns)
  $ng.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
  $ng.Dispose()
  $ns.Save($nPath, [System.Drawing.Imaging.ImageFormat]::Png)
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
  Emit ('  png : ' + $nPath)
  $nCross = @(
    (CrossBoundary $ns 'left  ' $true $midSY $pad 6),
    (CrossBoundary $ns 'right ' $true $midSY ($pad + $winW - 1) 6),
    (CrossBoundary $ns 'top   ' $false $midSX $pad 6),
    (CrossBoundary $ns 'bottom' $false $midSX ($pad + $winH - 1) 6)
  )
  foreach ($x in $nCross) { Emit ('  {0} : {1}' -f $x.Name, $x.Colors) }
  $ns.Dispose()

  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]1, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 200
  SampleEdges 'NCACTIVATE(TRUE) restored  '
  Emit '  (A grey/non-white row only in the FALSE samples = the default handler is the painter,'
  Emit '   i.e. candidate A; all rows white = the message path is not the source on this build.)'

  # ---- 6e. disabled (modal) sample ------------------------------------------
  # The report is "点「立即安装」后会弹窗": that popup is a MODAL owned by the installer, and
  # Windows DISABLES the owner for as long as it is up. Every sample above ran with the window
  # still enabled, so this state had never been measured -- and it is exactly the state the
  # welcome page is left in after the user comes back from that popup.
  Emit ''
  Emit '[6e] disabled (modal) sample: EnableWindow(FALSE) + deactivate, then measure'
  $wasEnabled = [FrameProbe]::EnableWindow($hwnd, $false)
  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 300
  Emit ('  EnableWindow(FALSE) returned ' + $wasEnabled)
  SampleEdges 'disabled + inactive        '
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null
  Start-Sleep -Milliseconds 250
  $dPath = Join-Path $OutDir ('disabled-' + $stamp + '.png')
  $ds = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $dg = [System.Drawing.Graphics]::FromImage($ds)
  $dg.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
  $dg.Dispose()
  $ds.Save($dPath, [System.Drawing.Imaging.ImageFormat]::Png)
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
  Emit ('  png : ' + $dPath)
  $dCross = @(
    (CrossBoundary $ds 'left  ' $true $midSY $pad 6),
    (CrossBoundary $ds 'right ' $true $midSY ($pad + $winW - 1) 6),
    (CrossBoundary $ds 'top   ' $false $midSX $pad 6),
    (CrossBoundary $ds 'bottom' $false $midSX ($pad + $winH - 1) 6)
  )
  foreach ($x in $dCross) { Emit ('  {0} : {1}' -f $x.Name, $x.Colors) }
  $ds.Dispose()
  [FrameProbe]::EnableWindow($hwnd, $true) | Out-Null
  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]1, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 200
  SampleEdges 're-enabled                 '

  # ---- 6f. forced-ring A/B (T-560 section 10) --------------------------------
  # The 18:56 A/B (ab-a-default / ab-b-none / ab-c-default-again.png) proved the
  # ring IS DWM's own window border: attribute 34 = DEFAULT paints it, COLOR_NONE
  # erases it, DEFAULT brings it straight back. What the packaged DLL still has to
  # prove is narrower: the subclass re-asserts COLOR_NONE at the moment DWM
  # repaints the frame (an activation change). So force the ring into existence,
  # then let the window's own WM_NCACTIVATE handler answer:
  #   [f1] 34 = DEFAULT, no message sent     -> ring MUST show (mechanism alive)
  #   [f2] 34 = DEFAULT + NCACTIVATE(FALSE)  -> handler re-asserts NONE -> ring gone
  #   [f3] 34 = DEFAULT + NCACTIVATE(TRUE)   -> same on the winning side
  # If [f2]/[f3] still show the ring, the DLL inside this setup.exe has no fix.
  Emit ''
  Emit '[6f] forced-ring A/B: set 34 = DEFAULT, then let WM_NCACTIVATE answer'
  $forceDefault = [FrameProbe]::DWMWA_COLOR_DEFAULT
  $hrForce = [FrameProbe]::DwmSetWindowAttribute($hwnd, [FrameProbe]::DWMWA_BORDER_COLOR, [ref]$forceDefault, 4)
  if ($hrForce -ne 0) {
    Emit ('  set 34 = DEFAULT failed (hr=0x{0:X8}) -- this window cannot be forced; section SKIPPED.' -f $hrForce)
  } else {
    Emit '  set 34 = DEFAULT : S_OK (window is now in the ring-painting state)'
    function RingCount([System.Drawing.Bitmap]$b) {
      $mx = [int]($winW / 2); $my = [int]($winH / 2)
      $bad = 0
      $detail = @()
      foreach ($e in @(
          [pscustomobject]@{ Name = 'left  '; WalkX = $true;  Fixed = ($pad + $my); Start = $pad;               Step = 1 },
          [pscustomobject]@{ Name = 'right '; WalkX = $true;  Fixed = ($pad + $my); Start = ($pad + $winW - 1); Step = -1 },
          [pscustomobject]@{ Name = 'top   '; WalkX = $false; Fixed = ($pad + $mx); Start = $pad;               Step = 1 },
          [pscustomobject]@{ Name = 'bottom'; WalkX = $false; Fixed = ($pad + $mx); Start = ($pad + $winH - 1); Step = -1 })) {
        $colors = @()
        for ($i = 0; $i -lt 3; $i++) {
          $pos = $e.Start + $i * $e.Step
          $c = if ($e.WalkX) { $b.GetPixel($pos, $e.Fixed) } else { $b.GetPixel($e.Fixed, $pos) }
          $colors += (Hex $c)
          if ($c.ToArgb() -ne $white) { $bad++ }
        }
        $detail += ("{0}={1}" -f $e.Name, ($colors -join '/'))
      }
      return [pscustomobject]@{ Bad = $bad; Detail = ($detail -join '  ') }
    }
    function ForcedShot([string]$tag, [string]$pngName) {
      $fPath = Join-Path $OutDir ($pngName + '-' + $stamp + '.png')
      $fs = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $fg2 = [System.Drawing.Graphics]::FromImage($fs)
      $fg2.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
      $fg2.Dispose()
      $fs.Save($fPath, [System.Drawing.Imaging.ImageFormat]::Png)
      $ring = RingCount $fs
      Emit ('  [{0}] non-white of 12 inner-edge px: {1}   {2}' -f $tag, $ring.Bad, $ring.Detail)
      Emit ('  png : ' + $fPath)
      foreach ($x in @(
          (CrossBoundary $fs 'left  ' $true $midSY $pad 6),
          (CrossBoundary $fs 'right ' $true $midSY ($pad + $winW - 1) 6),
          (CrossBoundary $fs 'top   ' $false $midSX $pad 6),
          (CrossBoundary $fs 'bottom' $false $midSX ($pad + $winH - 1) 6))) {
        Emit ('    {0} : {1}' -f $x.Name, $x.Colors)
      }
      $fs.Dispose()
    }
    # Topmost so the compositor shot is of the installer; SWP_NOACTIVATE on purpose --
    # becoming active would itself fire the handler this section is trying to test.
    [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null
    Start-Sleep -Milliseconds 300
    ForcedShot 'f1 DEFAULT          ' 'forced-default'
    [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    Start-Sleep -Milliseconds 300
    ForcedShot 'f2 DEFAULT+NCFALSE  ' 'forced-ncfalse'
    [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]1, [IntPtr]::Zero) | Out-Null
    Start-Sleep -Milliseconds 300
    ForcedShot 'f3 DEFAULT+NCTRUE   ' 'forced-nctrue'
    # Leave the window the way the fix wants it, and drop the topmost flag.
    $restoreNone = [FrameProbe]::DWMWA_COLOR_NONE
    [FrameProbe]::DwmSetWindowAttribute($hwnd, [FrameProbe]::DWMWA_BORDER_COLOR, [ref]$restoreNone, 4) | Out-Null
    [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
    Emit '  (f1 grey + f2/f3 white = the packaged DLL re-asserts COLOR_NONE on activation'
    Emit '   changes, i.e. the fix IS in this setup.exe. f2/f3 still grey = it is NOT.)'
  }

  # ---- 6g. does the re-activation band persist? ------------------------------
  # f3 (NCACTIVATE(TRUE) running the default handler) showed a #F0F0F0 band from
  # 2px inward on all four edges. #F0F0F0 is COLOR_3DFACE -- the dialog class
  # background -- and "uniform light grey, a few px wide" is the user's own
  # wording for the original report. Before touching anything: is that band a
  # one-frame repaint artifact or does it STICK (which would make every
  # re-activation leave the ring the user sees)? Sample the window's own
  # rendering (PrintWindow) and the compositor layer (screen) separately, over
  # time, with and without attribute 34 forced to DEFAULT.
  Emit ''
  Emit '[6g] re-activation band: does the f3 grey persist?'
  function EdgeRun12([System.Drawing.Bitmap]$b, [int]$o) {
    # $o = offset of the window origin inside the bitmap: 0 for PrintWindow,
    # $pad for a padded screen shot. Walks the first 12 inward pixels per edge.
    $mx = [int]($winW / 2); $my = [int]($winH / 2)
    $bad = 0
    $detail = @()
    foreach ($e in @(
        [pscustomobject]@{ Name = 'left  '; WalkX = $true;  Fixed = ($o + $my); Start = $o;               Step = 1 },
        [pscustomobject]@{ Name = 'right '; WalkX = $true;  Fixed = ($o + $my); Start = ($o + $winW - 1); Step = -1 },
        [pscustomobject]@{ Name = 'top   '; WalkX = $false; Fixed = ($o + $mx); Start = $o;               Step = 1 },
        [pscustomobject]@{ Name = 'bottom'; WalkX = $false; Fixed = ($o + $mx); Start = ($o + $winH - 1); Step = -1 })) {
      $colors = @()
      for ($i = 0; $i -lt 12; $i++) {
        $pos = $e.Start + $i * $e.Step
        $c = if ($e.WalkX) { $b.GetPixel($pos, $e.Fixed) } else { $b.GetPixel($e.Fixed, $pos) }
        $colors += (Hex $c)
        if ($c.ToArgb() -ne $white) { $bad++ }
      }
      $detail += ("{0}={1}" -f $e.Name, ($colors -join '/'))
    }
    return [pscustomobject]@{ Bad = $bad; Detail = ($detail -join '  ') }
  }
  function DualSample([string]$tag) {
    $wb = New-Object System.Drawing.Bitmap($winW, $winH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $wg = [System.Drawing.Graphics]::FromImage($wb)
    $wh = $wg.GetHdc()
    $wok = [FrameProbe]::PrintWindow($hwnd, $wh, 2)
    $wg.ReleaseHdc($wh)
    $wg.Dispose()
    if ($wok) {
      $wr = EdgeRun12 $wb 0
      Emit ('  [{0}] window : non-white of 48 inner px: {1}   {2}' -f $tag, $wr.Bad, $wr.Detail)
    } else {
      Emit ('  [{0}] window : PrintWindow failed' -f $tag)
    }
    $wb.Dispose()
    $sb2 = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg3 = [System.Drawing.Graphics]::FromImage($sb2)
    $sg3.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
    $sg3.Dispose()
    $sr = EdgeRun12 $sb2 $pad
    Emit ('  [{0}] screen : non-white of 48 inner px: {1}   {2}' -f $tag, $sr.Bad, $sr.Detail)
    $sb2.Dispose()
  }
  # Keep the window visually on top WITHOUT activating it while sampling.
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x13) | Out-Null
  Start-Sleep -Milliseconds 250
  DualSample 'g0 before           '
  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]1, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 300
  DualSample 'g1 NCTRUE +300ms    '
  Start-Sleep -Milliseconds 700
  DualSample 'g2 NCTRUE +1000ms   '
  Start-Sleep -Milliseconds 1500
  DualSample 'g3 NCTRUE +2500ms   '
  # A REAL activation for comparison: this is what the user actually does.
  [FrameProbe]::ForceForeground($hwnd) | Out-Null
  Start-Sleep -Milliseconds 500
  DualSample 'g4 real active      '
  $other2 = [FrameProbe]::FirstVisibleOther($hwnd, 200)
  if ($other2 -ne [IntPtr]::Zero) {
    [FrameProbe]::ForceForeground($other2) | Out-Null
    Start-Sleep -Milliseconds 500
    DualSample 'g5 real inactive    '
  }
  # Replicate f3 exactly -- 34 = DEFAULT at the time of NCACTIVATE(TRUE) -- and
  # watch whether the band sticks or gets repainted away.
  $forceDefault2 = [FrameProbe]::DWMWA_COLOR_DEFAULT
  [FrameProbe]::DwmSetWindowAttribute($hwnd, [FrameProbe]::DWMWA_BORDER_COLOR, [ref]$forceDefault2, 4) | Out-Null
  [FrameProbe]::SendMessageW($hwnd, $WM_NCACTIVATE, [IntPtr]1, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 300
  DualSample 'g6 DEFAULT+NCTRUE   '
  Start-Sleep -Milliseconds 1200
  DualSample 'g7 +1500ms after    '
  $restoreNone2 = [FrameProbe]::DWMWA_COLOR_NONE
  [FrameProbe]::DwmSetWindowAttribute($hwnd, [FrameProbe]::DWMWA_BORDER_COLOR, [ref]$restoreNone2, 4) | Out-Null
  [FrameProbe]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13) | Out-Null
  Emit '  (g1-g3 answer "does the message-level band stick"; g4/g5 answer "does a real'
  Emit '   activation leave anything"; g6/g7 replay the f3 observation over time.)'

  if ($KeepOpen) {
    Emit ''
    Emit '  -KeepOpen: leaving the installer up. Close it by hand when done.'
  } else {
    # The welcome page's close button calls Quit; WM_CLOSE on the wizard window is the
    # supported path and does not touch the installed tree (nothing has run yet).
    [FrameProbe]::PostMessageW($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    $waitClose = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $waitClose) {
      Start-Sleep -Milliseconds 200
      $proc.Refresh()
      if ($proc.HasExited) { $closed = $true; break }
    }
    if (-not $closed) {
      # Same PID we started five seconds ago: not somebody else's window.
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      $closed = $true
      Emit '  window did not honour WM_CLOSE; stopped the probe process'
    }
    Emit ("  installer closed (exit code: {0})" -f $(if ($proc.HasExited) { $proc.ExitCode } else { 'n/a' }))

    # Differential shot: the same screen region with the window gone. Whatever differs is
    # the window's own footprint. A soft shadow falls off gradually across the pad; a hard
    # grey frame is a constant colour with a crisp edge -- the two look similar in a
    # screenshot and are told apart here, not by eye.
    Start-Sleep -Milliseconds 300
    $afterPath = Join-Path $OutDir ("screen-after-" + $stamp + ".png")
    $after = New-Object System.Drawing.Bitmap($shotW, $shotH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $ag = [System.Drawing.Graphics]::FromImage($after)
    $ag.CopyFromScreen($srcW.Left - $pad, $srcW.Top - $pad, 0, 0, (New-Object System.Drawing.Size($shotW, $shotH)))
    $ag.Dispose()
    $after.Save($afterPath, [System.Drawing.Imaging.ImageFormat]::Png)
    Emit ''
    Emit '  differential (with vs without the window) across each boundary:'
    $before = New-Object System.Drawing.Bitmap($shotPath)
    $midAY = [int]($shotH / 2)
    foreach ($edge in @(
        [pscustomobject]@{ Name = 'left  '; WalkX = $true; Fixed = $midAY; EdgeAt = $pad },
        [pscustomobject]@{ Name = 'right '; WalkX = $true; Fixed = $midAY; EdgeAt = $pad + $winW - 1 },
        [pscustomobject]@{ Name = 'top   '; WalkX = $false; Fixed = $midSX; EdgeAt = $pad },
        [pscustomobject]@{ Name = 'bottom'; WalkX = $false; Fixed = $midSX; EdgeAt = $pad + $winH - 1 })) {
      $withC = @(); $withoutC = @()
      for ($d = -8; $d -le -1; $d++) {
        $pos = $edge.EdgeAt + $d
        $cb = if ($edge.WalkX) { $before.GetPixel($pos, $edge.Fixed) } else { $before.GetPixel($edge.Fixed, $pos) }
        $ca = if ($edge.WalkX) { $after.GetPixel($pos, $edge.Fixed) } else { $after.GetPixel($edge.Fixed, $pos) }
        $withC += (Hex $cb); $withoutC += (Hex $ca)
      }
      Emit ("  {0} outside with window : {1}" -f $edge.Name, ($withC -join ' '))
      Emit ("  {0} outside after close : {1}" -f $edge.Name, ($withoutC -join ' '))
    }
    $before.Dispose()
    $after.Dispose()
    Emit ("  png : " + $afterPath)
  }
}
finally {
  if (-not $KeepOpen -and $proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($guardReady) {
    Write-Host ''
    Write-Host '[guard] restore registry + shortcuts'
    & node $sandboxGuard --restore
    $restoreExit = $LASTEXITCODE
    Write-Host ("[guard] --verify")
    & node $sandboxGuard --verify
    $verifyExit = $LASTEXITCODE
    $script:log.Add("guard restore EXIT=$restoreExit verify EXIT=$verifyExit") | Out-Null
    Write-Host ("[guard] restore EXIT=$restoreExit verify EXIT=$verifyExit")
  }
  Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
  $log | Set-Content -LiteralPath $reportPath -Encoding UTF8
  Write-Host ''
  Write-Host ("report: " + $reportPath)
}
