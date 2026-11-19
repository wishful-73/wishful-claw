# T-410 P1: process survival watch -- tells you WHO died first.
#
# Run this BEFORE reproducing. Every <Interval> ms it takes a full process
# snapshot (Win32_Process, one query for all rows, no name filter) and prints
# processes that DISAPPEARED or REAPPEARED, together with their parent chain.
#
# Why parent chain and not process name: this machine always has other
# msedgewebview2 hosts (Edge, WeChat, BingWallpaper, Electron apps). Matching by
# name alone attributes other people's deaths to us -- see the first pitfall in
# proc-tree.mjs header.
#
# Why a .ps1 and not a .mjs: we need 250ms sampling. Shelling out to
# proc-tree.ps1 (a "full memory accounting" script with parent-chain walk) once
# per tick cannot keep up. Get-CimInstance is cheap; keep the loop in-process.
#
# NOTE: this file is intentionally pure ASCII. PowerShell 5.1 decodes .ps1 files
# without BOM as the system ANSI code page (GBK on this machine); CJK bytes then
# swallow the following ASCII punctuation and the whole script fails to parse.
# Chinese notes live in docs/plans/t3-iter-8/requirements/T-410.md instead.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/probes/proc-survive-watch.ps1
#   ... -RootPid 21804 -Interval 250 -Seconds 120
#   ... -OutFile .wishful-work\notes\watch.log
#
# RootPid defaults to the wishful-work.exe with the largest working set.

[CmdletBinding()]
param(
  [int]$RootPid = 0,
  [int]$Interval = 250,
  [int]$Seconds = 0,
  [string]$OutFile = ""
)

$ErrorActionPreference = 'Stop'
$rootName = 'wishful-work.exe'

function Now-Ms { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Snap {
  $rows = Get-CimInstance -ClassName Win32_Process -Property Name, ProcessId, ParentProcessId, WorkingSetSize -ErrorAction SilentlyContinue
  $map = @{}
  foreach ($r in $rows) {
    $map[[int]$r.ProcessId] = [pscustomobject]@{
      pid  = [int]$r.ProcessId
      ppid = [int]$r.ParentProcessId
      name = [string]$r.Name
      ws   = [long]$r.WorkingSetSize
    }
  }
  return $map
}

if (-not $RootPid) {
  $cand = Get-CimInstance -ClassName Win32_Process -Filter "Name='$rootName'" -Property Name, ProcessId, WorkingSetSize -ErrorAction SilentlyContinue |
    Sort-Object WorkingSetSize -Descending | Select-Object -First 1
  if (-not $cand) {
    Write-Host "wishful-work.exe not found; pass -RootPid explicitly." -ForegroundColor Red
    exit 3
  }
  $RootPid = [int]$cand.ProcessId
}

$t0 = Now-Ms
$frame = 0
$out = New-Object System.Collections.Generic.List[string]

function Emit([string]$text, [string]$color = 'Gray') {
  $stamp = '{0,8:N3}s' -f (((Now-Ms) - $t0) / 1000.0)
  $line = '[' + $stamp + ' f=' + $frame + '] ' + $text
  Write-Host $line -ForegroundColor $color
  $script:out.Add($line) | Out-Null
}

# Builds "root > child > grandchild" so the reader sees whose child it is.
# The parameter is not called $pid: that is a PowerShell automatic variable
# (current process id) and shadowing it invites weird failures.
function Role-Of($snap, [int]$procId) {
  $names = New-Object System.Collections.Generic.List[string]
  $cur = $procId
  $guard = 0
  while ($cur -and $snap.ContainsKey($cur) -and $guard -lt 16) {
    $names.Insert(0, $snap[$cur].name)
    if ($cur -eq $RootPid) { break }
    $cur = $snap[$cur].ppid
    $guard++
  }
  return ($names -join ' > ')
}

# True only when walking up the parent chain actually reaches the shell.
# This is the whole point: "has a parent" is not "is ours" -- without this
# check the walk happily lists every system process on the machine (279 of them).
function In-Tree($snap, [int]$procId) {
  $cur = $procId
  $guard = 0
  while ($cur -and $snap.ContainsKey($cur) -and $guard -lt 16) {
    if ($cur -eq $RootPid) { return $true }
    $cur = $snap[$cur].ppid
    $guard++
  }
  return $false
}

$prev = Snap
if (-not $prev.ContainsKey($RootPid)) {
  Write-Host "root process $RootPid is not running." -ForegroundColor Red
  exit 3
}

Emit ('watch started: root pid=' + $RootPid + ' interval=' + $Interval + 'ms') 'Cyan'

$tree0 = $prev.Keys | Where-Object { In-Tree $prev $_ }
Emit ('initial tree members: ' + @($tree0).Count) 'Cyan'
foreach ($procId in ($tree0 | Sort-Object)) {
  Emit ('  ' + (Role-Of $prev $procId).PadRight(56) + ' pid=' + ([string]$procId).PadRight(7) + ' ws=' + ('{0,8:N1}MB' -f ($prev[$procId].ws / 1MB))) 'DarkGray'
}

$deadline = if ($Seconds -gt 0) { $t0 + $Seconds * 1000 } else { [long]::MaxValue }

while ((Now-Ms) -lt $deadline) {
  Start-Sleep -Milliseconds $Interval
  $frame++
  $cur = Snap

  # Disappeared: was part of our tree last tick, gone now.
  foreach ($procId in $prev.Keys) {
    if ($cur.ContainsKey($procId)) { continue }
    if (-not (In-Tree $prev $procId)) { continue }
    $role = Role-Of $prev $procId
    $color = if ($procId -eq $RootPid) { 'Red' } elseif ($prev[$procId].name -match 'msedgewebview2') { 'Yellow' } else { 'Magenta' }
    Emit ('GONE      ' + $role.PadRight(52) + ' pid=' + ([string]$procId).PadRight(7) + ' ppid=' + $prev[$procId].ppid) $color
  }

  # Appeared: new pid hanging off our tree (worker reconnect, WebView2 self-heal).
  foreach ($procId in $cur.Keys) {
    if ($prev.ContainsKey($procId)) { continue }
    if (-not (In-Tree $cur $procId)) { continue }
    $role = Role-Of $cur $procId
    Emit ('APPEARED  ' + $role.PadRight(52) + ' pid=' + ([string]$procId).PadRight(7)) 'Green'
  }

  if (-not $cur.ContainsKey($RootPid)) {
    Emit 'root process gone -- shell exited, stopping watch' 'Red'
    break
  }

  $prev = $cur
}

Emit ('watch finished: ' + $frame + ' frames') 'Cyan'
$alive = $prev.Keys | Where-Object { In-Tree $prev $_ }
Emit ('still alive: ' + @($alive).Count + ' tree members') 'Cyan'
foreach ($procId in ($alive | Sort-Object)) {
  Emit ('  ' + (Role-Of $prev $procId).PadRight(56) + ' pid=' + ([string]$procId).PadRight(7)) 'DarkGray'
}

if ($OutFile) {
  $dir = Split-Path -Parent $OutFile
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $out -join "`r`n" | Set-Content -Path $OutFile -Encoding UTF8
  Write-Host ('written: ' + $OutFile)
}
