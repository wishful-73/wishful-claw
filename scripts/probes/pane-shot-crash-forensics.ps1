# T-410 P0: forensics for the "collapse right panel -> screenshot -> every
# backend process dies, only the shell survives" incident.
#
# Collects three things at once, answering "who died and how":
#   1. Windows event log: Application Error / WER entries for the shell, the
#      worker, msedgewebview2 and node -- these carry the EXIT CODE and the
#      FAULTING MODULE, the only hard evidence of a 0xc0000005 style crash.
#   2. Shell log lines matching [crash] / [pane] / [worker] / [sidecar].
#   3. Current process tree (reuses proc-tree.ps1, which pairs by parent chain,
#      never by process name).
#
# Why the event log is mandatory: when the WebView2 browser process dies all the
# shell can record is "kind=BROWSER_PROCESS_EXITED(7)". The exit code lives on
# the Windows side. T-247's 0xc0000005 was found exactly that way after the fact.
#
# NOTE: this file is intentionally pure ASCII. PowerShell 5.1 decodes .ps1 files
# without BOM as the system ANSI code page (GBK here); CJK bytes swallow the
# following ASCII punctuation and the script fails to parse. Chinese notes live
# in docs/plans/t3-iter-8/requirements/T-410.md.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/probes/pane-shot-crash-forensics.ps1
#   ... -Minutes 30
#   ... -DataDir "$env:USERPROFILE\.wishful-claw-dev"   # dev shell logs
#   ... -OutFile .wishful-claw\notes\forensics.txt

[CmdletBinding()]
param(
  [int]$Minutes = 60,
  [string]$DataDir = "",
  [string]$OutFile = ""
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $DataDir) {
  $DataDir = Join-Path $env:USERPROFILE '.wishful-claw'
}

$since = (Get-Date).AddMinutes(-$Minutes)
$lines = New-Object System.Collections.Generic.List[string]
function Emit([string]$s) {
  $script:lines.Add($s) | Out-Null
  Write-Host $s
}

Emit ('=== T-410 forensics @ ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ===')
Emit ('data dir : ' + $DataDir)
Emit ('window   : last ' + $Minutes + ' min (since ' + $since.ToString('HH:mm:ss') + ')')
Emit ''

# ---- 1. event log ---------------------------------------------------------
Emit '--- 1. event log (Application Error / WER) -------------------------------'
$names = @('wishful-claw', 'wishful-claw-worker', 'msedgewebview2', 'node', 'WishfulClaw')
$providers = @('Application Error', 'Windows Error Reporting', '.NET Runtime', 'Application Hang')

$evFound = 0
$evts = @()
try {
  $evts = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $since } -ErrorAction Stop |
    Where-Object { $providers -contains $_.ProviderName }
} catch {
  Emit ('  WARN reading event log failed: ' + $_.Exception.Message)
  Emit '       (Get-WinEvent may need admin under some policies; sections 2 and 3 still work)'
}

foreach ($e in $evts) {
  $msg = $e.Message
  if (-not $msg) { continue }
  $hit = $false
  foreach ($n in $names) {
    if ($msg -match [regex]::Escape($n)) { $hit = $true; break }
  }
  if (-not $hit) { continue }
  $evFound++
  Emit ''
  Emit ('  [' + $e.TimeCreated.ToString('HH:mm:ss.fff') + '] ' + $e.ProviderName + ' / id=' + $e.Id + ' / ' + $e.LevelDisplayName)
  ($msg -split "`r?`n" | Select-Object -First 14) | ForEach-Object { Emit ('    ' + $_) }
}

if ($evFound -eq 0) {
  Emit '  (no event log entry mentioning shell / worker / msedgewebview2 / node in this window)'
  Emit '  meaning: either a clean exit or a silent kill -- which by itself rules out an R1 style 0xc0000005 crash.'
}
Emit ''

# ---- 2. shell log ---------------------------------------------------------
Emit '--- 2. shell log ([crash] / [pane] / [worker] / [sidecar]) -----------------'
$logDir = Join-Path $DataDir 'logs'
if (-not (Test-Path $logDir)) {
  Emit ('  WARN log dir missing: ' + $logDir)
} else {
  # Log lines start with a UTC stamp: [2026-11-19T06:04:01.431Z]. Keep only lines
  # inside the window -- otherwise every historical day dumps 40 lines each and
  # the incident itself drowns in old noise.
  $windowStart = $since.ToUniversalTime()
  $files = Get-ChildItem $logDir -Filter '*.log' -File | Sort-Object Name
  $any = $false
  $muted = 0
  foreach ($f in $files) {
    $hits = Select-String -Path $f.FullName -Pattern '\[(crash|pane|worker|sidecar)\]' -ErrorAction SilentlyContinue
    if (-not $hits) { continue }
    $inWindow = @()
    foreach ($h in $hits) {
      $m = [regex]::Match($h.Line, '^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]')
      if ($m.Success) {
        try {
          $t = [datetime]::ParseExact($m.Groups[1].Value, 'yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
          if ($t -lt $windowStart) { continue }
        } catch { }
      }
      # Per-token compression chatter is one line every few seconds and would bury
      # the incident. Counted, not printed.
      if ($h.Line -match 'context compression DIAG') { $muted++; continue }
      $inWindow += $h
    }
    if ($inWindow.Count -eq 0) { continue }
    $any = $true
    Emit ''
    Emit ('  - ' + $f.Name + ' (' + $inWindow.Count + ' lines in window, tail 40)')
    $inWindow | Select-Object -Last 40 | ForEach-Object { Emit ('    ' + $_.Line) }
  }
  if (-not $any) { Emit '  (no matching lines inside the window)' }
  if ($muted -gt 0) { Emit ('  (' + $muted + ' context-compression DIAG lines muted)') }
}
Emit ''

# ---- 3. process tree ------------------------------------------------------
Emit '--- 3. current process tree ----------------------------------------------'
$ps1 = Join-Path $here 'proc-tree.ps1'
if (Test-Path $ps1) {
  try {
    $raw = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ps1 2>&1
    if ($raw) {
      $data = ($raw -join "`n") | ConvertFrom-Json
      if ($data.error) {
        Emit ('  ' + $data.error)
      } else {
        $rows = @($data.rows)
        Emit ('  root pid ' + $data.rootPid + ' -> ' + $rows.Count + ' processes, private total ' + $data.privTotalMB + ' MB')
        $agg = @{}
        foreach ($r in $rows) {
          if (-not $agg.ContainsKey($r.role)) { $agg[$r.role] = @{ count = 0; priv = 0.0 } }
          $agg[$r.role].count++
          $agg[$r.role].priv += [double]$r.privMB
        }
        foreach ($k in ($agg.Keys | Sort-Object)) {
          Emit ('    ' + $k.PadRight(26) + ' x' + $agg[$k].count + '  ' + ('{0,8:N1} MB' -f $agg[$k].priv))
        }
      }
    } else {
      Emit '  WARN proc-tree.ps1 returned nothing (no wishful-claw.exe running?)'
    }
  } catch {
    Emit ('  WARN proc-tree.ps1 failed: ' + $_.Exception.Message)
  }
} else {
  Emit ('  WARN not found: ' + $ps1)
}
Emit ''

Emit '=== how to read this ==='
Emit '  - msedgewebview2.exe with 0xc0000005 in the event log => R1 (screenshot on a 0x0 pane killed the browser process)'
Emit '  - event log clean but log shows [crash] kind=BROWSER_PROCESS_EXITED(7) => still the browser layer, but'
Emit '    likely an observed cascade; cross-check death order from P1'
Emit '  - [pane] lines showing capture at size=0x0 / visible=false => trigger condition confirmed'
Emit ''

if ($OutFile) {
  $dir = Split-Path -Parent $OutFile
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $lines -join "`r`n" | Set-Content -Path $OutFile -Encoding UTF8
  Write-Host ('written: ' + $OutFile)
}
