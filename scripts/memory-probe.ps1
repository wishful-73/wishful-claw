# Process tree memory census (read-only).
# NOTE: keep this file pure ASCII. PowerShell 5.1 reads BOM-less UTF-8 as GBK,
# and non-ASCII chars break string literals AND get mangled on the way back to node.
#
# Why PrivateMemorySize64 and not just WorkingSet:
#   WorkingSet includes pages shared with other processes (DLL code, fonts, GPU
#   shared surfaces) and can shrink/grow without the process owning anything.
#   Private bytes is what the process actually committed. Judging a leak by
#   WorkingSet alone is how you get "2-4 GB" false alarms.
#
# Role naming must be ASCII: node matches on these strings.
#
# RootPid semantics: pass the PID of the WebView2 *browser* process (the one
# listening on the CDP port) to census exactly one shell's descendants. Leave it
# at 0 to auto-pick the biggest wishful-work.exe.
param(
  [int]$RootPid = 0
)

$ErrorActionPreference = 'SilentlyContinue'

$all = Get-CimInstance Win32_Process | ForEach-Object {
  $proc = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
  [PSCustomObject]@{
    pid     = [int]$_.ProcessId
    ppid    = [int]$_.ParentProcessId
    name    = $_.Name
    ws      = if ($proc) { [int64]$proc.WorkingSet64 } else { 0 }
    private = if ($proc) { [int64]$proc.PrivateMemorySize64 } else { 0 }
    cmd     = if ($_.CommandLine) { $_.CommandLine } else { '' }
  }
}

if ($RootPid -eq 0) {
  $shells = @($all | Where-Object { $_.name -eq 'wishful-work.exe' })
  if ($shells.Count -eq 0) {
    Write-Output '{"error":"no wishful-work.exe"}'
    exit 2
  }
  $RootPid = ($shells | Sort-Object ws -Descending)[0].pid
}

$byPpid = @{}
foreach ($p in $all) {
  if (-not $byPpid.ContainsKey($p.ppid)) { $byPpid[$p.ppid] = @() }
  $byPpid[$p.ppid] += $p
}

# Breadth-first walk of the real parent chain. Do NOT filter by image name:
# msedgewebview2.exe is shared by Edge/WeType/BingWallpaper etc., and grabbing
# all of them is exactly the mistake that produced the fake "2.6 GB" reading.
$tree = @()
$queue = New-Object System.Collections.Queue
$queue.Enqueue($RootPid)
$seen = @{}
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($seen.ContainsKey($cur)) { continue }
  $seen[$cur] = $true
  $self = $all | Where-Object { $_.pid -eq $cur } | Select-Object -First 1
  if ($self) { $tree += $self }
  foreach ($c in @($byPpid[$cur])) {
    if ($c) { $queue.Enqueue($c.pid) }
  }
}

function Get-Role($p) {
  if ($p.name -eq 'wishful-work.exe') { return 'shell' }
  if ($p.name -eq 'wishful-work-worker.exe' -or $p.name -eq 'WishfulClaw.Worker.exe') { return 'worker' }
  $c = $p.cmd
  if ($c -match '--type=renderer') { return 'renderer' }
  if ($c -match '--type=gpu-process') { return 'gpu' }
  if ($c -match '--type=utility') {
    if ($c -match '--utility-sub-type=([^\s]+)') {
      return 'utility-' + $Matches[1].Split('.')[-1]
    }
    return 'utility-unknown'
  }
  if ($c -match '--type=crashpad-handler') { return 'crashpad' }
  if ($p.name -eq 'msedgewebview2.exe') { return 'webview2-host' }
  return $p.name
}

$rows = @($tree | ForEach-Object {
  [PSCustomObject]@{
    pid     = $_.pid
    ppid    = $_.ppid
    role    = Get-Role $_
    wsMB    = [math]::Round($_.ws / 1MB, 1)
    privMB  = [math]::Round($_.private / 1MB, 1)
  }
})

$wsSum = 0.0
$privSum = 0.0
foreach ($r in $rows) { $wsSum += $r.wsMB; $privSum += $r.privMB }

[PSCustomObject]@{
  rootPid   = $RootPid
  count     = $rows.Count
  wsTotalMB = [math]::Round($wsSum, 1)
  privTotalMB = [math]::Round($privSum, 1)
  rows      = $rows
} | ConvertTo-Json -Depth 4 -Compress
