# T-560: measure the edge of the three installer surfaces WITHOUT installing anything.
#
# Why this exists: reaching the real progress page means clicking "install now", and the installer
# then kills every running wishful-work.exe (CheckIfAppIsRunning matches by process name, not by
# path), which on a developer box is the copy the user is working in. So this probe builds the
# same surfaces the installer builds, from the same DLL and the same code path:
#
#   [welcome / finish]  = a borderless 600x540 top-level window with InstallerApplyFrame applied.
#                         Both pages are nsDialogs pages inside that one window, so their edges
#                         cannot differ from each other -- what differs is the frame treatment.
#   [progress]          = the real InstallerShowProgress() from window-frame.dll, parented into
#                         that window exactly like the installer does it.
#
# For each surface it samples the outermost screen pixels in four states (active, after a real
# deactivation, after WM_NCACTIVATE(TRUE), disabled), which are the states that produced the ring.
#
# Method matters as much as the code: ProcessDpiAwareness must be set BEFORE any window or bitmap
# exists (otherwise CopyFromScreen returns a DWM-downscaled picture and a 1px line looks white),
# and the sample has to be a screen capture, not PrintWindow (which never contains DWM-composed
# non-client pixels).
#
# ASCII only.

[CmdletBinding()]
param(
  [string]$Dll = "",
  [string]$OutDir = ""
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
if (-not $Dll) { $Dll = Join-Path $repo 'src\tauri\nsis\ui\build\window-frame.dll' }
if (-not $OutDir) { $OutDir = Join-Path $repo '.wishful-work\notes\frame-probe' }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class PagesDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
}
'@
# Must happen before the first window/bitmap, see header.
[void][PagesDpi]::SetProcessDpiAwarenessContext([IntPtr]-4)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class PagesWin {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnableWindow(IntPtr h, bool e);
  [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr h, IntPtr rc, IntPtr rgn, uint flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr LoadLibraryW(string path);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)] public static extern IntPtr GetProcAddress(IntPtr h, string name);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
public static class PagesExports {
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int ApplyFrameDel(IntPtr h);
  // CharSet.Unicode is not optional: the DLL takes LPCWSTR, and the default Ansi marshalling turns
  // the brand path into GBK bytes whose UTF-16 reinterpretation fails to load, so the call returns 0.
  [UnmanagedFunctionPointer(CallingConvention.Cdecl, CharSet = CharSet.Unicode)] public delegate IntPtr ShowProgressDel(IntPtr p, IntPtr src, int dark, uint dpi,
    string brand, string tagline, string preparing, string extracting, string copying, string registering, string cleaning, string abort);
}
'@

# The DLL is x86 (the NSIS installer is 32-bit), so this script has to run under a 32-bit host:
#   C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe -File scripts\probes\installer-pages-probe.ps1
if ([IntPtr]::Size -ne 4) { throw "this probe must run in a 32-bit PowerShell (the installer DLL is x86); got a $([IntPtr]::Size * 8)-bit host" }

$lib = [PagesWin]::LoadLibraryW((Resolve-Path $Dll).Path)
if ($lib -eq [IntPtr]::Zero) { throw "LoadLibrary failed ($([ComponentModel.Win32Exception]$LastExitCode)) for $Dll" }

function Get-Export([string]$name, [Type]$delegateType) {
  $p = [PagesWin]::GetProcAddress($lib, $name)
  if ($p -eq [IntPtr]::Zero) { throw "export not found: $name" }
  return [System.Runtime.InteropServices.Marshal]::GetDelegateForFunctionPointer($p, $delegateType)
}

$ApplyFrame = Get-Export 'InstallerApplyFrame' ([PagesExports+ApplyFrameDel])
$ShowProgress = Get-Export 'InstallerShowProgress' ([PagesExports+ShowProgressDel])

$brand = Join-Path $repo 'src\tauri\nsis\ui\assets\brand-2x.bmp'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dpi = 144   # 150%, same as the developer box these numbers were taken on

function New-Surface([string]$kind) {
  $form = New-Object System.Windows.Forms.Form
  $form.FormBorderStyle = 'None'
  $form.StartPosition = 'Manual'
  $form.Location = New-Object System.Drawing.Point(120, 100)
  $form.ClientSize = New-Object System.Drawing.Size(900, 810)   # 600x540 at 150%
  $form.BackColor = [System.Drawing.Color]::White
  $form.Text = "pages-probe-$kind"
  # stockPage = GetParent(source) inside the DLL: give it a panel so hiding that panel does not
  # hide the surface itself.
  $panel = New-Object System.Windows.Forms.Panel
  $panel.Dock = 'Fill'
  $form.Controls.Add($panel)
  $bar = New-Object System.Windows.Forms.ProgressBar
  $bar.Location = New-Object System.Drawing.Point(40, 40)
  $bar.Size = New-Object System.Drawing.Size(200, 20)
  $panel.Controls.Add($bar)
  $form.Show()
  for ($i = 0; $i -lt 6; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 60 }
  return @{ Form = $form; Panel = $panel; Bar = $bar }
}

function Measure-Surface($surface, [string]$label) {
  $h = $surface.Form.Handle
  $r = New-Object PagesWin+RECT
  [void][PagesWin]::GetWindowRect($h, [ref]$r)
  $w = $r.Right - $r.Left
  $ht = $r.Bottom - $r.Top
  $pad = 12
  $bmp = New-Object System.Drawing.Bitmap([int]($w + 2 * $pad), [int]($ht + 2 * $pad))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.Left - $pad, $r.Top - $pad, 0, 0, $bmp.Size)
  $g.Dispose()
  $png = Join-Path $OutDir ("pages-" + $label + "-" + $script:kind + "-" + $stamp + ".png")
  $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)

  $my = [int]($bmp.Height / 2)
  $mx = [int]($bmp.Width / 2)
  $left = @()
  for ($dx = 0; $dx -le 9; $dx++) { $c = $bmp.GetPixel($pad + $dx, $my); $left += ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B) }
  $top = @()
  for ($dy = 0; $dy -le 9; $dy++) { $c = $bmp.GetPixel($mx, $pad + $dy); $top += ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B) }
  $right = @()
  for ($dx = 9; $dx -ge 0; $dx--) { $c = $bmp.GetPixel($bmp.Width - $pad - 1 - $dx, $my); $right += ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B) }
  $bottom = @()
  for ($dy = 9; $dy -ge 0; $dy--) { $c = $bmp.GetPixel($mx, $bmp.Height - $pad - 1 - $dy); $bottom += ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B) }
  $bmp.Dispose()

  Write-Output ("  {0,-14} left  : {1}" -f $label, ($left -join ' '))
  Write-Output ("  {0,-14} top   : {1}" -f '', ($top -join ' '))
  Write-Output ("  {0,-14} right : {1}" -f '', ($right -join ' '))
  Write-Output ("  {0,-14} bottom: {1}" -f '', ($bottom -join ' '))
  Write-Output ("  {0,-14} png   : {1}" -f '', $png)
}

function Test-Surface([string]$kind, [switch]$WithProgress) {
  $script:kind = $kind
  Write-Output ''
  Write-Output ("== " + $kind)
  $s = New-Surface $kind
  $hr = $ApplyFrame.Invoke($s.Form.Handle)
  Write-Output ("   InstallerApplyFrame -> 0x{0:X8}" -f $hr)
  for ($i = 0; $i -lt 4; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 80 }

  if ($WithProgress) {
    $child = $ShowProgress.Invoke($s.Form.Handle, $s.Bar.Handle, 0, [uint32]$dpi,
      $brand, 'run on your own machine', 'Preparing', 'Extracting', 'Copying', 'Registering', 'Cleaning',
      'Stop installing?')
    Write-Output ("   InstallerShowProgress -> 0x{0:X}" -f $child.ToInt64())
    for ($i = 0; $i -lt 8; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 80 }
  }

  # Crop the measurement to the surface itself: an x86 host may report a different logical size.
  Measure-Surface $s 'active'

  # real deactivation, then a message-level activate/deactivate pair
  [void][PagesWin]::SendMessageW($s.Form.Handle, 0x0086, [IntPtr]::Zero, [IntPtr]::Zero)
  for ($i = 0; $i -lt 4; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 80 }
  Measure-Surface $s 'ncactive-false'

  [void][PagesWin]::SendMessageW($s.Form.Handle, 0x0086, [IntPtr]1, [IntPtr]::Zero)
  for ($i = 0; $i -lt 4; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 80 }
  Measure-Surface $s 'ncactive-true'

  [void][PagesWin]::EnableWindow($s.Form.Handle, $false)
  for ($i = 0; $i -lt 4; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 80 }
  Measure-Surface $s 'disabled'
  [void][PagesWin]::EnableWindow($s.Form.Handle, $true)

  $s.Form.Close()
  $s.Form.Dispose()
}

Write-Output ("dll  : " + $Dll)
Write-Output ("dpi  : " + $dpi)

Test-Surface 'welcome-finish'
Test-Surface 'progress' -WithProgress

Write-Output ''
Write-Output 'Read: an all-#FFFFFF run of 10 samples on each edge means no band. A #F0F0F0 run means'
Write-Output 'the DefDlgProc dialog frame is back; a #8B8687-ish run means the DWM border colour came back.'
