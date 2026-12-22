<#
.SYNOPSIS
  Clash Verge 代理开关 —— AGENTS.md「推送与远程」的配套脚本。

.DESCRIPTION
  用法：pwsh -File scripts/clash-proxy.ps1 on | off | status

    on     起 GUI（没起才起）→ 等 7897 在听 → 托盘菜单勾开「系统代理」开关
    off    托盘菜单取消「系统代理」→ 托盘菜单「退出」→ 等 GUI + 内核退出、7897 释放
    status 只打印现状：GUI / 内核 / 7897 / 系统代理开关

  服务 clash_verge_service 全程不碰（它开机自启、一直在，当它不存在）。
  退出码：0 = 目标达成；1 = 前置失败（找不到 exe / 7897 没起来）；2 = 点了但状态没变。

  为什么点托盘菜单而不是杀进程（2026-12-22 实测）：
    - Stop-Process -Name clash-verge / CloseMainWindow() 只关窗口或强杀 GUI，
      内核 verge-mihomo 还在听 7897（服务托管，杀了也会被立刻拉起）⇒ 不算关掉代理；
    - 托盘右键菜单里的「退出」才会让 GUI 正常走退出流程，内核随之退出、7897 释放（实测 2.6s）；
    - 系统代理开关（写入 HKCU\...\Internet Settings 的 ProxyEnable）在同一个托盘菜单里，
      项名「系统代理」，开关状态看 ProxyEnable = 1 / 0。
#>
param([Parameter(Position = 0)][ValidateSet('on', 'off', 'status')][string]$Action = 'status', [switch]$Diag)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

if (-not ('ClashProxyNative' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ClashProxyNative {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr hMenu, uint item, StringBuilder text, int maxCount, uint flags);
  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr hMenu, int pos);
  [DllImport("user32.dll")] public static extern bool GetMenuItemRect(IntPtr hWnd, IntPtr hMenu, uint item, out RECT rect);
  [DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr hInternet, int option, IntPtr buffer, int length);

  // 通知 WinINet 立即重读系统代理（浏览器等才会马上生效）
  public static void NotifyProxyChanged() {
    InternetSetOption(IntPtr.Zero, 39, IntPtr.Zero, 0); // INTERNET_OPTION_SETTINGS_CHANGED
    InternetSetOption(IntPtr.Zero, 37, IntPtr.Zero, 0); // INTERNET_OPTION_REFRESH
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  public static void Click(int x, int y, bool rightButton) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(150);
    mouse_event(rightButton ? 8u : 2u, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(rightButton ? 16u : 4u, 0, 0, 0, UIntPtr.Zero);
  }

  public static void Escape() {
    keybd_event(0x1B, 0, 0, UIntPtr.Zero);
    keybd_event(0x1B, 0, 2, UIntPtr.Zero);
  }
}
'@
}

$ClashExe = 'C:\Program Files\Clash Verge\clash-verge.exe'
$InetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$FlyoutClass = 'TopLevelWindowForOverflowXamlIsland'
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$TC = [System.Windows.Automation.Condition]::TrueCondition

function Get-ProxyState {
  $inet = Get-ItemProperty -Path $InetKey -ErrorAction SilentlyContinue
  [pscustomobject]@{
    Gui      = [bool](Get-Process -Name clash-verge -ErrorAction SilentlyContinue)
    Core     = [bool](Get-Process -Name verge-mihomo -ErrorAction SilentlyContinue)
    Port7897 = [bool](Get-NetTCPConnection -LocalPort 7897 -State Listen -ErrorAction SilentlyContinue)
    SysProxy = ($inet.ProxyEnable -eq 1)
  }
}

function Show-State([string]$tag) {
  $s = Get-ProxyState
  Write-Host ("[{0}] gui={1} core={2} 7897={3} 系统代理={4}" -f $tag, $s.Gui, $s.Core, $s.Port7897, $s.SysProxy)
  $s
}

function Wait-Until([scriptblock]$cond, [int]$timeoutMs) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if (& $cond) { return $true }
    Start-Sleep -Milliseconds 300
  }
  [bool](& $cond)
}

function Get-TopWindow([string]$className) {
  $AE::RootElement.FindAll($TS::Children, $TC) |
    Where-Object { $_.Current.ClassName -eq $className } |
    Select-Object -First 1
}

# 托盘里的 Clash 图标：先在已展开的溢出面板里找，再在可见托盘区里找。
# 图标按钮的可访问名是悬浮提示（形如「系统代理: off」或含 Clash Verge），所以用正则一起匹配。
function Get-TrayClashIcon {
  $fly = Get-TopWindow $FlyoutClass
  if ($fly) {
    $hit = $fly.FindAll($TS::Descendants, $TC) | Where-Object {
      $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $_.Current.Name -match 'Clash|系统代理'
    } | Select-Object -First 1
    if ($hit) { return $hit }
  }
  $tray = Get-TopWindow 'Shell_TrayWnd'
  if ($tray) {
    $tray.FindAll($TS::Descendants, $TC) | Where-Object {
      $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $_.Current.Name -match 'Clash|系统代理'
    } | Select-Object -First 1
  }
}

# 展开托盘溢出面板（Windows 11 的「显示隐藏的图标」）。同名元素有多个，只认 Button。
function Open-TrayFlyout {
  if (Get-TopWindow $FlyoutClass) { return $true }
  $tray = Get-TopWindow 'Shell_TrayWnd'
  if (-not $tray) { return $false }
  $ov = $tray.FindAll($TS::Descendants, $TC) | Where-Object {
    $_.Current.Name -eq '显示隐藏的图标' -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button'
  } | Select-Object -First 1
  if (-not $ov) { return $false }
  $ov.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  [bool](Wait-Until { Get-TopWindow $FlyoutClass } 5000)
}

# 右键菜单是原生 Win32 菜单（窗口类 #32768），UIA 读不到菜单项 ——
# 必须 SendMessage(hwnd, MN_GETHMENU) 拿到 HMENU，再用 GetMenuString / GetMenuItemRect 读文字和位置。
function Read-MenuItems([IntPtr]$hwnd) {
  $hMenu = [ClashProxyNative]::SendMessage($hwnd, 0x01E1, [IntPtr]::Zero, [IntPtr]::Zero)
  if ($hMenu -eq [IntPtr]::Zero) { return @() }
  $count = [ClashProxyNative]::GetMenuItemCount($hMenu)
  $items = @()
  for ($i = 0; $i -lt $count; $i++) {
    $sb = New-Object System.Text.StringBuilder 256
    [void][ClashProxyNative]::GetMenuString($hMenu, [uint32]$i, $sb, 256, 0x400) # MF_BYPOSITION
    $rect = New-Object ClashProxyNative+RECT
    [void][ClashProxyNative]::GetMenuItemRect($hwnd, $hMenu, [uint32]$i, [ref]$rect)
    $items += [pscustomobject]@{
      Text = $sb.ToString()
      Id   = [ClashProxyNative]::GetMenuItemID($hMenu, $i)
      X    = [int](($rect.Left + $rect.Right) / 2)
      Y    = [int](($rect.Top + $rect.Bottom) / 2)
      W    = $rect.Right - $rect.Left
    }
  }
  $items
}

function Invoke-TrayMenuItem([string]$pattern) {
  $icon = $null
  for ($round = 0; $round -lt 2 -and -not $icon; $round++) {
    if (-not (Open-TrayFlyout)) { if ($Diag) { Write-Host '[debug] 托盘溢出面板没打开' }; return $false }
    for ($i = 0; $i -lt 15 -and -not $icon; $i++) {
      $cand = Get-TrayClashIcon
      # 溢出面板有展开动画，动画中图标的 bounding rect 会只有一半高（实测 60x25 / 60x40），
      # 这时点下去会点空 —— 等它长到正常尺寸（实测 60x50 起能点中）再点。
      if ($cand) {
        $rc = $cand.Current.BoundingRectangle
        if ($rc.Width -ge 50 -and $rc.Height -ge 50) { $icon = $cand }
      }
      if (-not $icon) { Start-Sleep -Milliseconds 250 }
    }
    if (-not $icon -and (Get-TopWindow $FlyoutClass)) { [ClashProxyNative]::Escape(); Start-Sleep -Milliseconds 400 }
  }
  if (-not $icon) { if ($Diag) { Write-Host '[debug] 托盘里找不到 Clash 图标' }; return $false }

  $r = $icon.Current.BoundingRectangle
  if ($Diag) { Write-Host ("[debug] icon rect={0},{1} {2}x{3} name={4}" -f [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height, ($icon.Current.Name -replace "`r?`n", ' | ')) }
  [ClashProxyNative]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2), $true)

  $target = $null
  for ($i = 0; $i -lt 25 -and -not $target; $i++) {
    Start-Sleep -Milliseconds 200
    $menus = @(Get-TopWindow '#32768')
    if ($Diag -and $menus.Count -gt 0 -and $i -lt 3) { Write-Host ("[debug] round {0} menus={1}" -f $i, $menus.Count) }
    foreach ($m in $menus) {
      $hwnd = [IntPtr]$m.Current.NativeWindowHandle
      $items = @(Read-MenuItems $hwnd)
      if ($Diag -and $items.Count -gt 0 -and $i -lt 3) {
        Write-Host ("[debug] hwnd={0} items={1}" -f $hwnd, $items.Count)
        foreach ($x in $items) { Write-Host ("[debug]   text=[{0}] W={1} X={2} Y={3}" -f $x.Text, $x.W, $x.X, $x.Y) }
      }
      foreach ($it in $items) {
        if ($it.W -gt 0 -and $it.Text -match $pattern) { $target = $it; break }
      }
      if ($target) { break }
    }
  }
  if (-not $target) {
    [ClashProxyNative]::Escape()
    if ($Diag) { Write-Host ("[debug] 托盘菜单里没找到匹配「{0}」的项" -f $pattern) }
    return $false
  }
  [ClashProxyNative]::Click($target.X, $target.Y, $false)
  Start-Sleep -Milliseconds 400
  if (Get-TopWindow $FlyoutClass) { [ClashProxyNative]::Escape() }
  return $true
}

# 系统代理开关 = HKCU\...\Internet Settings 里的两个值，直接写注册表，不走托盘菜单：
# ProxyEnable=1 + ProxyServer=127.0.0.1:7897 就等价于 GUI 里把「系统代理」开关打开。
function Set-SystemProxy([bool]$enable) {
  if ($enable) {
    Set-ItemProperty -Path $InetKey -Name ProxyServer -Value '127.0.0.1:7897'
    Set-ItemProperty -Path $InetKey -Name ProxyEnable -Value 1 -Type DWord
  } else {
    Set-ItemProperty -Path $InetKey -Name ProxyEnable -Value 0 -Type DWord
  }
  [ClashProxyNative]::NotifyProxyChanged()
}

# 托盘 UIA 偶尔会点空（菜单没弹出 / 图标没找到），整步重试 3 次。
function Invoke-TrayMenuItemRetry([string]$pattern) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    if ($Diag) { Write-Host ("[debug] tray menu attempt {0} for {1}" -f $attempt, $pattern) }
    if (Get-TopWindow $FlyoutClass) { [ClashProxyNative]::Escape(); Start-Sleep -Milliseconds 300 }
    if (Invoke-TrayMenuItem $pattern) { return $true }
    Start-Sleep -Milliseconds 600
  }
  Write-Warning ("托盘菜单里没找到匹配「{0}」的项（重试 3 次）" -f $pattern)
  return $false
}

switch ($Action) {
  'status' {
    [void](Show-State 'status')
  }
  'on' {
    $s = Get-ProxyState
    if (-not $s.Gui) {
      if (-not (Test-Path $ClashExe)) { Write-Error "找不到 $ClashExe"; exit 1 }
      Start-Process $ClashExe
      [void](Wait-Until { (Get-ProxyState).Port7897 } 20000)
    } elseif (-not $s.Port7897) {
      [void](Wait-Until { (Get-ProxyState).Port7897 } 10000)
    }
    $s = Get-ProxyState
    if (-not $s.Port7897) { Write-Error '7897 没在听：GUI 起了但内核没起来'; exit 1 }
    if (-not $s.SysProxy) { Set-SystemProxy $true }
    $s = Show-State 'on'
    if (-not $s.SysProxy) { exit 2 }
  }
  'off' {
    $s = Get-ProxyState
    if ($s.SysProxy) { Set-SystemProxy $false }
    # GUI 不在但内核还在听（上次被强杀 / 中断留下的现场）：
    # 先拉起 GUI，才能走正常退出把内核带走（直接杀进程内核不会退）。
    if (-not $s.Gui -and ($s.Core -or $s.Port7897)) {
      if (-not (Test-Path $ClashExe)) { Write-Error "找不到 $ClashExe"; exit 1 }
      Start-Process $ClashExe
      [void](Wait-Until { (Get-ProxyState).Gui } 15000)
      Start-Sleep -Milliseconds 1500 # 等托盘图标注册出来
    }
    if ((Get-ProxyState).Gui) {
      if (Invoke-TrayMenuItemRetry '^(退出|Exit|Quit)$') {
        [void](Wait-Until { $st = Get-ProxyState; (-not $st.Gui) -and (-not $st.Port7897) } 15000)
      }
    }
    $s = Show-State 'off'
    if ($s.Gui -or $s.Port7897 -or $s.SysProxy) { exit 2 }
  }
}
