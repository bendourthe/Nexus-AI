# T114 (DF-42): enqueue 20 seeds, restart the whole app after 5 are done, then wait for all 20.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$d = Join-Path $here '..\t118\desktop'
$ids = Join-Path $here 'soak-ids.json'
$log = Join-Path $here 'soak.jsonl'
$gen = 'C:\NexusT9\home\.nexus\generations\images'
function Launch {
  $env:USERPROFILE = 'C:\NexusT9\home'
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9334 --remote-allow-origins=*'
  Start-Process "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe" | Out-Null
  for ($i = 0; $i -lt 40; $i++) { $r = node (Join-Path $d 'cli.mjs') 9334 eval "document.readyState" 2>$null; if ($r -match 'complete') { break }; Start-Sleep -Milliseconds 1500 }
  Start-Sleep 5
}
function Status { $s = node (Join-Path $here 'soak.mjs') 9334 status $ids; $s | Add-Content $log; return ($s | ConvertFrom-Json) }
& ollama stop gemma4:12b 2>&1 | Out-Null
$before = @(Get-ChildItem $gen -File -ErrorAction SilentlyContinue | ForEach-Object Name)
$startedAt = Get-Date
node (Join-Path $here 'soak.mjs') 9334 enqueue $ids | Tee-Object -FilePath $log -Append
$restarted = $false
$deadline = (Get-Date).AddHours(2)
while ((Get-Date) -lt $deadline) {
  Start-Sleep 10
  $s = Status
  $done = [int]($s.counts.done)
  if (-not $restarted -and $done -ge 5) {
    "restart at done=$done $(Get-Date -Format o)" | Add-Content $log
    Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
    Start-Sleep 10
    "processes after quit: $((Get-Process | Where-Object { $_.Path -like '*Nexus AI Studio*' }).Count)" | Add-Content $log
    Launch
    $restarted = $true
    continue
  }
  if ($s.found -eq 20 -and ($done + [int]($s.counts.failed) + [int]($s.counts.cancelled)) -ge 20) { break }
}
$new = @(Get-ChildItem $gen -File | Where-Object { $_.LastWriteTime -gt $startedAt -and $before -notcontains $_.Name })
$final = Status
[ordered]@{ restarted = $restarted; final = $final; newImageFiles = $new.Count; distinctHashes = @($new | ForEach-Object { (Get-FileHash $_.FullName -Algorithm SHA256).Hash } | Sort-Object -Unique).Count; minutes = [math]::Round(((Get-Date) - $startedAt).TotalMinutes, 1) } | ConvertTo-Json -Depth 5 -Compress | Tee-Object -FilePath $log -Append
