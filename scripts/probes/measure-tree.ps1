# Measure one shell process tree: per-role WS + private bytes, plus totals.
# ASCII only -- PowerShell 5.1 reads .ps1 as ANSI, Chinese comments break parsing.
param([int]$RootPid)

$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine
$byParent = @{}
foreach ($p in $all) {
  $pp = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = @() }
  $byParent[$pp] += $p
}

$queue = [System.Collections.Generic.Queue[int]]::new()
$seen = [System.Collections.Generic.HashSet[int]]::new()
$queue.Enqueue($RootPid)
[void]$seen.Add($RootPid)
$nodes = @()

while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  $self = $all | Where-Object { [int]$_.ProcessId -eq $cur } | Select-Object -First 1
  if ($self) { $nodes += $self }
  if ($byParent.ContainsKey($cur)) {
    foreach ($c in $byParent[$cur]) {
      if ($seen.Add([int]$c.ProcessId)) { $queue.Enqueue([int]$c.ProcessId) }
    }
  }
}

$nodes | ForEach-Object {
  $t = if ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] }
       elseif ($_.Name -like 'wishful-work-worker*' -or $_.Name -like 'WishfulClaw.Worker*') { 'worker' }
       else { 'main' }
  [pscustomobject]@{
    Role    = $t
    Pid     = $_.ProcessId
    WS_MB   = [math]::Round($_.WorkingSetSize / 1MB, 1)
    Priv_MB = [math]::Round($_.PrivatePageCount / 1MB, 1)
  }
} | Sort-Object WS_MB -Descending | Format-Table -AutoSize | Out-String | Write-Host

$sumWs = ($nodes | Measure-Object WorkingSetSize -Sum).Sum
$sumPriv = ($nodes | Measure-Object PrivatePageCount -Sum).Sum
Write-Host ("TOTAL WS = {0} MB   TOTAL PRIVATE = {1} MB   procs = {2}" -f `
  [math]::Round($sumWs / 1MB, 1), [math]::Round($sumPriv / 1MB, 1), $nodes.Count)
