# CPU used by the installed shell and its WebView2 descendants over a window of seconds.
# Usage: powershell -File appcpu.ps1 -Seconds 10 [-Minimize] [-Restore]
param([int]$Seconds = 10, [switch]$Minimize, [switch]$Restore)
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Win { [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd); }
'@
$shell = Get-Process nexus-shell -ErrorAction Stop | Select-Object -First 1
if ($Minimize) { [void][Win]::ShowWindowAsync($shell.MainWindowHandle, 6); Start-Sleep 2 }
if ($Restore) { [void][Win]::ShowWindowAsync($shell.MainWindowHandle, 9); Start-Sleep 2 }
function Get-Tree([int]$RootId) {
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
  $ids = New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add($RootId)
  do { $added = $false; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true } } } while ($added)
  $all | Where-Object { $ids.Contains([int]$_.ProcessId) }
}
$tree = Get-Tree $shell.Id
$sample = { $sum = 0.0; foreach ($p in $tree) { $q = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; if ($q) { $sum += $q.TotalProcessorTime.TotalSeconds } }; $sum }
$a = & $sample; Start-Sleep $Seconds; $b = & $sample
$cores = [Environment]::ProcessorCount
[pscustomobject]@{ processes = $tree.Count; seconds = $Seconds; cpuSeconds = [math]::Round($b - $a, 2); percentOfOneCore = [math]::Round(100 * ($b - $a) / $Seconds, 1); percentOfMachine = [math]::Round(100 * ($b - $a) / $Seconds / $cores, 1); minimized = [bool]$Minimize } | ConvertTo-Json -Compress
