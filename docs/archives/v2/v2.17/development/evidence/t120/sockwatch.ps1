# T120: watch OS sockets owned by the installed shell's process tree (and Ollama) for a period.
# Samples TCP connections and UDP endpoints every ~250 ms, attributes each to a process in the
# tree, and classifies remote addresses as loopback or external. Writes JSON lines.
# Usage: powershell -File sockwatch.ps1 -Seconds 120 -Out <file.jsonl> [-IncludeOllama]
param([int]$Seconds = 60, [Parameter(Mandatory)][string]$Out, [switch]$IncludeOllama)
$ErrorActionPreference = 'Stop'
function Get-Tree {
  $roots = @(Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object Id)
  if ($IncludeOllama) { $roots += @(Get-Process ollama -ErrorAction SilentlyContinue | ForEach-Object Id) }
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
  $ids = @{}; foreach ($r in $roots) { $ids[[int]$r] = $true }
  do { $added = $false; foreach ($p in $all) { if ($ids.ContainsKey([int]$p.ParentProcessId) -and -not $ids.ContainsKey([int]$p.ProcessId)) { $ids[[int]$p.ProcessId] = $true; $added = $true } } } while ($added)
  $names = @{}; foreach ($p in $all) { if ($ids.ContainsKey([int]$p.ProcessId)) { $names[[int]$p.ProcessId] = $p.Name } }
  return $names
}
function Test-Loopback([string]$a) { return ($a -eq '127.0.0.1' -or $a -eq '::1' -or $a -eq '0.0.0.0' -or $a -eq '::' -or $a -like '127.*' -or $a -eq '*') }
$seen = @{}
$deadline = (Get-Date).AddSeconds($Seconds)
$tree = Get-Tree; $treeAt = Get-Date
$samples = 0
while ((Get-Date) -lt $deadline) {
  if (((Get-Date) - $treeAt).TotalSeconds -gt 3) { $tree = Get-Tree; $treeAt = Get-Date }
  $samples += 1
  foreach ($c in Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    if (-not $tree.ContainsKey([int]$c.OwningProcess)) { continue }
    $key = "tcp|$($c.OwningProcess)|$($c.RemoteAddress)|$($c.RemotePort)|$($c.State)"
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    $row = [ordered]@{ at = (Get-Date).ToString('o'); proto = 'tcp'; pid = $c.OwningProcess; process = $tree[[int]$c.OwningProcess]; local = "$($c.LocalAddress):$($c.LocalPort)"; remote = "$($c.RemoteAddress):$($c.RemotePort)"; state = "$($c.State)"; external = -not (Test-Loopback $c.RemoteAddress) -and $c.State -ne 'Listen' }
    ($row | ConvertTo-Json -Compress) | Add-Content -Path $Out -Encoding utf8
  }
  foreach ($u in Get-NetUDPEndpoint -ErrorAction SilentlyContinue) {
    if (-not $tree.ContainsKey([int]$u.OwningProcess)) { continue }
    $key = "udp|$($u.OwningProcess)|$($u.LocalAddress)|$($u.LocalPort)"
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    $row = [ordered]@{ at = (Get-Date).ToString('o'); proto = 'udp'; pid = $u.OwningProcess; process = $tree[[int]$u.OwningProcess]; local = "$($u.LocalAddress):$($u.LocalPort)"; remote = ''; state = 'bound'; external = -not (Test-Loopback $u.LocalAddress) }
    ($row | ConvertTo-Json -Compress) | Add-Content -Path $Out -Encoding utf8
  }
  Start-Sleep -Milliseconds 250
}
[ordered]@{ done = $true; samples = $samples; seconds = $Seconds; processes = $tree.Count } | ConvertTo-Json -Compress
