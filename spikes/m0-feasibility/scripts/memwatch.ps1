# Samples private memory of a Playwright-launched browser (matched by a unique profile folder name
# in its command line) and all its child processes. Writes peaks to a JSON file. Experiment helper.
param(
  [Parameter(Mandatory = $true)][string]$Match,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$IntervalMs = 250
)
$ErrorActionPreference = 'SilentlyContinue'

function Get-RootPid {
  $p = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
    Where-Object { $_.CommandLine -like "*$Match*" -and $_.CommandLine -notlike '*--type=*' } |
    Select-Object -First 1
  if ($p) { return [int]$p.ProcessId } else { return $null }
}

function Get-Tree([int]$rootId) {
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$ids.Add($rootId)
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) {
      if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
        [void]$ids.Add([int]$p.ProcessId); $changed = $true
      }
    }
  }
  return $ids
}

$root = $null
for ($i = 0; $i -lt 40 -and -not $root; $i++) { $root = Get-RootPid; if (-not $root) { Start-Sleep -Milliseconds 250 } }
if (-not $root) { '{"error":"browser process not found"}' | Set-Content -Path $Out -Encoding ascii; exit 1 }

$ids = Get-Tree $root
$lastTree = Get-Date
$peakTotal = 0; $peakSingle = 0; $samples = 0
while ($true) {
  if (((Get-Date) - $lastTree).TotalMilliseconds -gt 1500) { $ids = Get-Tree $root; $lastTree = Get-Date }
  $sum = 0; $max = 0
  foreach ($id in $ids) {
    $p = Get-Process -Id $id
    if ($p) { $sum += $p.PrivateMemorySize64; if ($p.PrivateMemorySize64 -gt $max) { $max = $p.PrivateMemorySize64 } }
  }
  if ($sum -gt $peakTotal) { $peakTotal = $sum }
  if ($max -gt $peakSingle) { $peakSingle = $max }
  $samples++
  if ($samples % 4 -eq 0) {
    "{`"rootPid`":$root,`"processes`":$($ids.Count),`"peakTotalMB`":$([math]::Round($peakTotal/1MB)),`"peakSingleProcessMB`":$([math]::Round($peakSingle/1MB)),`"lastTotalMB`":$([math]::Round($sum/1MB)),`"samples`":$samples}" |
      Set-Content -Path $Out -Encoding ascii
  }
  Start-Sleep -Milliseconds $IntervalMs
}
