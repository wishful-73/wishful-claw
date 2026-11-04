param(
  [Parameter(Mandatory = $true)][int]$RootPid,
  [string]$Label = ''
)

# Why this exists (S-306 8.3 correction):
# mem.ps1 walks the process tree. That works for Electron (renderer is a child),
# but NOT for WebView2: its browser process is shared per user-data-folder, so a
# leftover instance makes a new instance reuse it and the tree misses it entirely.
# Measured 2026-11-03: stale debug instance held the browser process,
# release instance reused it => tree counted only 2 procs / 44.8 MB. Way off.
#
# Authoritative total = process tree UNION every msedgewebview2 whose
# --webview-exe-name points at this exe.
#
# NOTE: pure ASCII on purpose. PowerShell 5.1 reads .ps1 as ANSI/GBK,
# so UTF-8-without-BOM Chinese turns into mojibake and breaks parsing.

$exeName = 'tauri-shell-probe.exe'

$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, CommandLine
$byParent = @{}
foreach ($p in $all) {
  if (-not $byParent.ContainsKey([int]$p.ParentProcessId)) { $byParent[[int]$p.ParentProcessId] = @() }
  $byParent[[int]$p.ParentProcessId] += $p
}

# 1. process tree of the root pid
$tree = New-Object System.Collections.ArrayList
$seen = @{}
$queue = New-Object System.Collections.Queue
$queue.Enqueue($RootPid)
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($seen.ContainsKey($cur)) { continue }
  $seen[$cur] = $true
  foreach ($p in $all) { if ([int]$p.ProcessId -eq $cur) { [void]$tree.Add($p) } }
  if ($byParent.ContainsKey($cur)) { foreach ($c in $byParent[$cur]) { $queue.Enqueue([int]$c.ProcessId) } }
}
$treePids = @($tree | ForEach-Object { [int]$_.ProcessId })

# 2. WebView2 procs belonging to this embedder
$wv = @($all | Where-Object {
  $_.Name -eq 'msedgewebview2.exe' -and
  $_.CommandLine -and
  $_.CommandLine -match ('--webview-exe-name=' + [regex]::Escape($exeName))
})

# 3. merge, dedupe by pid
$merged = @{}
foreach ($p in $tree) { $merged[[int]$p.ProcessId] = $p }
foreach ($p in $wv)   { if (-not $merged.ContainsKey([int]$p.ProcessId)) { $merged[[int]$p.ProcessId] = $p } }

$rows = @($merged.Values | Sort-Object { - $_.WorkingSetSize })
$sumRss  = ($rows | Measure-Object -Property WorkingSetSize -Sum).Sum
$sumTree = ($tree | Measure-Object -Property WorkingSetSize -Sum).Sum
$sumWv   = ($wv   | Measure-Object -Property WorkingSetSize -Sum).Sum
$wvCount = $wv.Count

$priv = 0
foreach ($t in $rows) {
  $pp = Get-Process -Id $t.ProcessId -ErrorAction SilentlyContinue
  if ($pp) { $priv += $pp.PrivateMemorySize64 }
}

Write-Output ("== " + $Label + " ==")
foreach ($r in $rows) {
  $tag = if ($treePids -contains [int]$r.ProcessId) { 'tree' } else { 'wv2 ' }
  $nm  = if ($r.Name) { $r.Name } else { '?' }
  Write-Output ("{0}  {1,-24} pid={2,-6} rss={3,8:N1} MB" -f $tag, $nm, $r.ProcessId, ($r.WorkingSetSize / 1MB))
}
Write-Output "--"
Write-Output ("shell tree   : {0,8:N1} MB / {1} procs" -f ($sumTree / 1MB), $tree.Count)
Write-Output ("webview2     : {0,8:N1} MB / {1} procs (by --webview-exe-name)" -f ($sumWv / 1MB), $wvCount)
Write-Output ("TOTAL RSS    : {0,8:N1} MB / {1} procs" -f ($sumRss / 1MB), $rows.Count)
Write-Output ("TOTAL PRIVATE: {0,8:N1} MB" -f ($priv / 1MB))
