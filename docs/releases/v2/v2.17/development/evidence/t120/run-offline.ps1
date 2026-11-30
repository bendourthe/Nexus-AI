# T120 disconnected run (owner decision 2026-11-29: online socket proof now, the offline run later).
# Run in Windows PowerShell from the repository root AFTER turning every network adapter off
# (Wi-Fi off, cable out, VPN disconnected). It refuses to start while any adapter is connected.
#   powershell -NoProfile -ExecutionPolicy Bypass -File docs/releases/v2/v2.17/development/evidence/t120/run-offline.ps1
# Results: sockets-offline.jsonl and drive-offline.jsonl in this folder. Turn the network back on afterwards.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$up = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up')
if ($up.Count -gt 0) {
  Write-Host "Refusing to run: these adapters are still connected: $($up.Name -join ', '). Turn them off and run again."
  exit 1
}
$inputs = Join-Path $here 'inputs'
if (-not (Test-Path (Join-Path $inputs 'ocr-sample.png'))) {
  Write-Host "Missing inputs in $inputs (ocr-sample.png, stt-sample.wav, condition.png, workspace\README.md)."
  exit 1
}
Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
Start-Sleep 8
$env:USERPROFILE = 'C:\NexusT9\home'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9334 --remote-allow-origins=*'
$sockets = Join-Path $here 'sockets-offline.jsonl'
$drive = Join-Path $here 'drive-offline.jsonl'
Remove-Item $sockets, $drive -ErrorAction SilentlyContinue
$watch = Start-Job -ScriptBlock { param($s, $o) powershell -NoProfile -ExecutionPolicy Bypass -File $s -Seconds 2400 -Out $o -IncludeOllama } -ArgumentList (Join-Path $here 'sockwatch.ps1'), $sockets
Start-Process "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe" | Out-Null
for ($i = 0; $i -lt 40; $i++) {
  $ready = node (Join-Path $here '..\t118\desktop\cli.mjs') 9334 eval "document.readyState" 2>$null
  if ($ready -match 'complete') { break }
  Start-Sleep -Milliseconds 1500
}
Start-Sleep 5
node (Join-Path $here 'drive.mjs') 9334 $inputs $drive
Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
Start-Sleep 10
Stop-Job $watch; Remove-Job $watch
Write-Host "Done. Results: $drive and $sockets. You can turn the network back on."
